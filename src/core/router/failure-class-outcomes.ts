/**
 * failure-class-outcomes.ts — fold the recorded failure classification
 * on router outcomes into per-class tallies.
 *
 * dispatchd's finish receipts carry the fleet's classified failure
 * cause: a finish row's `failure_class`, then `failure_reason`, then
 * `pool_error` (snake_case before camelCase within each — dispatchd
 * writes `failure_class` only for the devin pool, so the fallbacks
 * carry every other lane's classified cause: launch_timeout,
 * provider_*, agent_exit_nonzero, exit_status_missing and the pool
 * error vocabulary like rate_limit), and a `launch_failed` row whose
 * `action` is `give_up` supplies the same kind of evidence from the
 * launch side — the bounded retry budget spent or the failure judged
 * permanent, its fixed `reason` label the job's recorded cause for
 * never reaching a finish (contrib/mac/dispatchd.py,
 * launch_precheck's launch_failure vocabulary). The outcome fold
 * keeps the newest recognized value as `o.failure_class`
 * (src/core/router/outcomes.ts) in the bounded ledger-label shape —
 * the same identifier tolerance skip_reason, defer_reason and
 * empty_tag keep — newest row carrying a recognized value wins like
 * cost_usd and wall_s, so the label is the job's newest recorded
 * failure classification: attempt evidence, not a terminal verdict.
 * A job that recorded `rate_limit` on a failed attempt and later
 * retried into a merge still carries the class — the fold never
 * clears it on a clean finish.
 *
 * Until now nothing joined that classification against realized
 * outcomes. `phm router outcomes` prints the per-job
 * `failure_class=` label; the weight fold tallies it only as
 * `unknown_failure_classes` — a top-label diagnostic inside each
 * (work_class, lane) proposal group's merged===null cohort, counting
 * unresolved jobs by class with no merge, CI, cost or wall join and
 * blind to every resolved job; the launch_failures block tallies the
 * launch receipt's own quad (launch_fail_reason/class/action/
 * attempt) — the churn evidence around a give_up, not the resolved
 * failure_class the job stands under; and skill-nudge's ledger
 * reader shares the same precedence for its own nudge decisions.
 * None of them answers the calibration question the classification
 * exists for: of the jobs the fleet recorded each failure cause on,
 * which precede held merges and first-pass CI — work that recovered
 * or was retried into a merge — which precede work that never
 * resolves or still finishes empty, and do the launch-side give_up
 * causes read differently from the finish-side classifications?
 *
 * foldFailureClassOutcomes is that rollup: one tally per recorded
 * failure_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only, verbatim. An outcome
 *    joins a cell when `failure_class` is non-null; outcomes whose
 *    retained window recorded no recognized classification —
 *    clean finishes, runs still in flight, or rows whose labels all
 *    fell outside the bounded shape — contribute to no cell. The
 *    untallied remainder is the unclassified cohort, never guessed
 *    onto a cause. The producer vocabulary is open — the fold
 *    records whatever bounded label a producer wrote — so cells are
 *    whatever was recorded, capped only against a pathological
 *    ledger.
 *  - The class describes a recorded failure episode, not the job's
 *    final state. A job classified `agent_exit_nonzero` that a later
 *    attempt carried to a held merge still tallies — `resolved`,
 *    `merge_rate`, `ci_first_pass_rate`, the cost and wall means and
 *    `empty_rate` carry the classified cohort's realized outcomes,
 *    correlation never a causal claim about the class itself.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A cell whose classes all resolved
 *    unresolved reads merge_rate 0 or null exactly as recorded —
 *    evidence worth seeing rather than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then class,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most failure-class cells one fold returns. The producer vocabulary
 * is an open bounded-label set — dispatchd's closed causes today but
 * whatever bounded label a producer writes tomorrow; the cap only
 * bounds a pathological ledger, never the honest labels.
 */
export const FAILURE_CLASS_OUTCOMES_MAX_CELLS = 32;

export interface FailureClassOutcomeTally {
  /** The recorded failure classification — the finish row's failure_class/failure_reason/pool_error precedence or a launch_failed give_up reason, verbatim. */
  failure_class: string;
  /** Outcomes in the set carrying this recorded failure classification. */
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
  failure_class: string;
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
 * Pure: tally the recorded failure classification across an outcome
 * set. Cells sort by jobs descending then class ascending; the
 * result is capped at FAILURE_CLASS_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldFailureClassOutcomes(outcomes: readonly RouterOutcome[]): FailureClassOutcomeTally[] {
  const cells = new Map<string, ClassCell>();
  for (const o of outcomes) {
    if (o.failure_class === null) continue;
    const cell = cells.get(o.failure_class) ?? {
      failure_class: o.failure_class, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.failure_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.failure_class.localeCompare(b.failure_class))
    .slice(0, FAILURE_CLASS_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      failure_class: c.failure_class,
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
