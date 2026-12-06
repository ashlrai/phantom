/**
 * failure-class-outcomes.ts — fold the job's standing recorded failure
 * classification on router outcomes into per-class tallies.
 *
 * Every finish row dispatchd writes carries the run's recorded failure
 * evidence — `failure_class` (the devin lane's devin_failure labels:
 * authentication, quota, failed_with_work, failed_diff_unknown,
 * failed_empty_unknown), `failure_reason` (launch_precheck's
 * classify_empty_failure labels every lane shares: launch_timeout,
 * provider_<pool_error>, agent_exit_nonzero, exit_status_missing) and
 * `pool_error` (the slot-throttle detector's closed CLS classes:
 * credits_exhausted, usage_limit, model_capacity, rate_limit) — and a
 * `launch_failed` row whose `action` is `give_up` supplies the same
 * kind of evidence from the launch side (launch_precheck's
 * launch_timeout / launch_interrupted / local_backend_unavailable /
 * authentication / resource_exhausted / provider_unavailable /
 * launch_script_error vocabulary). The outcome fold resolves them in
 * that precedence order into `o.failure_class`
 * (src/core/router/outcomes.ts): the newest row carrying a bounded
 * identifier label wins, so the field is the job's standing recorded
 * failure cause — the last classification the fleet wrote for it,
 * kept even when a later finish produced a diff (a row without a
 * recognized label never clears it).
 *
 * Until now that standing cause reached only two places: the per-job
 * `failure_class=` label on each outcome row, and the weight fold's
 * `unknown_failure_classes` diagnostic — a tally restricted to the
 * unresolved-outcome cohort that explains *why* jobs never landed
 * without joining the classification against realized outcomes. The
 * sibling `launch_failures` block covers the launch side only: it
 * keys on `launch_fail_reason`, the launch_failed receipt's reason
 * for every classified launch death — retry and give_up alike, with
 * the receipt's own action/class/attempt quad — and stays blind to
 * the run-side classifications a finish row records (a job that
 * launched cleanly, ran, and failed inside the agent reads
 * identically there to one that never failed). Nothing answered the
 * failure-cause question the receipts exist for: of the jobs whose
 * fleet-recorded failure cause was X — a provider wall, an agent
 * exit, a launch give-up — which recorded classes precede held
 * merges and first-pass CI (transient failures a retry recovered),
 * which precede work that never resolves or still finishes empty
 * (terminal failures), and do the provider-side labels and the
 * agent-side labels carry different outcome profiles?
 *
 * foldFailureClassOutcomes is that rollup: one tally per recorded
 * failure_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only, verbatim from the bounded
 *    identifier shape the fold accepts. An outcome joins a cell when
 *    `failure_class` is non-null; outcomes whose retained window
 *    recorded no recognized failure classification — clean runs,
 *    healthy no-ops, or failure evidence that aged out of the tail —
 *    contribute to no cell. The untallied remainder is the
 *    no-recorded-failure cohort, never guessed onto a cause.
 *  - The label mixes evidence kinds by design: a finish row's
 *    classification and a launch give_up's reason share one
 *    vocabulary (`launch_timeout`, `authentication` appear on both),
 *    and the standing field does not record which receipt supplied
 *    it — the cell is the job's newest recorded failure cause,
 *    whichever side recorded it. `launch_failures` remains the
 *    launch-receipt view (every classified launch death with its
 *    retry depth); this block is the standing-cause view.
 *  - The classification is attempt evidence, not a terminal verdict:
 *    it stays recorded after a later attempt succeeds, so a job
 *    that failed, retried and merged still tallies — `merge_rate`
 *    is the recorded-failure cohort's realized yield, the
 *    transient-versus-terminal read, correlation never a causal
 *    claim that the class produced the outcome.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then class,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most failure-class cells one fold returns. The producers' failure
 * vocabulary is a bounded set of fixed labels (the devin_failure,
 * classify_empty_failure, CLS pool-error and launch_failure tables —
 * a few dozen spellings at most); the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest classes.
 */
export const FAILURE_CLASS_OUTCOMES_MAX_CELLS = 32;

export interface FailureClassOutcomeTally {
  /**
   * The recorded failure classification — the outcome's standing
   * `failure_class` verbatim in the bounded identifier-label shape:
   * a finish row's `failure_class`/`failure_reason`/`pool_error`
   * label or a `launch_failed` give_up row's `reason`, whichever
   * recognized row stood newest in the retained window.
   */
  failure_class: string;
  /** Outcomes in the set whose standing recorded failure cause is this class. */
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
 * Pure: tally the standing recorded failure classification across an
 * outcome set. Cells sort by jobs descending then class ascending;
 * the result is capped at FAILURE_CLASS_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldFailureClassOutcomes(outcomes: readonly RouterOutcome[]): FailureClassOutcomeTally[] {
  const cells = new Map<string, FailureClassCell>();
  for (const o of outcomes) {
    if (o.failure_class === null) continue;
    const cell = cells.get(o.failure_class) ?? {
      failureClass: o.failure_class, jobs: 0,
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
