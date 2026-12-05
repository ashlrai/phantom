/**
 * market-reason-outcomes.ts — fold the work market's recorded routing
 * rationale on router outcomes into per-reason-code tallies.
 *
 * Every waiting job re-decides each dispatcher tick, and
 * contrib/mac/work_market.py's route_decision receipt records why the
 * newest decision resolved as it did: `reason_codes` carries the
 * decision-level vocabulary — `preferred_lane`/`healthy_capacity`
 * behind a chosen lane, the override codes `resource_fit`/
 * `unknown_preference`/`preferred_lane_fallback` when the market left
 * the declared hint, `hysteresis_launched`/`hysteresis_move_cap`/
 * `hysteresis_minimum_residency` residency and move-cap holds,
 * `hard_down`/`residency_elapsed` prior-pool switches, and the
 * non-routing verdicts `no_runnable_lane`, `invalid_requirements` and
 * dispatchd's appended `global_admission`. The outcome fold joins the
 * newest decision's list onto each router.outcome.v1 record as
 * `o.market_reasons` (src/core/router/outcomes.ts) — deduplicated in
 * the bounded reason-code shape, `[]` for a recorded empty list,
 * `null` when no decision or no usable codes were recorded.
 *
 * Until now nothing aggregated those codes against realized outcomes.
 * `phm fleet unfed`'s decisionOutcomes counts overridden jobs by
 * override reason but joins only the merge/unmerged booleans for its
 * five treatment groups — never per-reason CI, cost or wall — and
 * weight-proposals tallies reason codes per (work_class, lane)
 * proposal group as queue-side diagnostics, not outcome quality. The
 * per-job `market_reasons=[...]` label prints on each outcome row but
 * answers nothing in aggregate: which recorded routing rationales
 * precede held merges and first-pass CI, which precede work that
 * never resolves (`no_runnable_lane`/`global_admission` rows mostly
 * never launch), and whether the market's stated reasons for leaving
 * a hint (`resource_fit` versus `preferred_lane_fallback`) predict
 * different outcomes — the calibration evidence outcome-driven router
 * tuning runs on.
 *
 * foldMarketReasonOutcomes is that rollup: one tally per recorded
 * reason code over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The code is the recorded label only. An outcome joins a cell for
 *    each distinct code its standing `market_reasons` list carries —
 *    a decision routinely records several (`healthy_capacity` plus an
 *    override code, a `hysteresis_*` hold plus the fallback verdict),
 *    so cells overlap by design and `jobs` counts outcomes, not
 *    distinct decisions. Outcomes with `market_reasons` null — no
 *    market decision in the retained window, a cut market tail, or a
 *    decision whose codes all failed the bounded shape — and outcomes
 *    whose recorded list is empty join no cell. The untallied
 *    remainder is the no-recorded-rationale cohort, never guessed
 *    onto a code.
 *  - The code describes the job's NEWEST recorded decision, not
 *    necessarily the attempt that produced the outcome — the same
 *    newest-decision rule every market_* field keeps. A job
 *    re-decided after its launch carries the later rationale; the
 *    tally reports what the recorded evidence says, never a causal
 *    claim about which decision steered the run.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. Non-routing verdicts read honestly:
 *    a `no_runnable_lane` cell's low resolved count is the recorded
 *    capacity failure, not missing evidence.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then code,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most reason-code cells one fold returns. The producer's decision
 * vocabulary is a small closed set (the chosen-lane codes, the three
 * override codes, three hysteresis holds, two pool-switch codes and
 * three non-routing verdicts); the cap only bounds a pathological
 * ledger, never the honest vocabulary.
 */
export const MARKET_REASON_OUTCOMES_MAX_CELLS = 32;

export interface MarketReasonOutcomeTally {
  /** The recorded market reason code — the route_decision row's `reason_codes` entry, verbatim. */
  reason: string;
  /** Outcomes whose standing market decision recorded this code (a job joins once per distinct code it carries). */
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

interface ReasonCell {
  reason: string;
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
 * Pure: tally the recorded market reason codes across an outcome set.
 * An outcome joins each distinct code its `market_reasons` list
 * carries once; cells sort by jobs descending then reason ascending
 * and the result is capped at MARKET_REASON_OUTCOMES_MAX_CELLS with
 * the largest cells kept.
 */
export function foldMarketReasonOutcomes(outcomes: readonly RouterOutcome[]): MarketReasonOutcomeTally[] {
  const cells = new Map<string, ReasonCell>();
  for (const o of outcomes) {
    if (o.market_reasons === null) continue;
    const joined = new Set<string>();
    for (const reason of o.market_reasons) {
      if (joined.has(reason)) continue;
      joined.add(reason);
      const cell = cells.get(reason) ?? {
        reason, jobs: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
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
      cells.set(reason, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, MARKET_REASON_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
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
