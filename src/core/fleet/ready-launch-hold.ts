/**
 * ready-launch-hold.ts — dispatchd's launch_hold gate
 * (launch_precheck.launch_hold / launch_retry_key over
 * queue/launch-retries.json in contrib/mac/dispatchd.py's launch fill).
 *
 * A launch that fails is not dropped: launch_failed classifies the
 * launcher output, records the attempt in queue/launch-retries.json and
 * requeues the ready line while the bounded budget lasts — at most
 * LAUNCH_MAX_ATTEMPTS tries with doubling backoff (LAUNCH_BACKOFF_S=120,
 * so 2 then 4 minutes), then a permanent `gave_up` receipt. Only a change
 * to the queue input resets the count: the state's `key` is
 * launch_retry_key(job, prompt) — park_key's sha256 of the job id, a NUL
 * and the prompt cell's text (rd(f[4]) semantics) — so a lane move or
 * reroute keeps the same attempt history while an edited prompt starts
 * it over.
 *
 * In the launch fill's per-row order the hold check runs right after the
 * finished-worktree mark and before the parked/repair-freshness checks —
 * only rows the market chose, pacing admitted and the worktree check
 * cleared ever reach it. `wait` requeues the line (`rest.append`) until
 * retry_at; `gave_up` drops it from ready.tsv entirely — dead supply on
 * every lane until the line or prompt changes. The replay records those
 * verdicts as `launch_retry_wait` and `launch_gave_up`.
 *
 * queue/launch-retries.json is a runs-root read like the other gate
 * inputs, so the gate evaluates on any host with a runs directory.
 * jload's semantics are fail-open — a missing, unreadable, malformed or
 * non-object state file reads as an empty hold table and dispatchd
 * launches anyway — so every absent input degrades to no verdicts,
 * never a guessed hold. `readReadyLaunchHolds` returns the verdict map
 * (job id -> reason code, first valid ready row deciding like dispatchd's
 * `seen` dedup), undefined without ready text.
 */
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';

/** The market reason code the replay records for a launch-retry backoff. */
export const LAUNCH_RETRY_WAIT = 'launch_retry_wait';
/** The market reason code the replay records for a spent launch budget. */
export const LAUNCH_GAVE_UP = 'launch_gave_up';

/** queue/launch-retries.json is one small entry per failed launch. */
const LAUNCH_RETRIES_MAX_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Port of launch_precheck.park_key as dispatchd's launch_retry_key calls
 * it: sha256 of the job id, a NUL separator and the prompt cell's text.
 * The first argument is the job id alone — not the full ready line — so
 * a lane move or reroute keeps the same attempt history.
 */
export function launchRetryKey(job: string, prompt: string): string {
  return sha256Hex(`${job}\0${prompt}`);
}

/** Python truthiness over JSON values — `gave_up` is written as a bool but
 * the state file is plain JSON an operator could hand-edit. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/**
 * Port of launch_precheck.launch_hold, minus the state.pop mutation the
 * replay never performs: an entry whose key no longer matches the current
 * queue input yields no verdict (dispatchd drops the stale entry and lets
 * the launch proceed — the same fail-open answer), a `gave_up` entry is
 * permanent dead supply, and a live `retry_at` still in the future is a
 * backoff wait. `nowSeconds` is dispatchd's epoch-seconds clock.
 */
export function launchHoldVerdict(
  state: Readonly<Record<string, unknown>>,
  job: string,
  key: string,
  nowSeconds: number,
): string | null {
  const entry = state[job];
  if (!isRecord(entry) || entry['key'] !== key) return null;
  if (pyTruthy(entry['gave_up'])) return LAUNCH_GAVE_UP;
  const retryAt = entry['retry_at'];
  return typeof retryAt === 'number' && nowSeconds < retryAt ? LAUNCH_RETRY_WAIT : null;
}

/** jload semantics: any text that is not a JSON object reads as the empty
 * hold table — missing, unreadable, malformed and non-object states all
 * degrade the same way, exactly like dispatchd's `or {}` + isinstance. */
function launchRetryState(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface LaunchHoldIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
  /** dispatchd's rd(f[4]) for one prompt cell: full text with universal
   * newlines translated, strict UTF-8, '' on any failure (missing file,
   * unreadable, non-UTF-8 — Python's text read raises and rd returns its
   * default). */
  readPrompt?: (path: string) => Promise<string>;
}

export interface LaunchHoldReadOptions {
  /** Evaluation instant in epoch ms; dispatchd's retry_at compares in seconds. */
  now?: number;
  io?: LaunchHoldIo;
}

async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** rd() semantics: text mode, strict decode, UTF-8 BOM retained (matching
 * Python's open(..., encoding='utf-8')), \r\n and \r collapse to \n,
 * whole file, '' on any failure — the same probe duplicate-request applies. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

/**
 * launch_hold verdicts for the ready rows the market replay can see:
 * job id -> `launch_retry_wait` | `launch_gave_up`, with only held jobs
 * present. Each distinct prompt cell is read once through the caller's
 * `io.readPrompt` seam; a cell that does not resolve hashes the empty
 * string, which matches no recorded key and therefore yields no verdict —
 * fail open per row, never a guessed hold. Returns `undefined` only
 * without ready text; every state-file problem reads as dispatchd's own
 * empty table.
 */
export async function readReadyLaunchHolds(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  options: LaunchHoldReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const readPrompt = options.io?.readPrompt ?? probeReadPrompt;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedup keeps each job's first valid row — the prompt
  // cell the retry key hashes comes from that same row.
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  const out = new Map<string, string>();
  if (firstRow.size === 0) return out;
  const state = launchRetryState(
    await readText(join(root, 'queue', 'launch-retries.json'), LAUNCH_RETRIES_MAX_BYTES));
  // Only jobs the state file actually tracks can hold a verdict — every
  // other row's launch_hold answer is None without hashing its prompt, so
  // the prompt probes stay bounded by the retry ledger, not ready.tsv.
  const candidates = [...firstRow.entries()].filter(([job]) => isRecord(state[job]));
  if (candidates.length === 0) return out;
  const promptPaths = [...new Set(candidates.map(([, row]) => row.prompt))];
  const bodies = new Map<string, string>();
  await Promise.all(promptPaths.map(async path => {
    bodies.set(path, await readPrompt(path));
  }));
  const nowSeconds = (options.now ?? Date.now()) / 1000;
  for (const [job, row] of candidates) {
    const verdict = launchHoldVerdict(
      state, job, launchRetryKey(job, bodies.get(row.prompt) ?? ''), nowSeconds);
    if (verdict !== null) out.set(job, verdict);
  }
  return out;
}
