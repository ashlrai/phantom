/**
 * market-move-outcomes.ts — fold the work market's recorded routing
 * decisions on router outcomes into per-move tallies.
 *
 * The work market journals a `work-market.v1` `route_decision` row
 * per job it places: `preferred_lane` is the job's declared hint it
 * evaluated (null inside a recorded decision means open work),
 * `chosen_lane` is the lane it decided to send the job to (null
 * inside a recorded decision means it routed nowhere —
 * `no_runnable_lane`, `global_admission` or
 * `invalid_requirements`), `override.reason` names why it moved off
 * the hint, `reason_codes` says why the decision resolved as it did
 * and `rejected_lanes` carries the per-lane why (docs/QUEUE.md). The
 * outcome fold keeps the newest decision's verdict as
 * `o.market_preferred`/`o.market_lane`/`o.market_override`/
 * `o.market_reasons`/`o.market_rejected`
 * (src/core/router/outcomes.ts): decision-side intent, explicitly
 * not the launch record — the claim rows' `lane` is where the job
 * actually ran, and a later hysteresis release, batch move or lane
 * change can legitimately diverge from the market's pick.
 *
 * Until now nothing joined that recorded move to realized outcomes.
 * `phm router outcomes` prints the five labels per job, the weight
 * fold tallies `market_reasons` codes only as per-group diagnostics
 * without outcomes, and `phm fleet unfed` counts hinted→chosen pairs
 * fleet-wide — again without merge, CI, cost or wall evidence — so
 * the calibration question the decision record exists for went
 * unreported: of the jobs the market sent hint→lane, which recorded
 * moves precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty, do the market's own
 * override reasons perform differently from hint-confirming picks,
 * and how often does the fleet run a job the market routed nowhere?
 *
 * foldMarketMoveOutcomes is that rollup: one tally per recorded
 * (market_preferred → market_lane) pair over the caller's outcome
 * set — the retained jobs-ledger window `phm router outcomes`
 * reports. It is read-only analysis of evidence already folded; it
 * writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded decision only, verbatim. An outcome
 *    joins a cell when its standing decision recorded any market
 *    verdict — a non-null `market_lane`, `market_preferred`,
 *    `market_override`, `market_reasons` or `market_rejected`, the
 *    same newest-decision presence test the field docs keep. A
 *    recorded decision that routed nowhere still tallies — its
 *    chosen half reads null inside the cell — as does an open-hint
 *    decision (`preferred` null) that chose a lane; the (null →
 *    null) cell collects recorded decisions with neither half
 *    named. Outcomes whose job the market never decided — no
 *    route_decision row, an unread market ledger, or a row whose
 *    every verdict field stayed unrecorded — join no cell: the
 *    untallied remainder is the no-decision cohort, never guessed
 *    onto a pair.
 *  - `overridden` counts the cell's decisions that also recorded an
 *    override reason — the market's own verdict that it moved off
 *    the recorded hint (`resource_fit`, `unknown_preference`,
 *    `preferred_lane_fallback`). It is a coverage count of recorded
 *    reasons, never a rate, and it stays meaningful on cells whose
 *    preferred half is null (an override can record against open
 *    work).
 *  - `landed`/`diverged`/`ran_anyway` measure decision-vs-launch
 *    fidelity, each a coverage count over the cell's jobs:
 *    `landed` counts outcomes whose standing claim lane equals the
 *    market's chosen lane (both recorded, so chosen non-null);
 *    `diverged` counts outcomes whose standing lane is a different
 *    recorded lane; `ran_anyway` counts outcomes the market routed
 *    nowhere (chosen null) whose job still ran on a recorded lane.
 *    An outcome whose lane stayed unrecorded — never claimed, or a
 *    dialect that journals no lane — counts in none of them: the
 *    remainder is the lane-unrecorded cohort, never guessed.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then the
 *    recorded pair with null halves first, so a refresh re-derives
 *    the same list. The vocabulary is open — lane ids cross product
 *    with their null halves — so the cap keeps the largest cells
 *    and drops the tail deterministically.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most market-move cells one fold returns. The pair vocabulary is
 * the lane-id cross product plus its null halves — open, but small
 * in practice — so the cap only bounds a pathological ledger or
 * vocabulary growth, never the honest cells; sorting keeps the
 * largest.
 */
export const MARKET_MOVE_OUTCOMES_MAX_CELLS = 128;

export interface MarketMoveOutcomeTally {
  /** The decision's recorded `preferred_lane` — the evaluated hint; null for open work or an unrecorded hint inside a recorded decision. */
  market_preferred: string | null;
  /** The decision's recorded `chosen_lane` — where the market sent the job; null when the recorded decision routed nowhere. */
  market_lane: string | null;
  /** Outcomes in the set whose standing decision recorded this pair. */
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
  /** Of those, decisions that also recorded an override reason. */
  overridden: number;
  /** Of those, outcomes whose standing claim lane equals the market's chosen lane. */
  landed: number;
  /** Of those, outcomes whose standing claim lane is a different recorded lane than the market's choice. */
  diverged: number;
  /** Of those, outcomes the market routed nowhere (chosen null) whose job still ran on a recorded lane. */
  ran_anyway: number;
}

interface MarketMoveCell {
  market_preferred: string | null;
  market_lane: string | null;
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
  overridden: number;
  landed: number;
  diverged: number;
  ranAnyway: number;
}

const newCell = (preferred: string | null, lane: string | null): MarketMoveCell => ({
  market_preferred: preferred, market_lane: lane,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0, overridden: 0, landed: 0, diverged: 0, ranAnyway: 0,
});

/** Whether the outcome's standing route_decision recorded any market verdict at all. */
const hasDecision = (o: RouterOutcome): boolean =>
  o.market_lane !== null || o.market_preferred !== null ||
  o.market_override !== null || o.market_reasons !== null || o.market_rejected !== null;

/**
 * Pure: tally the recorded market routing moves across an outcome
 * set. An outcome joins the cell its standing decision's
 * (market_preferred → market_lane) pair keys — both halves verbatim,
 * nulls included — once, since every market_* field folds from the
 * same newest route_decision row. Cells sort by jobs descending,
 * then the recorded pair with null halves first; the result is
 * capped at MARKET_MOVE_OUTCOMES_MAX_CELLS. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldMarketMoveOutcomes(outcomes: readonly RouterOutcome[]): MarketMoveOutcomeTally[] {
  const cells = new Map<string, MarketMoveCell>();
  for (const o of outcomes) {
    if (!hasDecision(o)) continue;
    const key = `${o.market_preferred ?? ''}\u0000${o.market_lane ?? ''}`;
    const cell = cells.get(key) ?? newCell(o.market_preferred, o.market_lane);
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
    if (o.market_override !== null) cell.overridden += 1;
    if (o.market_lane !== null) {
      if (o.lane === o.market_lane) cell.landed += 1;
      else if (o.lane !== null) cell.diverged += 1;
    } else if (o.lane !== null) {
      cell.ranAnyway += 1;
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) =>
      b.jobs - a.jobs ||
      (a.market_preferred ?? '').localeCompare(b.market_preferred ?? '') ||
      (a.market_lane ?? '').localeCompare(b.market_lane ?? ''))
    .slice(0, MARKET_MOVE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      market_preferred: c.market_preferred,
      market_lane: c.market_lane,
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
      overridden: c.overridden,
      landed: c.landed,
      diverged: c.diverged,
      ran_anyway: c.ranAnyway,
    }));
}
