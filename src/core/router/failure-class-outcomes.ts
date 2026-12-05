/**
 * failure-class-outcomes.ts — fold the recorded failure classification
 * on router outcomes into per-class verdict tallies.
 *
 * The outcome fold carries each job's recorded failure classification
 * as `o.failure_class` (src/core/router/outcomes.ts): a finish row's
 * `failure_class` (dispatchd's devin-pool labels — `failed_with_work`,
 * `failed_diff_unknown`, `authentication`, `quota`,
 * `failed_empty_unknown`), then `failure_reason` (launch_precheck's
 * classify_empty_failure vocabulary — `launch_timeout`,
 * `provider_<error>`, `agent_exit_nonzero`, `exit_status_missing`),
 * then `pool_error`, in that precedence; or a `launch_failed` row's
 * fixed `reason` when its `action` is `give_up` — the dead launch's
 * recorded cause (`launch_timeout`, `launch_interrupted`,
 * `local_backend_unavailable`, `authentication`,
 * `resource_exhausted`, `provider_unavailable`,
 * `launch_script_error`). The newest row carrying a recognized value
 * wins like the other finish fields, so the label is the job's LAST
 * recorded cause — a retried-then-relaunched job keeps the earlier
 * classification until a later receipt records a different one, and
 * a job that recovered to a held merge still carries the cause its
 * failed attempt recorded.
 *
 * `phm router outcomes` prints the label per job and the report's
 * `launch_failures` block rolls up the launch_failed receipt's
 * `reason` alone — but until now nothing aggregated the whole
 * recorded classification. Every existing consumer sees failure
 * evidence only sliced: the weight fold's `unknown_failure_classes`
 * tallies the labels inside each (work_class, lane) proposal group
 * without joining them to that group's outcomes, session-outcome and
 * task-churn backlogs fold the label into their own item shapes, and
 * the launch_failures block sees only the launch-side give_up/retry
 * receipts — blind to the finish-row causes (devin failures, empty-
 * error finishes, pool errors) that make up most of the fleet's
 * failure mass. None of them answers the classification question the
 * label exists for: which recorded failure causes recur, which are
 * transient (jobs that recorded the cause still reached a held
 * merge), which are terminal, and what does each class burn in cost
 * and wall before the fleet moves on?
 *
 * foldFailureClassOutcomes is that rollup: one tally per recorded
 * failure_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only. An outcome joins a cell
 *    when `failure_class` is non-null; outcomes whose retained window
 *    recorded no recognized failure evidence — clean runs, launches
 *    that never failed, or rows whose labels fell outside the bounded
 *    identifier shape — contribute to no cell. The untallied
 *    remainder is the no-recorded-failure cohort, never guessed onto
 *    a class.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A class's merge_rate is its recorded
 *    recovery rate: failures are sticky labels, so a job that failed,
 *    retried and merged still counts here — a high rate marks a
 *    transient cause worth retrying, a zero rate a terminal one
 *    worth fixing upstream.
 *  - The cell blends every recorded source on purpose — the finish
 *    row's classification and the launch give_up reason share one
 *    label space because the fold records one `failure_class` per
 *    job. The launch-side detail (gave_up/retried actions,
 *    permanent/retryable classes, attempt depth) stays in the
 *    `launch_failures` block; this tally answers the cause-level
 *    question across both.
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
 * Most failure-class cells one fold returns. The recorded vocabulary
 * is the union of the producers' closed label sets plus sanitized
 * pool_error spellings — bounded but wider than a tier or publish
 * vocabulary; the cap only bounds a pathological ledger, never the
 * honest labels.
 */
export const FAILURE_CLASS_OUTCOMES_MAX_CELLS = 64;

export interface FailureClassOutcomeTally {
  /** The recorded failure classification — the finish-row or launch give_up cause label, verbatim. */
  failure_class: string;
  /** Outcomes in the set whose standing recorded failure classification is this label. */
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

interface FailureClassCell {
  failureClass: string;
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
  const cells = new Map<string, FailureClassCell>();
  for (const o of outcomes) {
    if (o.failure_class === null) continue;
    const cell = cells.get(o.failure_class) ?? {
      failureClass: o.failure_class, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.failure_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.failureClass.localeCompare(b.failureClass))
    .slice(0, FAILURE_CLASS_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      failure_class: c.failureClass,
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
