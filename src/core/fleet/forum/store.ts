/**
 * One JSON document per forum root. Writes are atomic and serialized in
 * this process. The file holds posts, never keys.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FORUM_CHANNELS, FORUM_OWNER, type ForumState } from './types.js';

const FILE = 'forum.json';
const chains = new Map<string, Promise<unknown>>();

export function emptyState(now: string): ForumState {
  return {
    v: 1,
    channels: FORUM_CHANNELS.map((channel) => ({ ...channel, createdAt: now })),
    threads: [],
    posts: [],
    invites: [],
    principals: [{ principal: FORUM_OWNER, humanId: FORUM_OWNER }],
    bridges: [],
    wakes: [],
    postTimes: [],
    lastStandupAt: null,
  };
}

export function withForumLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(root) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  chains.set(root, run.then(() => undefined, () => undefined));
  return run;
}

export type ForumStateRead =
  | { ok: true; state: ForumState; stored: boolean }
  | { ok: false; reason: 'unavailable' };

/** The shell validation every state read applies — a `v:1` document with
 * post and channel arrays. Deeper field checks belong to the consumers:
 * `pendingForumPosts` re-checks each post before it lists and `projectForum`
 * reads the collections it needs, so a hand-edited or future-schema row
 * degrades those reads rather than this parse. */
function parseState(raw: string): ForumState | null {
  try {
    const parsed = JSON.parse(raw) as ForumState;
    return parsed?.v === 1 && Array.isArray(parsed.posts) && Array.isArray(parsed.channels) ? parsed : null;
  } catch {
    return null;
  }
}

/** The shared failure mapping: an absent `forum.json` is a verified-empty
 * store (`stored:false`, the seeded empty state), anything else unreadable
 * or invalid is `unavailable` — never an empty board passed off as fact. */
function readFailure(error: unknown, now: string): ForumStateRead {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: string }).code : '';
  if (code === 'ENOENT') return { ok: true, state: emptyState(now), stored: false };
  return { ok: false, reason: 'unavailable' };
}

export async function readState(root: string, now: string): Promise<ForumStateRead> {
  try {
    const raw = await readFile(join(root, FILE), 'utf8');
    const state = parseState(raw);
    return state === null ? { ok: false, reason: 'unavailable' } : { ok: true, state, stored: true };
  } catch (error) {
    return readFailure(error, now);
  }
}

/** The synchronous twin of `readState` for callers that cannot await — the
 * same `forum.json`, the same shell validation and the same
 * ENOENT-missing rule, so a probe and the async consumers can never
 * disagree about one file. `agents bus status`'s forum probe is the
 * consumer; every other read keeps the async form. */
export function readStateSync(root: string, now: string): ForumStateRead {
  try {
    const raw = readFileSync(join(root, FILE), 'utf8');
    const state = parseState(raw);
    return state === null ? { ok: false, reason: 'unavailable' } : { ok: true, state, stored: true };
  } catch (error) {
    return readFailure(error, now);
  }
}

export async function writeState(root: string, state: ForumState): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const path = join(root, FILE);
    const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await rename(temp, path);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}
