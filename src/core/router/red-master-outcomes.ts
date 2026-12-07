/**
 * red-master-outcomes.ts — fold the merge pipeline's recorded
 * red-default-branch incidents on router outcomes into per-state
 * tallies.
 *
 * The merge-bisect machinery appends one row per detected
 * post-merge breakage to metrics/red-master.jsonl — the default
 * branch went red after a merge and the pipeline attributed a
 * culprit commit and pull request — and the outcome fold joins
 * each job's standing PR claim to its newest incident as
 * `o.red_master` (RedMasterEvidence, src/core/router/outcomes.ts):
 * the detection instant, the recorded culprit sha, and the fix
 * triple (`fix_pr`/`fixed_at`/`minutes_to_fix`, null together or
 * set together — a fix stamped after the report start reads as
 * unrecorded, so at that instant the incident stood unresolved).
 * The join is proof the merge landed AND observably broke main —
 * the strongest negative outcome evidence the ledger carries —
 * yet until now nothing aggregated the culprit cohort against
 * realized outcomes. `phm router outcomes` prints the
 * `red_master=` label per job, the weight fold tallies incidents
 * only as per-(work_class, lane) group diagnostics
 * (`red_master_known`/`red_master_unresolved`/
 * `red_master_minutes_to_fix_mean`), and the merge-bisect backlog
 * reads the journal for fix queueing — none of them answers what
 * became of the work whose merge broke the default branch.
 *
 * foldRedMasterOutcomes is that rollup: one tally per recorded
 * incident state over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The incident is the recorded evidence only. An outcome joins
 *    a cell when `red_master` is non-null — the fold writes it
 *    only for a standing PR claim the validated red-master
 *    journal named a culprit for, so every cell member's merge
 *    observably broke the default branch. Outcomes whose PR was
 *    never a recorded culprit — clean merges, unmerged work, jobs
 *    with no PR claim, or an unread/cut red-master tail — join no
 *    cell: the untallied remainder is the no-incident cohort,
 *    never guessed onto a state.
 *  - The state is the incident's own recorded verdict, verbatim:
 *    `unresolved` while `minutes_to_fix` is null — the incident
 *    stood open at the report cutoff, which also covers a fix
 *    that landed after it (the fold nulled the whole fix triple
 *    rather than record a span the window cannot bound) — and
 *    `fixed` once the journal recorded the fix span. Each outcome
 *    joins exactly one cell; cells never overlap.
 *  - The incident describes the PR's whole retained record, not
 *    necessarily the attempt that produced the outcome, so
 *    merge_rate is the recorded cohort's realized yield,
 *    correlation never a causal claim that the breakage caused
 *    the outcome — a merge that broke main still tallies its
 *    held merge, and a revert recorded against it counts in
 *    `reverted`, never as held.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *    `minutes_to_fix_mean` reports the exact mean of the recorded
 *    detection→fix spans over `minutes_to_fix_known`: every
 *    `fixed` cell member carries one by construction, so the
 *    count equals `jobs` there and stays 0 with a null mean on
 *    `unresolved` cells — never a zeroed span.
 *  - Deterministic order: cells sort by jobs descending then
 *    state, so a refresh re-derives the same list. The vocabulary
 *    is closed at two states; the cap only bounds a pathological
 *    ledger or future state growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most red-master cells one fold returns. The vocabulary is closed —
 * the incident's unresolved/fixed states — so the cap only guards a
 * pathological ledger or a future state growth, never the honest
 * cells.
 */
export const RED_MASTER_OUTCOMES_MAX_CELLS = 4;

/**
 * The recorded incident state a cell tallies: `unresolved` while the
 * standing red-master record carries no fix span at the report cutoff
 * (`minutes_to_fix` null — including a fix that landed after it),
 * `fixed` once the journal recorded the detection→fix span.
 */
export type RedMasterIncidentState = 'unresolved' | 'fixed';

export interface RedMasterOutcomeTally {
  /** Which recorded incident state the cell tallies — the standing red-master record's own verdict. */
  state: RedMasterIncidentState;
  /** Outcomes in the set whose standing PR was a recorded culprit under this incident state. */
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
  /** Of those, incidents whose recorded detection→fix span is known — every fixed member, none unresolved. */
  minutes_to_fix_known: number;
  /** Mean recorded minutes_to_fix over minutes_to_fix_known; null when none recorded. */
  minutes_to_fix_mean: number | null;
}

interface RedMasterCell {
  state: RedMasterIncidentState;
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
  mtfKnown: number;
  mtfSum: number;
}

const freshCell = (state: RedMasterIncidentState): RedMasterCell => ({
  state, jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  mtfKnown: 0, mtfSum: 0,
});

/**
 * Pure: tally the recorded red-master incident states across an
 * outcome set. An outcome joins the cell its standing `red_master`
 * record's fix span names — `unresolved` while `minutes_to_fix` is
 * null, `fixed` once recorded — once, since the outcome fold keeps
 * a single newest incident per job. Cells sort by jobs descending
 * then state; the result is capped at RED_MASTER_OUTCOMES_MAX_CELLS
 * with the largest cells kept.
 */
export function foldRedMasterOutcomes(outcomes: readonly RouterOutcome[]): RedMasterOutcomeTally[] {
  const cells = new Map<RedMasterIncidentState, RedMasterCell>();
  for (const o of outcomes) {
    const rm = o.red_master;
    if (rm == null) continue;
    const state: RedMasterIncidentState = rm.minutes_to_fix === null ? 'unresolved' : 'fixed';
    const cell = cells.get(state) ?? freshCell(state);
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
    if (rm.minutes_to_fix !== null) { cell.mtfKnown += 1; cell.mtfSum += rm.minutes_to_fix; }
    cells.set(state, cell);
  }
  return [...cells.values()]
    .sort((a, b) => (b.jobs - a.jobs) || a.state.localeCompare(b.state))
    .slice(0, RED_MASTER_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      state: c.state,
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
      minutes_to_fix_known: c.mtfKnown,
      minutes_to_fix_mean: c.mtfKnown === 0 ? null : round6(c.mtfSum / c.mtfKnown),
    }));
}
