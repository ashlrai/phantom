/**
 * recovery-outcomes.ts — fold the fleet's recorded claude-recovery
 * spawn links on router outcomes into per-reason tallies.
 *
 * contrib/mac/dispatchd.py's claim loop runs
 * launch_precheck.claude_recoveries() over the jobs ledger every
 * tick: a job whose claude lane recorded two fresh exit_code=1,
 * empty=true finishes on distinct attempts inside a day earns one
 * automatic recovery — a `<job>-CR1` child carrying the same prompt
 * under a new id, requeued until it finishes, publishes or gives
 * up. Each spawn appends exactly one `claude_recovery` row to
 * metrics/jobs.jsonl naming the parent job, the child job id and the
 * recorded `reason` (`claude_exit_1_empty_repeated` today, joined in
 * the bounded identifier-label shape so a producer vocabulary
 * addition degrades to bounded evidence). The outcome fold keeps
 * the newest recognized row per job as `o.recovery_parent`/
 * `o.recovery_reason` on the spawned child and
 * `o.spawned_recovery`/`o.spawned_recovery_child` on the parent
 * (src/core/router/outcomes.ts) — spawn-time evidence that
 * competes with no launch or terminal verdict.
 *
 * Until now nothing joined that link against realized outcomes.
 * `phm router outcomes` prints the four fields per job, the weight
 * fold tallies `recovery_children_known`/`recovery_reasons`/
 * `spawned_recovery_known` only as per-(work_class, lane) proposal
 * diagnostics, and claudeRecoveryBacklogItems
 * (src/core/improve/claude-recovery-backlog.ts) turns recurring
 * spawn rows into queue items over a window without joining
 * outcomes — so the respawn machinery's yield went unreported: of
 * the jobs the dispatcher respawned as `-CR1` children, per
 * recorded reason, how many merged, passed CI first time and at
 * what cost and wall — and of the parents those respawns replaced,
 * how many still recorded a held merge of their own, the
 * respawn-precision verdict (a parent that landed anyway needed no
 * child; a parent that never resolved justified it).
 *
 * foldRecoveryOutcomes is that rollup: one tally per recorded
 * spawn cause over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded spawn link only: an outcome joins
 *    a cell when `recovery_parent` is non-null — the outcome fold
 *    already restricts the row to the `claude_recovery` event with
 *    a bounded, distinct `parent_job`, so the tally records the
 *    standing link verbatim. The cell key is the recorded
 *    `recovery_reason`, or `unlabeled` when the link recorded no
 *    usable cause — the same verdict-without-reason convention the
 *    skip, defer and no-op folds keep. Outcomes with no recorded
 *    link — jobs never respawned, and parents whose child aged out
 *    of the retained tail while `spawned_recovery` survived —
 *    join no cell: the untallied remainder is the
 *    no-recorded-respawn cohort, never guessed onto a reason.
 *  - The reason describes the spawn receipt, not the job's final
 *    state: a `-CR1` child that merged tallies under its recorded
 *    cause, and merge_rate is the respawn cohort's realized yield —
 *    evidence worth seeing rather than hiding, never a causal
 *    claim that the respawn produced the merge.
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
 *  - The parent side joins through the child's recorded
 *    `recovery_parent` job id: `parents_known` counts the cell's
 *    distinct recorded parents that resolved to an outcome inside
 *    the same retained window, and the `parent_*` merge figures
 *    tally those parents' own standing verdicts — what the
 *    attempts the respawn replaced finally recorded. A parent
 *    whose rows aged out of the window, or one the ledger never
 *    resolved, contributes to no parent figure — unknown stays
 *    unknown, and `parent_merge_rate` stays null when no known
 *    parent recorded a merge verdict. Duplicate children naming
 *    one parent count that parent once.
 *  - Deterministic order: cells sort by jobs descending, then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most reason cells one fold returns. The producer vocabulary is
 * the bounded identifier-label shape with one recorded cause today
 * (`claude_exit_1_empty_repeated`); the cap only bounds a
 * pathological ledger or a future vocabulary growth, never the
 * honest reasons.
 */
export const RECOVERY_OUTCOMES_MAX_CELLS = 16;

/** The recorded spawn cause a recovery child carries, or `unlabeled` when the link recorded none. */
export const RECOVERY_UNLABELED = 'unlabeled';

export interface RecoveryOutcomeTally {
  /** The recorded spawn cause — the child's `recovery_reason` verbatim, or `unlabeled` when the link recorded no usable reason. */
  reason: string;
  /** Outcomes in the set carrying a recorded recovery spawn link under this cause — the `-CR1` children. */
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
  /**
   * The cell's distinct recorded `recovery_parent` job ids that
   * resolved to an outcome inside the same retained window — the
   * coverage count the parent_* figures divide by. A parent whose
   * rows aged out or never resolved stays unknown and joins no
   * parent figure.
   */
  parents_known: number;
  /** Of those known parents, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  parent_resolved: number;
  /** Of those, held merges — the same `merged === true` with `reverted !== true` rule the child side keeps. */
  parent_held: number;
  /** Of those, merges recorded as reverted — counted in parent_resolved, never in parent_held. */
  parent_reverted: number;
  /** parent_held / parent_resolved; null when no known parent recorded a merge verdict. */
  parent_merge_rate: number | null;
}

interface RecoveryCell {
  reason: string;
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
  parents: Set<string>;
}

/**
 * Pure: tally the recorded claude-recovery spawn links across an
 * outcome set. Cells sort by jobs descending then reason
 * ascending; the result is capped at RECOVERY_OUTCOMES_MAX_CELLS
 * with the largest cells kept. Every rate and mean carries its own
 * recorded denominator and stays null when that denominator is
 * zero — unknown never becomes zero.
 */
export function foldRecoveryOutcomes(outcomes: readonly RouterOutcome[]): RecoveryOutcomeTally[] {
  const byId = new Map<string, RouterOutcome>();
  for (const o of outcomes) byId.set(o.job_id, o);
  const cells = new Map<string, RecoveryCell>();
  for (const o of outcomes) {
    if (o.recovery_parent === null) continue;
    const reason = o.recovery_reason ?? RECOVERY_UNLABELED;
    const cell = cells.get(reason) ?? {
      reason, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      parents: new Set<string>(),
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
    cell.parents.add(o.recovery_parent);
    cells.set(reason, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, RECOVERY_OUTCOMES_MAX_CELLS)
    .map((c) => {
      let parentsKnown = 0;
      let parentResolved = 0;
      let parentHeld = 0;
      let parentReverted = 0;
      for (const parentId of c.parents) {
        const parent = byId.get(parentId);
        if (parent === undefined) continue;
        parentsKnown += 1;
        if (parent.merged === null) continue;
        parentResolved += 1;
        if (parent.merged) {
          if (parent.reverted === true) parentReverted += 1;
          else parentHeld += 1;
        }
      }
      return {
        reason: c.reason,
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
        parents_known: parentsKnown,
        parent_resolved: parentResolved,
        parent_held: parentHeld,
        parent_reverted: parentReverted,
        parent_merge_rate: parentResolved === 0 ? null : round6(parentHeld / parentResolved),
      };
    });
}
