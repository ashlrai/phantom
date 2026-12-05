import type { RouterOutcome } from './outcomes.js';

// Per-source-area tallies over the retained router outcome window.
// contrib/mac/dispatchd.py's batch_claim metric() stamps the shared
// batch's `area` — batcher.area_of's output naming the source directory
// the session's prompts pointed at most (`src/<a>/<b>`, `<top>/<a>`,
// `test/<a>`) or the `family:<PFX>` job-id fallback — on every member's
// claim receipt, and src/core/router/outcomes.ts folds that label onto
// each router.outcome.v1 record as `area` under the newest-claim-stands
// rule. This fold is the per-area verdict the label exists to answer —
// which code areas' batched jobs produce held merges, clean CI and
// reasonable cost, and which keep finishing empty or coming back
// reverted — aggregated with the same per-cell tally shape the report's
// repo/tier/model/class blocks use, plus the member's recorded
// task_outcome word the merge tallies cannot see. It is the axis no
// other tally covers: two repos' jobs can share `src/core/improve`,
// and a repo's jobs spread across every area its prompts name.
// src/core/improve/batch-area-backlog.ts consumes the same fold for
// its adverse-signal items; `phm router outcomes` surfaces it as the
// report's `areas` block.

/** Area cells one fold returns; the cap bounds a pathological ledger, never the honest vocabulary. */
export const BATCH_AREA_MAX_CELLS = 64;
/** Ledger-recorded task_outcome words are the producer's closed vocabulary; anything else is unrecognized. */
const TASK_OUTCOME_WORDS = new Set(['done', 'skipped', 'failed', 'deferred', 'unreported']);

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

export interface BatchAreaOutcomeTally {
  /** The recorded batch area label — batcher.area_of's output verbatim (`src/<a>/<b>`, `<top>/<a>`, `test/<a>`, `family:<PFX>`). */
  area: string;
  /** Outcomes in the retained window carrying this recorded area (batched member jobs only — unbatched work records none). */
  jobs: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
  /** Of those, outcomes whose member `task_outcome` row recorded a recognized end-of-session word. */
  task_known: number;
  /** task_outcome === 'done'. */
  task_done: number;
  /** task_outcome === 'skipped'. */
  task_skipped: number;
  /** task_outcome === 'failed'. */
  task_failed: number;
  /** task_outcome === 'deferred'. */
  task_deferred: number;
  /** task_outcome === 'unreported'. */
  task_unreported: number;
}

interface AreaCell {
  area: string;
  jobs: number;
  resolved: number;
  held: number;
  reverted: number;
  ciKnown: number;
  ciPass: number;
  costKnown: number;
  costSum: number;
  wallKnown: number;
  wallSum: number;
  emptyKnown: number;
  empty: number;
  taskKnown: number;
  taskDone: number;
  taskSkipped: number;
  taskFailed: number;
  taskDeferred: number;
  taskUnreported: number;
}

/**
 * Pure: tally the recorded batch area label across an outcome set —
 * the retained jobs-ledger window `readRouterOutcomes` folds. Cells
 * sort by jobs descending then area ascending and cap at
 * BATCH_AREA_MAX_CELLS with the largest kept. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldBatchAreaOutcomes(outcomes: readonly RouterOutcome[]): BatchAreaOutcomeTally[] {
  const cells = new Map<string, AreaCell>();
  for (const o of outcomes) {
    if (o.area === null) continue;
    const cell = cells.get(o.area) ?? {
      area: o.area, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
      taskKnown: 0, taskDone: 0, taskSkipped: 0, taskFailed: 0, taskDeferred: 0, taskUnreported: 0,
    };
    cell.jobs += 1;
    if (o.merged !== null) {
      cell.resolved += 1;
      if (o.merged) {
        if (o.reverted === true) cell.reverted += 1;
        else cell.held += 1;
      }
    }
    if (o.ci_first_pass !== null) { cell.ciKnown += 1; if (o.ci_first_pass) cell.ciPass += 1; }
    if (o.cost_usd !== null) { cell.costKnown += 1; cell.costSum += o.cost_usd; }
    if (o.wall_s !== null) { cell.wallKnown += 1; cell.wallSum += o.wall_s; }
    if (o.empty !== null) { cell.emptyKnown += 1; if (o.empty) cell.empty += 1; }
    if (o.task_outcome !== null && TASK_OUTCOME_WORDS.has(o.task_outcome)) {
      cell.taskKnown += 1;
      if (o.task_outcome === 'done') cell.taskDone += 1;
      else if (o.task_outcome === 'skipped') cell.taskSkipped += 1;
      else if (o.task_outcome === 'failed') cell.taskFailed += 1;
      else if (o.task_outcome === 'deferred') cell.taskDeferred += 1;
      else cell.taskUnreported += 1;
    }
    cells.set(o.area, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.area.localeCompare(b.area))
    .slice(0, BATCH_AREA_MAX_CELLS)
    .map((c) => ({
      area: c.area,
      jobs: c.jobs,
      resolved: c.resolved,
      held: c.held,
      reverted: c.reverted,
      merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
      ci_first_pass_known: c.ciKnown,
      ci_first_pass_rate: c.ciKnown === 0 ? null : round6(c.ciPass / c.ciKnown),
      cost_known: c.costKnown,
      cost_usd_mean: c.costKnown === 0 ? null : round6(c.costSum / c.costKnown),
      wall_known: c.wallKnown,
      wall_s_mean: c.wallKnown === 0 ? null : round6(c.wallSum / c.wallKnown),
      empty_known: c.emptyKnown,
      empty: c.empty,
      empty_rate: c.emptyKnown === 0 ? null : round6(c.empty / c.emptyKnown),
      task_known: c.taskKnown,
      task_done: c.taskDone,
      task_skipped: c.taskSkipped,
      task_failed: c.taskFailed,
      task_deferred: c.taskDeferred,
      task_unreported: c.taskUnreported,
    }));
}
