/**
 * market-reject-outcomes.ts — fold the work market's recorded
 * per-lane rejections on router outcomes into per-(lane, code)
 * tallies.
 *
 * Every ready-row evaluation dispatchd's claim loop runs ends in one
 * work-market.v1 `route_decision` row appended to
 * <runsDir>/metrics/work-market.jsonl (contrib/mac/work_market.py
 * choose(), written through dispatchd's market_metric). Beside the
 * decision-level `reason_codes` the row carries `rejected_lanes` —
 * the market's per-lane refusal record: every lane the market would
 * not run the job on, each entry's `reason_codes` naming the
 * recorded why (`missing_capability`, `tier_unavailable`,
 * `tier_ceiling_exceeded`, `repo_unserved`, `data_class_exceeded`,
 * `local_opt_in_required`, `local_execution_required`,
 * `cost_class_unknown`, `cost_class_exceeded`, `held`,
 * `auth_failed_or_zero_quota`, `quota_exhausted`, `provider_backoff`,
 * `saturated`, the `unavailable` verdicts like
 * `invalid_capability_advertisement`, the `hysteresis_*` holds the
 * residency/move-cap decision appended for would-have-chosen
 * candidates, and `lower_rank` for eligible lanes ranked below the
 * pick). The outcome fold keeps the newest decision's record as
 * `o.market_rejected` — a `{lane, reasons}` list per refused lane,
 * `reasons` null when the entry recorded no usable code list
 * (src/core/router/outcomes.ts).
 *
 * Until now nothing aggregated the refusal record against realized
 * outcomes. `phm router outcomes` prints the collapsed
 * `market_rejected=[lane:code+code;...]` label per job — one job at
 * a time — the market_moves block tallies only the chosen side
 * (preferred → chosen, override and launch fidelity), the
 * market_reasons block tallies only the decision-level
 * `reason_codes`, the hint_blocks block sees only the rejected
 * PREFERRED lane's codes claim-side on solo claims (`batch_claim`
 * rows never carry the field), and `phm fleet unfed` counts
 * per-lane blocking codes fleet-wide with no outcome join — so the
 * refusal-surface question the record exists for went unreported:
 * which lanes did the market refuse, for which recorded causes, and
 * what did those jobs go on to do — do jobs refused from a lane on
 * `quota_exhausted` or `saturated` still merge through another lane
 * at the same rate jobs refused on `lower_rank` alone do, do
 * hysteresis-held refusals precede held merges, and do
 * route-nowhere decisions (every lane refused) ever resolve?
 *
 * foldMarketRejectedOutcomes is that rollup: one tally per recorded
 * (rejected lane, reason code) pair over the caller's outcome set —
 * the retained jobs-ledger window `phm router outcomes` reports,
 * with the market verdicts joined under the market ledger's own
 * read state (market_state/market_truncated). It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded refusal only, verbatim. An outcome
 *    joins a cell for each distinct (lane, code) pair its standing
 *    decision's `market_rejected` list carries — cells overlap by
 *    design, the same rule the market_reasons and hint_blocks folds
 *    keep, since one decision's refusal record honestly evidences
 *    every lane it turned down and every cause it recorded. A
 *    refused lane whose `reasons` stayed unrecorded (`null` — a
 *    missing or all-unrecognizable code list) or recorded empty
 *    (`[]`) joins no cell: the untallied remainder is the
 *    reason-unrecorded refusal cohort, never guessed onto a code.
 *    Outcomes whose standing decision recorded no rejection record
 *    at all (`market_rejected` null — no decision row, an unread
 *    market tail, a conflicting newest timestamp — or a recorded
 *    empty list) join no cell either.
 *  - `chosen` counts the cell's outcomes whose standing decision
 *    also recorded a chosen lane (`market_lane` non-null) — a
 *    coverage count, never a rate. It separates refused-but-routed
 *    jobs (the market picked another lane) from route-nowhere
 *    decisions, whose every-lane refusal reads chosen = 0 by
 *    construction — the count makes that visible rather than
 *    implied.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The refusals describe the job's
 *    newest recorded routing decision — a job refused from a lane
 *    and then merged through another still tallies, so merge_rate
 *    is the refused-cohort's realized yield, correlation never a
 *    causal claim that the refusal caused the outcome.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then lane,
 *    then code, so a refresh re-derives the same list. The
 *    vocabulary is the lane-id cross product with the bounded
 *    reason-code table — open but small in practice — so the cap
 *    keeps the largest cells and drops the tail deterministically.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most market-reject cells one fold returns. The vocabulary is the
 * rejected lane ids crossed with the bounded reason-code table —
 * open, but small in practice (the dispatcher's lane set times a
 * closed cause list) — so the cap only bounds a pathological ledger
 * or vocabulary growth, never the honest cells; sorting keeps the
 * largest.
 */
export const MARKET_REJECT_OUTCOMES_MAX_CELLS = 64;

export interface MarketRejectedOutcomeTally {
  /** The refused lane's recorded id — the `rejected_lanes` entry's `lane` verbatim in the bounded lane-id shape. */
  lane: string;
  /**
   * The recorded refusal cause — the entry's `reason_codes` member
   * verbatim in the bounded lowercase reason-code shape:
   * `missing_capability`, `tier_unavailable`,
   * `tier_ceiling_exceeded`, `repo_unserved`,
   * `data_class_exceeded`, `local_opt_in_required`,
   * `local_execution_required`, `cost_class_unknown`,
   * `cost_class_exceeded`, `held`, `auth_failed_or_zero_quota`,
   * `quota_exhausted`, `provider_backoff`, `saturated`, the
   * `unavailable` verdicts, the `hysteresis_*` holds and
   * `lower_rank`.
   */
  code: string;
  /**
   * Outcomes whose standing decision's rejection record carries
   * this (lane, code) pair — a job joins once per distinct pair it
   * records, so cells overlap by design.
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

interface MarketRejectCell {
  lane: string;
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
 * Pure: tally the recorded per-lane rejections across an outcome
 * set. An outcome joins each distinct (lane, code) pair its
 * `market_rejected` list carries once; cells sort by jobs
 * descending then lane then code and the result is capped at
 * MARKET_REJECT_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and
 * stays null when that denominator is zero — unknown never
 * becomes zero.
 */
export function foldMarketRejectedOutcomes(outcomes: readonly RouterOutcome[]): MarketRejectedOutcomeTally[] {
  const cells = new Map<string, MarketRejectCell>();
  for (const o of outcomes) {
    if (o.market_rejected === null || o.market_rejected.length === 0) continue;
    const joined = new Set<string>();
    for (const entry of o.market_rejected) {
      if (entry.reasons === null) continue;
      for (const code of entry.reasons) {
        const pair = `${entry.lane}\u0000${code}`;
        if (joined.has(pair)) continue;
        joined.add(pair);
        const cell = cells.get(pair) ?? {
          lane: entry.lane, code,
          jobs: 0, chosen: 0, resolved: 0, held: 0, reverted: 0,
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
        cells.set(pair, cell);
      }
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.lane.localeCompare(b.lane) || a.code.localeCompare(b.code))
    .slice(0, MARKET_REJECT_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      lane: c.lane,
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
