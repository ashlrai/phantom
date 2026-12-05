/**
 * empty-class-outcomes.ts — fold the finish row's recorded empty-diff
 * classification on router outcomes into per-class tallies.
 *
 * dispatchd's finish receipt writes `empty_class` from
 * launch_precheck.classify_empty (contrib/mac/launch_precheck.py, the
 * RQ-EMPTY-SIGNAL-1 triage) beside the row's measured `empty` boolean:
 * `no_diff` — a clean exit with no pool error, the run finished fine
 * and legitimately produced nothing publishable; `error` — a nonzero
 * exit or a classified pool error, the lane-penalizing infrastructure
 * share; `unknown` — no exit status was recorded, a possible capture
 * gap the classifier refuses to blame on the prompt. The outcome fold
 * keeps the newest recognized label on `o.empty_class`
 * (src/core/router/outcomes.ts) — the same closed three-value
 * vocabulary, unrecognized spellings skipped, a later finish row
 * without a recognized value leaving the standing class intact.
 *
 * dispatchd's own 24h rollup reads the same field for
 * `empty_error_rate` — the share of finished jobs whose empties carry
 * an infrastructure failure — and `phm router outcomes` prints it per
 * job, but until now nothing joined the verdict against realized
 * outcomes. The weight fold tallies the recorded classes only as
 * unjoined diagnostics — `unknown_empty_classes` inside its
 * unknown-outcome cohort and the fleet-wide top-label list — which
 * counts jobs per class without ever joining that class's merges, CI,
 * cost or wall. The classifier-calibration question the verdict
 * exists for went unreported: of the jobs the fleet's own finish
 * evidence classified each way, which classes precede held merges and
 * first-pass CI — does a `no_diff` empty precede a later merge through
 * a recut or requeue — and which precede work that never resolves or
 * still stands empty? And does `unknown` hide the same outcome
 * profile as the named classes or mark the capture gaps it claims to
 * be?
 *
 * foldEmptyClassOutcomes is that rollup: one tally per recorded
 * empty_class over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded label only. An outcome joins a cell
 *    when `empty_class` is non-null; outcomes whose retained window
 *    recorded no recognized classification — never finished empty
 *    inside it, the finish evidence aged out of the tail, or only
 *    rows carried unrecognized spellings — contribute to no cell.
 *    The untallied remainder is the unclassified cohort, never
 *    guessed onto a class; a recorded `unknown` class is itself a
 *    cell, distinct from missing evidence.
 *  - The class describes a recorded empty-diff episode, not the
 *    job's final state. classify_empty fires only on measured-empty
 *    finish rows, but the fold's newest-recognized-wins rule keeps a
 *    standing class when a later finish row recorded no recognized
 *    value — a job that recovered into a diff still carries the
 *    class of its earlier empty finish. `resolved`/`merge_rate`
 *    carry the realized outcome while `empty_known`/`empty`/
 *    `empty_rate` carry the standing finish verdict, so a cell's
 *    merge_rate is the classified-episode cohort's yield and its
 *    empty_rate the share still standing empty — the same
 *    episode-versus-standing split the empty_tag tally keeps, and
 *    the sibling post-hoc WHY tag (empty-tags.jsonl's
 *    already_done/pool_cap/blocked/no_change_needed/unknown)
 *    answers a different question on a different evidence source.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A cell whose classes all resolved
 *    unresolved reads merge_rate 0 or null exactly as recorded —
 *    evidence worth seeing rather than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    class, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most empty-class cells one fold returns. The producer vocabulary
 * is the closed three-value classify_empty set (`no_diff`, `error`,
 * `unknown`); the cap only bounds a pathological ledger or a future
 * vocabulary growth, never the honest labels.
 */
export const EMPTY_CLASS_OUTCOMES_MAX_CELLS = 8;

export interface EmptyClassOutcomeTally {
  /** The recorded finish-row empty-diff class — launch_precheck.classify_empty's closed vocabulary, verbatim. */
  empty_class: string;
  /** Outcomes in the set carrying this recorded empty-diff classification. */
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

interface ClassCell {
  empty_class: string;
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
 * Pure: tally the recorded finish-row empty-diff classification
 * across an outcome set. Cells sort by jobs descending then class
 * ascending; the result is capped at EMPTY_CLASS_OUTCOMES_MAX_CELLS
 * with the largest cells kept.
 */
export function foldEmptyClassOutcomes(outcomes: readonly RouterOutcome[]): EmptyClassOutcomeTally[] {
  const cells = new Map<string, ClassCell>();
  for (const o of outcomes) {
    if (o.empty_class === null) continue;
    const cell = cells.get(o.empty_class) ?? {
      empty_class: o.empty_class, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.empty_class, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.empty_class.localeCompare(b.empty_class))
    .slice(0, EMPTY_CLASS_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      empty_class: c.empty_class,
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
