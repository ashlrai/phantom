/**
 * empty-class-outcomes.ts — fold the finish row's recorded empty-diff
 * classification on router outcomes into per-class tallies.
 *
 * Every finish row dispatchd writes carries `empty_class` —
 * launch_precheck.classify_empty's verdict on the run's measured
 * empty diff (contrib/mac/dispatchd.py, mirrored in the outcome
 * fold): `no_diff` is a clean exit that produced nothing publishable
 * (a healthy no-op — research, already done), `error` is a nonzero
 * exit or a classified pool error (the lane-penalizing
 * infrastructure share the dispatcher's own 24h `empty_error_rate`
 * rollup counts), and `unknown` means no exit status was recorded
 * (a possible capture gap, never blamed on the prompt). The
 * classification exists only when the row's `empty` measured true —
 * a productive finish writes `empty_class: null` — and the outcome
 * fold keeps the newest row carrying one of the three labels in
 * `o.empty_class` (src/core/router/outcomes.ts): a later finish
 * that produced a diff leaves the standing class intact while
 * `empty` updates to false, so the field is the job's newest
 * recorded empty-diff classification — episode evidence, not the
 * job's final state.
 *
 * Until now that standing class reached only two places: the
 * per-job `empty_class=` label on each outcome row, and the weight
 * fold's `unknown_empty_classes` diagnostic — a tally restricted
 * to the unresolved-outcome cohort that explains *why* jobs never
 * landed without joining the classification against realized
 * outcomes. The sibling `empty_tags` block covers the fleet's
 * post-hoc WHY diagnosis — the `job.empty-tag.v1` rows
 * empty-tag-sync and `phm jobs empty --record` append after the
 * fact — a different evidence class with its own coverage gaps;
 * `failure_class` (the sibling run-side failure classification)
 * names a cause, while `empty_class` is the finish row's own
 * measured split of its empty verdicts into healthy no-op,
 * infrastructure error and capture gap. Nothing answered the
 * classifier question the label exists for: of the jobs whose
 * finish classified its empty diff as `error`, `no_diff` or
 * `unknown`, which recorded classes precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty — and does the `error` share the dispatcher
 * penalizes actually carry worse realized outcomes, or do
 * `unknown` capture gaps hide a different profile?
 *
 * foldEmptyClassOutcomes is that rollup: one tally per recorded
 * empty_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only, verbatim from the
 *    producer's closed three-value vocabulary. An outcome joins a
 *    cell when `empty_class` is non-null; outcomes whose retained
 *    window recorded no recognized empty classification —
 *    finishes that produced a diff, pre-field rows, or evidence
 *    that aged out of the tail — contribute to no cell. The
 *    untallied remainder is the no-recorded-classification
 *    cohort, never guessed onto a class; the producer's own
 *    `unknown` label is itself a cell, distinct from missing
 *    evidence.
 *  - The classification is episode evidence, not a terminal
 *    verdict: it stays recorded after a later attempt produces a
 *    diff or merges, so a job classified `error` that retried
 *    into a merge still tallies — `merge_rate` is the
 *    classified-episode cohort's realized yield, correlation
 *    never a causal claim that the class produced the outcome.
 *  - 'unknown' never counts. `resolved` counts only outcomes
 *    whose standing merge verdict is recorded (`merged`
 *    non-null); `merge_rate` is held merges over resolved and
 *    stays null when no verdict was recorded — never
 *    zero-filled. Held follows the weight fold's own convention:
 *    `merged === true` with `reverted !== true`; a merge recorded
 *    as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by
 *    `cost_known`, `wall_s_mean` by `wall_known` and
 *    `empty_rate` by `empty_known` — each null when its
 *    denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    class, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most empty-class cells one fold returns. The producer
 * vocabulary is closed at three labels (`no_diff`, `error`,
 * `unknown` — launch_precheck.classify_empty); the cap only
 * bounds a pathological ledger or future vocabulary growth,
 * never the honest classes.
 */
export const EMPTY_CLASS_OUTCOMES_MAX_CELLS = 8;

export interface EmptyClassOutcomeTally {
  /**
   * The recorded empty-diff classification — the outcome's
   * standing `empty_class` verbatim in the producer's closed
   * vocabulary: `no_diff` (clean exit, nothing publishable),
   * `error` (nonzero exit or pool error — the lane-penalizing
   * infrastructure share) or `unknown` (no exit status recorded,
   * a possible capture gap).
   */
  empty_class: string;
  /** Outcomes in the set whose standing recorded empty-diff classification is this class. */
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

interface EmptyClassCell {
  emptyClass: string;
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
 * Pure: tally the standing recorded empty-diff classification
 * across an outcome set. Cells sort by jobs descending then class
 * ascending; the result is capped at
 * EMPTY_CLASS_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldEmptyClassOutcomes(outcomes: readonly RouterOutcome[]): EmptyClassOutcomeTally[] {
  const cells = new Map<string, EmptyClassCell>();
  for (const o of outcomes) {
    if (o.empty_class === null) continue;
    const cell = cells.get(o.empty_class) ?? {
      emptyClass: o.empty_class, jobs: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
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
    cells.set(o.empty_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.emptyClass.localeCompare(b.emptyClass))
    .slice(0, EMPTY_CLASS_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      empty_class: c.emptyClass,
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
