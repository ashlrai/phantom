/**
 * cross-review-outcomes.ts — fold the standing pull request's newest
 * recorded cross-model review verdict on router outcomes into
 * per-verdict tallies.
 *
 * The fleet's cross-review pass appends each recorded review verdict
 * and merge decision to <ashlr>/fleet/cross-review.jsonl
 * (src/core/fleet/cross-review-run.ts); the outcome fold keeps only
 * `kind:'review'` rows under the producer's schema version and joins
 * the latest recorded verdict through the job's standing PR claim as
 * `o.cross_review` — `{ outcome, at, reasons }` (outcomes.ts's
 * CrossReviewEvidence): `outcome` the verdict in the closed
 * approve/reject/failed/skipped vocabulary — `approve` the reviewer
 * signed off on the diff, `reject` it recorded findings against it,
 * `failed` the review itself errored, `skipped` the pass declined to
 * review (dedupe, head move, budget) — `at` the review record's own
 * timestamp, the staleness signal a consumer judges (null when the
 * row's `at` was not a parseable stamp), and `reasons` the reviewer's
 * recorded reason codes in the producer's closed vocabulary (null
 * when the row carried no recognizable list). The evidence is
 * advisory review load, never
 * a merge or launch decision: it competes with nothing, the newest
 * recorded review stands, and a job whose PR attracted no recorded
 * review keeps `cross_review` null.
 *
 * Until now nothing aggregated the review record against realized
 * outcomes. The per-job `cross_review=` label answers one job at a
 * time; the weight fold tallies verdicts only as per-(work_class,
 * lane) group evidence (`cross_review_known`/`cross_review`'s
 * approve/reject/failed/skipped counts) — a proposal diagnostic that
 * sees only jobs carrying a work_class or lane join and never prices
 * the verdicts; and the unknown-cohort `unknown_cross_review_*`
 * diagnostics explain unresolved jobs without scoring the reviewer.
 * The Devin review-gate ledger (`review_load`) is a different
 * producer's observation of the same PRs. So the review-quality
 * question went unreported: of the jobs whose standing PR attracted
 * each recorded cross-model verdict, what did they go on to do —
 * which verdicts precede held merges and first-pass CI, which
 * precede work that never resolves or still stands empty, and do
 * `failed`/`skipped` reviews hide the same outcome profile as the
 * judged `approve`/`reject` pair or a different one entirely?
 *
 * foldCrossReviewOutcomes is that rollup: one tally per recorded
 * verdict over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports, joined with the retained
 * cross-review tail. It is read-only analysis of evidence already
 * folded; it writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded verdict only: an outcome joins a
 *    cell when `cross_review` is non-null — the fold writes the
 *    evidence only on a recognized `kind:'review'` row, so the
 *    verdict is the recorded-review marker. The cell key is the
 *    standing verdict word verbatim in the producer's closed
 *    vocabulary; the four words partition the cohort — every tallied
 *    outcome contributes to exactly one cell. Jobs whose retained
 *    window recorded no review — never claimed a PR, the PR
 *    attracted no recorded verdict, the review evidence aged out of
 *    the tail, or the ledger was not read — join no cell: the
 *    untallied remainder is the unreviewed cohort, never guessed
 *    onto a verdict.
 *  - The verdict describes the standing PR's newest recorded review,
 *    not the job's final state — a job reviewed `reject` that later
 *    addressed the findings and merged still tallies under `reject`,
 *    so `merge_rate` is the reviewed cohort's realized yield per
 *    verdict — correlation never a causal claim that the verdict
 *    caused the outcome. `failed`/`skipped` are review-process
 *    verdicts, not judgments of the diff: their cells measure what
 *    unjudged or unreviewable work went on to do.
 *  - `at_known` counts the cell's outcomes whose standing review
 *    record carried a parseable `at` — dated evidence a consumer can
 *    weigh for staleness against the merge timeline; an undated
 *    receipt still tallies its verdict but joins no `at_known`, so
 *    the count is coverage, never a rate and never a recency claim.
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
 *    verdict, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most cross-review cells one fold returns. The producer vocabulary
 * is four fixed verdicts; the cap only bounds a pathological ledger
 * or a future vocabulary growth, never the honest labels.
 */
export const CROSS_REVIEW_OUTCOMES_MAX_CELLS = 8;

export interface CrossReviewOutcomeTally {
  /**
   * The recorded cross-model review verdict — the standing
   * `cross_review.outcome` verbatim in the producer's closed
   * approve/reject/failed/skipped vocabulary.
   */
  verdict: string;
  /** Outcomes whose standing PR claim carries this recorded review verdict. */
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
   * receipts still tally their verdict here.
   */
  at_known: number;
}

interface VerdictCell {
  verdict: string;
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
 * verdict across an outcome set. An outcome joins the cell its
 * `cross_review.outcome` names, once — the standing evidence comes
 * from a single newest recognized review row. Cells sort by jobs
 * descending then verdict; the result is capped at
 * CROSS_REVIEW_OUTCOMES_MAX_CELLS with the largest cells kept. Every
 * rate and mean carries its own recorded denominator and stays null
 * when that denominator is zero — unknown never becomes zero.
 */
export function foldCrossReviewOutcomes(outcomes: readonly RouterOutcome[]): CrossReviewOutcomeTally[] {
  const cells = new Map<string, VerdictCell>();
  for (const o of outcomes) {
    if (o.cross_review === null) continue;
    const verdict = o.cross_review.outcome;
    const cell = cells.get(verdict) ?? {
      verdict, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    if (o.cross_review.at !== null) cell.atKnown += 1;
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
      at_known: c.atKnown,
    }));
}
