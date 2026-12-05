/**
 * launch-failure-outcomes.ts — fold the recorded launch-retry receipt
 * on router outcomes into per-reason tallies.
 *
 * contrib/mac/dispatchd.py's launch_failed() appends one classified
 * `launch_failed` receipt per dead launch attempt — the
 * launch_precheck.launch_failure vocabulary: a fixed `reason` label
 * (`launch_timeout`, `launch_interrupted`, `local_backend_unavailable`,
 * `authentication`, `resource_exhausted`, `provider_unavailable`,
 * `launch_script_error`), the retryability `class`
 * (`retryable`/`permanent`), the cumulative `attempt` count, the
 * `action` (`retry` requeued the line under backoff, `give_up` dropped
 * it) — and the outcome fold carries the newest recognized receipt as
 * `o.launch_fail_reason`/`launch_fail_class`/`launch_fail_action`/
 * `launch_fail_attempt` (src/core/router/outcomes.ts). Until now only
 * the give_up row's `reason` reached `failure_class`, so the launch
 * side of the fleet's churn story was invisible: a job that burned
 * two retries and then launched read identically to one that never
 * failed, and a job that gave up read only its cause — never how deep
 * the bounded retry budget went, whether the fleet judged the failure
 * retryable, or which launch failure causes recur fleet-wide.
 *
 * `phm router outcomes` prints the quad per job — but until now
 * nothing aggregated it. Every existing consumer sees launch failure
 * only through `failure_class` (the give_up reason alone, blind to
 * retries that recovered and to the retryable/permanent split) or
 * through session-lifecycle's abandoned-session count (which sees the
 * row but keeps none of its classification). None of them answers the
 * launch-health question the receipt exists for: which classified
 * launch causes recur, how often the bounded budget is spent versus
 * recovered, and what the jobs behind each cause went on to produce?
 *
 * foldLaunchFailureOutcomes is that rollup: one tally per recorded
 * launch_fail_reason over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The reason is the recorded label only. An outcome joins a cell
 *    when `launch_fail_reason` is non-null; outcomes whose retained
 *    window recorded no recognized launch_failed receipt — every
 *    launch succeeded, the failure evidence aged out of the tail, or
 *    only rows without a bounded reason — contribute to no cell. The
 *    untallied remainder is the no-recorded-launch-failure cohort,
 *    never guessed onto a cause.
 *  - `gave_up`/`retried` count the standing receipt's recorded
 *    `action` — `give_up` the line was dropped (budget spent or
 *    failure permanent), `retry` it went back to ready.tsv under
 *    backoff. A job whose newest receipt is `retry` may still have
 *    launched later; the action describes the last recorded failure,
 *    not the job's final state — `resolved`/`merge_rate` carry that.
 *  - `permanent`/`retryable` count the standing receipt's recorded
 *    `class` — the fleet's own verdict on whether another attempt
 *    could succeed. Both stay honest counts, not rates: a receipt
 *    whose class field was missing or outside the closed vocabulary
 *    joins the reason cell with both null and counts in neither.
 *  - `attempt_mean` is the mean recorded `attempt` over
 *    `attempt_known` — how deep into the bounded retry budget the
 *    standing failures reached (1 = first-attempt failures dominate,
 *    approaching the producer's max = budget exhaustion). Null when
 *    no receipt in the cell recorded an attempt.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A gave_up cell's resolved count is
 *    the recorded leak — merges there mean the job was requeued
 *    under a new key or landed anyway, evidence worth seeing rather
 *    than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most launch-failure cells one fold returns. The producer's reason
 * vocabulary is a handful of fixed labels; the cap only bounds a
 * pathological ledger, never the honest vocabulary.
 */
export const LAUNCH_FAILURE_OUTCOMES_MAX_CELLS = 32;

export interface LaunchFailureOutcomeTally {
  /** The recorded launch-failure reason — dispatchd's launch_failed receipt `reason` label, verbatim. */
  reason: string;
  /** Outcomes in the set whose standing launch_failed receipt carries this recorded reason. */
  jobs: number;
  /** Of those, standing receipts whose recorded action dropped the line (`give_up` — budget spent or permanent failure). */
  gave_up: number;
  /** Of those, standing receipts whose recorded action requeued the line under backoff (`retry`). */
  retried: number;
  /** Of those, standing receipts whose recorded class judged the failure permanent. */
  permanent: number;
  /** Of those, standing receipts whose recorded class judged the failure retryable. */
  retryable: number;
  /** Of those, standing receipts carrying a recorded attempt count. */
  attempt_known: number;
  /** Mean recorded attempt over attempt_known — retry-budget depth; null when none recorded. */
  attempt_mean: number | null;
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

interface FailureCell {
  reason: string;
  jobs: number;
  gaveUp: number;
  retried: number;
  permanent: number;
  retryable: number;
  attemptKnown: number;
  attemptSum: number;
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
 * Pure: tally the recorded launch-failure reason across an outcome
 * set. Cells sort by jobs descending then reason ascending; the
 * result is capped at LAUNCH_FAILURE_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldLaunchFailureOutcomes(outcomes: readonly RouterOutcome[]): LaunchFailureOutcomeTally[] {
  const cells = new Map<string, FailureCell>();
  for (const o of outcomes) {
    if (o.launch_fail_reason === null) continue;
    const cell = cells.get(o.launch_fail_reason) ?? {
      reason: o.launch_fail_reason, jobs: 0, gaveUp: 0, retried: 0,
      permanent: 0, retryable: 0, attemptKnown: 0, attemptSum: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.launch_fail_action === 'give_up') cell.gaveUp += 1;
    else if (o.launch_fail_action === 'retry') cell.retried += 1;
    if (o.launch_fail_class === 'permanent') cell.permanent += 1;
    else if (o.launch_fail_class === 'retryable') cell.retryable += 1;
    if (o.launch_fail_attempt !== null) { cell.attemptKnown += 1; cell.attemptSum += o.launch_fail_attempt; }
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
    cells.set(o.launch_fail_reason, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, LAUNCH_FAILURE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
      jobs: c.jobs,
      gave_up: c.gaveUp,
      retried: c.retried,
      permanent: c.permanent,
      retryable: c.retryable,
      attempt_known: c.attemptKnown,
      attempt_mean: c.attemptKnown === 0 ? null : round6(c.attemptSum / c.attemptKnown),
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
