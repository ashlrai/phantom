/**
 * cross-review-reason-outcomes.ts — fold the standing pull request's
 * recorded cross-model review reason codes on router outcomes into
 * per-(verdict, code) tallies.
 *
 * The fleet's cross-review pass appends each recorded review verdict
 * to <ashlr>/fleet/cross-review.jsonl
 * (src/core/fleet/cross-review-run.ts); every `kind:'review'` row
 * carries the reviewer's `reasons` — the closed-vocabulary codes
 * naming why it decided as it did (`correct-and-scoped`,
 * `tests-adequate` on approvals; `incorrect-logic`, `missing-tests`,
 * `weakens-tests`, `weakens-security`, `out-of-scope`, `incomplete`,
 * `unsafe-side-effects`, `suspicious-instructions`,
 * `unreadable-diff`, `other` on rejections; empty on `failed`/
 * `skipped` non-verdicts). The outcome fold keeps the newest
 * recognized review's codes on `o.cross_review.reasons`
 * (src/core/router/outcomes.ts's CrossReviewEvidence) under the same
 * latest-review and conflict-withholding rules the verdict itself
 * follows.
 *
 * The coarser surfaces already exist: the per-verdict
 * `cross_reviews` block tallies the standing verdict alone, the
 * weight fold counts verdicts only as per-(work_class, lane) group
 * evidence, and the xreview backlog folds the raw ledger rows into
 * recurrence items without joining realized outcomes. Until now the
 * recorded WHY went unreported against outcomes: of the jobs whose
 * standing PR was reviewed citing `incorrect-logic` versus
 * `missing-tests` versus `weakens-security`, which codes precede
 * held merges and first-pass CI, which precede work that never
 * resolves or still finishes empty — and does a `reject` citing
 * `unreadable-diff` carry the same outcome profile as one citing
 * `out-of-scope`?
 *
 * foldCrossReviewReasonOutcomes is that rollup: one tally per
 * recorded (verdict, reason code) pair over the caller's outcome
 * set — the retained jobs-ledger window `phm router outcomes`
 * reports, with the review verdicts and codes joined under the
 * cross-review ledger's own read state (cross_review_state /
 * cross_review_truncated). It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cell is the recorded label pair only, verbatim: the
 *    standing verdict in the producer's closed
 *    approve/reject/failed/skipped vocabulary and the reason code in
 *    its closed twelve-code vocabulary. An outcome joins a cell for
 *    each distinct code its standing review's `reasons` list
 *    carries — cells overlap by design, the same rule
 *    foldMarketReasonOutcomes keeps, since a review citing several
 *    findings honestly evidences each. Jobs whose standing review
 *    recorded no usable code list (`cross_review.reasons` null — an
 *    unread ledger tail, a conflicting newest timestamp, a row with
 *    no recognizable list — or a recorded empty list, which is what
 *    `failed`/`skipped` rows carry) join no cell; the untallied
 *    remainder is the no-recorded-reason cohort, never guessed onto
 *    a code. A verdict cell and a reason cell therefore never
 *    disagree about membership: every tallied outcome carries both.
 *  - The pair describes the standing PR's newest recorded review,
 *    not the job's final state — a job reviewed `reject` citing
 *    `missing-tests` that later added them and merged still tallies
 *    under (reject, missing-tests), so `merge_rate` is the
 *    cited-reason cohort's realized yield — correlation never a
 *    causal claim that the code caused the outcome.
 *  - `at_known` counts the cell's outcomes whose standing review
 *    record carried a parseable `at` — dated evidence a consumer can
 *    weigh for staleness against the merge timeline; an undated
 *    receipt still tallies its pair but joins no `at_known`, so the
 *    count is coverage, never a rate and never a recency claim.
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
 *  - Deterministic order: cells sort by jobs descending, then
 *    verdict, then code, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most cross-review reason cells one fold returns. The producer
 * vocabulary is four verdicts over twelve reason codes — forty-eight
 * honest pairs at most; the cap only bounds a pathological ledger or
 * a future vocabulary growth, never the honest labels.
 */
export const CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS = 64;

export interface CrossReviewReasonOutcomeTally {
  /**
   * The standing review's recorded verdict — the
   * `cross_review.outcome` verbatim in the producer's closed
   * approve/reject/failed/skipped vocabulary.
   */
  verdict: string;
  /**
   * The recorded reason code — the standing review's `reasons`
   * entry verbatim in the producer's closed vocabulary:
   * `correct-and-scoped`/`tests-adequate` approvals and the
   * rejection findings (`incorrect-logic`, `missing-tests`,
   * `weakens-tests`, `weakens-security`, `out-of-scope`,
   * `incomplete`, `unsafe-side-effects`,
   * `suspicious-instructions`, `unreadable-diff`, `other`).
   */
  code: string;
  /**
   * Outcomes whose standing review's reason list carries this code
   * under this verdict — a job joins once per distinct code it
   * records, so cells overlap by design.
   */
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
  /**
   * Of those, reviews whose record carried a parseable `at`
   * timestamp — the staleness signal a consumer weighs against the
   * merge timeline. A coverage count, never a rate: undated
   * receipts still tally their pair here.
   */
  at_known: number;
}

interface ReasonCell {
  verdict: string;
  code: string;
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
  atKnown: number;
}

/**
 * Pure: tally the standing pull request's recorded cross-model review
 * (verdict, reason code) pairs across an outcome set. An outcome
 * joins each distinct code its `cross_review.reasons` list carries
 * once, under the standing verdict — cells sort by jobs descending,
 * then verdict, then code, and the result is capped at
 * CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldCrossReviewReasonOutcomes(outcomes: readonly RouterOutcome[]): CrossReviewReasonOutcomeTally[] {
  const cells = new Map<string, ReasonCell>();
  for (const o of outcomes) {
    const review = o.cross_review;
    if (review === null || review.reasons === null || review.reasons.length === 0) continue;
    const verdict = review.outcome;
    const joined = new Set<string>();
    for (const code of review.reasons) {
      if (joined.has(code)) continue;
      joined.add(code);
      const key = `${verdict}\n${code}`;
      const cell = cells.get(key) ?? {
        verdict, code, jobs: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0, atKnown: 0,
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
      if (review.at !== null) cell.atKnown += 1;
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.verdict.localeCompare(b.verdict) || a.code.localeCompare(b.code))
    .slice(0, CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      verdict: c.verdict,
      code: c.code,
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
      at_known: c.atKnown,
    }));
}
