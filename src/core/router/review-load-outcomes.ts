/**
 * review-load-outcomes.ts — fold the standing pull request's newest
 * recorded Devin review-gate observation on router outcomes into
 * per-(state, findings-cohort) tallies.
 *
 * The merge autopilot's `fleetDevinReview` gate call is journaled once
 * per observation to <ashlr>/devin/review-signals.jsonl
 * (src/core/devin/review-signal.ts): `v:1` rows carrying the gate's
 * `triggered`/`refused` state, the devin-ai-integration[bot] item
 * count pinned to the observed head (`findingsCount` — null when the
 * findings fetch failed, never 0; a `refused` observation never reads
 * findings at all), the bounded sample size (`findingsSampled`, ≤20 —
 * item bodies are untrusted PR text and never journaled) and the
 * observation's `at`. The outcome fold keeps each PR's newest dated
 * observation at or before the standing merge or close verdict and
 * joins it as `o.review_load` (ReviewLoadEvidence,
 * src/core/router/outcomes.ts) through the job's unambiguous
 * canonical PR claim, under the same review-signal ledger health
 * (`review_signal_state`/`review_signal_truncated`) the
 * cross_review join shares. Every joined record is a real gate
 * observation, so `review_load` non-null is itself recorded
 * review-load evidence.
 *
 * The coarser surfaces already exist: the per-job `review_load=`
 * label prints the whole observation on each outcome row, the
 * `phm devin signals` report (devin.review-signal-report.v1)
 * aggregates the raw journal per producer tuple and per repository
 * without joining realized job outcomes, the weight fold tallies
 * the load only as per-(work_class, lane) group evidence
 * (`review_load_known` coverage counts and the
 * `review_load` {triggered, refused, findings_mean} diagnostic) —
 * counts inside proposal groups, never per-cohort outcome
 * tallies — and the sibling cross_reviews block scores the
 * independent cross-model VERDICT, a different producer's answer
 * for the same PRs. Until now nothing answered the load question
 * the observations exist for: of the jobs whose standing PR's
 * newest gate observation fired clean (zero bot items), fired with
 * recorded findings, fired but lost the findings fetch, or was
 * refused outright, which cohorts precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty — and does a findings-bearing Devin review
 * predict the same outcome profile a clean one does?
 *
 * foldReviewLoadOutcomes is that rollup: one tally per recorded
 * (state, findings-cohort) cell over the caller's outcome set —
 * the retained jobs-ledger window `phm router outcomes` reports.
 * It is read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cell is the recorded observation only, verbatim from the
 *    joined ReviewLoadEvidence. An outcome joins exactly one cell
 *    — the fold keeps a single newest observation per job, so the
 *    cells partition the review_load-known cohort like
 *    cross_reviews' verdicts do. The vocabulary is closed at four
 *    cells: `refused` (the gate declined — its contract never
 *    reads findings, so the band is `not_fetched`, distinct from
 *    a failed fetch), `triggered`/`clean` (the fetch recorded
 *    zero bot items), `triggered`/`findings` (the fetch recorded
 *    one or more) and `triggered`/`unknown` (the fetch failed —
 *    findingsCount null, the producer's own unknown-stays-null
 *    verdict). Outcomes with `review_load` null — no claimed PR,
 *    no qualifying observation for it, an unread or cut
 *    review-signal tail — join no cell; the untallied remainder
 *    is the unobserved cohort, never guessed onto a cell.
 *  - The observation describes the standing PR's newest recorded
 *    gate call pinned to one head, not necessarily the attempt
 *    that produced the outcome: a PR reviewed clean on an early
 *    head that later drew findings still tallies under its
 *    standing (newest) observation, and a `refused` verdict covers
 *    whatever DevinPrReviewReason the journal row carried — the
 *    outcome evidence keeps no reason field, so refused cohorts
 *    are never split by cause here. merge_rate is therefore the
 *    recorded cohort's realized yield, correlation never a causal
 *    claim that the review load caused the outcome.
 *  - `findings_known`/`findings_mean` report the exact mean of the
 *    recorded devin-bot item count over the cell members whose
 *    observation carried one — a coverage count and mean pair like
 *    every other figure, never a rate. `clean` members record 0
 *    and `findings` members record their count, so both cells
 *    carry findings_known === jobs by construction; `unknown`
 *    (failed fetch) and `refused` (never fetched) members record
 *    null and join no findings_known — the fetch-failure cohort
 *    stays visible as its own cell rather than diluting a mean.
 *    `sampled` (the bounded item-body sample, ≤20 and always
 *    min(count, 20) on a successful fetch) adds nothing the count
 *    does not already say and never tallies.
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
 *    `wall_s_mean` by `wall_known`, `empty_rate` by `empty_known`
 *    and `findings_mean` by `findings_known` — each null when its
 *    denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    state then band, so a refresh re-derives the same list. The
 *    result is capped at REVIEW_LOAD_OUTCOMES_MAX_CELLS; the
 *    vocabulary is closed at four cells, the cap only bounds a
 *    pathological ledger or future vocabulary growth.
 */
import type { ReviewLoadEvidence, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most review-load cells one fold returns. The vocabulary is
 * closed — two gate states over the findings fetch's own
 * clean/findings/unknown/not_fetched boundary — so the cap only
 * guards a pathological ledger or a future vocabulary growth,
 * never the honest cells.
 */
export const REVIEW_LOAD_OUTCOMES_MAX_CELLS = 8;

/**
 * The recorded findings cohort inside a gate state — derived only
 * from the observation's own contract, never an invented
 * threshold. On `triggered` rows `clean` is a recorded zero bot
 * item count, `findings` a recorded count of one or more and
 * `unknown` the failed fetch (findingsCount null — unknown stays
 * unknown, never zero). On `refused` rows the gate declined before
 * any fetch, so the band is `not_fetched` — the producer's
 * contract keeps findingsCount null and findingsSampled 0 there,
 * which is "never measured", not "measured and failed".
 */
export type ReviewLoadBand = 'clean' | 'findings' | 'unknown' | 'not_fetched';

/**
 * The (state, band) cell an outcome's standing review_load
 * observation joins. `state` is the gate verdict verbatim in the
 * producer's closed triggered/refused vocabulary; `band` is the
 * findings cohort above — `not_fetched` on every `refused` cell by
 * construction.
 */
export interface ReviewLoadCellKey {
  state: string;
  band: ReviewLoadBand;
}

export interface ReviewLoadOutcomeTally {
  /** The recorded Devin review-gate state — 'triggered' or 'refused'. */
  state: string;
  /** The recorded findings cohort inside the state — see ReviewLoadBand. */
  band: ReviewLoadBand;
  /** Outcomes whose standing PR's newest gate observation lands in this cell. */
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
   * Of those, outcomes whose standing observation recorded a
   * devin-bot item count (`findings` non-null) — clean and findings
   * cells carry it for every member, the fetch-failed and refused
   * cohorts for none. A coverage count, never a rate.
   */
  findings_known: number;
  /** Mean recorded devin-bot item count over findings_known; null when none recorded. */
  findings_mean: number | null;
}

interface ReviewLoadCell {
  state: string;
  band: ReviewLoadBand;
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
 * The cell key an outcome's standing observation lands in — the
 * recorded state verbatim and the findings cohort derived only
 * from the observation's own contract fields.
 */
function reviewLoadCellKey(rl: ReviewLoadEvidence): ReviewLoadCellKey {
  if (rl.state === 'refused') return { state: rl.state, band: 'not_fetched' };
  if (rl.findings === null) return { state: rl.state, band: 'unknown' };
  return { state: rl.state, band: rl.findings === 0 ? 'clean' : 'findings' };
}

/**
 * Pure: tally the recorded Devin review-gate observations across an
 * outcome set. An outcome joins the cell its standing `review_load`
 * names, once — the fold keeps a single newest observation per job,
 * so the four closed cells partition the review_load-known cohort.
 * Cells sort by jobs descending then state then band; the result is
 * capped at REVIEW_LOAD_OUTCOMES_MAX_CELLS with the largest cells
 * kept. Every rate and mean carries its own recorded denominator
 * and stays null when that denominator is zero — unknown never
 * becomes zero.
 */
export function foldReviewLoadOutcomes(outcomes: readonly RouterOutcome[]): ReviewLoadOutcomeTally[] {
  const cells = new Map<string, ReviewLoadCell>();
  for (const o of outcomes) {
    const rl = o.review_load;
    if (rl === null) continue;
    const key = reviewLoadCellKey(rl);
    const mapKey = `${key.state}${key.band}`;
    const cell = cells.get(mapKey) ?? {
      state: key.state, band: key.band,
      jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    // A recorded count exists only where the gate fetched findings —
    // a 'refused' observation never reads them, so its count stays
    // unknown even if a malformed record claims one.
    if (rl.findings !== null && rl.state !== 'refused') {
      cell.findingsKnown += 1;
      cell.findingsSum += rl.findings;
    }
    cells.set(mapKey, cell);
  }
  return [...cells.values()]
    .sort((a, b) => (b.jobs - a.jobs) || a.state.localeCompare(b.state) || a.band.localeCompare(b.band))
    .slice(0, REVIEW_LOAD_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      state: c.state,
      band: c.band,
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
