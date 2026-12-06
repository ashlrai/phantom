/**
 * task-outcome-outcomes.ts — fold the batch member's recorded
 * end-of-session word on router outcomes into per-word tallies.
 *
 * contrib/mac/dispatchd.py's batch reap writes one `task_outcome`
 * receipt per member when the shared RQ-BATCH-* session ends
 * (contrib/mac/batcher.py's closed OUTCOMES vocabulary — `done`,
 * `skipped`, `failed`, `deferred`, `unreported`): `done`/`skipped`
 * hand the member's line to its own publish while
 * `failed`/`deferred`/`unreported` requeue it to run solo. The
 * outcome fold keeps the newest recognized word standing per job as
 * `o.task_outcome` (src/core/router/outcomes.ts) — the member's only
 * recorded per-member productivity verdict, since batch members get
 * no per-member finish row.
 *
 * Until now nothing joined that word against the job's realized
 * outcome in aggregate. `phm router outcomes` prints the word per
 * job, the `areas` block nests the word counts inside each
 * source-area cell, the batch-cohort comparison counts words per
 * execution cohort for its retry-churn signal, and batcher.tune
 * consumes the done+skipped ratio inside the producer — but the
 * per-word conversion question went unreported: of the members the
 * session recorded `done` or `skipped`, how many merged, passed CI
 * first time, and at what cost and wall; of the members recorded
 * `failed`, `deferred` or `unreported` and requeued to run solo,
 * did the solo retry convert — and did `unreported`, the session's
 * own could-not-report bucket, hide the same yield as the named
 * words or mark lost work?
 *
 * foldTaskOutcomeOutcomes is that rollup: one tally per recorded
 * word over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded word only: an outcome joins a cell
 *    when `task_outcome` is non-null. The outcome fold already
 *    restricts the field to the producer's closed OUTCOMES
 *    vocabulary — unrecognized spellings and non-task_outcome rows
 *    never set it — so the tally records the standing word
 *    verbatim, the same trust the sibling per-class folds keep.
 *    `task_outcome` null — solo jobs record no task_outcome row,
 *    and a member whose receipt aged out of the retained tail
 *    reads the same — joins no cell: the untallied remainder is
 *    the no-recorded-word cohort, unbatched work plus members with
 *    no surviving receipt, never guessed onto a word.
 *  - The word describes the batch session's end-of-session verdict,
 *    not the job's final state: `failed`/`deferred`/`unreported`
 *    requeue the member to run solo under the same job id, so a
 *    member recorded `failed` that merged on its solo retry still
 *    tallies under `failed` — merge_rate is the word cohort's
 *    realized yield, evidence worth seeing rather than hiding,
 *    never a causal claim about which path produced the merge.
 *  - `resolved` counts only outcomes whose standing merge verdict
 *    is recorded (`merged` non-null); `merge_rate` is held merges
 *    over resolved and stays null when no verdict was recorded —
 *    never zero-filled. Held follows the weight fold's own
 *    convention: `merged === true` with `reverted !== true`; a
 *    merge recorded as reverted counts in `reverted`, never as
 *    held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *    Requeued members' solo retries write their own finish rows,
 *    so `empty_known` covers whatever verdicts the retained window
 *    recorded — a low denominator is coverage, not a zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    word, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most word cells one fold returns. The producer vocabulary is the
 * closed five-word batcher.OUTCOMES set; the cap only bounds a
 * pathological ledger or a future vocabulary growth, never the
 * honest words.
 */
export const TASK_OUTCOME_OUTCOMES_MAX_CELLS = 16;

export interface TaskOutcomeTally {
  /** The recorded member end-of-session word — the batch member's `task_outcome` verbatim in the producer's closed batcher.OUTCOMES vocabulary. */
  task_outcome: string;
  /** Outcomes in the set whose standing member word is this recorded task_outcome. */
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

interface WordCell {
  task_outcome: string;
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
 * Pure: tally the recorded member end-of-session word across an
 * outcome set. Cells sort by jobs descending then word ascending;
 * the result is capped at TASK_OUTCOME_OUTCOMES_MAX_CELLS with the
 * largest cells kept. Every rate and mean carries its own recorded
 * denominator and stays null when that denominator is zero —
 * unknown never becomes zero.
 */
export function foldTaskOutcomeOutcomes(outcomes: readonly RouterOutcome[]): TaskOutcomeTally[] {
  const cells = new Map<string, WordCell>();
  for (const o of outcomes) {
    if (o.task_outcome === null) continue;
    const cell = cells.get(o.task_outcome) ?? {
      task_outcome: o.task_outcome, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(o.task_outcome, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.task_outcome.localeCompare(b.task_outcome))
    .slice(0, TASK_OUTCOME_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      task_outcome: c.task_outcome,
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
