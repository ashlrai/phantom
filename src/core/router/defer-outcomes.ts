/**
 * defer-outcomes.ts — fold the fleet's recorded keep-queued launch
 * verdict on router outcomes into per-reason tallies.
 *
 * dispatchd's launch loop writes the keep-queued receipts when it
 * evaluates a ready line and holds the job queued instead of
 * launching it (contrib/mac/dispatchd.py, mirrored in
 * src/core/router/outcomes.ts): `dispatch_deferred` when the job's
 * request digest is already covered — `duplicate-request` naming the
 * earlier claim's owner, `active-attempt` naming the job's own
 * in-flight attempt — `recut_admission` rows whose `action` is
 * `defer` (`recut-in-flight`, the loop identity's owner still
 * running; `ready`/`skip` resolve the blocker instead), and
 * `precheck_parked` when the precheck parks the line for a bounded
 * retry (`files_and_tests_exist`, `symbols_defined`,
 * `unproven_completion`, `invalid_or_unknown_receipt`). The outcome
 * fold keeps the standing verdict per job as
 * `o.deferred`/`defer_reason`/`defer_repeat_of`: the newest
 * keep-queued receipt stands until a later
 * `claim`/`batch_claim`/`launch` dispatch or a skip-gate decline —
 * the fleet's newer recorded decision about the same queued job —
 * supersedes it to `false`, and a `recut_admission` `ready`/`skip`
 * verdict resolves it the same way.
 *
 * Until now nothing joined the keep-queued verdict against the
 * job's realized outcome. `phm router outcomes` prints the triple
 * per job, the precheck-park and ready-skip backlogs turn recurring
 * holds into queue items without joining outcomes, and the weight
 * fold tallies the recorded reasons only inside its unknown-outcome
 * cohort (`unknown_deferred`/`unknown_defer_reasons`) — which sees
 * the holds that never resolved and never the ones that did. The
 * hold-precision question the receipts exist for went unreported:
 * of the jobs whose standing launch decision was a recorded
 * keep-queued verdict, which recorded reasons precede held merges —
 * work the fleet held for a covering attempt or a bounded retry
 * that landed anyway — and which precede work that never resolves?
 *
 * foldDeferOutcomes is that rollup: one tally per recorded defer
 * reason over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded standing hold only: an outcome
 *    joins when `deferred === true`. `deferred === false` — a hold
 *    was recorded but a later dispatch, decline or recut verdict
 *    superseded it — and `null` — no keep-queued evidence — join
 *    no cell: their standing verdict is "not held", and counting
 *    them would blur the cohort the tally exists to measure.
 *  - The cell key is the weight fold's own `unknown_defer_reasons`
 *    derivation so the two surfaces share vocabulary:
 *    `defer_reason` when the standing hold recorded a bounded
 *    label, else `unlabeled` — a recorded hold carrying no reason,
 *    an honest bucket distinct from missing evidence. The writers'
 *    vocabulary is closed today (`active-attempt`,
 *    `duplicate-request`, `recut-in-flight`, the precheck park
 *    reasons) but the fold records whatever bounded label a
 *    producer wrote; it never guesses a cause.
 *  - `covered` counts the cell's holds whose row recorded a
 *    covering job (`defer_repeat_of` non-null — the
 *    `dispatch_deferred` owner or the `recut_admission` in-flight
 *    prior attempt; `active-attempt` names the job itself). A
 *    `precheck_parked` row parks the job itself and records no
 *    cover, so park cells read covered 0 — a coverage count of the
 *    recorded field, never a rate and never a guess at intent.
 *  - A standing hold is a launch decision, not a terminal verdict.
 *    The held job may still merge — merge/outcome rows never
 *    supersede the defer verdict, so a job held and later merged
 *    through the covering attempt or a requeue keeps
 *    `deferred === true` and tallies: its cell's `merge_rate` is
 *    the hold cohort's realized yield, the hold-precision evidence.
 *    `resolved` counts only outcomes whose standing merge verdict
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
 *    `empty_known` — each null when its denominator is zero. Held
 *    jobs mostly never ran since the hold, so `empty_known`/
 *    `wall_known` stay honestly small — a low denominator is
 *    coverage, not a zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most defer cells one fold returns. The recorded vocabulary is the
 * producers' closed reason set plus `unlabeled`; the cap only bounds
 * a pathological ledger or future vocabulary growth, never the
 * honest labels.
 */
export const DEFER_OUTCOMES_MAX_CELLS = 32;

export interface DeferOutcomeTally {
  /**
   * The recorded keep-queued reason — the weight fold's
   * `unknown_defer_reasons` vocabulary verbatim: the standing hold's
   * bounded `defer_reason` label (`active-attempt`,
   * `duplicate-request`, `recut-in-flight`, the precheck park
   * reasons) or `unlabeled` when the hold recorded no reason.
   */
  reason: string;
  /** Outcomes in the set whose standing launch decision is this recorded keep-queued verdict. */
  jobs: number;
  /** Of those, holds whose row recorded a covering job (`defer_repeat_of` non-null) — a coverage count, never a rate. */
  covered: number;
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

interface DeferCell {
  reason: string;
  jobs: number;
  covered: number;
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
 * Pure: tally the recorded keep-queued verdict across an outcome
 * set. Cells sort by jobs descending then reason ascending; the
 * result is capped at DEFER_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldDeferOutcomes(outcomes: readonly RouterOutcome[]): DeferOutcomeTally[] {
  const cells = new Map<string, DeferCell>();
  for (const o of outcomes) {
    if (o.deferred !== true) continue;
    const reason = o.defer_reason ?? 'unlabeled';
    const cell = cells.get(reason) ?? {
      reason, jobs: 0, covered: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.defer_repeat_of !== null) cell.covered += 1;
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
    cells.set(reason, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, DEFER_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
      jobs: c.jobs,
      covered: c.covered,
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
