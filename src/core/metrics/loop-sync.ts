/**
 * loop-sync.ts — the scheduled leg of the self-awareness loop report
 * (the loop lane's missing producer). `phm metrics loop` stayed a manual
 * verb: nothing refreshed metrics/loop-<day>.json,
 * metrics/selection-hints.json, metrics/bets-share.json or the morning
 * report's loop fields, so the artifacts went stale past the 72h bound
 * loop-hints-backlog.ts and bottleneck-ideas.ts enforce and both feeds
 * starved for fresh evidence.
 *
 * syncLoopReport is the cloud scheduler's hourly tick for that report. The
 * gate is one bounded read of selection-hints.json: a hints stamp inside
 * LOOP_SYNC_MIN_AGE_MS skips collectLoop entirely (one small file read per
 * tick), and a missing, corrupt or stale stamp runs the full collect —
 * about once a day, comfortably inside the consumers' 72h bound. It never
 * throws: a failed pass returns a reason the scheduler logs once per
 * distinct error and retries on the next tick.
 */
import { join } from 'node:path';
import { HINTS_SCHEMA } from './loop.js';
import {
  collectLoop,
  defaultLoopReaders,
  readTail,
  writeLoop,
  type LoopReaders,
} from './loop-collect.js';

/** selection-hints.json refresh floor: ~daily, far inside the 72h consumer bound. */
export const LOOP_SYNC_MIN_AGE_MS = 20 * 60 * 60 * 1000;
const LOOP_HINTS_MAX_BYTES = 256 * 1024;
const LOOP_HINTS_FILE = 'selection-hints.json';

export interface SyncLoopReportDeps {
  runsDir?: string;
  env?: NodeJS.ProcessEnv;
  readers?: LoopReaders;
  collectLoop?: typeof collectLoop;
  writeLoop?: typeof writeLoop;
  now?: () => number;
}

export interface SyncLoopReport {
  /** The freshness gate completed; false only when the hints read path itself failed. */
  intact: boolean;
  /** True when the hints stamp was inside the refresh interval — collectLoop never ran. */
  fresh: boolean;
  /** True when writeLoop persisted this pass's artifacts. */
  wrote: boolean;
  /** The hints stamp the gate saw (ISO), null when the file was absent or unparseable. */
  hintsAt: string | null;
  /** Why no write happened: gate read failed, collect threw, or write threw. */
  reason?: 'hints-unreadable' | 'collect-failed' | 'write-failed';
  /** The written report's stamp when wrote is true. */
  at?: string;
}

/** Parse the hints file's `at` stamp; null when absent, oversized, corrupt or foreign. */
async function hintsStamp(hintsPath: string): Promise<string | null> {
  const tail = await readTail(hintsPath, LOOP_HINTS_MAX_BYTES);
  if (tail === null || tail.truncated) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(tail.text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec['schema'] !== HINTS_SCHEMA || rec['advisory'] !== true) return null;
  const at = rec['at'];
  return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null;
}

export async function syncLoopReport(deps: SyncLoopReportDeps = {}): Promise<SyncLoopReport> {
  const env = deps.env ?? process.env;
  const readers = deps.readers ?? defaultLoopReaders(env);
  const runsDir = deps.runsDir ?? readers.runsDir;
  const collect = deps.collectLoop ?? collectLoop;
  const write = deps.writeLoop ?? writeLoop;
  const now = deps.now ?? (() => readers.now());
  let hintsAt: string | null;
  try {
    hintsAt = await hintsStamp(join(runsDir, 'metrics', LOOP_HINTS_FILE));
  } catch {
    return { intact: false, fresh: false, wrote: false, hintsAt: null, reason: 'hints-unreadable' };
  }
  if (hintsAt !== null && now() - Date.parse(hintsAt) < LOOP_SYNC_MIN_AGE_MS) {
    return { intact: true, fresh: true, wrote: false, hintsAt };
  }
  let collection: Awaited<ReturnType<typeof collectLoop>>;
  try {
    collection = await collect(readers);
  } catch {
    return { intact: true, fresh: false, wrote: false, hintsAt, reason: 'collect-failed' };
  }
  try {
    await write(runsDir, collection, new Date(now()));
  } catch {
    return { intact: true, fresh: false, wrote: false, hintsAt, reason: 'write-failed' };
  }
  return { intact: true, fresh: false, wrote: true, hintsAt, at: collection.report.at };
}
