import { join } from 'node:path';
import { NAME } from '../lib/name.ts';
import { stateDir } from '../lib/paths.ts';
import { alive, markDelivered, queued, type Message } from '../lib/spool.ts';
import { envelope } from '../omp/extension.ts';
import {
  CHANNEL,
  PLUGIN_ID,
  readSessionRecord,
  removeSessionRecord,
  sweepOpencodeState,
  writeSessionRecord,
  type RpcRequest,
  type RpcResponse,
  type SessionRecord,
} from './channel.ts';

/**
 * The OpenCode server side of the inbox. OpenCode runs one shared server across panes, with one plugin instance per
 * project folder. Caches active session records in memory with a short disk refresh TTL (eliminating synchronous file
 * reads on every model step), injects `--no-wake` notices directly into `context` messages with zero extra LLM turns,
 * links child subagent sessions to their parent pane's agent, and submits synthetic messages, interrupts and compactions.
 */

const RECORD_CACHE_MS = 2_000;

export interface StoredSession {
  id: string;
  parentID?: string;
  title?: string;
  time?: { busy?: number; idle?: number };
}

export interface ContextMessage {
  id?: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: { type: string; text?: string; [key: string]: unknown }[];
  metadata?: Record<string, unknown>;
}

export interface ServerContext {
  session: {
    get(input: { sessionID: string }): Promise<StoredSession | undefined>;
    synthetic(input: {
      sessionID: string;
      text: string;
      delivery?: 'steer' | 'queue';
      resume?: boolean;
      metadata?: Record<string, unknown>;
    }): Promise<unknown>;
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>;
    compact(input: { sessionID: string }): Promise<unknown>;
    hook(
      name: 'context' | 'compaction',
      callback: (event: {
        sessionID: string;
        system: { type: 'text'; text: string }[];
        messages?: ContextMessage[];
      }) => void | Promise<void>,
    ): Promise<unknown>;
  };
  event?: {
    subscribe(input?: {
      types?: string[];
      signal?: AbortSignal;
    }): AsyncIterable<{ type?: string; data?: Record<string, unknown> }>;
  };
  rpc: {
    register(
      definition: typeof CHANNEL,
      handlers: { call(input: RpcRequest): Promise<RpcResponse> },
    ): Promise<unknown>;
  };
}

export interface ServerOptions {
  state?: string;
  root?: string;
  pid?: number;
}

interface CachedRecord {
  record: SessionRecord | null;
  checkedAt: number;
}

interface AnchoredNotice {
  anchorId: string | undefined;
  text: string;
}

/** Whether OpenCode reports a turn in progress on `info`. */
export function isWorking(info: StoredSession | undefined): boolean {
  const busy = info?.time?.busy;
  if (busy === undefined) return false;
  return (info?.time?.idle ?? 0) < busy;
}

export function createServer(options: ServerOptions = {}) {
  return {
    id: PLUGIN_ID,
    async setup(context: ServerContext) {
      const state = options.state ?? stateDir();
      const root = options.root ?? join(state, 'inbox');
      const registry = join(state, 'agents.json');
      const serverPid = options.pid ?? process.pid;
      const cache = new Map<string, CachedRecord>();
      const compactionNotes = new Map<string, string>();
      const anchoredNotices = new Map<string, AnchoredNotice[]>();

      sweepOpencodeState(state, registry);

      /** Walks `parentID` so a subagent's bash command counts as its pane's parent session (docs/how-it-works.md). */
      async function linkChildSession(sessionID: string, parentID: string): Promise<SessionRecord | null> {
        let current: string | undefined = parentID;
        for (let depth = 0; current && depth < 8; depth++) {
          const parentRecord = readSessionRecord(current, state, root);
          if (parentRecord) {
            const linked: SessionRecord = {
              agentId: parentRecord.agentId,
              panePid: parentRecord.panePid,
              instructions: '',
              parentSessionID: current,
            };
            writeSessionRecord(sessionID, linked, state);
            cache.set(sessionID, { record: linked, checkedAt: Date.now() });
            return linked;
          }
          const info: StoredSession | undefined = await context.session.get({ sessionID: current }).catch(() => undefined);
          current = info?.parentID && info.parentID !== current ? info.parentID : undefined;
        }
        return null;
      }

      /** Resolves `sessionID`'s record from the short-lived memory cache, refreshing from disk only on miss or expiry. */
      async function resolveRecord(sessionID: string): Promise<SessionRecord | null> {
        const now = Date.now();
        const hit = cache.get(sessionID);
        if (hit && now - hit.checkedAt < RECORD_CACHE_MS) {
          if (!hit.record) return null;
          if (hit.record.panePid > 0 && alive(hit.record.panePid)) return hit.record;
        }
        const record = readSessionRecord(sessionID, state, root);
        if (record) {
          cache.set(sessionID, { record, checkedAt: now });
          return record;
        }
        const info = await context.session.get({ sessionID }).catch(() => undefined);
        if (info?.parentID) {
          const linked = await linkChildSession(sessionID, info.parentID);
          cache.set(sessionID, { record: linked, checkedAt: now });
          return linked;
        }
        cache.set(sessionID, { record: null, checkedAt: now });
        return null;
      }

      /**
       * Claims any unexpired `--no-wake` notices waiting for `record.agentId` and injects them into `messages` right
       * before their turn's anchor message so every step of the turn sees a stable prefix with zero extra LLM turns.
       */
      function injectContextNotices(sessionID: string, record: SessionRecord, messages: ContextMessage[] | undefined) {
        if (!messages || !record.mark || record.parentSessionID) return;
        const waitingNotices = queued(record.agentId, root).filter((message) => Boolean(message.notice));
        if (waitingNotices.length) {
          const claimed: Message[] = [];
          for (const notice of waitingNotices) {
            if (markDelivered(record.agentId, notice.id, root, 'aside')) claimed.push(notice);
          }
          if (claimed.length) {
            let anchorId: string | undefined;
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i]!.role === 'user' && messages[i]!.id) {
                anchorId = messages[i]!.id;
                break;
              }
            }
            const text = claimed.map((notice) => envelope(notice, record.mark!)).join('\n\n');
            const list = anchoredNotices.get(sessionID) ?? [];
            list.push({ anchorId, text });
            anchoredNotices.set(sessionID, list);
          }
        }
        const active = anchoredNotices.get(sessionID);
        if (!active?.length) return;
        const kept: AnchoredNotice[] = [];
        for (const item of active) {
          const injected: ContextMessage = { role: 'user', content: [{ type: 'text', text: item.text }] };
          if (!item.anchorId) {
            messages.push(injected);
            kept.push(item);
            continue;
          }
          const at = messages.findIndex((message) => message.id === item.anchorId);
          if (at === -1) continue;
          messages.splice(at, 0, injected);
          kept.push(item);
        }
        if (kept.length) anchoredNotices.set(sessionID, kept);
        else anchoredNotices.delete(sessionID);
      }

      await context.session.hook('context', async (event) => {
        const record = await resolveRecord(event.sessionID);
        if (!record?.instructions) return;
        event.system.push({ type: 'text', text: record.instructions });
        injectContextNotices(event.sessionID, record, event.messages);
      });

      await context.session.hook('compaction', async (event) => {
        const record = await resolveRecord(event.sessionID);
        if (record?.instructions) event.system.push({ type: 'text', text: record.instructions });
        const note = compactionNotes.get(event.sessionID);
        if (note) {
          compactionNotes.delete(event.sessionID);
          event.system.push({ type: 'text', text: note });
        }
        anchoredNotices.delete(event.sessionID);
      });

      const controller = new AbortController();
      if (context.event) {
        void (async () => {
          try {
            for await (const event of context.event!.subscribe({ types: ['session.created'], signal: controller.signal })) {
              if (event?.type !== 'session.created') continue;
              const sessionID = event.data?.sessionID;
              const parentID = event.data?.parentID;
              if (typeof sessionID === 'string' && typeof parentID === 'string') await linkChildSession(sessionID, parentID);
            }
          } catch {
            // Stream closed on reload or shutdown.
          }
        })();
      }

      await context.rpc.register(CHANNEL, {
        async call(input: RpcRequest): Promise<RpcResponse> {
          if (input.action === 'open') {
            const info = await context.session.get({ sessionID: input.sessionID }).catch(() => undefined);
            return { serverPid, working: isWorking(info), ...(info?.title ? { title: info.title } : {}) };
          }
          if (input.action === 'instruct') {
            const record: SessionRecord = {
              agentId: input.agentId,
              panePid: input.panePid,
              instructions: input.instructions,
              ...(input.mark ? { mark: input.mark } : {}),
            };
            writeSessionRecord(input.sessionID, record, state);
            cache.set(input.sessionID, { record, checkedAt: Date.now() });
            return { ok: true };
          }
          if (input.action === 'close') {
            compactionNotes.delete(input.sessionID);
            anchoredNotices.delete(input.sessionID);
            cache.delete(input.sessionID);
            removeSessionRecord(input.sessionID, input.panePid, state);
            return { ok: true };
          }
          if (input.action === 'submit') {
            const delivery = input.how === 'aside' ? 'steer' : 'queue';
            await context.session.synthetic({
              sessionID: input.sessionID,
              text: input.text,
              delivery,
              resume: input.how !== 'notice',
              metadata: { [NAME]: true },
            });
            return { ok: true };
          }
          if (input.action === 'abort') {
            await context.session.interrupt({ sessionID: input.sessionID, resume: false });
            return { ok: true };
          }
          if (input.action === 'compact') {
            const note = input.instructions?.trim();
            if (note) compactionNotes.set(input.sessionID, note);
            try {
              await context.session.compact({ sessionID: input.sessionID });
            } catch (error) {
              compactionNotes.delete(input.sessionID);
              throw error;
            }
            return { ok: true };
          }
          throw new Error(`Unknown ${PLUGIN_ID} RPC action.`);
        },
      });

      return () => controller.abort();
    },
  };
}

export default createServer();
