/**
 * wall-time-outcomes.ts — fold the recorded run wall time on router
 * outcomes into per-duration-band tallies.
 *
 * contrib/mac/dispatchd.py's finish receipts stamp `wall_s` — the
 * wall-clock seconds the job's run took, measured off the launch and
 * log mtimes — and the outcome fold keeps the newest recognized value
 * as `o.wall_s` (src/core/router/outcomes.ts), the same newest-explicit
 * rule `cost_usd` and the other finish fields keep. `wall_s` stays
 * null when no retained row recorded one — jobs that never reached a
 * finish, pre-field rows and non-dispatchd dialects — a recorded floor,
 * never a zero.
 *
 * Until now nothing aggregated run duration against realized outcomes.
 * `phm router outcomes` prints `wall_s=` per job and every sibling
 * tally reports `wall_s_mean` inside its own cell, but the dose
 * question went unreported: do jobs whose recorded run lasted a
 * minute merge, pass CI first time and finish cheap at the same rate
 * jobs whose recorded run ran ten times longer, do the sub-minute and
 * over-cap bands hide different yields, and where does the fleet's
 * own wall evidence sit against the dispatcher's reap limits —
 * contrib/mac/dispatchd.py's JOB_MAX_RUNTIME_MIN_S 300-second floor
 * and JOB_MAX_RUNTIME_S two-hour default cap (per-lane
 * max_runtime_s overrides aside)? The weight fold reads wall only as
 * per-group means, the lane-yield verdicts consume it inside their
 * own projections, and the tier scope budgets price files and lines,
 * never minutes — so the time dose-response had no verdict.
 *
 * foldWallTimeOutcomes is that rollup: one tally per recorded
 * duration band over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The band is the recorded label only. An outcome joins a cell
 *    when its standing `wall_s` is non-null — the producer's own
 *    measured seconds, banded by the fold's fixed ladder
 *    (`secs_0_59` through `secs_7200_plus`). Outcomes with no
 *    recorded wall — never finished, pre-field rows, vitals-less
 *    dialects — join no cell: the untallied remainder is the
 *    no-recorded-wall cohort, never guessed onto a band.
 *  - The duration describes the job's standing wall figure — the
 *    newest recognized value across the retained rows, like the
 *    other finish fields: a recut or retry that finished again
 *    replaces it wholesale, and a later row without the field keeps
 *    the standing record.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero. Every
 *    cell member carries a recorded `wall_s` by construction, so
 *    `wall_known` equals `jobs` inside a cell; `wall_s_mean` stays —
 *    the exact in-band mean shows where the band's mass sits between
 *    its edges.
 *  - Deterministic order: cells present ascending on the duration
 *    ladder — the dose-response read the block exists for — so a
 *    refresh re-derives the same list. The vocabulary is closed at
 *    six cells; the cap only bounds a pathological ledger or future
 *    band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most wall-time cells one fold returns. The band vocabulary is
 * closed — six measured duration bands — so the cap only guards a
 * pathological ledger or a future vocabulary growth, never the
 * honest cells.
 */
export const WALL_TIME_OUTCOMES_MAX_CELLS = 16;

/**
 * The recorded duration band an outcome joins. Bands key on the
 * standing `wall_s` total — the job's recorded wall-clock seconds —
 * on the fold's fixed ladder. The edges sit on the dispatcher's own
 * reap constants: `secs_60_299` collects the finishes below
 * JOB_MAX_RUNTIME_MIN_S's 300-second floor, `secs_300_899` the short
 * runs above it, `secs_900_3599` the typical hour-less tasks,
 * `secs_3600_7199` the runs approaching the default cap and
 * `secs_7200_plus` the finishes at or past JOB_MAX_RUNTIME_S's
 * two-hour default — timed-out or uncapped-lane work. `secs_0_59`
 * collects the sub-minute finishes — instant exits, empty diffs and
 * failed-fast runs. An outcome whose `wall_s` stayed null joins no
 * cell.
 */
export type WallTimeBand =
  | 'secs_0_59'
  | 'secs_60_299'
  | 'secs_300_899'
  | 'secs_900_3599'
  | 'secs_3600_7199'
  | 'secs_7200_plus';

/** The measured-band ladder in presentation order — ascending duration. */
const BAND_ORDER: readonly WallTimeBand[] = [
  'secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_900_3599', 'secs_3600_7199', 'secs_7200_plus',
];

const bandRank = (band: WallTimeBand): number => BAND_ORDER.indexOf(band);

const bandOf = (secs: number): WallTimeBand => {
  if (secs < 60) return 'secs_0_59';
  if (secs < 300) return 'secs_60_299';
  if (secs < 900) return 'secs_300_899';
  if (secs < 3600) return 'secs_900_3599';
  if (secs < 7200) return 'secs_3600_7199';
  return 'secs_7200_plus';
};

export interface WallTimeOutcomeTally {
  /** The recorded duration band the standing wall_s landed in. */
  band: WallTimeBand;
  /** Outcomes in the set whose standing wall_s recorded this band. */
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
  /** Of those, outcomes with a recorded wall_s — equals jobs inside a band cell by construction. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known — the exact in-band mean; null when none recorded (unreachable inside a cell, kept for shape parity). */
  wall_s_mean: number | null;
  /** Of those, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
}

interface WallTimeCell {
  band: WallTimeBand;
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
}

const newCell = (band: WallTimeBand): WallTimeCell => ({
  band, jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0,
});

/**
 * Pure: tally the recorded wall-time bands across an outcome set. An
 * outcome joins the cell its standing `wall_s` bands into, once —
 * the figure is a single newest-explicit scalar. Cells present
 * ascending on the duration ladder; the result is capped at
 * WALL_TIME_OUTCOMES_MAX_CELLS. Every rate and mean carries its own
 * recorded denominator and stays null when that denominator is zero —
 * unknown never becomes zero.
 */
export function foldWallTimeOutcomes(outcomes: readonly RouterOutcome[]): WallTimeOutcomeTally[] {
  const cells = new Map<WallTimeBand, WallTimeCell>();
  for (const o of outcomes) {
    if (o.wall_s === null) continue;
    const band = bandOf(o.wall_s);
    const cell = cells.get(band) ?? newCell(band);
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
    cell.wallKnown += 1;
    cell.wallSum += o.wall_s;
    if (o.empty !== null) { cell.emptyKnown += 1; if (o.empty) cell.empty += 1; }
    cells.set(band, cell);
  }
  return [...cells.values()]
    .sort((a, b) => bandRank(a.band) - bandRank(b.band))
    .slice(0, WALL_TIME_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      band: c.band,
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
    }));
}
