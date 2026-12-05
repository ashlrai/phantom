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

export async function readState(root: string, now: string): Promise<{ ok: true; state: ForumState; stored: boolean } | { ok: false; reason: 'unavailable' }> {
  try {
    const raw = await readFile(join(root, FILE), 'utf8');
    const parsed = JSON.parse(raw) as ForumState;
    if (parsed?.v !== 1 || !Array.isArray(parsed.posts) || !Array.isArray(parsed.channels)) return { ok: false, reason: 'unavailable' };
    return { ok: true, state: parsed, stored: true };
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: string }).code : '';
    if (code === 'ENOENT') return { ok: true, state: emptyState(now), stored: false };
    return { ok: false, reason: 'unavailable' };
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

/** What `inspectForumStore` reports about `forum.json` — retained counts
 * only, never post contents. */
export interface ForumStoreInspection {
  /** 'missing' when forum.json is absent — a verified-empty store whose
   * counts are real zeros, the same empty state `readState` projects for
   * it; 'unavailable' when the file cannot be read or fails the
   * `readState` validation — the same failure that makes every forum
   * read report unavailable; 'available' when the file read and
   * validated. */
  source: 'missing' | 'available' | 'unavailable';
  /** Retained post rows; null when the store state is unknown or the
   * field is not a verified array — `readState` validates only the
   * posts/channels arrays, so an available file can still carry fields
   * the view reads would fail on, and those report null rather than a
   * guessed count. */
  posts: number | null;
  /** Retained thread rows under the same per-field rule as `posts`. */
  threads: number | null;
  /** Retained channel rows — verified by the `readState` check itself,
   * so null only when the store state is unknown. */
  channels: number | null;
  /** Retained wake-log rows under the same per-field rule as `posts`. */
  wakes: number | null;
}

/**
 * The synchronous, never-throwing file probe behind `agents bus status`'s
 * forum section — the file half of the same `readState` validation
 * `work mine`'s forum section, `phm forum read|commitments` and the
 * unified inbox forum source run, so a corrupt or otherwise unreadable
 * store is named in the health probe instead of leaving status green
 * while those reads report unavailable. Reads `forum.json` under the
 * caller-resolved root (the probe passes `forumRoot()` or its override —
 * this function never resolves env itself, matching how `readState`
 * takes an already-resolved root). Never writes and never takes the
 * forum lock; an absent forum.json is a verified-empty store reporting
 * real zeros, a file that fails the `readState` checks — unparseable
 * JSON, `v !== 1`, or `posts`/`channels` that are not arrays — reports
 * `unavailable` with null counts. Per-field counts name only verified
 * arrays: `readState` does not validate `threads`, `wakes`, `postTimes`,
 * `invites`, `principals` or `bridges`, so a field that is not an array
 * reports null rather than a guessed count — the same "unknown stays
 * unknown" rule every sibling bus probe applies. Counts only — never
 * post bodies, payloads, mentions, principals or paths.
 */
export function inspectForumStore(root: string): ForumStoreInspection {
  const unavailable: ForumStoreInspection =
    { source: 'unavailable', posts: null, threads: null, channels: null, wakes: null };
  let raw: string;
  try {
    raw = readFileSync(join(root, FILE), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { source: 'missing', posts: 0, threads: 0, channels: 0, wakes: 0 }
      : unavailable;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return unavailable; }
  const state = parsed as ForumState | null;
  if (state?.v !== 1 || !Array.isArray(state.posts) || !Array.isArray(state.channels)) {
    return unavailable;
  }
  const rows = (value: unknown): number | null => (Array.isArray(value) ? value.length : null);
  return { source: 'available', posts: state.posts.length, threads: rows(state.threads),
    channels: state.channels.length, wakes: rows(state.wakes) };
}
