/**
 * The shared unfed-capacity read: assembles the `fleet.unfed.v1` report
 * from the dispatcher's published files under the runs root — the one read
 * path `phm fleet unfed` and the fleet MCP `fleet_unfed` tool both serve,
 * so the CLI and MCP can never disagree about what a lane's utilization or
 * unfed verdict means. Read-only: any host capacity lookup is the same
 * bounded local query used by the resource planner. A missing optional input
 * degrades to "reasons unknown", never to a wrong answer; an absent or
 * unreadable queue/status.json throws, and the caller decides how to
 * report the failure.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { readTail, runsRoot } from '../metrics/loop-collect.js';
import { readFleetResourcePlan } from '../usage/resource-live/fleet-plan.js';
import { diskGuardedJobIds } from './lane-starve.js';
import {
  currentUnfed, foldClaimOverrides, foldDecisionOutcomes, foldMarketOverrides,
  foldReroutes, foldRouteRejections, foldUnfedHistory, readyHints, type UnfedDiskGate, type UnfedReport,
} from './unfed-capacity.js';

export const UNFED_DEFAULT_WINDOW_HOURS = 24;
export const UNFED_MAX_WINDOW_HOURS = 24 * 7;

const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** router-queue.md is append-mostly Markdown history; give it a wider bound. */
const ROUTER_QUEUE_MAX_BYTES = 32 * 1024 * 1024;
/** The market log is mostly route decisions; the tail bounds the read. */
const HISTORY_TAIL_BYTES = 32 * 1024 * 1024;
/** The jobs ledger carries every lifecycle event; claims fold from its tail. */
const CLAIMS_TAIL_BYTES = 32 * 1024 * 1024;

async function readBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('unreadable or over read bound');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Optional market inputs: any read failure degrades to "reasons unknown", never to a wrong answer. */
async function readOptional(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    return await readBounded(path, maxBytes);
  } catch {
    return null;
  }
}

/** Optional directory listing: an unlistable dir degrades to null, never to a wrong answer. */
async function listOptional(dir: string): Promise<string[] | null> {
  try {
    return await readdir(dir);
  } catch {
    return null;
  }
}

/**
 * dispatchd's reuse-only threshold: `DISK_REUSE_ONLY_GB` env, default 100,
 * unparseable falls back to 100 — the same parse contrib/mac/dispatchd.py
 * applies to its own disk gate.
 */
function reuseOnlyBelowGb(): number {
  const raw = process.env.DISK_REUSE_ONLY_GB;
  if (raw === undefined || raw.trim() === '') return 100;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 100;
}

/**
 * Runs-volume free GB for the disk-guard verdict — the same measurement
 * dispatchd makes (`os.statvfs(runsRoot)`, `f_bavail * f_frsize / 1e9`),
 * including its `DISKGUARD_TEST` + `DISKGUARD_FREE_GB` test seam: when the
 * marker file exists under the runs root and the env var is set, the env
 * value stands in for the measurement (an unparseable value fails closed
 * to 0 GB, like dispatchd's except path). Null when the volume cannot be
 * read — the caller then keeps `.diskguard` marks as evidence rather than
 * guessing the gate state.
 */
async function runsFreeGb(root: string): Promise<number | null> {
  try {
    if (existsSync(join(root, 'DISKGUARD_TEST')) && process.env.DISKGUARD_FREE_GB) {
      const forced = Number(process.env.DISKGUARD_FREE_GB);
      return Number.isNaN(forced) ? 0 : forced;
    }
    const s = await statfs(root);
    const frsize = s.frsize > 0 ? s.frsize : s.bsize;
    return (s.bavail * frsize) / 1e9;
  } catch {
    return null;
  }
}

/** The disk-gate reading `currentUnfed` weighs `.diskguard` marks against; never throws. */
async function readDiskGate(root: string): Promise<UnfedDiskGate> {
  const freeGb = await runsFreeGb(root);
  if (freeGb === null) return { freeGb: null, reuseOnlyBelowGb: null, reuseOnly: null };
  const reuseOnlyBelowGb_ = reuseOnlyBelowGb();
  return { freeGb, reuseOnlyBelowGb: reuseOnlyBelowGb_, reuseOnly: freeGb < reuseOnlyBelowGb_ };
}

export interface UnfedReadOptions {
  /** Runs root holding queue/ and metrics/. Default: ASHLR_RUNS_DIR, then ~/.ashlr-runs (as the CLI resolves it). */
  runsDir?: string;
  /** Fold window in hours for the history/override/claims/outcome/rejection/reroute sections. Default 24. */
  windowHours?: number;
  /** Evaluation clock; defaults to Date.now. */
  now?: () => number;
  readCapacity?: typeof readFleetResourcePlan;
}

/**
 * One unfed report through the shared `fleet.unfed.v1` projection. Throws a
 * coded error when queue/status.json cannot serve the read — `unfed-status-missing`
 * when no dispatcher has published it, `unfed-status-unreadable` when it exists
 * but cannot be read, `unfed-status-invalid` when it is not a dispatchd status
 * document — and when a required input exceeds its read bound. Every other
 * input is optional: an unavailable ready.tsv leaves queue-derived counts
 * unknown, a missing market file leaves the matching fold `available: false`,
 * and a tail-truncated jobs ledger marks its claim/outcome counts a lower bound.
 */
export async function readUnfedReport(options: UnfedReadOptions = {}): Promise<UnfedReport> {
  const root = options.runsDir ?? runsRoot();
  const statusPath = join(root, 'queue', 'status.json');
  let status: string | null;
  try {
    status = await readBounded(statusPath);
  } catch {
    throw new Error('unfed-status-unreadable');
  }
  if (status === null) throw new Error('unfed-status-missing');
  // currentUnfed re-parses this document; parse it once here so a malformed
  // status.json is a status problem, not a raw SyntaxError surfacing from
  // inside the fold (a SyntaxError could also come from a market input).
  try {
    JSON.parse(status);
  } catch {
    throw new Error('unfed-status-invalid');
  }
  const ready = await readOptional(join(root, 'queue', 'ready.tsv'));
  const [slots, models, budget, adaptive, hold, routerQueue, runEntries] = await Promise.all([
    readOptional(join(root, 'queue', 'slots.json')),
    readOptional(join(root, 'models.json')),
    readOptional(join(root, 'queue', 'budget-overrides.json')),
    readOptional(join(root, 'queue', 'adaptive.json')),
    readOptional(join(root, 'HOLD')),
    readOptional(join(root, 'queue', 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES),
    // The .diskguard marks are optional evidence like the market inputs: an
    // unlistable queue/run degrades diskGuardedRows and the disk_guarded
    // blocked codes to null/absent, never to a guessed zero.
    listOptional(join(root, 'queue', 'run')),
  ]);
  const nowMs = (options.now ?? Date.now)();
  const [marketRead, jobsRead, capacity, diskGate] = await Promise.all([
    readTail(join(root, 'metrics', 'work-market.jsonl'), HISTORY_TAIL_BYTES),
    readTail(join(root, 'metrics', 'jobs.jsonl'), CLAIMS_TAIL_BYTES),
    (options.readCapacity ?? readFleetResourcePlan)(root, nowMs).catch(() => null),
    // The disk-gate reading is optional evidence like the market inputs: an
    // unmeasurable volume reports reuseOnly null and keeps `.diskguard` marks
    // as evidence rather than guessing the gate state.
    readDiskGate(root),
  ]);
  const history = marketRead?.text ?? null;
  const jobsText = jobsRead?.text ?? null;
  const window = options.windowHours ?? UNFED_DEFAULT_WINDOW_HOURS;
  const jobsTruncated = jobsRead?.truncated ?? false;
  let current: ReturnType<typeof currentUnfed>;
  try {
    current = currentUnfed(status, ready, { slots, models, budget, adaptive, hold, routerQueue, nowMs },
      runEntries === null ? null : diskGuardedJobIds(runEntries), diskGate);
  } catch (error) {
    // Only status.json shape errors carry currentUnfed's 'invalid status'/
    // 'invalid lane' markers; a malformed market input (slots.json,
    // models.json, ...) keeps its own error rather than being misreported
    // as a status problem.
    const message = error instanceof Error ? error.message : '';
    if (message === 'invalid status' || message === 'invalid lane') throw new Error('unfed-status-invalid');
    throw error;
  }
  const advisory = capacity && ready !== null && current.statusFresh ? readyHints(ready, routerQueue) : null;
  return {
    ...current,
    resourcePlan: capacity?.lanes.map(({ lane, running, target_concurrency, additional_slots }) => {
      const readyHere = advisory?.byLane.get(lane) ?? 0;
      return { lane, running, target: target_concurrency,
        unfedSlots: advisory === null || additional_slots === null ? null
          : Math.min(Math.max(0, additional_slots - readyHere), advisory.waiting - readyHere) };
    }) ?? null,
    marketTruncated: marketRead?.truncated ?? false,
    history: foldUnfedHistory(history, nowMs, window),
    overrides: foldMarketOverrides(history, nowMs, window),
    claims: foldClaimOverrides(jobsText, nowMs, window, jobsTruncated),
    decisionOutcomes: foldDecisionOutcomes(history, jobsText, nowMs, window, jobsTruncated),
    rejections: foldRouteRejections(history, nowMs, window),
    reroutes: foldReroutes(history, nowMs, window),
  };
}
