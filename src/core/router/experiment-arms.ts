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
 *    `wall_s_mean` by `wall_known` — each null when its denominator is
 *    zero, matching the RouterWeightEvidence convention.
 *  - Deterministic order: cells sort by jobs descending, then ab, then
 *    arm, so a refresh re-derives the same list.
 */
import type { CrossReviewEvidence, ReviewLoadEvidence, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** Most arm cells one fold returns; distinct recorded pairs stay far below this in practice. */
export const EXPERIMENT_ARMS_MAX_CELLS = 200;

/** Advisory review observations already joined to the jobs in one arm. */
export interface ExperimentArmReviewEvidence {
  cross_review_known: number;
  /** Recorded verdict counts. Null when no cross-model review joined. */
  cross_review: Record<CrossReviewEvidence['outcome'], number> | null;
  review_load_known: number;
  /** Gate counts and the mean over observations with a recorded findings count. */
  review_load: (Record<ReviewLoadEvidence['state'], number> & { findings_mean: number | null }) | null;
}

export interface ExperimentArmTally extends ExperimentArmReviewEvidence {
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
  /** reverted / resolved; null when no merge verdict was recorded. */
  revert_rate: number | null;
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
  /** Jobs whose latest recognized launch_failed receipt includes a reason. */
  launch_fail_known: number;
  launch_gave_up: number;
  launch_retried: number;
  launch_permanent: number;
  launch_retryable: number;
  /** Receipts with an attempt count and their mean. */
  launch_attempt_known: number;
  launch_attempt_mean: number | null;
  /** Recorded failure, give-up and retry counts divided by all jobs in the arm. */
  launch_fail_rate: number | null;
  launch_give_up_rate: number | null;
  launch_retry_rate: number | null;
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
  launchFailures: number;
  gaveUp: number;
  retried: number;
  permanent: number;
  retryable: number;
  attemptKnown: number;
  attemptSum: number;
  crossReviewKnown: number;
  crossReview: NonNullable<ExperimentArmReviewEvidence['cross_review']>;
  reviewGate: Record<ReviewLoadEvidence['state'], number>;
  findingsKnown: number;
  findingsSum: number;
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
      launchFailures: 0, gaveUp: 0, retried: 0, permanent: 0, retryable: 0,
      attemptKnown: 0, attemptSum: 0,
      crossReviewKnown: 0, crossReview: { approve: 0, reject: 0, failed: 0, skipped: 0 },
      reviewGate: { triggered: 0, refused: 0 }, findingsKnown: 0, findingsSum: 0,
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
      cell.launchFailures += 1;
      if (o.launch_fail_action === 'give_up') cell.gaveUp += 1;
      if (o.launch_fail_action === 'retry') cell.retried += 1;
      if (o.launch_fail_class === 'permanent') cell.permanent += 1;
      if (o.launch_fail_class === 'retryable') cell.retryable += 1;
      if (o.launch_fail_attempt !== null) {
        cell.attemptKnown += 1;
        cell.attemptSum += o.launch_fail_attempt;
      }
    }
    if (o.cross_review != null) {
      cell.crossReviewKnown += 1;
      cell.crossReview[o.cross_review.outcome] += 1;
    }
    if (o.review_load != null) {
      cell.reviewGate[o.review_load.state] += 1;
      if (o.review_load.findings !== null) {
        cell.findingsKnown += 1;
        cell.findingsSum += o.review_load.findings;
      }
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || (a.ab ?? '').localeCompare(b.ab ?? '') || (a.arm ?? '').localeCompare(b.arm ?? ''))
    .slice(0, EXPERIMENT_ARMS_MAX_CELLS)
    .map((c) => {
      const reviewLoadKnown = c.reviewGate.triggered + c.reviewGate.refused;
      return {
        ab: c.ab,
        arm: c.arm,
        jobs: c.jobs,
        resolved: c.resolved,
        held: c.held,
        reverted: c.reverted,
        merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
        revert_rate: c.resolved === 0 ? null : round6(c.reverted / c.resolved),
        ci_first_pass_known: c.ciKnown,
        ci_first_pass_rate: c.ciKnown === 0 ? null : round6(c.ciPass / c.ciKnown),
        cost_known: c.costKnown,
        cost_usd_mean: c.costKnown === 0 ? null : round6(c.costSum / c.costKnown),
        wall_known: c.wallKnown,
        wall_s_mean: c.wallKnown === 0 ? null : round6(c.wallSum / c.wallKnown),
        launch_fail_known: c.launchFailures,
        launch_gave_up: c.gaveUp,
        launch_retried: c.retried,
        launch_permanent: c.permanent,
        launch_retryable: c.retryable,
        launch_attempt_known: c.attemptKnown,
        launch_attempt_mean: c.attemptKnown === 0 ? null : round6(c.attemptSum / c.attemptKnown),
        launch_fail_rate: round6(c.launchFailures / c.jobs),
        launch_give_up_rate: round6(c.gaveUp / c.jobs),
        launch_retry_rate: round6(c.retried / c.jobs),
        cross_review_known: c.crossReviewKnown,
        cross_review: c.crossReviewKnown === 0 ? null : c.crossReview,
        review_load_known: reviewLoadKnown,
        review_load: reviewLoadKnown === 0 ? null : {
          ...c.reviewGate,
          findings_mean: c.findingsKnown === 0 ? null : round6(c.findingsSum / c.findingsKnown),
        },
      };
    });
}

export function formatExperimentArmReview(evidence: ExperimentArmReviewEvidence): string {
  const { cross_review: cross, review_load: load } = evidence;
  const verdicts = cross === null ? 'unknown' :
    `${evidence.cross_review_known}(approve:${cross.approve},reject:${cross.reject},failed:${cross.failed},skipped:${cross.skipped})`;
  const findings = load?.findings_mean ?? 'unknown';
  const gate = load === null ? 'unknown' :
    `${evidence.review_load_known}(triggered:${load.triggered},refused:${load.refused},findings_mean:${findings})`;
  return `cross_review=${verdicts} review_load=${gate}`;
}
