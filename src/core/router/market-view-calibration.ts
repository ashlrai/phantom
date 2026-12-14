/**
 * market-view-calibration.ts — fold the work market's recorded
 * per-lane yield/empty estimates on router outcomes into per-lane
 * calibration tallies.
 *
 * Every route_decision row dispatchd's claim loop writes to
 * metrics/work-market.jsonl carries `ranking_inputs` — the
 * lane_view() snapshot choose() sorted the eligible lanes on at that
 * instant (contrib/mac/work_market.py): each lane's recorded
 * `empty_rate`/`yield_rate` (the fleet's own finish-derived and
 * host-adaptive estimates, [0, 1] fractions the market treats as
 * probabilities). The outcome fold joins each job's newest decision
 * row and attaches the entry for the lane that actually ran the job
 * as `o.market_view` (src/core/router/outcomes.ts), so every outcome
 * already carries the market's decision-time estimate for the
 * executor that produced it.
 *
 * foldMarketViewOutcomes (market-view-outcomes.ts) answers the
 * pooled dose-response question — band every recorded figure and
 * tally realized outcomes per band — but it cannot see per-lane
 * bias: lane A reading yield 0.9 while realizing 0.5 and lane B
 * reading 0.4 while realizing 0.6 land in different bands yet cancel
 * in the pooled read, and a lane whose estimate is systematically
 * wrong keeps ranking on it every tick. foldMarketViewCalibration is
 * the per-lane check: for each lane, pair every recorded estimate
 * with the outcome that actually landed and score the estimate as
 * the probability the market treats it as — Brier score plus the
 * signed mean gap between estimate and realized rate.
 *
 * The signals folded are the two the market's own sort reads as
 * quality fractions:
 *  - `yield_rate` — the lane's recorded merge-yield estimate, scored
 *    against the outcome's held-merge verdict (merged === true with
 *    reverted !== true, the weight fold's held convention; a merge
 *    recorded as reverted scores 0, an unresolved merged:null job
 *    scores nothing).
 *  - `empty_rate` — the lane's recorded empty-finish fraction, scored
 *    against the outcome's recorded empty-diff verdict (`empty`
 *    non-null on a finish row; empty === true scores 1).
 * `latency_s`, `cost_class`, `posture`, `utilization` and the
 * quota-window signals (`advisory_utilization`, `deadline_lead_s`,
 * `spend_down_projected_unused_pct`) stay out:
 * latency_s is a model-latency estimate, not a probability, and wall
 * time is not its outcome; the labels carry no numeric estimate to
 * score, and the quota-window figures describe capacity timing,
 * not a lane-quality probability. The pooled dose-response fold
 * still bands all nine.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - Read-only analysis of evidence already folded; the fold writes
 *    nothing, reads no ledger and touches no network. It takes the
 *    caller's outcome set — the retained jobs-ledger window — so its
 *    coverage bound is that window, stated by the caller.
 *  - The estimate and the outcome must both be recorded. A lane's
 *    `*_scored` count covers only outcomes whose market_view carried
 *    the signal AND whose realized verdict is non-null; outcomes
 *    with market_view null — no resolved decision, no standing lane,
 *    a lane the decision never named, or a decision without
 *    ranking_inputs — join no lane at all. Unknown never counts and
 *    never becomes zero.
 *  - `*_brier` is the mean squared error of the recorded estimate
 *    against the realized binary verdict over the scored subset —
 *    the proper scoring rule for the [0, 1] probability the market
 *    ranks on — and stays null when nothing scored. `*_gap` is the
 *    signed mean recorded estimate minus realized rate over the same
 *    scored subset: positive means the market overestimates the
 *    lane, negative underestimates. Both null at zero coverage.
 *  - The lane label is the recorded `market_view.lane` — the lane
 *    the view describes and the outcome's standing lane at join
 *    time — never a guess. A job re-routed after its newest
 *    decision keeps that decision's view of its standing lane.
 *  - The estimate is decision-time market evidence about the
 *    executor — correlation, never a causal claim that the reading
 *    produced the outcome, and a trailing host-adaptive figure
 *    rather than a forecast the fleet controls.
 *  - Deterministic order: lanes sort alphabetically; the result is
 *    capped at MARKET_VIEW_CALIBRATION_MAX_LANES — the fleet's lane
 *    vocabulary is small and the cap only bounds a pathological
 *    ledger or future growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most per-lane calibration rows one fold returns. The fleet's lane
 * vocabulary is a handful of executor ids; the cap only guards a
 * pathological ledger or future vocabulary growth, never the honest
 * lanes.
 */
export const MARKET_VIEW_CALIBRATION_MAX_LANES = 64;

/**
 * One lane's decision-time market-view estimates scored against the
 * realized outcomes of the jobs that lane ran. Every rate and score
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export interface MarketViewLaneCalibration {
  /** The lane the joined market views describe — the outcome's standing lane at join time. */
  lane: string;
  /** Outcome-signal memberships carrying a market_view for this lane. */
  jobs: number;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those memberships, outcomes whose market_view recorded a yield_rate figure. */
  yield_known: number;
  /** Mean recorded yield_rate over yield_known; null when none recorded. */
  yield_mean: number | null;
  /** Of those memberships, outcomes with both a recorded yield_rate and a resolved merge verdict — the scored pairs. */
  yield_scored: number;
  /** Of the scored pairs, held merges — the realized binary outcome the estimate is scored against. */
  yield_held: number;
  /** Mean (yield_rate - held)^2 over yield_scored; null when yield_scored is 0. */
  yield_brier: number | null;
  /** Mean recorded yield_rate over yield_scored minus the realized held rate over the same pairs; null when yield_scored is 0. Positive overestimates, negative underestimates. */
  yield_gap: number | null;
  /** Of those memberships, outcomes whose market_view recorded an empty_rate figure. */
  empty_known: number;
  /** Mean recorded empty_rate over empty_known; null when none recorded. */
  empty_mean: number | null;
  /** Of those memberships, outcomes with both a recorded empty_rate and a recorded empty-diff verdict (`empty` non-null) — the scored pairs. */
  empty_scored: number;
  /** Of the scored pairs, finishes recorded as producing no diff (`empty === true`). */
  empty_realized: number;
  /** Mean (empty_rate - empty)^2 over empty_scored; null when empty_scored is 0. */
  empty_brier: number | null;
  /** Mean recorded empty_rate over empty_scored minus the realized empty rate over the same pairs; null when empty_scored is 0. Positive overestimates, negative underestimates. */
  empty_gap: number | null;
}

interface LaneCell {
  lane: string;
  jobs: number;
  resolved: number;
  held: number;
  reverted: number;
  yieldKnown: number;
  yieldSum: number;
  yieldScored: number;
  yieldScoredHeld: number;
  yieldScoredSum: number;
  yieldBrierSum: number;
  emptyKnown: number;
  emptySum: number;
  emptyScored: number;
  emptyScoredEmpty: number;
  emptyScoredSum: number;
  emptyBrierSum: number;
}

const newCell = (lane: string): LaneCell => ({
  lane, jobs: 0, resolved: 0, held: 0, reverted: 0,
  yieldKnown: 0, yieldSum: 0, yieldScored: 0, yieldScoredHeld: 0, yieldScoredSum: 0, yieldBrierSum: 0,
  emptyKnown: 0, emptySum: 0, emptyScored: 0, emptyScoredEmpty: 0, emptyScoredSum: 0, emptyBrierSum: 0,
});

/** The held-merge binary verdict the yield estimate is scored against; null when the merge verdict is unrecorded. */
const heldVerdict = (o: RouterOutcome): number | null => {
  if (o.merged === null) return null;
  return o.merged === true && o.reverted !== true ? 1 : 0;
};

/**
 * Pure: score each lane's recorded market-view yield/empty estimates
 * against the realized outcomes of the jobs that lane ran. An outcome
 * joins its `market_view.lane`'s cell once; inside the cell each
 * signal scores only the pairs where both the estimate and the
 * realized verdict are recorded. Every rate, Brier and gap carries
 * its own denominator and stays null at zero coverage. Lanes sort
 * alphabetically and the result caps at
 * MARKET_VIEW_CALIBRATION_MAX_LANES.
 */
export function foldMarketViewCalibration(outcomes: readonly RouterOutcome[]): MarketViewLaneCalibration[] {
  const cells = new Map<string, LaneCell>();
  for (const o of outcomes) {
    const view = o.market_view;
    // `== null` covers the absent key too: hand-built outcome records
    // in older suites predate the field and leave it undefined, which
    // reads the same as the recorded-null the fold emits.
    if (view == null) continue;
    const cell = cells.get(view.lane) ?? newCell(view.lane);
    cell.jobs += 1;
    const held = heldVerdict(o);
    if (o.merged !== null) {
      cell.resolved += 1;
      if (o.merged) {
        if (o.reverted === true) cell.reverted += 1;
        else cell.held += 1;
      }
    }
    if (view.yield_rate !== null) {
      cell.yieldKnown += 1;
      cell.yieldSum += view.yield_rate;
      if (held !== null) {
        cell.yieldScored += 1;
        cell.yieldScoredSum += view.yield_rate;
        cell.yieldBrierSum += (view.yield_rate - held) ** 2;
        if (held === 1) cell.yieldScoredHeld += 1;
      }
    }
    if (view.empty_rate !== null) {
      cell.emptyKnown += 1;
      cell.emptySum += view.empty_rate;
      if (o.empty !== null) {
        cell.emptyScored += 1;
        cell.emptyScoredSum += view.empty_rate;
        const realized = o.empty ? 1 : 0;
        cell.emptyBrierSum += (view.empty_rate - realized) ** 2;
        if (realized === 1) cell.emptyScoredEmpty += 1;
      }
    }
    cells.set(view.lane, cell);
  }
  return [...cells.values()]
    .sort((a, b) => a.lane.localeCompare(b.lane))
    .slice(0, MARKET_VIEW_CALIBRATION_MAX_LANES)
    .map((c) => ({
      lane: c.lane,
      jobs: c.jobs,
      resolved: c.resolved,
      held: c.held,
      reverted: c.reverted,
      merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
      yield_known: c.yieldKnown,
      yield_mean: c.yieldKnown === 0 ? null : round6(c.yieldSum / c.yieldKnown),
      yield_scored: c.yieldScored,
      yield_held: c.yieldScoredHeld,
      yield_brier: c.yieldScored === 0 ? null : round6(c.yieldBrierSum / c.yieldScored),
      yield_gap: c.yieldScored === 0 ? null : round6(c.yieldScoredSum / c.yieldScored - c.yieldScoredHeld / c.yieldScored),
      empty_known: c.emptyKnown,
      empty_mean: c.emptyKnown === 0 ? null : round6(c.emptySum / c.emptyKnown),
      empty_scored: c.emptyScored,
      empty_realized: c.emptyScoredEmpty,
      empty_brier: c.emptyScored === 0 ? null : round6(c.emptyBrierSum / c.emptyScored),
      empty_gap: c.emptyScored === 0 ? null : round6(c.emptyScoredSum / c.emptyScored - c.emptyScoredEmpty / c.emptyScored),
    }));
}
