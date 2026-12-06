/**
 * market-reason-outcomes.ts — fold the work market's recorded
 * route_decision reason codes on router outcomes into per-code
 * tallies.
 *
 * Every ready-row evaluation dispatchd's claim loop runs ends in one
 * work-market.v1 `route_decision` row appended to
 * <runsDir>/metrics/work-market.jsonl (contrib/mac/work_market.py
 * choose(), written through dispatchd's market_metric). Each row's
 * `reason_codes` records the market's own verdict for why it decided
 * as it did: `preferred_lane` or `healthy_capacity` behind a chosen
 * lane, the override causes `resource_fit`/`unknown_preference`/
 * `preferred_lane_fallback` when the pick left the declared hint,
 * `hysteresis_launched`/`hysteresis_move_cap`/
 * `hysteresis_minimum_residency` residency and move-cap holds,
 * `hard_down`/`residency_elapsed` prior-pool switches, and
 * `no_runnable_lane`/`global_admission`/`invalid_requirements` when
 * the market routed the job nowhere. The outcome fold keeps the
 * newest decision's list as `o.market_reasons`
 * (src/core/router/outcomes.ts) under the same newest-decision rule
 * the work_class join follows: entries join only in the bounded
 * lowercase reason-code shape, deduplicated in recorded order and
 * capped; a recorded empty list stays `[]` while a missing or
 * all-unrecognizable list reads as unrecorded (`null`), and a
 * conflicting newest timestamp leaves every market field null.
 *
 * The coarser surfaces already exist: the per-job
 * `market_reasons=[...]` label prints on each outcome row, the
 * weight fold tallies the codes only inside its unknown-cohort
 * diagnostics (`unknown_market_reasons`) — never joined to realized
 * outcomes — and the market-ranking backlog folds the decision
 * rows' `ranking_inputs` quality signals into recurrence items
 * without touching outcomes at all. Until now nothing answered the
 * decision-code question the receipts exist for: of the jobs the
 * market routed citing preferred_lane versus healthy_capacity
 * versus hysteresis holds versus an override cause, which recorded
 * codes precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty — and does a
 * capacity-driven or hysteresis-held routing yield the same as a
 * hint-honored one?
 *
 * foldMarketReasonOutcomes is that rollup: one tally per recorded
 * reason code over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports, with the market
 * verdicts joined under the market ledger's own read state
 * (market_state/market_truncated). It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The code is the recorded label only, verbatim from the market's
 *    bounded reason-code shape. An outcome joins a cell for each
 *    distinct code its standing decision's list carries — cells
 *    overlap by design, the same rule the lane_hint_blocked_by fold
 *    keeps, since a decision citing several causes honestly
 *    evidences each. Jobs whose standing decision recorded no
 *    usable code list (`market_reasons` null — no decision row, an
 *    unread market tail, a conflicting newest timestamp — or a
 *    recorded empty list) join no cell; the untallied remainder is
 *    the no-recorded-reason cohort, never guessed onto a code.
 *  - `chosen` counts the cell's outcomes whose standing decision
 *    also recorded a chosen lane (`market_lane` non-null) — a
 *    coverage count, never a rate; consumers join `o.market_lane`
 *    for which lane the market picked and `o.market_preferred`
 *    for the hint it evaluated. The unrouted codes
 *    (`no_runnable_lane`, `global_admission`,
 *    `invalid_requirements`) read chosen ≈ 0 by construction —
 *    the count makes that visible rather than implied.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The codes describe the job's
 *    newest recorded routing decision — a job the market routed
 *    with hysteresis holds and that then merged still tallies, so
 *    merge_rate is the cited-cause cohort's realized yield,
 *    correlation never a causal claim about the routing.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then code,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most market-reason cells one fold returns. The decision row's
 * reason-code vocabulary is a bounded table of roughly fourteen
 * codes (`preferred_lane`, `healthy_capacity`, the three override
 * causes, three `hysteresis_*` holds, `hard_down`,
 * `residency_elapsed`, `no_runnable_lane`, `global_admission`,
 * `invalid_requirements`); the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest codes.
 */
export const MARKET_REASON_OUTCOMES_MAX_CELLS = 32;

export interface MarketReasonOutcomeTally {
  /**
   * The recorded reason code — the decision's `reason_codes`
   * entry verbatim in the bounded lowercase reason-code shape:
   * `preferred_lane`/`healthy_capacity` behind a chosen lane, the
   * `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * override causes, `hysteresis_launched`/`hysteresis_move_cap`/
   * `hysteresis_minimum_residency` holds, `hard_down`/
   * `residency_elapsed` prior-pool switches, and
   * `no_runnable_lane`/`global_admission`/`invalid_requirements`
   * unrouted verdicts.
   */
  code: string;
  /**
   * Outcomes whose standing decision's reason-code list carries
   * this code — a job joins once per distinct code it records, so
   * cells overlap by design.
   */
  jobs: number;
  /** Of those, decisions that also recorded a chosen lane (`market_lane` non-null) — a coverage count, never a rate. */
  chosen: number;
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

interface MarketReasonCell {
  code: string;
  jobs: number;
  chosen: number;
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
 * Pure: tally the recorded route_decision reason codes across an
 * outcome set. An outcome joins each distinct code its
 * `market_reasons` list carries once; cells sort by jobs
 * descending then code ascending and the result is capped at
 * MARKET_REASON_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and
 * stays null when that denominator is zero — unknown never
 * becomes zero.
 */
export function foldMarketReasonOutcomes(outcomes: readonly RouterOutcome[]): MarketReasonOutcomeTally[] {
  const cells = new Map<string, MarketReasonCell>();
  for (const o of outcomes) {
    if (o.market_reasons === null || o.market_reasons.length === 0) continue;
    const joined = new Set<string>();
    for (const code of o.market_reasons) {
      if (joined.has(code)) continue;
      joined.add(code);
      const cell = cells.get(code) ?? {
        code, jobs: 0, chosen: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      };
      cell.jobs += 1;
      if (o.market_lane !== null) cell.chosen += 1;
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
      cells.set(code, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.code.localeCompare(b.code))
    .slice(0, MARKET_REASON_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      code: c.code,
      jobs: c.jobs,
      chosen: c.chosen,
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
