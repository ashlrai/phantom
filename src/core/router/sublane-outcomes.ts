/**
 * sublane-outcomes.ts — fold the dispatch-stamped sublane label on
 * router outcomes into per-sublane verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `sublane` on every
 * jobs.jsonl row it writes for a job whose lane is `claude` and
 * whose `.base.meta` declares `SUBLANE claude:fable` — the Fable
 * orchestrator's broker-share planning resource
 * (docs/FABLE-ORCHESTRATOR.md): the share of the claude pool the
 * orchestrator spends on planning and orchestration rather than
 * catalog-model coding. The outcome fold carries the newest
 * recognized value as `o.sublane`
 * (src/core/router/outcomes.ts) — the same newest-recognized-wins
 * rule `model`/`tier` follow, in the bounded mixed-case identifier
 * shape `ab`/`arm` share, so a later row without the field leaves
 * the standing record and a malformed value is skipped, never
 * recorded raw.
 *
 * Until now that standing label reached only three places: the
 * per-job `sublane=` label on each outcome row, the
 * `fleet.session-pool`/resource-plan readers that flag the fable
 * share, and lane-auto-score — which deliberately EXCLUDES every
 * sublane row from its per-(lane, tier, work_class, model) cells,
 * because dispatchd stamps the lane's configured launch label as
 * `model` on a broker-share pick, not the model that ran, so the
 * row is never a catalog-model sample. Excluding the cohort kept
 * the model cells honest but left the cohort itself unmeasured:
 * nothing answered the allocation question the sublane exists
 * for — of the work the fleet routed through the recorded
 * sublane share, which recorded sublanes precede held merges and
 * first-pass CI at what cost and wall, and which precede work
 * that never resolves or still finishes empty?
 *
 * foldSublaneOutcomes is that rollup: one tally per recorded
 * sublane word over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cell key is the recorded label only, verbatim. An
 *    outcome joins a cell when `sublane` is non-null; outcomes
 *    whose retained window recorded no sublane — catalog-model
 *    work, pre-field rows, or evidence that aged out of the
 *    tail — contribute to no cell. The untallied remainder is
 *    the unlabeled cohort, never guessed onto a sublane. The
 *    producer's vocabulary is open (the fold records whatever
 *    bounded label a producer wrote — `fable` today), so cells
 *    are not restricted to a closed list.
 *  - The cohort is episode evidence, not a routing verdict:
 *    `merge_rate` is the recorded-sublane cohort's realized
 *    yield — correlation never a causal claim that the sublane
 *    share produced the outcome, and a job whose sublane label
 *    was stamped on one attempt still tallies after a later
 *    unlabeled attempt resolves it.
 *  - 'unknown' never counts. `resolved` counts only outcomes
 *    whose standing merge verdict is recorded (`merged`
 *    non-null); `merge_rate` is held merges over resolved and
 *    stays null when no verdict was recorded — never
 *    zero-filled. Held follows the weight fold's own convention:
 *    `merged === true` with `reverted !== true`; a merge recorded
 *    as reverted counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by
 *    `cost_known`, `wall_s_mean` by `wall_known` and
 *    `empty_rate` by `empty_known` — each null when its
 *    denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    sublane, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most sublane cells one fold returns. The recorded vocabulary is
 * producer-open but small — `fable` is the only word dispatchd
 * writes today; the cap only bounds a pathological ledger or
 * future vocabulary growth, never the honest labels.
 */
export const SUBLANE_OUTCOMES_MAX_CELLS = 32;

export interface SublaneOutcomeTally {
  /**
   * The recorded sublane — the outcome's standing `sublane`
   * verbatim in the bounded identifier shape: `fable` for the
   * Fable orchestrator's broker-share planning resource today,
   * whatever bounded label a producer records tomorrow.
   */
  sublane: string;
  /** Outcomes in the set whose standing recorded sublane is this word. */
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

interface SublaneCell {
  sublane: string;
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
 * Pure: tally the standing recorded sublane across an outcome set.
 * Cells sort by jobs descending then sublane ascending; the result
 * is capped at SUBLANE_OUTCOMES_MAX_CELLS with the largest cells
 * kept.
 */
export function foldSublaneOutcomes(outcomes: readonly RouterOutcome[]): SublaneOutcomeTally[] {
  const cells = new Map<string, SublaneCell>();
  for (const o of outcomes) {
    if (o.sublane === null) continue;
    const cell = cells.get(o.sublane) ?? {
      sublane: o.sublane, jobs: 0,
      resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.sublane, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.sublane.localeCompare(b.sublane))
    .slice(0, SUBLANE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      sublane: c.sublane,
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
