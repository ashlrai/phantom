/**
 * work-class-outcomes.ts — fold the recorded work_class label on router
 * outcomes into per-class verdict tallies.
 *
 * The work market's `route_decision` rows carry the job's recorded task
 * classification, and dispatchd's jobs.jsonl rows can stamp an explicit
 * `work_class` — the outcome fold resolves the pair into `o.work_class`
 * (src/core/router/outcomes.ts): an explicit jobs-row class wins, else
 * the class the job's newest market decision agreed on, else null. The
 * class is the market's task-type axis: work_market.py's routing decides
 * which executor class a job needs, the weight fold groups its
 * (work_class, lane) proposals on it, and lane-auto-score keys its
 * learned model scores on (lane, tier, work_class, model) — so the class
 * a job carried is the fleet's own statement of what KIND of work its
 * merge, CI, cost and wall evidence belongs to.
 *
 * `phm router outcomes` prints the class per job and its `arms`/`models`/
 * `tiers`/`repos` blocks roll up the recorded experiment labels, launch
 * models, queue tiers and target repos — but until now nothing
 * aggregated the class itself. Every existing consumer uses work_class
 * only fused with another key: the weight fold's (work_class, lane)
 * groups need both halves before a proposal forms, lane-auto-score's
 * index fragments samples across (lane, tier, class, model) cells, and
 * the market's own route_decision rows record the class per decision,
 * not per resolved outcome. None of them answers the calibration
 * question the class exists for: which kinds of dispatched work
 * actually produce held merges, first-pass CI and diffs at what cost
 * and wall — and which classes' work keeps finishing empty or coming
 * back reverted while the market keeps feeding them jobs?
 *
 * foldWorkClassOutcomes is that rollup: one tally per recorded
 * work_class over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only. An outcome joins a cell when
 *    `work_class` is non-null; outcomes whose class stayed unrecorded —
 *    no jobs-row field and no usable market decision — contribute to no
 *    cell, the untallied remainder is the unclassified cohort, never
 *    guessed onto a class. The fold already bounds the label to the
 *    route-identifier shape and treats the case-insensitive `unknown`
 *    placeholder as missing, so cells hold only real recorded classes.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null); `merge_rate`
 *    is held merges over resolved and stays null when no verdict was
 *    recorded — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero, matching the
 *    RouterWeightEvidence convention. `empty` counts finishes recorded
 *    as producing no diff (`empty === true` on the finish row's
 *    recorded verdict) — the class-relevant waste signal merge_rate
 *    cannot see, since a job that finishes empty never reaches a merge
 *    verdict at all and still consumed the class's dispatch share.
 *  - Coverage caveat the report already states: `work_class` joins from
 *    the market ledger's newest route_decision row, so when
 *    `market_truncated` marks a cut decision tail the class cells cover
 *    only the newest bytes — a floor, never a guess.
 *  - Deterministic order: cells sort by jobs descending, then
 *    work_class, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most class cells one fold returns. The market's work_class vocabulary
 * is a small closed set of route identifiers; the cap only bounds a
 * pathological ledger, never the honest vocabulary.
 */
export const WORK_CLASS_OUTCOMES_MAX_CELLS = 64;

export interface WorkClassOutcomeTally {
  /** The recorded work_class label — the market's task-type classification or an explicit jobs-row class, verbatim. */
  work_class: string;
  /** Outcomes in the set carrying this recorded class. */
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
}

interface ClassCell {
  work_class: string;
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

/**
 * Pure: tally the recorded work_class label across an outcome set. Cells
 * sort by jobs descending then work_class ascending; the result is
 * capped at WORK_CLASS_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldWorkClassOutcomes(outcomes: readonly RouterOutcome[]): WorkClassOutcomeTally[] {
  const cells = new Map<string, ClassCell>();
  for (const o of outcomes) {
    if (o.work_class === null) continue;
    const cell = cells.get(o.work_class) ?? {
      work_class: o.work_class, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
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
    cells.set(o.work_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.work_class.localeCompare(b.work_class))
    .slice(0, WORK_CLASS_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      work_class: c.work_class,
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
