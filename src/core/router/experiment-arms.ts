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
 *    `wall_s_mean` by `wall_known`, `review_load.findings_mean` by the
 *    observations that recorded a findings count — each null when its
 *    denominator is zero, matching the RouterWeightEvidence convention.
 *  - The review columns are the same advisory evidence the weight and
 *    tune folds carry: `cross_review` tallies the standing PR's newest
 *    recorded cross-model verdict per outcome and `review_load` the
 *    newest recorded Devin review-gate observation. They describe the
 *    review the arm's PRs drew — never the arm's merit on their own —
 *    and stay null when no member recorded the join, never zero-filled.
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
  /**
   * Of those, outcomes carrying a joined cross_review verdict — the
   * standing PR's newest recorded cross-model review verdict the outcome
   * fold joined (approve/reject are the reviewer's answers, failed/
   * skipped the recorded non-verdicts). Advisory like the weight fold's
   * per-group block: the verdict mix describes the review the arm's PRs
   * drew, never the arm itself.
   */
  cross_review_known: number;
  /** Newest recorded cross-review verdict counts across those outcomes; null when none recorded. */
  cross_review: { approve: number; reject: number; failed: number; skipped: number } | null;
  /** Of those, outcomes carrying a joined review_load observation. */
  review_load_known: number;
  /**
   * Newest recorded Devin review-gate observation tallies across those
   * outcomes — `triggered`/`refused` gate-state counts plus the mean
   * journaled devin-bot findings count over the observations that
   * recorded one (`findings_mean` null when every joined observation's
   * fetch failed or refused). Advisory producer-side load context like
   * cross_review: how much automated review the arm's PRs attracted,
   * never what became of the findings.
   */
  review_load: { triggered: number; refused: number; findings_mean: number | null } | null;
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
  crossReviewKnown: number;
  crossApprove: number;
  crossReject: number;
  crossFailed: number;
  crossSkipped: number;
  reviewLoadKnown: number;
  reviewLoadTriggered: number;
  reviewLoadRefused: number;
  reviewLoadFindingsKnown: number;
  reviewLoadFindingsSum: number;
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
      crossReviewKnown: 0, crossApprove: 0, crossReject: 0, crossFailed: 0, crossSkipped: 0,
      reviewLoadKnown: 0, reviewLoadTriggered: 0, reviewLoadRefused: 0,
      reviewLoadFindingsKnown: 0, reviewLoadFindingsSum: 0,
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
    // The cross-review join is the standing PR's newest recorded
    // cross-model verdict — approve/reject are the reviewer's answers,
    // failed/skipped the recorded non-verdicts. Advisory context, the
    // same fold router.weight-proposals and router tune apply.
    if (o.cross_review !== null) {
      cell.crossReviewKnown += 1;
      if (o.cross_review.outcome === 'approve') cell.crossApprove += 1;
      else if (o.cross_review.outcome === 'reject') cell.crossReject += 1;
      else if (o.cross_review.outcome === 'failed') cell.crossFailed += 1;
      else cell.crossSkipped += 1;
    }
    // The review-signal join is producer-side load evidence like
    // cross_review: the standing PR's newest recorded Devin review-gate
    // observation — how much automated review the head attracted —
    // tallied as advisory context. A 'refused' observation carries no
    // findings by contract and counts toward the state tally only; a
    // null findings count (fetch failed) is unknown, never a zero.
    if (o.review_load !== null) {
      cell.reviewLoadKnown += 1;
      if (o.review_load.state === 'triggered') cell.reviewLoadTriggered += 1;
      else cell.reviewLoadRefused += 1;
      if (o.review_load.findings !== null) {
        cell.reviewLoadFindingsKnown += 1;
        cell.reviewLoadFindingsSum += o.review_load.findings;
      }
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
      cross_review_known: c.crossReviewKnown,
      cross_review: c.crossReviewKnown === 0 ? null
        : { approve: c.crossApprove, reject: c.crossReject, failed: c.crossFailed, skipped: c.crossSkipped },
      review_load_known: c.reviewLoadKnown,
      review_load: c.reviewLoadKnown === 0 ? null
        : { triggered: c.reviewLoadTriggered, refused: c.reviewLoadRefused,
            findings_mean: c.reviewLoadFindingsKnown === 0 ? null : round6(c.reviewLoadFindingsSum / c.reviewLoadFindingsKnown) },
    }));
}
