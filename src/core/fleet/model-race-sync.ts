/**
 * src/core/fleet/model-race-sync.ts — sampled model-race scheduler (M166).
 *
 * `foundry.modelRacing.enabled` is documented as "opt-in only for a sampled
 * subset" — but until this module nothing ever CALLED raceTask, so the flag
 * produced an empty ~/.ashlr/racing/ journal forever. This sync is that
 * sampler: on a bounded cadence it picks ONE queued work item and runs the
 * configured local + frontier engines on it through raceTask, which files
 * both attempts as normal inbox proposals, judges them, and appends the
 * distillation record.
 *
 * Bounds (all honest — unknown journal state skips rather than guesses):
 *   - at most MODEL_RACE_MAX_PER_DAY races per UTC day,
 *   - at least MODEL_RACE_MIN_INTERVAL_MS between races,
 *   - a taskId raced inside RACING_DEFAULT_DEDUP_WINDOW_MS is never re-raced,
 *   - candidates must be real queued autonomy items whose repo exists and is
 *     a git checkout (.git entry present),
 *   - both engines must pass engineInstalled and a frontier judge client
 *     must resolve before any spend happens,
 *   - an incomplete journal read (!complete) skips: cap/dedup cannot be
 *     proven, so racing could double-spend.
 *
 * Selection is deterministic within a day (sha256 of day+taskId argmin), so
 * a retried sync picks the same item rather than thrashing candidates.
 * Never throws: every stage degrades to a skipped result with a reason.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AshlrConfig, EngineId, WorkItem } from '../types.js';
import {
  raceTask,
  readRacingJournalSummary,
  RACING_DEFAULT_DEDUP_WINDOW_MS,
  type RaceResult,
} from './model-racing.js';
import { resolveFrontierJudgeClient, type FrontierJudgeClient } from './manager.js';
import { engineInstalled } from '../run/engines.js';
import { loadQueuedAutonomyItemsDetailed } from '../portfolio/queued-autonomy.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export const MODEL_RACE_MAX_PER_DAY = 6;
export const MODEL_RACE_MIN_INTERVAL_MS = 30 * 60_000;

export interface ModelRaceSyncResult {
  /** True only when a race actually ran (a record was persisted). */
  raced: boolean;
  /**
   * Machine-readable outcome: 'disabled' | 'aborted' | 'journal-incomplete' |
   * 'daily-cap' | 'min-interval' | 'no-candidates' | 'engine-unavailable:<id>' |
   * 'no-judge' | 'raced' | 'race-error'.
   */
  reason: string;
  taskId?: string;
  winner?: RaceResult['winner'];
  localScore?: number;
  frontierScore?: number;
  scoreDelta?: number;
}

/**
 * Whether a non-raced `reason` is a designed absence — a pre-spend gate
 * that decided not to race, never a failure. The daemon's off-tick settle
 * maps these to 'skipped'; 'raced' settles ok and every other reason
 * ('journal-incomplete', 'race-error', anything a future revision adds)
 * degrades the run, so a wedged journal or a throwing race runner cannot
 * record 'ok' forever. 'engine-unavailable:<id>' carries the engine id, so
 * the family matches by prefix.
 */
export function isModelRaceDesignedAbsence(reason: string): boolean {
  return reason === 'disabled'
    || reason === 'aborted'
    || reason === 'daily-cap'
    || reason === 'min-interval'
    || reason === 'no-candidates'
    || reason === 'no-judge'
    || reason.startsWith('engine-unavailable:');
}

export interface ModelRaceSyncOptions {
  /** Caller-owned cancellation (off-tick deadline / daemon shutdown). */
  signal?: AbortSignal;
  nowMs?: number;
  /** Override the journal dir (tests); default ~/.ashlr/racing. */
  racingDir?: string;
  /** Candidate corpus loader; default = queued autonomy items. */
  loadItems?: () => WorkItem[];
  /** Race runner override (tests); default = raceTask. */
  race?: typeof raceTask;
  /** Judge resolver override (tests); default = resolveFrontierJudgeClient. */
  resolveJudge?: (cfg: AshlrConfig) => FrontierJudgeClient | null;
  /** Engine availability probe override (tests); default = engineInstalled. */
  engineReady?: (engine: string, cfg: AshlrConfig) => boolean;
  maxPerDay?: number;
  minIntervalMs?: number;
  dedupWindowMs?: number;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function defaultLoadItems(): WorkItem[] {
  try {
    return loadQueuedAutonomyItemsDetailed().items;
  } catch {
    return [];
  }
}

function defaultEngineReady(engine: string, cfg: AshlrConfig): boolean {
  try {
    return engineInstalled(engine as EngineId, cfg);
  } catch {
    return false;
  }
}

function defaultResolveJudge(cfg: AshlrConfig): FrontierJudgeClient | null {
  try {
    return resolveFrontierJudgeClient(cfg);
  } catch {
    return null;
  }
}

/** A candidate is raceable only when its repo is a real git checkout. */
function raceableRepo(item: WorkItem): boolean {
  const repo = item.repo;
  if (typeof repo !== 'string' || repo.length === 0) return false;
  try {
    return existsSync(repo) && existsSync(join(repo, '.git'));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run at most one sampled model race. Returns a skipped result with a
 * reason for every gate that did not pass; 'raced' only when raceTask
 * completed (it persists its own record, win or lose).
 */
export async function syncModelRaceSample(
  cfg: AshlrConfig,
  opts: ModelRaceSyncOptions = {},
): Promise<ModelRaceSyncResult> {
  const skip = (reason: string): ModelRaceSyncResult => ({ raced: false, reason });
  try {
    const racing = cfg.foundry?.modelRacing;
    if (racing?.enabled !== true) return skip('disabled');
    if (opts.signal?.aborted) return skip('aborted');

    const nowMs = opts.nowMs ?? Date.now();
    const racingDir = opts.racingDir ?? join(homedir(), '.ashlr', 'racing');
    const maxPerDay = opts.maxPerDay ?? MODEL_RACE_MAX_PER_DAY;
    const minIntervalMs = opts.minIntervalMs ?? MODEL_RACE_MIN_INTERVAL_MS;

    // ----- Journal gates: cap, interval, completeness, dedup -----
    const summary = readRacingJournalSummary(racingDir, {
      nowMs,
      dedupWindowMs: opts.dedupWindowMs ?? RACING_DEFAULT_DEDUP_WINDOW_MS,
    });
    if (!summary.complete) return skip('journal-incomplete');
    if (summary.today >= maxPerDay) return skip('daily-cap');
    if (summary.newestMs !== null && nowMs - summary.newestMs < minIntervalMs) {
      return skip('min-interval');
    }

    // ----- Candidate selection: deterministic per UTC day -----
    const loadItems = opts.loadItems ?? defaultLoadItems;
    const candidates = loadItems().filter(
      (item) => typeof item.id === 'string' && item.id.length > 0 &&
        !summary.racedTaskIds.has(item.id) && raceableRepo(item),
    );
    if (candidates.length === 0) return skip('no-candidates');
    const dayKey = new Date(nowMs).toISOString().slice(0, 10);
    let item: WorkItem | null = null;
    let bestHash = '';
    for (const candidate of candidates) {
      const hash = createHash('sha256').update(`${dayKey}${candidate.id}`).digest('hex');
      if (item === null || hash < bestHash) {
        item = candidate;
        bestHash = hash;
      }
    }
    if (item === null) return skip('no-candidates');

    // ----- Pre-spend gates: both engines installed, judge resolvable -----
    const localEngine = racing.localEngine ?? 'local-coder';
    const frontierEngine = racing.frontierEngine ?? 'claude';
    const engineReady = opts.engineReady ?? defaultEngineReady;
    for (const engine of [localEngine, frontierEngine]) {
      if (!engineReady(engine, cfg)) return skip(`engine-unavailable:${engine}`);
    }
    const resolveJudge = opts.resolveJudge ?? defaultResolveJudge;
    const judge = resolveJudge(cfg);
    if (judge === null) return skip('no-judge');
    if (opts.signal?.aborted) return skip('aborted');

    // ----- Race -----
    const race = opts.race ?? raceTask;
    const result = await race(item, cfg, {
      sourceRepo: item.repo,
      judgeClient: { complete: judge.complete, model: judge.model },
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    return {
      raced: true,
      reason: 'raced',
      taskId: item.id,
      winner: result.winner,
      localScore: result.localScore,
      frontierScore: result.frontierScore,
      scoreDelta: result.scoreDelta,
    };
  } catch {
    return skip('race-error');
  }
}
