/**
 * tier-outcomes.ts — fold the recorded queue tier on router outcomes into
 * per-tier verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `tier` on every jobs.jsonl
 * row it writes for a job — the router-queue line's `tier=` cell copied
 * onto enqueue/claim/launch/skip/defer/outcome/task_outcome rows alike —
 * and the outcome fold carries the newest recognized value as `o.tier`
 * (src/core/router/outcomes.ts). The tier is the queue's scope-budget
 * axis: docs/QUEUE.md pins `frontier`/`work`/`mid`/`fast` to session
 * budgets of 40 files / 600 changed lines down to 2 / 80, so the tier a
 * job launched under is the fleet's own statement of how much work it
 * expected the job to carry.
 *
 * `phm router outcomes` prints the tier per job and its `arms`/`models`
 * blocks roll up the recorded experiment labels and launch models — but
 * until now nothing aggregated the tier itself. Every existing consumer
 * uses tier only as a secondary key: lane-auto-score's
 * (lane, tier, work_class, model) index answers "which model inside
 * this cell", the fleet outcome-metrics `byModelTier` groups feed
 * per-model cost hints, and the dispatcher's admission ranker keys its
 * merge-rate prior on (job-prefix, tier, lane) cohorts — none of them
 * answers the calibration question the tier exists for: does each
 * tier's recorded scope budget actually produce held merges, first-pass
 * CI and diffs at the rate the budget implies, or does one tier burn
 * sessions finishing empty while another hoards mergeable work?
 *
 * foldTierOutcomes is that rollup: one tally per recorded tier over the
 * caller's outcome set — the retained jobs-ledger window `phm router
 * outcomes` reports. It is read-only analysis of evidence already
 * folded; it writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The tier is the recorded label only. An outcome joins a cell when
 *    `tier` is non-null; outcomes whose tier stayed unrecorded
 *    contribute to no cell — the untallied remainder is the unlabeled
 *    cohort, never guessed onto a tier.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null); `merge_rate`
 *    is held merges over resolved and stays null when no verdict was
 *    recorded — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero, matching the
 *    RouterWeightEvidence convention. `empty` counts finishes recorded
 *    as producing no diff (`empty === true` on the finish row's
 *    recorded verdict) — the tier-relevant waste signal merge_rate
 *    cannot see, since a job that finishes empty never reaches a merge
 *    verdict at all.
 *  - Deterministic order: cells sort by jobs descending, then tier, so
 *    a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most tier cells one fold returns. The queue tier vocabulary is a
 * handful of labels (frontier/work/mid/fast plus rare experimental
 * `bet:` spellings); the cap only bounds a pathological ledger, never
 * the honest vocabulary.
 */
export const TIER_OUTCOMES_MAX_CELLS = 64;

export interface TierOutcomeTally {
  /** The recorded queue tier — the router-queue `tier=` cell as dispatchd stamped it. */
  tier: string;
  /** Outcomes in the set carrying this recorded tier. */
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

interface TierCell {
  tier: string;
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
 * Pure: tally the recorded queue tier across an outcome set. Cells sort
 * by jobs descending then tier ascending; the result is capped at
 * TIER_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldTierOutcomes(outcomes: readonly RouterOutcome[]): TierOutcomeTally[] {
  const cells = new Map<string, TierCell>();
  for (const o of outcomes) {
    if (o.tier === null) continue;
    const cell = cells.get(o.tier) ?? {
      tier: o.tier, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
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
    cells.set(o.tier, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.tier.localeCompare(b.tier))
    .slice(0, TIER_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      tier: c.tier,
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
