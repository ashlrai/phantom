/**
 * batch-size-outcomes.ts — fold the recorded batch-session member count
 * on router outcomes into per-size tallies.
 *
 * contrib/mac/batcher.py forms shared RQ-BATCH-* sessions of bounded
 * member counts (MIN_BATCH 2 through MAX_SIZE 10 by default) and
 * contrib/mac/dispatchd.py records the session's own `batch_size` on
 * its launch and finish rows; the outcome fold joins that count onto
 * every member outcome as `o.batch_size` through the shared session
 * id (src/core/router/outcomes.ts). `o.batch` already names which
 * session each member ran inside — but until now nothing aggregated
 * how large those sessions were: the batch session-membership fold
 * answers *whether* work ran batched, and the per-batch tallies read
 * one session at a time, while the router-weight fold and every
 * per-label block answer *which* labels correlate with outcomes —
 * none of them reads the dose axis the batcher tunes: does a size-8
 * session merge as often as a size-2 one, at what cost and wall, and
 * does batching at all beat the solo cohort?
 *
 * foldBatchSizeOutcomes is that rollup: one tally per recorded
 * batch_size over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The size is the recorded label only. An outcome joins a cell
 *    when `batch_size` is non-null; outcomes whose batch membership
 *    never recorded a session row carrying the count — unbatched
 *    work (always null), a member whose session rows aged out of the
 *    retained tail, or a session the ledger never sized — contribute
 *    to no cell. The untallied remainder is the unsized cohort,
 *    never guessed onto a size.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero.
 *  - Deterministic order: cells present ascending by batch_size — the
 *    dose-response read the block exists for — then jobs descending
 *    for equal sizes. The cap keeps the best-evidenced cells (most
 *    jobs, smallest size on ties) before that ordering applies, so a
 *    refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most batch-size cells one fold returns. The producer vocabulary is
 * the batcher's bounded member-count range (2 through 10 by default,
 * wider only under per-lane tuning); the cap only bounds a
 * pathological ledger, never the honest vocabulary.
 */
export const BATCH_SIZE_OUTCOMES_MAX_CELLS = 32;

export interface BatchSizeOutcomeTally {
  /** The recorded batch-session member count — dispatchd's `batch_size`, verbatim. */
  batch_size: number;
  /** Outcomes in the set whose batch session recorded this member count. */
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

interface BatchSizeCell {
  batch_size: number;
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
 * Pure: tally the recorded batch-session member count across an
 * outcome set. The cap keeps the best-evidenced cells — most jobs,
 * smallest size on ties — which are then presented ascending by
 * batch_size then jobs descending, so a refresh re-derives the same
 * list.
 */
export function foldBatchSizeOutcomes(outcomes: readonly RouterOutcome[]): BatchSizeOutcomeTally[] {
  const cells = new Map<number, BatchSizeCell>();
  for (const o of outcomes) {
    if (o.batch_size === null) continue;
    const cell = cells.get(o.batch_size) ?? {
      batch_size: o.batch_size, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.batch_size, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.batch_size - b.batch_size)
    .slice(0, BATCH_SIZE_OUTCOMES_MAX_CELLS)
    .sort((a, b) => a.batch_size - b.batch_size || b.jobs - a.jobs)
    .map((c) => ({
      batch_size: c.batch_size,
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
