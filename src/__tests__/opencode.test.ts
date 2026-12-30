import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rowLines } from '../commands/agents.ts';
import { checkOpencode, install, opencodeProblem, uninstall } from '../commands/install.ts';
import { leaseCommand, statusCommand } from '../commands/status.ts';
import { acquireLease, boardPath, clearBoardStatus, readBoard, setBoardStatus } from '../lib/board.ts';
import { callerOf } from '../lib/caller.ts';
import { lastWords } from '../lib/conversation.ts';
import { envVar, NAME } from '../lib/name.ts';
import { editRegistry, folderHandle, projectSlugOf, readRegistry } from '../lib/registry.ts';
import { delivered, queueMessage, readDraft, readLog, requestDraft, writePresence } from '../lib/spool.ts';
import {
  CHANNEL,
  conversationPath,
  screenInputOf,
  sweepOpencodeState,
  writeSay,
  writeSessionRecord,
  type RpcRequest,
  type RpcResponse,
} from '../opencode/channel.ts';
import { createServer, type ContextMessage, type StoredSession } from '../opencode/server.ts';
import { createOpentuiSlot, createTui, findEditorIn, type EditorNode, type OpentuiChunk, type SlotFactory, type SlotWrap } from '../opencode/tui.ts';
import { scratchDir } from './scratch.ts';

const SOCKET = `/tmp/${NAME}-opencode-herdr/sessions/test/herdr.sock`;
const ENV = { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: SOCKET, HERDR_WORKSPACE_ID: 'w2' };

let root: string;
const KEYS = [envVar('HOME'), envVar('STATE_DIR'), envVar('BIN_DIR'), 'OPENCODE_CONFIG_DIR'];
const saved = KEYS.map((key) => process.env[key]);

beforeEach(() => {
  root = scratchDir('opencode');
  process.env[envVar('HOME')] = root;
  process.env[envVar('STATE_DIR')] = join(root, 'state');
  process.env[envVar('BIN_DIR')] = join(root, 'bin');
  process.env.OPENCODE_CONFIG_DIR = join(root, '.config', 'opencode');
});

afterEach(() => {
  KEYS.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key];
    else process.env[key] = saved[index];
  });
  rmSync(root, { recursive: true, force: true });
});

test('install --opencode checks version, places and checks the two-part plugin and skills, and uninstall removes them', () => {
  expect(opencodeProblem('opencode v2.0.9')).toContain('needs 2.1 or later');
  expect(opencodeProblem('1.18.29')).toContain('needs 2.1 or later');
  expect(opencodeProblem('opencode v2.1.0')).toBeNull();
  expect(opencodeProblem('opencode v2.6.7')).toBeNull();
  expect(opencodeProblem('')).toBeNull();

  const opencode = join(root, '.config', 'opencode');
  mkdirSync(opencode, { recursive: true });
  const hint = install({ extension: true, force: false }, 'darwin', join(root, 'bin'));
  expect(hint.lines).toContain(`OpenCode is here but not set up: ${NAME} install --opencode`);

  const first = install({ extension: true, force: false, opencode: true }, 'darwin', join(root, 'bin'));
  expect(first.failed).toBeNull();
  const pluginDir = join(opencode, 'plugins', NAME);
  expect(existsSync(join(pluginDir, 'index.ts'))).toBe(true);
  expect(existsSync(join(pluginDir, 'tui.ts'))).toBe(true);
  expect(readFileSync(join(opencode, 'skills', NAME, 'SKILL.md'), 'utf8')).toStartWith(`---\nname: ${NAME}\n`);
  expect(readFileSync(join(opencode, 'skills', `${NAME}-plugins`, 'SKILL.md'), 'utf8')).toStartWith(`---\nname: ${NAME}-plugins\n`);
  expect(checkOpencode(pluginDir).fix).toBeNull();

  // Once installed, a plain `omw install` keeps OpenCode's files current too.
  const again = install({ extension: true, force: false }, 'darwin', join(root, 'bin'));
  expect(again.lines.every((line) => line.startsWith('unchanged ') || line.startsWith('skipped '))).toBe(true);

  writeFileSync(join(pluginDir, 'index.ts'), '// custom\n');
  expect(checkOpencode(pluginDir).fix).toBe(`${NAME} install --opencode`);
  expect(install({ extension: true, force: false, opencode: true }, 'darwin', join(root, 'bin')).failed).toContain('was not created by');
  writeFileSync(join(pluginDir, 'index.ts'), `// written by ${NAME} install\n`);

  const removed = uninstall('darwin');
  expect(removed.some((line) => line.includes(`plugins/${NAME}/index.ts`))).toBe(true);
  expect(existsSync(pluginDir)).toBe(false);
});

test('screenInputOf reads OpenCode composer lines, handles non-SGR CSI escapes without looping, and returns undefined when covered', () => {
  expect(screenInputOf('modal overlay without composer border')).toBeUndefined();

  const empty = [
    '  ┃                                        ',
    '  ┃  Build · standard · medium             ',
    '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  ].join('\n');
  expect(screenInputOf(empty)).toBe('');

  const dim = [
    '  ┃  \x1b[?25l\x1b[2mAsk anything...\x1b[K\x1b[0m',
    '  ┃  Build · standard · medium             ',
    '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  ].join('\n');
  expect(screenInputOf(dim)).toBe('');

  const typed = [
    '  ┃  \x1b[K\x1b[38;2;255;255;255mcheck /v1/invoices callers\x1b[0m   ',
    '  ┃  \x1b[38;2;255;255;255mand update tests\x1b[0m\x1b[K             ',
    '  ┃  Build · standard · medium             ',
    '  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  ].join('\n');
  expect(screenInputOf(typed)).toBe('check /v1/invoices callers\nand update tests');
});

test('createOpentuiSlot and findEditorIn wrap banner slots, hide empty nodes, and refuse ambiguous dialog editors', () => {
  const wraps: SlotWrap[] = [];
  const make = createOpentuiSlot({
    StyledText: class {
      chunks: OpentuiChunk[];
      constructor(chunks: OpentuiChunk[]) {
        this.chunks = chunks;
      }
    },
    TextRenderable: class {
      content: unknown = '';
      isDestroyed = false;
      constructor(_renderer: never, options: { id: string; content: string; wrapMode: SlotWrap }) {
        wraps.push(options.wrapMode);
      }
      destroy() {
        this.isDestroyed = true;
      }
    },
    createSignal<Value>(initial: Value) {
      let value = initial;
      return [() => value, (next: Value) => (value = next)];
    },
  });

  const footer = make({}, 'footer', 'none');
  const banner = make({}, 'banner', 'word');
  expect(wraps).toEqual(['none', 'word']);
  expect((footer.view as () => unknown)()).toBeNull();
  banner.set('1 message waiting', '#ffcb2e');
  const rendered = (banner.view as () => { content: { chunks: OpentuiChunk[] } })()!;
  expect(rendered.content.chunks).toEqual([{ __isChunk: true, text: '1 message waiting', fg: '#ffcb2e' }]);
  banner.destroy();
  expect(banner.isDestroyed()).toBe(true);

  const composer: EditorNode = { plainText: 'draft', setText() {} };
  const dialogSearch: EditorNode = { plainText: 'filter', setText() {} };
  expect(findEditorIn({ children: [{ children: [composer] }] })).toBe(composer);
  // When a modal dialog mounts a second input, findEditorIn returns null rather than hijacking the dialog input.
  expect(findEditorIn({ children: [dialogSearch, { children: [composer] }] })).toBeNull();
});

test('OpenCode TUI and server parts protect typing and dialogs, deliver synthetic messages, compact asynchronously, and prevent caller spoofing', async () => {
  const state = join(root, 'state');
  const inbox = join(state, 'inbox');
  const registry = join(state, 'agents.json');
  const folder = join(root, 'project');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(folder, '.agents', NAME, 'plugins'), { recursive: true });
  writeFileSync(
    join(folder, '.agents', NAME, 'plugins', 'compact.ts'),
    `export default {
      extension(pi, inbox) {
        pi.on('session_compact', (_event, ctx) => inbox.log({ event: 'seen_compact', text: String(ctx.isIdle()) }));
        return {
          take(message) {
            if (message.data?.compact) {
              void inbox.context().compact('Keep invoice notes.').then(() => inbox.log({ event: 'compact_done', text: 'ok' }));
              return true;
            }
            return false;
          },
        };
      },
    };\n`,
  );

  const sessions = new Map<string, StoredSession>([
    ['ses_main', { id: 'ses_main', time: { idle: 100 } }],
    ['ses_child', { id: 'ses_child', parentID: 'ses_main' }],
    ['ses_resumed_child', { id: 'ses_resumed_child', parentID: 'ses_main' }],
    ['ses_other', { id: 'ses_other' }],
  ]);
  const synthetics: { sessionID: string; text: string; delivery?: string; resume?: boolean; description?: string; metadata?: Record<string, unknown> }[] = [];
  let interrupted = 0;
  let compacted = 0;
  const hooks = new Map<
    string,
    ((event: { sessionID: string; system: { type: 'text'; text: string }[]; messages?: ContextMessage[] }) => void | Promise<void>)[]
  >();
  const subscribedTypes: (string[] | undefined)[] = [];
  const serverEvents: { type?: string; data?: Record<string, unknown> }[] = [];
  let pushServerEvent: (() => void) | undefined;
  let rpcHandler!: { call(input: RpcRequest): Promise<RpcResponse> };

  const server = createServer({ state, root: inbox, pid: process.pid });
  const stopServer = await server.setup({
    session: {
      get: async ({ sessionID }) => sessions.get(sessionID),
      synthetic: async (input) => void synthetics.push(input),
      interrupt: async () => void interrupted++,
      compact: async () => void compacted++,
      hook: async (name, callback) => {
        const list = hooks.get(name) ?? [];
        list.push(callback);
        hooks.set(name, list);
      },
    },
    event: {
      async *subscribe({ types, signal } = {}) {
        subscribedTypes.push(types);
        while (!signal?.aborted) {
          if (!serverEvents.length) await new Promise<void>((resolve) => (pushServerEvent = resolve));
          while (serverEvents.length) yield serverEvents.shift()!;
        }
      },
    },
    rpc: {
      register: async (_definition, handlers) => void (rpcHandler = handlers),
    },
  });
  expect(subscribedTypes).toEqual([['session.created']]);

  const editor: EditorNode = {
    plainText: 'half written prompt',
    setText(text) {
      this.plainText = text;
    },
    cursorOffset: 0,
  };
  const renderRoot: { children: unknown[] } = { children: [editor] };
  const slotWraps = new Map<string, SlotWrap>();
  const makeSlot: SlotFactory = (_renderer, id, wrap) => {
    slotWraps.set(id, wrap);
    return {
      view: id,
      isDestroyed: () => false,
      destroy() {},
      set() {},
    };
  };

  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const emit = (type: string, data: Record<string, unknown>) => {
    for (const listener of listeners.get(type) ?? []) listener({ type, data });
  };
  let route: { type: string; sessionID?: string } = { type: 'session', sessionID: 'ses_main' };

  // Outside a herdr pane, or without HERDR_SOCKET_PATH, TUI setup stays inert.
  for (const badEnv of [{}, { HERDR_PANE_ID: 'w2:p1' }]) {
    const outside = createTui(makeSlot, {
      env: badEnv,
      folder,
      state,
      inPane: () => true,
      timers: false,
      surroundings: { root: inbox, registry },
    });
    expect(
      await outside.setup({
        client: { rpc: () => rpcHandler },
        data: { on: () => () => {} },
        ui: { router: { current: () => route }, slot: () => () => {} },
      }),
    ).toBeUndefined();
  }
  expect(readRegistry(registry)).toEqual([]);

  const toasts: { variant?: string; message: string }[] = [];
  const tui = createTui(makeSlot, {
    env: ENV,
    folder,
    pid: process.pid,
    state,
    inPane: () => true,
    timers: false,
    surroundings: { root: inbox, registry, workspaceLabel: async () => 'shop' },
  });
  let synced = 0;
  const handle = await tui.setup({
    renderer: { root: renderRoot },
    client: { rpc: (definition) => (expect(definition).toBe(CHANNEL), rpcHandler) },
    data: {
      on(type, handler) {
        const list = listeners.get(type) ?? [];
        list.push(handler);
        listeners.set(type, list);
        return () => {};
      },
      session: {
        message: {
          list: () => (synced ? [{ type: 'assistant', content: [{ type: 'text', text: 'Finished the schema.' }] }] : []),
          sync: async () => void synced++,
        },
      },
    },
    ui: {
      router: { current: () => route },
      slot({ render }) {
        render({ sessionID: route.sessionID });
        return () => {};
      },
      toast: { show: (toast) => void toasts.push(toast) },
    },
  });
  expect(handle).toBeDefined();
  expect(synced).toBe(1);

  const [agent] = readRegistry(registry);
  expect(agent).toMatchObject({ harness: 'opencode', pane: 'w2:p1', folder });
  expect(lastWords(conversationPath('ses_main', state)).text).toBe('Finished the schema.');

  // Context hook injects compact identity + envelope instructions (~75% smaller than full CLI help); non-pane sessions get nothing.
  const runHook = async (
    name: string,
    sessionID: string,
    messages?: { id?: string; role: 'system' | 'user' | 'assistant' | 'tool'; content: { type: string; text?: string }[] }[],
  ) => {
    const system: { type: 'text'; text: string }[] = [];
    for (const callback of hooks.get(name) ?? []) await callback({ sessionID, system, messages });
    return { system, messages };
  };
  const firstPrompt = (await runHook('context', 'ses_main')).system[0]?.text ?? '';
  expect(firstPrompt).toContain(`You are ${agent!.handle}`);
  expect(firstPrompt.length).toBeLessThan(600);
  const firstMark = /<\w+_([0-9a-z]+) \.\.\.>/i.exec(firstPrompt)?.[1];
  expect(firstMark).toBeTruthy();
  expect((await runHook('context', 'ses_other')).system).toEqual([]);

  // callerOf resolves OPENCODE_SESSION_ID for the pane session, spawned subagents, and pre-reload resumed subagents.
  expect(callerOf(readRegistry(registry), undefined, { OPENCODE_SESSION_ID: 'ses_main' }, folder, inbox).entry?.id).toBe(agent!.id);
  serverEvents.push({ type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_main' } });
  pushServerEvent?.();
  await Bun.sleep(20);
  expect(callerOf(readRegistry(registry), undefined, { OPENCODE_SESSION_ID: 'ses_child' }, folder, inbox).entry?.id).toBe(agent!.id);
  expect((await runHook('context', 'ses_resumed_child')).system).toEqual([]);
  expect(callerOf(readRegistry(registry), undefined, { OPENCODE_SESSION_ID: 'ses_resumed_child' }, folder, inbox).entry?.id).toBe(agent!.id);

  // Cardinal Invariant #2: another OpenCode pane sharing serverPid (runner) cannot be impersonated via OMW_AGENT_ID or HERDR_PANE_ID.
  const otherPane = await editRegistry((entries) => {
    const entry = {
      id: `${NAME}_other1`,
      handle: 'AgentOther',
      aliases: [],
      role: null,
      groups: [],
      harness: 'opencode',
      folder,
      pane: 'w9:p1',
      session: 'test',
      conversation: undefined,
      created: new Date().toISOString(),
    };
    entries.push(entry);
    return entry;
  }, registry);
  writePresence({ id: otherPane.id, pid: 999_991, runner: process.pid, pane: 'w9:p1', socket: SOCKET, state: 'idle', at: new Date().toISOString() }, inbox);
  // 1) Inside ses_main, setting OMW_AGENT_ID=otherPane still resolves to ses_main's own agent.
  expect(
    callerOf(readRegistry(registry), undefined, { OPENCODE_SESSION_ID: 'ses_main', [envVar('AGENT_ID')]: otherPane.id }, folder, inbox).entry?.id,
  ).toBe(agent!.id);
  // 2) Stripping OPENCODE_SESSION_ID and passing OMW_AGENT_ID=otherPane or HERDR_PANE_ID=w9:p1 fails because presence.pid (999_991) is not an ancestor.
  expect(callerOf(readRegistry(registry), undefined, { [envVar('AGENT_ID')]: otherPane.id }, folder, inbox).sender.kind).toBe('unverified');
  expect(callerOf(readRegistry(registry), undefined, { HERDR_PANE_ID: 'w9:p1', HERDR_SOCKET_PATH: SOCKET }, folder, inbox).sender.kind).toBe('unverified');
  expect(
    callerOf(readRegistry(registry), undefined, { OPENCODE_SESSION_ID: 'ses_other', HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: SOCKET }, folder, inbox).sender
      .kind,
  ).toBe('unverified');

  // While the person has unsent text in the composer, a message waits and never wakes the agent.
  handle!.check();
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'Does web call /v1/invoices?', inbox);
  expect(synthetics).toEqual([]);
  expect(readDraft(agent!.id, inbox)?.text).toBe('half written prompt');

  editor.plainText = '';
  handle!.check();
  handle!();

  const tuiLive = createTui(makeSlot, {
    env: ENV,
    folder,
    pid: process.pid,
    state,
    inPane: () => true,
    timers: true,
    surroundings: { root: inbox, registry, workspaceLabel: async () => 'shop' },
  });
  const liveHandle = await tuiLive.setup({
    renderer: { root: renderRoot },
    client: { rpc: () => rpcHandler },
    data: {
      on(type, handler) {
        const list = listeners.get(type) ?? [];
        list.push(handler);
        listeners.set(type, list);
        return () => {};
      },
    },
    ui: {
      router: { current: () => route },
      slot({ render }) {
        render({ sessionID: route.sessionID });
        return () => {};
      },
      toast: { show: (toast) => void toasts.push(toast) },
    },
  });

  // Wake message arrives as a full-text synthetic item (no description hiding its body, never a user prompt).
  for (let i = 0; i < 20 && !synthetics.length; i++) await Bun.sleep(60);
  expect(synthetics).toHaveLength(1);
  expect(synthetics[0]).toMatchObject({
    sessionID: 'ses_main',
    delivery: 'queue',
    resume: true,
    metadata: { [NAME]: true },
    text: expect.stringContaining('Does web call /v1/invoices?'),
  });
  expect(synthetics[0]?.description).toBeUndefined();
  expect(delivered(agent!.id, inbox)[0]?.delivered?.how).toBe('woke');

  // Complete the first wake turn, then open a modal dialog (second editor): once `seen` expires, waiting messages hold.
  emit('session.execution.started', { sessionID: 'ses_main' });
  emit('session.execution.succeeded', { sessionID: 'ses_main' });
  await liveHandle!.settled();
  const dialogEditor: EditorNode = { plainText: '', setText() {} };
  renderRoot.children = [dialogEditor, editor];
  await Bun.sleep(450);
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'Hold while dialog is open.', inbox);
  await Bun.sleep(350);
  expect(synthetics).toHaveLength(1);
  renderRoot.children = [editor];
  for (let i = 0; i < 25 && synthetics.length < 2; i++) await Bun.sleep(60);
  expect(synthetics).toHaveLength(2);
  emit('session.execution.started', { sessionID: 'ses_main' });
  emit('session.execution.succeeded', { sessionID: 'ses_main' });
  await liveHandle!.settled();

  // Mid-turn: asides batch & steer synthetically; `--no-wake` notices NEVER create synthetic turns, injecting via `context` hook instead.
  emit('session.execution.started', { sessionID: 'ses_main' });
  await liveHandle!.settled();
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'Moved billing/export.ts.', inbox);
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'FYI old port 3999.', inbox, new Date(), undefined, true, {
    topic: 'port',
    ttlMs: 60_000,
  });
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'FYI port moved to 4000.', inbox, new Date(), undefined, true, {
    topic: 'port',
    ttlMs: 60_000,
  });
  queueMessage(agent!.id, { kind: 'agent', from: 'AgentPeer', fromId: `${NAME}_peer01`, fromGroup: null }, 'Expired notice.', inbox, new Date(Date.now() - 10_000), undefined, true, {
    ttlMs: 1_000,
  });
  for (let i = 0; i < 20 && synthetics.length < 3; i++) await Bun.sleep(60);
  expect(synthetics).toHaveLength(3);
  expect(synthetics[2]).toMatchObject({ sessionID: 'ses_main', delivery: 'steer', resume: true, text: expect.stringContaining('Moved billing/export.ts.') });

  // Context hook preserves the exact same mark after TUI restart, drops expired/superseded notices, and injects the live notice into `messages` with 0 extra turns.
  const turnMessages = [{ id: 'msg_u1', role: 'user' as const, content: [{ type: 'text', text: 'Continue.' }] }];
  const hooked = await runHook('context', 'ses_main', turnMessages);
  expect(hooked.system[0]?.text).toContain(`<${NAME}_${firstMark} ...>`);
  expect(hooked.messages).toHaveLength(2);
  expect(hooked.messages![0]?.content[0]?.text).toContain('FYI port moved to 4000.');
  expect(hooked.messages![0]?.content[0]?.text).not.toContain('FYI old port 3999.');
  expect(hooked.messages![0]?.content[0]?.text).not.toContain('Expired notice.');
  const ways = delivered(agent!.id, inbox).map((item) => item.delivered?.how);
  expect(ways).toContain('superseded');
  expect(ways).toContain('expired');

  // Multi-block assistant replies join in LAST SAID, and `<sessionID>.jsonl` stays one bounded line.
  emit('session.text.ended', { sessionID: 'ses_main', text: 'Part one.' });
  emit('session.text.ended', { sessionID: 'ses_main', text: 'Part two.' });
  emit('session.execution.succeeded', { sessionID: 'ses_main' });
  await liveHandle!.settled();
  const mirrorFile = conversationPath('ses_main', state);
  expect(lastWords(mirrorFile).text).toBe('Part one.\nPart two.');
  expect(readFileSync(mirrorFile, 'utf8').trim().split('\n')).toHaveLength(1);

  // Plugin compaction passes custom instructions to the compaction hook and resolves only after session.compaction.ended.
  queueMessage(agent!.id, { kind: 'automation', from: 'nightly', fromId: null, fromGroup: null }, 'compact', inbox, new Date(), { compact: true });
  for (let i = 0; i < 20 && compacted < 1; i++) await Bun.sleep(60);
  expect(compacted).toBe(1);
  expect(readLog(agent!.id, inbox).map((entry) => entry.event)).not.toContain('compact_done');
  const compactionSystem = (await runHook('compaction', 'ses_main')).system;
  expect(compactionSystem.map((part) => part.text)).toContain('Keep invoice notes.');
  emit('session.compaction.ended', { sessionID: 'ses_main', tokens: { input: 12_000, cache: { read: 30_000, write: 500 } } });
  await liveHandle!.settled();
  for (let i = 0; i < 10 && !readLog(agent!.id, inbox).some((entry) => entry.event === 'compact_done'); i++) await Bun.sleep(30);
  const log = readLog(agent!.id, inbox);
  expect(log.some((entry) => entry.event === 'seen_compact')).toBe(true);
  expect(log.some((entry) => entry.event === 'compact_done')).toBe(true);

  const currentVersion = readDraft(agent!.id, inbox)?.version ?? 0;
  requestDraft(agent!.id, 'drafted from outside', currentVersion, inbox);
  for (let i = 0; i < 45 && editor.plainText !== 'drafted from outside'; i++) await Bun.sleep(60);
  expect(editor.plainText).toBe('drafted from outside');

  expect(interrupted).toBe(0);
  expect(toasts.filter((toast) => toast.variant === 'error')).toEqual([]);
  liveHandle!();
  stopServer?.();
  pushServerEvent?.();
});

test('fork UX: project-slug handles, deferred blank panes, session-bound identity on switch, batched wakes, title/draft table, and state GC', async () => {
  const state = join(root, 'state');
  const inbox = join(state, 'inbox');
  const registry = join(state, 'agents.json');
  const home = join(root, 'home');
  const repo = join(home, 'work', 'billing-api');
  const sub = join(repo, 'packages', 'core');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(sub, { recursive: true });

  expect(projectSlugOf(home, home)).toEqual({ slug: 'home', repoGroup: null });
  expect(projectSlugOf(join(home, 'Desktop'), home)).toEqual({ slug: 'desktop', repoGroup: null });
  expect(projectSlugOf(sub, home)).toEqual({ slug: 'billing-api', repoGroup: 'billing-api' });
  expect(folderHandle(sub, null, [], home)).toBe('billing-api');
  expect(folderHandle(sub, null, ['billing-api'], home)).toBe('billing-api-2');
  expect(folderHandle(sub, 'reviewer', [], home)).toBe('reviewer-billing-api');

  const sessions = new Map<string, StoredSession>([
    ['ses_blank', { id: 'ses_blank' }],
    ['ses_existing', { id: 'ses_existing', title: 'Invoice webhook migration' }],
  ]);
  const synthetics: { sessionID: string; text: string; delivery?: string; resume?: boolean }[] = [];
  let rpcHandler!: { call(input: RpcRequest): Promise<RpcResponse> };
  const server = createServer({ state, root: inbox, pid: process.pid });
  const stopServer = await server.setup({
    session: {
      get: async ({ sessionID }) => sessions.get(sessionID),
      synthetic: async (input) => void synthetics.push(input),
      interrupt: async () => {},
      compact: async () => {},
      hook: async () => {},
    },
    rpc: { register: async (_def, handlers) => void (rpcHandler = handlers) },
  });

  // Seed an existing session-owned agent in pane w1:p1 (not running right now).
  const existingFile = conversationPath('ses_existing', state);
  writeSay(existingFile, 'Ready for v2.');
  const originalOwner = await editRegistry((entries) => {
    const entry = {
      id: `${NAME}_orig01`,
      handle: 'billing-api',
      role: null,
      groups: ['billing-api', 'personal'],
      folder: repo,
      harness: 'opencode',
      created: new Date().toISOString(),
      pane: 'w1:p1',
      session: 'test',
      conversation: existingFile,
    };
    entries.push(entry);
    return entry;
  }, registry);

  // Also plant a dead child subagent `.json` and an orphaned `.jsonl` to verify `sweepOpencodeState`.
  writeSessionRecord('ses_dead_sub', { agentId: originalOwner.id, panePid: 999_993, instructions: '', parentSessionID: 'ses_existing' }, state);
  writeSay(conversationPath('ses_orphan', state), 'orphan');

  const editor: EditorNode = { plainText: '', setText(t) { this.plainText = t; } };
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const emit = (type: string, data: Record<string, unknown>) => {
    for (const listener of listeners.get(type) ?? []) listener({ type, data });
  };
  let route: { type: string; sessionID?: string } = { type: 'session', sessionID: 'ses_blank' };
  const makeSlot: SlotFactory = (_r, id) => ({ view: id, isDestroyed: () => false, destroy() {}, set() {} });

  // Pane w2:p9 opens on a brand-new blank session (`ses_blank`): `deferBlank: true` mints NO throwaway ghost agent!
  const pane2Env = { HERDR_PANE_ID: 'w2:p9', HERDR_SOCKET_PATH: SOCKET, HERDR_WORKSPACE_ID: 'w2' };
  const tui = createTui(makeSlot, {
    env: pane2Env,
    folder: home,
    pid: process.pid,
    state,
    inPane: () => true,
    timers: true,
    deferBlank: true,
    surroundings: { root: inbox, registry },
  });
  const handle = await tui.setup({
    renderer: { root: { children: [editor] } },
    client: { rpc: () => rpcHandler },
    data: {
      on(type, handler) {
        const list = listeners.get(type) ?? [];
        list.push(handler);
        listeners.set(type, list);
        return () => {};
      },
      session: {
        message: {
          list: (sid) => (sid === 'ses_existing' ? [{ type: 'assistant', content: [{ type: 'text', text: 'Ready for v2.' }] }] : []),
        },
      },
    },
    ui: { router: { current: () => route }, slot: () => () => {} },
  });
  expect(readRegistry(registry)).toHaveLength(1);

  // Switching `/sessions` to `ses_existing` re-assumes `originalOwner` (`billing-api`) instead of minting or hijacking!
  queueMessage(originalOwner.id, { kind: 'agent', from: 'checkout-web', fromId: `${NAME}_peer01`, fromGroup: null }, 'Wake one.', inbox);
  queueMessage(originalOwner.id, { kind: 'agent', from: 'search-worker', fromId: `${NAME}_peer02`, fromGroup: null }, 'Wake two.', inbox);
  route = { type: 'session', sessionID: 'ses_existing' };
  emit('tui.session.select', { sessionID: 'ses_existing' });
  await handle!.settled();

  // Both queued wakes batch into ONE single synthetic turn, `agents.json` still has 1 entry (`billing-api`), and dead/orphan files were swept!
  for (let i = 0; i < 20 && !synthetics.length; i++) await Bun.sleep(60);
  expect(synthetics).toHaveLength(1);
  expect(synthetics[0]?.text).toContain('Wake one.');
  expect(synthetics[0]?.text).toContain('Wake two.');

  const allEntries = readRegistry(registry);
  expect(allEntries).toHaveLength(1);
  expect(allEntries[0]?.id).toBe(originalOwner.id);
  expect(allEntries[0]?.conversation).toBe(existingFile);
  for (let i = 0; i < 10 && !readRegistry(registry)[0]?.title; i++) await Bun.sleep(20);
  expect(readRegistry(registry)[0]?.title).toBe('Invoice webhook migration');
  expect(existsSync(conversationPath('ses_orphan', state))).toBe(false);
  expect(sweepOpencodeState(state, registry)).toEqual({ removedRecords: 0, removedMirrors: 0 });

  // `rowLines` renders the OpenCode TITLE column and `idle (draft)` when unsent composer text holds wakes.
  const table = rowLines(
    [
      {
        entry: readRegistry(registry)[0]!,
        groups: ['billing-api', 'personal'],
        presence: { id: originalOwner.id, pid: process.pid, pane: 'w2:p9', socket: SOCKET, state: 'idle', at: new Date().toISOString() },
        hasDraft: true,
        waiting: 0,
        words: { text: 'Ready for v2.', recap: null },
      },
    ],
    originalOwner.id,
    false,
  ).join('\n');
  expect(table).toContain('TITLE');
  expect(table).toContain('Invoice webhook migration');
  expect(table).toContain('idle (draft)');

  handle!();
  stopServer?.();
});

test('zero-token shared status and lease board coordinates exclusive resource turns without LLM broadcasts', async () => {
  const path = boardPath(join(root, 'state'));
  const inbox = join(root, 'state', 'inbox');
  const aliceId = `${NAME}_alice1`;
  const bobId = `${NAME}_bob001`;
  writePresence({ id: aliceId, pid: process.pid, pane: 'w1:p1', socket: SOCKET, state: 'working', at: new Date().toISOString() }, inbox);
  writePresence({ id: bobId, pid: process.pid, pane: 'w1:p2', socket: SOCKET, state: 'working', at: new Date().toISOString() }, inbox);
  const alice = { kind: 'agent' as const, from: 'checkout-web', fromId: aliceId, fromGroup: null };
  const bob = { kind: 'agent' as const, from: 'billing-api', fromId: bobId, fromGroup: null };

  const first = await acquireLease('vpn-route', 'staging check', alice, 60_000, path, new Date(), inbox);
  expect(first.acquired).toBe(true);

  // Another live agent is refused while Alice holds the lease; Alice herself can renew it.
  const contested = await acquireLease('vpn-route', 'prod check', bob, 60_000, path, new Date(), inbox);
  expect(contested).toMatchObject({ acquired: false, heldBy: { by: 'checkout-web', text: 'staging check' } });
  expect((await setBoardStatus('vpn-route', 'override', bob, 60_000, path, new Date(), inbox)).ok).toBe(false);
  expect((await acquireLease('vpn-route', 'staging extended', alice, 60_000, path, new Date(), inbox)).acquired).toBe(true);

  // Releasing frees the resource immediately for Bob; CLI commands `status` and `lease` work end-to-end.
  expect((await clearBoardStatus('vpn-route', bob, false, path, new Date(), inbox)).removed).toBe(false);
  expect((await clearBoardStatus('vpn-route', alice, false, path, new Date(), inbox)).removed).toBe(true);
  expect((await acquireLease('vpn-route', 'prod check', bob, 60_000, path, new Date(), inbox)).acquired).toBe(true);
  expect(readBoard(path, Date.now(), inbox)).toHaveLength(1);

  expect(await statusCommand.run(['gpu', 'training run active', '--ttl', '10m', '--json'])).toBe(0);
  expect(await leaseCommand.run(['dev-port', 'serving preview', '--ttl', '30s', '--json'])).toBe(0);
  expect(await leaseCommand.run(['dev-port', '--release', '--json'])).toBe(0);
});
