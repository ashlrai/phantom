/**
 * lane-override-outcomes.ts — fold the dispatch claim's recorded
 * lane-override reason on router outcomes into per-reason tallies.
 *
 * dispatchd's `claim`/`batch_claim` rows journal the launch's own
 * routing decision beside the lane it ran on: when the newest claim
 * left the job's recorded lane hint, the row spreads the reason the
 * fleet moved it — the work market's `resource_fit` /
 * `unknown_preference` / `preferred_lane_fallback` chooser verdicts
 * on solo claims, the literal `batch_session` when a batch member
 * moved lanes with its session (contrib/mac/dispatchd.py,
 * docs/QUEUE.md). The outcome fold keeps the newest claim's verdict
 * as `o.lane_override` with `o.lane_hint` naming the lane the claim
 * left (src/core/router/outcomes.ts) under the same
 * newest-claim-stands rule the blocking-code join follows: a later
 * claim that ran on its hint clears the pair, rows of every other
 * event leave it alone, the reason joins only in the bounded
 * lowercase code shape and the hint only in the bounded lane shape —
 * an override reason without a recorded hint still joins with
 * `lane_hint` null.
 *
 * The coarser surfaces already exist but none joins the claim-side
 * verdict against realized outcomes: the per-job
 * `lane_override=`/`lane_hint=` labels print on each outcome row,
 * the weight fold tallies the reasons only as per-(work_class, lane)
 * group diagnostics (`lane_overrides_known`/`lane_override_reasons`
 * — counts inside each proposal group's known cohort, never the
 * whole window and never joined to merge, CI, cost or wall
 * evidence), `phm fleet unfed` counts overridden launches fleet-wide
 * without outcomes, and the market-side blocks answer the decision
 * record's own question — `market_moves` tallies the market's
 * preferred→chosen pairs and `market_reasons` its reason codes —
 * while the claim row is the launch record: a later hysteresis
 * release, batch move or lane change can legitimately diverge from
 * the market's pick, so what dispatchd actually did is different
 * evidence. Until now nothing answered the override question the
 * receipts exist for: of the jobs the fleet moved off their hinted
 * lane for `resource_fit` versus `unknown_preference` versus
 * `preferred_lane_fallback` versus `batch_session`, which recorded
 * reasons precede held merges and first-pass CI at what cost and
 * wall — and which precede work that never resolves or still
 * finishes empty?
 *
 * foldLaneOverrideOutcomes is that rollup: one tally per recorded
 * override reason over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The reason is the recorded label only, verbatim from the
 *    producer's bounded lowercase code shape. An outcome joins a
 *    cell when `lane_override` is non-null; outcomes whose newest
 *    claim ran on its hint, whose claim rows aged out of the tail,
 *    or that never recorded a claim join no cell — the untallied
 *    remainder is the on-hint-or-unrecorded cohort, never guessed
 *    onto a reason. The producer's vocabulary is closed today (the
 *    market's three chooser verdicts plus `batch_session`) but the
 *    fold records whatever bounded code a producer wrote, so cells
 *    are not restricted to a closed list.
 *  - `hinted` counts the cell's outcomes whose claim also recorded
 *    the lane it left (`lane_hint` non-null) — a coverage count,
 *    never a rate; consumers join `o.lane_hint` for which lane was
 *    overridden.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The reason describes the job's
 *    newest recorded claim — a job that overrode its hint and then
 *    merged still tallies, so merge_rate is the overridden cohort's
 *    realized yield, correlation never a causal claim that the
 *    override produced the outcome.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most lane-override cells one fold returns. The recorded vocabulary
 * is a handful of codes — the market's `resource_fit` /
 * `unknown_preference` / `preferred_lane_fallback` chooser verdicts
 * and `batch_session` today; the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest reasons.
 */
export const LANE_OVERRIDE_OUTCOMES_MAX_CELLS = 32;

export interface LaneOverrideOutcomeTally {
  /**
   * The recorded override reason — the outcome's standing
   * `lane_override` verbatim in the bounded lowercase code shape:
   * `resource_fit` (capacity-driven move off the hint),
   * `unknown_preference` (the market did not know the hinted lane),
   * `preferred_lane_fallback` (hysteresis-held fallback) or
   * `batch_session` (a batch member moved lanes with its session),
   * plus whatever bounded code a producer records.
   */
  reason: string;
  /** Outcomes in the set whose newest recorded claim left its lane hint for this reason. */
  jobs: number;
  /** Of those, claims that also recorded the lane they left (`lane_hint` non-null) — a coverage count, never a rate. */
  hinted: number;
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

interface LaneOverrideCell {
  reason: string;
  jobs: number;
  hinted: number;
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
 * Pure: tally the standing recorded lane-override reason across an
 * outcome set. Cells sort by jobs descending then reason ascending;
 * the result is capped at LANE_OVERRIDE_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldLaneOverrideOutcomes(outcomes: readonly RouterOutcome[]): LaneOverrideOutcomeTally[] {
  const cells = new Map<string, LaneOverrideCell>();
  for (const o of outcomes) {
    if (o.lane_override === null) continue;
    const cell = cells.get(o.lane_override) ?? {
      reason: o.lane_override, jobs: 0, hinted: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.lane_hint !== null) cell.hinted += 1;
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
    cells.set(o.lane_override, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, LANE_OVERRIDE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
      jobs: c.jobs,
      hinted: c.hinted,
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
