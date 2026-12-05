/**
 * model-outcomes.ts — fold the recorded per-job model label on router
 * outcomes into per-(lane, model) verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `model` on the launch row it
 * writes for every dispatched job — the models.json entry for the lane
 * family and tier — and the outcome fold carries the newest recognized
 * value as `o.model` (src/core/router/outcomes.ts), the same field the
 * advisory pass^k join keys on. `phm router outcomes` prints the label
 * per job, but until now nothing aggregated it: a lane that runs more
 * than one recorded model pools every model's merge, CI, cost and wall
 * evidence into one lane-wide figure — the weight fold's (work_class,
 * lane) groups and learnedFleetSeatPenalty's per-resource pool both do
 * exactly that — so "which recorded model actually ships" stayed
 * unanswerable without hand-rolling the per-job rows.
 *
 * foldModelOutcomes is that rollup: one tally per recorded (lane, model)
 * pair over the caller's outcome set — the retained jobs-ledger window
 * `phm router outcomes` reports. It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded label only. An outcome joins a cell when
 *    `model` is non-null; `lane` joins the key as recorded, so an
 *    outcome whose lane stayed unknown tallies under its own honest
 *    (null, model) cell rather than being guessed onto a lane.
 *    Outcomes carrying no recorded model contribute to no cell — the
 *    untallied remainder is the unlabeled cohort, never guessed.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null); `merge_rate`
 *    is held merges over resolved and stays null when no verdict was
 *    recorded — never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a merge
 *    recorded as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` — each null when its denominator is
 *    zero, matching the RouterWeightEvidence convention.
 *  - Deterministic order: cells sort by jobs descending, then lane,
 *    then model, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** Most model cells one fold returns; distinct recorded (lane, model) pairs stay far below this in practice. */
export const MODEL_OUTCOMES_MAX_CELLS = 200;

export interface ModelOutcomeTally {
  /** The recorded lane the model ran under; null when the outcome recorded a model but no lane. */
  lane: string | null;
  /** The recorded model label (the launch row's models.json pick); the cell key's required half. */
  model: string;
  /** Outcomes in the set carrying this (lane, model) pair. */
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
}

interface ModelCell {
  lane: string | null;
  model: string;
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
}

/**
 * Pure: tally the recorded (lane, model) execution labels across an
 * outcome set. Cells sort by jobs descending then lane/model ascending;
 * the result is capped at MODEL_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldModelOutcomes(outcomes: readonly RouterOutcome[]): ModelOutcomeTally[] {
  const cells = new Map<string, ModelCell>();
  for (const o of outcomes) {
    if (o.model === null) continue;
    const key = JSON.stringify([o.lane, o.model]);
    const cell = cells.get(key) ?? {
      lane: o.lane, model: o.model, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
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
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || (a.lane ?? '').localeCompare(b.lane ?? '') || a.model.localeCompare(b.model))
    .slice(0, MODEL_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      lane: c.lane,
      model: c.model,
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
    }));
}
