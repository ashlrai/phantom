/**
 * review-load-outcomes.ts — fold the Devin review-gate observations on
 * router outcomes into per-state tallies.
 *
 * The outcome fold joins each job's standing pull request's newest
 * recorded Devin review-gate observation — the review-signals.jsonl
 * `v:1` row src/core/devin/review-signal.ts appends one per
 * `fleetDevinReview` call — onto `o.review_load`
 * (src/core/router/outcomes.ts): `state` is the journaled gate
 * vocabulary (`triggered` — the review gate fired on the observed
 * head — or `refused` — the gate declined; the row then carries no
 * findings by contract), `findings` the recorded devin-bot item count
 * pinned to that observation's headSha (`null` when the findings
 * fetch failed — unknown, never 0), `sampled` the bounded sample's
 * item-body count (≤20 — bodies are untrusted PR text and never
 * journaled) and `at` the observation's own timestamp. This is
 * producer-side load evidence — how much automated review the PR's
 * head attracted — distinct from `cross_review` (the independent
 * cross-model verdict): the gate's own answer to "did this head
 * draw review attention, and how much".
 *
 * Until now nothing joined that gate verdict against realized
 * outcomes. `phm router outcomes` prints the whole observation per
 * job (`review_load=state,findings:N,sampled:M@at`), the weight fold
 * tallies the states only as per-(work_class, lane) group diagnostics
 * (`review_load_known`, `review_load.triggered`/`refused` counts and
 * `findings_mean` inside each proposal group — known-cohort evidence,
 * never an ungrouped verdict), the devin-review-signal backlog folds
 * the journal for recurring refusals and findings-fetch failures
 * without joining outcomes, and the cross-review tally on the sibling
 * surface scores the verdict word, not the gate's load. The per-job
 * label answers nothing in aggregate: of the jobs whose standing PR
 * drew a triggered gate, what share merged held versus reverted,
 * passed CI first try, and at what cost and wall — and does the
 * refused cohort (the gate declining on quota, auth or plan grounds)
 * show the same yield or a different one? The findings count is the
 * load dimension the state word cannot carry: a triggered head with
 * twenty recorded devin-bot items is a different review load than a
 * clean trigger.
 *
 * foldReviewLoadOutcomes is that rollup: one tally per recorded gate
 * state over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The state is the recorded label only, verbatim from the
 *    producer's closed two-value vocabulary. An outcome joins a cell
 *    when `review_load` is non-null; outcomes whose standing PR
 *    recorded no observation — the ledger unread, no canonical PR
 *    claim, or no observation naming that PR — join no cell. The
 *    untallied remainder is the unobserved cohort, never guessed
 *    onto a state.
 *  - The observation describes the PR's newest dated receipt at or
 *    before the standing merge or close verdict — the same
 *    standing-claim rule every PR-joined field keeps — not
 *    necessarily the attempt that produced the outcome. A PR
 *    triggered once and later merged still tallies: its cell's
 *    `merge_rate` is the observed cohort's realized yield,
 *    correlation never a causal claim about which gate state cost
 *    the latency.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - `findings_known` counts the cell's observations whose recorded
 *    findings count is non-null — a `refused` row never carries one
 *    by contract and a `triggered` row whose findings fetch failed
 *    reads null, so the refused cell's `findings_known` stays 0 and
 *    `findings_mean` null — unknown, never a guessed load.
 *    `findings_mean` is the mean recorded devin-bot item count over
 *    `findings_known`, the same figure the weight fold's per-group
 *    `review_load.findings_mean` reports, here over the whole
 *    retained window.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then state,
 *    so a refresh re-derives the same list.
 */
import type { ReviewLoadEvidence, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most review-load cells one fold returns. The producer vocabulary is
 * the closed two-value triggered/refused set; the cap only bounds a
 * pathological ledger, never the honest vocabulary.
 */
export const REVIEW_LOAD_OUTCOMES_MAX_CELLS = 8;

export interface ReviewLoadOutcomeTally {
  /** The recorded gate verdict — the observation row's `state` word, verbatim. */
  state: ReviewLoadEvidence['state'];
  /** Outcomes in the set whose standing PR recorded this gate observation. */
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
  /** Of those, observations whose recorded devin-bot findings count is non-null — a coverage count, never a rate. */
  findings_known: number;
  /** Mean recorded findings count over findings_known; null when none recorded — a refused row never carries one. */
  findings_mean: number | null;
}

interface LoadCell {
  state: ReviewLoadEvidence['state'];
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
  findingsKnown: number;
  findingsSum: number;
}

/**
 * Pure: tally the recorded review-gate states across an outcome set.
 * Cells sort by jobs descending then state ascending; the result is
 * capped at REVIEW_LOAD_OUTCOMES_MAX_CELLS with the largest cells
 * kept.
 */
export function foldReviewLoadOutcomes(outcomes: readonly RouterOutcome[]): ReviewLoadOutcomeTally[] {
  const cells = new Map<ReviewLoadEvidence['state'], LoadCell>();
  for (const o of outcomes) {
    const state = o.review_load?.state;
    if (state === undefined) continue;
    const cell = cells.get(state) ?? {
      state, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      findingsKnown: 0, findingsSum: 0,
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
    const findings = o.review_load?.findings;
    if (findings !== null && findings !== undefined) { cell.findingsKnown += 1; cell.findingsSum += findings; }
    cells.set(state, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.state.localeCompare(b.state))
    .slice(0, REVIEW_LOAD_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      state: c.state,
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
      findings_known: c.findingsKnown,
      findings_mean: c.findingsKnown === 0 ? null : round6(c.findingsSum / c.findingsKnown),
    }));
}
