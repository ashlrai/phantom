/**
 * handoff-outcomes.ts — fold the fleet's recorded session-handoff
 * advisories on router outcomes into per-advisory tallies.
 *
 * dispatchd's session-handoff advisory (handoff_advice in
 * contrib/mac/session_handoff.py — advisory only, it never reads
 * packet bodies, changes routes, signals workers or launches) is
 * appended at two points under the writer's own
 * `session-failover.v1` / `session_handoff_advisory` row contract:
 *
 *   - trigger `rate-limit`: the usage-limit wall scan matched a
 *     finished job's log tail and the run produced no work — one
 *     receipt per attempt lands in metrics/jobs.jsonl through
 *     metric(), naming the lane whose run died. `target` is always
 *     null: the packet itself validates repo, capabilities and
 *     claims on resume.
 *   - trigger `quota-exhausted`: every market tick re-checks each
 *     waiting job's standing lane; when that lane's view quota reads
 *     zero, one receipt lands in metrics/work-market.jsonl through
 *     market_metric(), re-recorded every tick the job keeps waiting,
 *     with `target` set to the market's chosen_lane for that tick.
 *
 * The outcome fold keeps the newest recognized advisory as
 * `o.handoff_trigger`/`handoff_lane`/`handoff_target`
 * (src/core/router/outcomes.ts): the closed two-value trigger
 * vocabulary gates the whole row while lane and target join
 * independently in the bounded lane-id shape, the triple replaces
 * wholesale like the other newest-explicit fields, and a
 * market-side advisory supersedes the jobs-ledger triple only when
 * its recorded `ts` is strictly newer — the same advisory evidence
 * whichever ledger carried it.
 *
 * Until now nothing joined that recorded advisory to realized
 * outcomes. The weight fold tallies `handoff_trigger` only as
 * per-group diagnostics (`handoff_known`/`handoff_triggers`) and
 * inside its unknown-outcome cohort (`unknown_handoffs`,
 * `unknown_handoff_triggers` — a rate-limit verdict counts there
 * because it explains a missing merge verdict), the
 * session-failover backlog turns recurring advisories into queue
 * items without joining outcomes, and the per-job
 * `handoff_trigger=`/`handoff_lane=`/`handoff_target=` labels answer
 * nothing in aggregate — so the calibration question went
 * unreported: which recorded handoffs precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty, and when the market recorded a reroute target,
 * did the job actually run on it?
 *
 * foldHandoffOutcomes is that rollup: one tally per recorded
 * (trigger, lane, target) advisory over the caller's outcome set —
 * the retained jobs-ledger window `phm router outcomes` reports.
 * It is read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The advisory is the recorded receipt only. An outcome joins a
 *    cell when `handoff_trigger` is non-null — the fold writes the
 *    triple only on a recognized `session_handoff_advisory` row, so
 *    the trigger is the recorded-advisory marker; `handoff_lane`
 *    and `handoff_target` join independently and may stay null.
 *    Outcomes whose retained window recorded no advisory — every
 *    run clean, the advisory evidence aged out of the tail, or only
 *    malformed rows — contribute to no cell. The untallied
 *    remainder is the no-recorded-handoff cohort, never guessed
 *    onto an advisory.
 *  - Cells key on the recorded (trigger, lane, target) triple
 *    verbatim, null halves included — the same convention the
 *    market-move fold keeps for its recorded pairs: a rate-limit
 *    advisory always reads a null target (the producer records
 *    none), so its cells are per (rate-limit, walled lane), while
 *    a quota-exhausted advisory that recorded the market's pick
 *    reads (quota-exhausted, zero-quota lane, chosen lane) — a
 *    recorded reroute, and one whose target stayed unrecorded
 *    reads the null half honestly.
 *  - `landed`/`diverged` measure advisory-target fidelity, each a
 *    coverage count over the cell's jobs: `landed` counts outcomes
 *    whose standing claim lane (`o.lane`) equals the cell's
 *    recorded target; `diverged` counts outcomes whose standing
 *    lane is a different recorded lane. Both stay 0 on cells whose
 *    target is null — a rate-limit advisory makes no routing
 *    decision, so there is no target to land on — and an outcome
 *    whose lane stayed unrecorded counts in neither: the remainder
 *    is the lane-unrecorded cohort, never guessed. The target is
 *    the market's recorded pick at advisory time, not a routing
 *    commitment — later hysteresis releases, batch moves and lane
 *    changes legitimately diverge, so these are fidelity counts,
 *    never a causal claim.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. An advisory describes the job's
 *    newest recognized receipt — a job that recovered and merged
 *    still tallies, so merge_rate is the advised cohort's realized
 *    yield, evidence worth seeing rather than hiding.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    trigger, then lane, then target with null halves first, so a
 *    refresh re-derives the same list. The vocabulary is the
 *    closed trigger pair cross the open lane-id space, so the cap
 *    keeps the largest cells and drops the tail deterministically.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most handoff cells one fold returns. The key space is the closed
 * two-value trigger vocabulary cross the bounded lane-id space and
 * its null halves — small in practice — so the cap only bounds a
 * pathological ledger or vocabulary growth, never the honest
 * advisories; sorting keeps the largest.
 */
export const HANDOFF_OUTCOMES_MAX_CELLS = 64;

export interface HandoffOutcomeTally {
  /**
   * The advisory's recorded trigger, verbatim — `rate-limit` (a run
   * attempt died on a usage-limit wall) or `quota-exhausted` (the
   * job's lane measured zero quota). Non-null by construction: the
   * fold writes the triple only on a recognized advisory row.
   */
  trigger: string;
  /**
   * The advisory's recorded lane in the bounded lane-id shape — the
   * lane whose run died on a rate-limit verdict, the zero-quota lane
   * on a quota-exhausted one. Null when the advisory row's lane was
   * missing or outside the shape — unknown, never guessed.
   */
  lane: string | null;
  /**
   * The advisory's recorded target in the bounded lane-id shape —
   * the market's chosen_lane on quota-exhausted verdicts. Null on
   * rate-limit advisories (the producer records none) and when a
   * quota-exhausted row recorded no usable target — the market may
   * itself have routed nowhere, which is recorded evidence, not a
   * missing field.
   */
  target: string | null;
  /** Outcomes in the set whose standing session-handoff advisory carries this recorded (trigger, lane, target) triple. */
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
   * Of those, outcomes whose standing claim lane equals the cell's
   * recorded target — the advisory reroute's realized fidelity.
   * Always 0 when the cell's target is null (a rate-limit advisory
   * records no destination) and for members whose lane stayed
   * unrecorded.
   */
  landed: number;
  /**
   * Of those, outcomes whose standing claim lane is a different
   * recorded lane than the cell's target — the advisory named a
   * destination the job did not end on. Always 0 when the cell's
   * target is null.
   */
  diverged: number;
}

interface HandoffCell {
  trigger: string;
  lane: string | null;
  target: string | null;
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
  landed: number;
  diverged: number;
}

const newCell = (trigger: string, lane: string | null, target: string | null): HandoffCell => ({
  trigger, lane, target,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0, landed: 0, diverged: 0,
});

/**
 * Pure: tally the recorded session-handoff advisories across an
 * outcome set. An outcome joins the cell its standing advisory's
 * (trigger, lane, target) triple keys — all three halves verbatim,
 * nulls included — once, since every handoff_* field folds from the
 * same newest recognized advisory row. Cells sort by jobs
 * descending, then trigger, then lane, then target with null halves
 * first; the result is capped at HANDOFF_OUTCOMES_MAX_CELLS. Every
 * rate and mean carries its own recorded denominator and stays null
 * when that denominator is zero — unknown never becomes zero.
 */
export function foldHandoffOutcomes(outcomes: readonly RouterOutcome[]): HandoffOutcomeTally[] {
  const cells = new Map<string, HandoffCell>();
  for (const o of outcomes) {
    if (o.handoff_trigger === null) continue;
    // '\u0000' cannot appear in any recorded field: trigger is the
    // closed two-value vocabulary and lane/target join only in the
    // bounded lane-id shape.
    const key = `${o.handoff_trigger}\u0000${o.handoff_lane ?? ''}\u0000${o.handoff_target ?? ''}`;
    const cell = cells.get(key) ?? newCell(o.handoff_trigger, o.handoff_lane, o.handoff_target);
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
    if (cell.target !== null && o.lane !== null) {
      if (o.lane === cell.target) cell.landed += 1;
      else cell.diverged += 1;
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) =>
      b.jobs - a.jobs ||
      a.trigger.localeCompare(b.trigger) ||
      (a.lane ?? '').localeCompare(b.lane ?? '') ||
      (a.target ?? '').localeCompare(b.target ?? ''))
    .slice(0, HANDOFF_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      trigger: c.trigger,
      lane: c.lane,
      target: c.target,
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
      landed: c.landed,
      diverged: c.diverged,
    }));
}
