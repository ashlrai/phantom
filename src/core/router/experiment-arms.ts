/**
 * experiment-arms.ts — fold the dispatch-stamped A/B experiment labels on
 * router outcomes into per-arm verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `ab`/`arm` on every jobs.jsonl
 * row it writes for a job — the router-queue line's `ab=`/`arm=` attributes,
 * the TERRA-AB-1 experiment vocabulary — and the outcome fold carries them
 * as `o.ab`/`o.arm` (src/core/router/outcomes.ts). `phm router outcomes`
 * prints the pair per job, but until now nothing aggregated the labels:
 * an experiment's whole point is comparing arms, and the merge/CI/cost
 * evidence needed for that verdict sat unrolled in the per-job rows.
 *
 * foldExperimentArms is that rollup: one tally per recorded (ab, arm)
 * pair over the caller's outcome set — the retained jobs-ledger window
 * `phm router outcomes` reports. It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded label only. An outcome joins a cell when
 *    `ab` or `arm` is non-null — the (ab, arm) pair keys the cell, so an
 *    arm recorded without its experiment tag (or vice versa) still
 *    tallies under its own honest key with the missing half null.
 *    Outcomes carrying neither label contribute to no cell — the
 *    untallied remainder is the unexperimented cohort, never guessed.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null); `merge_rate`
 *    is held merges over resolved and stays null when no verdict was
 *    recorded — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known`, `launch_attempt_mean` by
 *    `launch_attempt_known` and `revert_rate` by `resolved` — each null
 *    when its denominator is zero, matching the RouterWeightEvidence
 *    convention.
 *  - The launch-failure columns read the same launch_failed receipt
 *    foldLaunchFailureOutcomes tallies per reason
 *    (src/core/router/launch-failure-outcomes.ts), aggregated per arm
 *    instead of per reason: `launch_fail_known` counts outcomes whose
 *    standing receipt recorded a bounded `reason` (the receipt's
 *    presence marker — class, action and attempt join independently,
 *    so a receipt with a malformed action still counts here while the
 *    action split does not), `launch_gave_up`/`launch_retried` count the
 *    recorded `action` (`give_up` dropped the line, `retry` requeued it
 *    under backoff — the action describes the last recorded failure,
 *    not the job's final state), `launch_permanent`/`launch_retryable`
 *    count the recorded `class`, and `launch_attempt_mean` is the mean
 *    recorded `attempt` over `launch_attempt_known` — retry-budget
 *    depth. The three incidence rates divide by `jobs`, the cell's
 *    whole cohort: every outcome is one stamped assignment, and a job
 *    whose retained window recorded no launch_failed receipt is the
 *    measured no-recorded-launch-failure share of that cohort — the
 *    receipt is dispatchd's own per-attempt journal for the same
 *    router-queue work the stamp labels, so within the window absence
 *    is the measured zero, bounded by the caller's jobs_truncated like
 *    every other column. `revert_rate` is `reverted` over `resolved` —
 *    the post-merge instability share — null when no merge verdict was
 *    recorded, the merge_rate convention.
 *  - Deterministic order: cells sort by jobs descending, then ab, then
 *    arm, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** Most arm cells one fold returns; distinct recorded pairs stay far below this in practice. */
export const EXPERIMENT_ARMS_MAX_CELLS = 200;

export interface ExperimentArmTally {
  /** The recorded experiment tag (`ab=` attribute); null when the job recorded an arm without one. */
  ab: string | null;
  /** The recorded arm name (`arm=` attribute); null when the job recorded an experiment tag without one. */
  arm: string | null;
  /** Outcomes in the set carrying this (ab, arm) pair. */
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
  /** Of those, outcomes whose standing launch_failed receipt recorded a bounded reason. */
  launch_fail_known: number;
  /** Of those, standing receipts whose recorded action dropped the line (`give_up`). */
  launch_gave_up: number;
  /** Of those, standing receipts whose recorded action requeued the line under backoff (`retry`). */
  launch_retried: number;
  /** Of those, standing receipts whose recorded class judged the failure permanent. */
  launch_permanent: number;
  /** Of those, standing receipts whose recorded class judged the failure retryable. */
  launch_retryable: number;
  /** Of those, standing receipts carrying a recorded attempt count. */
  launch_attempt_known: number;
  /** Mean recorded attempt over launch_attempt_known — retry-budget depth; null when none recorded. */
  launch_attempt_mean: number | null;
  /** launch_fail_known / jobs — recorded classified launch failures per stamped job. */
  launch_fail_rate: number;
  /** launch_gave_up / jobs — recorded give_up launch failures per stamped job. */
  launch_give_up_rate: number;
  /** launch_retried / jobs — recorded retry-graded launch failures per stamped job. */
  launch_retry_rate: number;
  /** reverted / resolved — the post-merge instability share; null when no merge verdict was recorded. */
  revert_rate: number | null;
}

interface ArmCell {
  ab: string | null;
  arm: string | null;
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
  launchFailKnown: number;
  launchGaveUp: number;
  launchRetried: number;
  launchPermanent: number;
  launchRetryable: number;
  launchAttemptKnown: number;
  launchAttemptSum: number;
}

/**
 * Pure: tally the recorded (ab, arm) experiment labels across an outcome
 * set. Cells sort by jobs descending then ab/arm ascending; the result is
 * capped at EXPERIMENT_ARMS_MAX_CELLS with the largest cells kept.
 */
export function foldExperimentArms(outcomes: readonly RouterOutcome[]): ExperimentArmTally[] {
  const cells = new Map<string, ArmCell>();
  for (const o of outcomes) {
    if (o.ab === null && o.arm === null) continue;
    const key = JSON.stringify([o.ab, o.arm]);
    const cell = cells.get(key) ?? {
      ab: o.ab, arm: o.arm, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      launchFailKnown: 0, launchGaveUp: 0, launchRetried: 0,
      launchPermanent: 0, launchRetryable: 0,
      launchAttemptKnown: 0, launchAttemptSum: 0,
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
    if (o.launch_fail_reason !== null) {
      cell.launchFailKnown += 1;
      if (o.launch_fail_action === 'give_up') cell.launchGaveUp += 1;
      else if (o.launch_fail_action === 'retry') cell.launchRetried += 1;
      if (o.launch_fail_class === 'permanent') cell.launchPermanent += 1;
      else if (o.launch_fail_class === 'retryable') cell.launchRetryable += 1;
      if (o.launch_fail_attempt !== null) { cell.launchAttemptKnown += 1; cell.launchAttemptSum += o.launch_fail_attempt; }
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || (a.ab ?? '').localeCompare(b.ab ?? '') || (a.arm ?? '').localeCompare(b.arm ?? ''))
    .slice(0, EXPERIMENT_ARMS_MAX_CELLS)
    .map((c) => ({
      ab: c.ab,
      arm: c.arm,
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
      launch_fail_known: c.launchFailKnown,
      launch_gave_up: c.launchGaveUp,
      launch_retried: c.launchRetried,
      launch_permanent: c.launchPermanent,
      launch_retryable: c.launchRetryable,
      launch_attempt_known: c.launchAttemptKnown,
      launch_attempt_mean: c.launchAttemptKnown === 0 ? null : round6(c.launchAttemptSum / c.launchAttemptKnown),
      launch_fail_rate: round6(c.launchFailKnown / c.jobs),
      launch_give_up_rate: round6(c.launchGaveUp / c.jobs),
      launch_retry_rate: round6(c.launchRetried / c.jobs),
      revert_rate: c.resolved === 0 ? null : round6(c.reverted / c.resolved),
    }));
}
