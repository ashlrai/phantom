/**
 * cross-review-outcomes.ts — fold the recorded cross-model review
 * verdict on router outcomes into per-verdict tallies.
 *
 * <ashlr>/fleet/cross-review.jsonl journals one `kind:'review'` row per
 * cross-model review the fleet's review gate ran on a standing pull
 * request — `approve`/`reject`/`failed`/`skipped` in the producer's
 * closed vocabulary — and the outcome fold joins each job's newest
 * recorded verdict through its unambiguous canonical PR claim as
 * `o.cross_review` (src/core/router/outcomes.ts), bounded by the
 * standing merge or close verdict's own timestamp so a review recorded
 * after the verdict never joins. The review gate is the fleet's
 * independent second opinion on the diff: its whole purpose is
 * predicting which PRs deserve to merge, which is exactly the question
 * a per-job verdict label cannot answer on its own.
 *
 * `phm router outcomes` prints the verdict per job and its
 * arms/models/tiers/repos/classes/publishes/batch_sizes/
 * launch_failures/areas blocks roll up the recorded experiment, model,
 * tier, repo, work-class, publish-station, batch-size, launch-failure
 * and source-area labels — but until now nothing aggregated the review
 * verdict itself. Every existing consumer sees cross_review only fused
 * or counted: the weight fold's per-group cross_review_known and
 * verdict word counts ride inside each proposal group, fleet scorecard's
 * crossReview share measures proposal coverage rather than outcomes,
 * and the merge/CI/cost tallies count only jobs that got past review —
 * none of them answers the calibration question the verdict exists
 * for: do PRs the cross-model review rejected actually merge less, do
 * approved ones merge more, and what do `failed`/`skipped` reviews —
 * the gate's own infrastructure verdicts — correlate with?
 *
 * foldCrossReviewOutcomes is that rollup: one tally per recorded
 * cross_review outcome word over the caller's outcome set — the
 * retained jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes nothing,
 * reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The verdict is the recorded label only. An outcome joins a cell
 *    when `cross_review` is non-null; outcomes whose standing PR
 *    recorded no review verdict — unclaimed PRs, PRs the gate never
 *    reviewed inside the retained window, or a cut cross-review tail —
 *    contribute to no cell. The untallied remainder is the
 *    unreviewed cohort, never guessed onto a verdict.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The tally is correlational: the
 *    review's `at` stamp and the merge verdict's own timestamp bound
 *    the join, but a review recorded before a later head's changes
 *    still stands as the PR's newest verdict — the block reports what
 *    the recorded evidence says, never a causal claim.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then verdict,
 *    so a refresh re-derives the same list.
 */
import type { CrossReviewVerdict, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most review-verdict cells one fold returns. The producer vocabulary
 * is the closed four-word approve/reject/failed/skipped set; the cap
 * only bounds a pathological ledger, never the honest vocabulary.
 */
export const CROSS_REVIEW_OUTCOMES_MAX_CELLS = 8;

export interface CrossReviewOutcomeTally {
  /** The recorded cross-model review verdict — the review row's `outcome` word, verbatim. */
  verdict: CrossReviewVerdict;
  /** Outcomes in the set whose standing PR recorded this review verdict. */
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

interface ReviewCell {
  verdict: CrossReviewVerdict;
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
 * Pure: tally the recorded cross-model review verdict across an
 * outcome set. Cells sort by jobs descending then verdict ascending;
 * the result is capped at CROSS_REVIEW_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldCrossReviewOutcomes(outcomes: readonly RouterOutcome[]): CrossReviewOutcomeTally[] {
  const cells = new Map<CrossReviewVerdict, ReviewCell>();
  for (const o of outcomes) {
    const verdict = o.cross_review?.outcome;
    if (verdict === undefined) continue;
    const cell = cells.get(verdict) ?? {
      verdict, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(verdict, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.verdict.localeCompare(b.verdict))
    .slice(0, CROSS_REVIEW_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      verdict: c.verdict,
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
