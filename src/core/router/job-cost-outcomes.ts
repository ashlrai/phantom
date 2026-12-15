/**
 * job-cost-outcomes.ts — fold the job-cost-model ledger's modeled
 * per-job spend estimate into per-lane tallies.
 *
 * The outcome fold joins <runs>/metrics/job-cost-model.jsonl
 * (src/core/router/outcomes.ts) onto each retained job as
 * `o.modeled_cost_usd` — the ashlr.job-cost-model/v1 ledger's summed
 * modeled spend estimate for that job. It is the subscription lanes'
 * only per-job dollar figure: lanes billed on a flat subscription
 * (claude, codex, gemini and their peers) record no cost_usd because
 * no per-token invoice exists, so the modeled estimate is the only
 * recorded evidence of what their work costs. `phm router outcomes`
 * prints the field per job (JSON only) and the weight fold reads it
 * as a per-(work_class, lane) `modeled_cost_usd_mean` advisory —
 * but until now nothing aggregated it at the lane level, so the
 * question the modeled estimate exists for went unreported: which
 * executor lanes' modeled spend actually buys held merges, and at
 * what modeled cost per merge — the modeled analog of the
 * cost_per_merged_usd figure the cost_usd lanes get.
 *
 * foldJobCostOutcomes is that rollup: one tally per recorded lane
 * over the caller's modeled-spend cohort — the retained
 * jobs-ledger window `phm router outcomes` reports, restricted to
 * outcomes that carry a recorded modeled_cost_usd beside a recorded
 * lane. It is read-only analysis of evidence already folded; it
 * writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The lane and the modeled figure are the recorded labels only.
 *    An outcome joins a cell only when BOTH `lane` and
 *    `modeled_cost_usd` are non-null; outcomes whose lane stayed
 *    unrecorded or whose modeled estimate never joined contribute
 *    to no cell — the untallied remainder is the unmodeled cohort,
 *    never guessed onto a lane or a zero cost. Cells therefore
 *    describe each lane's modeled-evidence subset, not its whole
 *    retained window: a lane whose job-cost-model coverage is
 *    partial reads only the jobs the ledger priced.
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
 *    `modeled_per_merge_usd` divides the cohort's summed modeled
 *    spend by its held merges and stays null when no held merge was
 *    recorded — modeled dollars per held merge, the modeled analog
 *    of cost_per_merged_usd, never a fabricated zero.
 *  - Deterministic order: cells sort by modeled spend descending,
 *    then lane, so a refresh re-derives the same list and the
 *    highest modeled burners read first.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most job-cost cells one fold returns. The producer lane
 * vocabulary is small and bounded; the cap only guards a
 * pathological ledger or future lane growth, never the honest
 * cells.
 */
export const JOB_COST_OUTCOMES_MAX_CELLS = 64;

export interface JobCostOutcomeTally {
  /** The recorded executor lane — dispatchd's lane cell, verbatim. */
  lane: string;
  /** Modeled-spend outcomes in the set for this lane — jobs whose retained window recorded both a lane and a modeled_cost_usd. */
  jobs: number;
  /** Mean recorded modeled_cost_usd over the lane's modeled-spend jobs; the subscription lanes' only per-job dollar figure. */
  modeled_usd_mean: number | null;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** The lane's summed recorded modeled spend over its held merges' cohort — modeled dollars per held merge; null when no held merge recorded modeled evidence. */
  modeled_per_merge_usd: number | null;
  /** Of those, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those, outcomes with a recorded cost_usd — the billed figure modeled_cost_usd stands in for on subscription lanes. */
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

interface JobCostCell {
  lane: string;
  jobs: number;
  modeledSum: number;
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
 * Pure: tally the recorded modeled per-job spend per lane over an
 * outcome set. Only outcomes carrying BOTH a recorded lane and a
 * recorded modeled_cost_usd join a cell — the modeled-spend cohort.
 * Cells sort by summed modeled spend descending then lane ascending;
 * the result is capped at JOB_COST_OUTCOMES_MAX_CELLS with the
 * highest modeled burners kept.
 */
export function foldJobCostOutcomes(outcomes: readonly RouterOutcome[]): JobCostOutcomeTally[] {
  const cells = new Map<string, JobCostCell>();
  for (const o of outcomes) {
    if (o.lane === null || o.modeled_cost_usd === null) continue;
    const cell = cells.get(o.lane) ?? {
      lane: o.lane, jobs: 0, modeledSum: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    cell.modeledSum += o.modeled_cost_usd;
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
    cells.set(o.lane, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.modeledSum - a.modeledSum || a.lane.localeCompare(b.lane))
    .slice(0, JOB_COST_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      lane: c.lane,
      jobs: c.jobs,
      modeled_usd_mean: c.jobs === 0 ? null : round6(c.modeledSum / c.jobs),
      resolved: c.resolved,
      held: c.held,
      reverted: c.reverted,
      merge_rate: c.resolved === 0 ? null : round6(c.held / c.resolved),
      modeled_per_merge_usd: c.held === 0 ? null : round6(c.modeledSum / c.held),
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
