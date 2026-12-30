import { randomInt } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { stateDir } from './paths.ts';
import { alive, inboxRoot, presenceOf, readJson, TOPIC_NAME, writeJsonAtomic, type Kind, type Sender } from './spool.ts';

/**
 * Shared machine status and resource lease board (`<state>/board.json`). Lets agents coordinate shared machine
 * resources (such as VPN routes, GPUs or ports) in milliseconds with zero LLM tokens across other panes.
 */

export interface BoardEntry {
  topic: string;
  text: string;
  kind: Kind;
  by: string;
  byId: string | null;
  updatedAt: string;
  expiresAt?: string;
  lease?: true;
}

interface BoardFile {
  entries: Record<string, BoardEntry>;
}

const EMPTY_LOCK_MS = 5_000;

export function boardPath(state = stateDir()): string {
  return join(state, 'board.json');
}

function isExpired(entry: BoardEntry, nowMs: number, root: string): boolean {
  if (entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs) return true;
  // A lease held by an agent whose process exited releases automatically without waiting for TTL.
  if (entry.lease && entry.byId && !presenceOf(entry.byId, root)) return true;
  return false;
}

async function withBoardLock<Result>(
  path: string,
  edit: (entries: Record<string, BoardEntry>) => Result,
): Promise<Result> {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(lock, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let holder = 0;
    try {
      holder = Number(readFileSync(lock, 'utf8'));
    } catch {
      continue;
    }
    const stale = holder
      ? !alive(holder)
      : Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > EMPTY_LOCK_MS;
    if (stale) {
      rmSync(lock, { force: true });
      continue;
    }
    if (tries > 500) throw new Error(`Board still locked by pid ${holder || 'unknown'} (${lock}).`);
    await sleep(2 + randomInt(6));
  }
  try {
    const current = readJson<BoardFile>(path)?.entries ?? {};
    const entries: Record<string, BoardEntry> = { ...current };
    const result = edit(entries);
    writeJsonAtomic(path, { entries });
    return result;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Reads all unexpired board entries, sorted by topic. */
export function readBoard(path = boardPath(), nowMs = Date.now(), root = inboxRoot()): BoardEntry[] {
  const raw = readJson<BoardFile>(path)?.entries ?? {};
  const active: BoardEntry[] = [];
  for (const entry of Object.values(raw)) {
    if (!isExpired(entry, nowMs, root)) active.push(entry);
  }
  return active.sort((a, b) => a.topic.localeCompare(b.topic));
}

/** Sets or updates `topic` on the board (overwriting any previous non-lease value or expired lease). */
export async function setBoardStatus(
  topic: string,
  text: string,
  sender: Sender,
  ttlMs: number | undefined,
  path = boardPath(),
  now = new Date(),
  root = inboxRoot(),
): Promise<{ ok: true; entry: BoardEntry } | { ok: false; heldBy: BoardEntry }> {
  if (!TOPIC_NAME.test(topic)) throw new Error(`Invalid topic "${topic}": use letters, digits, ., _, : and -.`);
  return withBoardLock(path, (entries) => {
    const nowMs = now.getTime();
    for (const [key, item] of Object.entries(entries)) if (isExpired(item, nowMs, root)) delete entries[key];
    const existing = entries[topic];
    if (existing?.lease && !sameHolder(existing, sender)) {
      return { ok: false, heldBy: existing };
    }
    const entry: BoardEntry = {
      topic,
      text,
      kind: sender.kind,
      by: sender.from,
      byId: sender.fromId,
      updatedAt: now.toISOString(),
      ...(ttlMs && ttlMs > 0 ? { expiresAt: new Date(nowMs + ttlMs).toISOString() } : {}),
    };
    entries[topic] = entry;
    return { ok: true, entry };
  });
}

function sameHolder(entry: BoardEntry, sender: Sender): boolean {
  if (entry.byId && sender.fromId) return entry.byId === sender.fromId;
  return entry.kind === sender.kind && entry.by === sender.from;
}

/** Clears `topic` from the board unless another agent holds an active lease on it. */
export async function clearBoardStatus(
  topic: string,
  sender: Sender,
  force = false,
  path = boardPath(),
  now = new Date(),
  root = inboxRoot(),
): Promise<{ removed: boolean; heldBy?: BoardEntry }> {
  return withBoardLock(path, (entries) => {
    const nowMs = now.getTime();
    for (const [key, item] of Object.entries(entries)) if (isExpired(item, nowMs, root)) delete entries[key];
    const existing = entries[topic];
    if (!existing) return { removed: false };
    if (existing.lease && !force && !sameHolder(existing, sender)) return { removed: false, heldBy: existing };
    delete entries[topic];
    return { removed: true };
  });
}

/** Atomically acquires or renews an exclusive lease on `resource`. */
export async function acquireLease(
  resource: string,
  text: string,
  sender: Sender,
  ttlMs: number,
  path = boardPath(),
  now = new Date(),
  root = inboxRoot(),
): Promise<{ acquired: true; entry: BoardEntry } | { acquired: false; heldBy: BoardEntry }> {
  if (!TOPIC_NAME.test(resource)) throw new Error(`Invalid resource "${resource}": use letters, digits, ., _, : and -.`);
  return withBoardLock(path, (entries) => {
    const nowMs = now.getTime();
    for (const [key, item] of Object.entries(entries)) if (isExpired(item, nowMs, root)) delete entries[key];
    const existing = entries[resource];
    if (existing?.lease && !sameHolder(existing, sender)) {
      return { acquired: false, heldBy: existing };
    }
    const entry: BoardEntry = {
      topic: resource,
      text: text || 'leased',
      kind: sender.kind,
      by: sender.from,
      byId: sender.fromId,
      updatedAt: now.toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      lease: true,
    };
    entries[resource] = entry;
    return { acquired: true, entry };
  });
}
