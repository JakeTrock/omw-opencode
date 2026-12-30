import { acquireLease, boardPath, clearBoardStatus, readBoard, setBoardStatus, type BoardEntry } from '../lib/board.ts';
import { callerOf } from '../lib/caller.ts';
import { age, flat, parseOptions, tableLines, type Command } from '../lib/command.ts';
import { NAME } from '../lib/name.ts';
import { readRegistry } from '../lib/registry.ts';
import { parseDurationMs, TOPIC_NAME } from '../lib/spool.ts';

const STATUS_USAGE = '[<topic> [<text...>]] [--ttl <duration|none>] [--clear] [--json]';
const LEASE_USAGE = '<resource> [<note...>] [--ttl <duration>] [--release] [--force] [--json]';

const DEFAULT_STATUS_TTL_MS = 30 * 60_000;
const DEFAULT_LEASE_TTL_MS = 2 * 60_000;

function remainingText(entry: BoardEntry, nowMs: number): string {
  if (!entry.expiresAt) return 'none';
  const left = Math.max(0, Date.parse(entry.expiresAt) - nowMs);
  return age(left);
}

function formatEntry(entry: BoardEntry, nowMs: number): string {
  const mode = entry.lease ? 'LEASE' : 'STATUS';
  const ttl = entry.expiresAt ? `, ${remainingText(entry, nowMs)} left` : '';
  return `${entry.topic} [${mode} by ${entry.by}, ${age(nowMs - Date.parse(entry.updatedAt))} ago${ttl}]: ${entry.text}`;
}

export const statusCommand: Command = {
  name: 'status',
  summary: 'Reads or updates the shared zero-token status board (<state>/board.json)',
  usage: STATUS_USAGE,
  async run(args) {
    const parsed = parseOptions(args, ['ttl'], ['clear', 'json']);
    if (typeof parsed === 'string') {
      console.error(parsed);
      return 1;
    }
    const json = parsed.flags.has('json');
    const clear = parsed.flags.has('clear');
    const [topic, ...words] = parsed.rest;
    const now = new Date();
    const nowMs = now.getTime();

    if (!topic) {
      if (clear || parsed.options.ttl !== undefined) {
        console.error(`Usage: ${NAME} status ${STATUS_USAGE}`);
        return 1;
      }
      const entries = readBoard(boardPath(), nowMs);
      if (json) {
        console.log(JSON.stringify({ entries }));
        return 0;
      }
      if (!entries.length) {
        console.log('Shared board: empty');
        return 0;
      }
      const rows = [['TOPIC', 'KIND', 'BY', 'AGE', 'TTL', 'STATE']];
      for (const entry of entries) {
        rows.push([
          entry.topic,
          entry.lease ? 'lease' : 'status',
          entry.by,
          age(nowMs - Date.parse(entry.updatedAt)),
          remainingText(entry, nowMs),
          flat(entry.text, 80),
        ]);
      }
      console.log(tableLines(rows).map((line) => `  ${line}`).join('\n'));
      return 0;
    }

    if (!TOPIC_NAME.test(topic)) {
      console.error(`Invalid topic "${topic}": use letters, digits, ., _, : and -.`);
      return 1;
    }

    if (!clear && !words.length) {
      const hit = readBoard(boardPath(), nowMs).find((entry) => entry.topic === topic) ?? null;
      if (json) console.log(JSON.stringify({ entry: hit }));
      else console.log(hit ? formatEntry(hit, nowMs) : `${topic}: none`);
      return 0;
    }

    const caller = callerOf(readRegistry());
    if (clear) {
      const result = await clearBoardStatus(topic, caller.sender, false, boardPath(), now);
      if (result.heldBy) {
        console.error(`Refused: ${topic} is leased by ${result.heldBy.by} (${remainingText(result.heldBy, nowMs)} left): ${result.heldBy.text}`);
        return 1;
      }
      if (json) console.log(JSON.stringify({ topic, cleared: result.removed }));
      else console.log(result.removed ? `Cleared ${topic}.` : `${topic}: already clear.`);
      return 0;
    }

    let ttlMs: number | undefined = DEFAULT_STATUS_TTL_MS;
    if (parsed.options.ttl !== undefined) {
      const parsedTtl = parseDurationMs(parsed.options.ttl);
      if (parsedTtl === null) {
        console.error(`Invalid --ttl "${parsed.options.ttl}": use <n>s, <n>m, <n>h, <n>d or none.`);
        return 1;
      }
      ttlMs = parsedTtl || undefined;
    }

    const result = await setBoardStatus(topic, words.join(' ').trim(), caller.sender, ttlMs, boardPath(), now);
    if (!result.ok) {
      console.error(`Refused: ${topic} is leased by ${result.heldBy.by} (${remainingText(result.heldBy, nowMs)} left): ${result.heldBy.text}`);
      return 1;
    }
    if (json) console.log(JSON.stringify({ entry: result.entry }));
    else console.log(formatEntry(result.entry, nowMs));
    return 0;
  },
};

export const leaseCommand: Command = {
  name: 'lease',
  summary: 'Acquires, renews or releases an exclusive TTL lease on a shared machine resource (such as vpn, gpu or port)',
  usage: LEASE_USAGE,
  async run(args) {
    const parsed = parseOptions(args, ['ttl'], ['release', 'force', 'json']);
    if (typeof parsed === 'string') {
      console.error(parsed);
      return 1;
    }
    const [resource, ...words] = parsed.rest;
    if (!resource) {
      console.error(`Usage: ${NAME} lease ${LEASE_USAGE}`);
      return 1;
    }
    if (!TOPIC_NAME.test(resource)) {
      console.error(`Invalid resource "${resource}": use letters, digits, ., _, : and -.`);
      return 1;
    }
    const json = parsed.flags.has('json');
    const now = new Date();
    const nowMs = now.getTime();
    const caller = callerOf(readRegistry());

    if (parsed.flags.has('release')) {
      const result = await clearBoardStatus(resource, caller.sender, parsed.flags.has('force'), boardPath(), now);
      if (result.heldBy) {
        console.error(`Refused: ${resource} is leased by ${result.heldBy.by} (${remainingText(result.heldBy, nowMs)} left): ${result.heldBy.text}`);
        return 1;
      }
      if (json) console.log(JSON.stringify({ resource, released: result.removed }));
      else console.log(result.removed ? `Released ${resource}.` : `${resource}: no active lease.`);
      return 0;
    }

    const ttlMs = parsed.options.ttl !== undefined ? parseDurationMs(parsed.options.ttl) : DEFAULT_LEASE_TTL_MS;
    if (!ttlMs || ttlMs <= 0) {
      console.error(`Invalid --ttl "${parsed.options.ttl}": a lease needs a positive duration (<n>s, <n>m, <n>h).`);
      return 1;
    }

    const result = await acquireLease(resource, words.join(' ').trim(), caller.sender, ttlMs, boardPath(), now);
    if (!result.acquired) {
      if (json) console.log(JSON.stringify({ acquired: false, heldBy: result.heldBy }));
      else console.error(`Busy: ${resource} is leased by ${result.heldBy.by} (${remainingText(result.heldBy, nowMs)} left): ${result.heldBy.text}`);
      return 1;
    }
    if (json) console.log(JSON.stringify({ acquired: true, entry: result.entry }));
    else console.log(formatEntry(result.entry, nowMs));
    return 0;
  },
};
