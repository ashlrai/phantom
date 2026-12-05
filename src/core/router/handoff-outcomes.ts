/**
 * handoff-outcomes.ts — fold the fleet's recorded session-handoff
 * advisories on router outcomes into per-wall tallies.
 *
 * dispatchd's session-failover advisory (contrib/mac/session_handoff.py,
 * mirrored in src/core/router/outcomes.ts) records the fleet's
 * provider-wall verdict for a job in the producer's closed two-value
 * trigger vocabulary: `rate-limit`, the once-per-attempt receipt
 * dispatchd appends to metrics/jobs.jsonl when a run's log tail
 * matched a usage-limit pattern AND the attempt failed or produced
 * no usable work — the wall that names the lane whose run died — and
 * `quota-exhausted`, the pending-job verdict dispatchd writes to
 * metrics/work-market.jsonl when the job's lane measured zero quota,
 * carrying the market's chosen lane as `target`; the market-side
 * copy joins back through the same newest-ts-wins rule the route
 * decision verdicts follow. The outcome fold keeps the newest
 * recognized advisory as `o.handoff_trigger`/`handoff_lane`/
 * `handoff_target`: the trigger in the closed vocabulary, the lane
 * the advisory is about in the bounded lane-id shape — the walled
 * lane on `rate-limit`, the zero-quota lane on `quota-exhausted` —
 * and the reroute target when the producer recorded one
 * (`quota-exhausted` only; `rate-limit` never carries one).
 *
 * Until now nothing aggregated those advisories against realized
 * outcomes. The weight fold tallies the recorded triggers only as
 * per-group diagnostics (`handoff_known`/`handoff_triggers`) and
 * inside its unknown-outcome cohort (`unknown_handoffs`,
 * `unknown_handoff_triggers`), the session-failover backlog turns
 * recurring advisories and their handoff checkpoint journals into
 * queue items without joining outcomes, and the per-job
 * `handoff_trigger=`/`handoff_lane=`/`handoff_target=` labels answer
 * nothing in aggregate — so the wall-precision question the
 * receipts exist for went unreported: which recorded provider walls
 * precede held merges and first-pass CI, which precede work that
 * never resolves or still finishes empty, and do attempt-kill walls
 * (`rate-limit`) and pre-dispatch capacity verdicts
 * (`quota-exhausted`) carry different outcome profiles per lane?
 *
 * foldHandoffOutcomes is that rollup: one tally per recorded
 * (trigger, lane) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The advisory is the recorded receipt only. An outcome joins a
 *    cell when `handoff_trigger` is non-null — the fold writes the
 *    triple only on a recognized `session_handoff_advisory` row, so
 *    the trigger is the recorded-advisory marker; `handoff_lane`
 *    and `handoff_target` join independently and may stay null.
 *    Outcomes whose retained window recorded no advisory — every
 *    run clean, the advisory evidence aged out of the tail, or only
 *    rows outside the producer's contract — contribute to no cell.
 *    The untallied remainder is the no-recorded-wall cohort, never
 *    guessed onto a wall.
 *  - Cells key on the recorded (trigger, lane) pair, not the
 *    trigger alone: the two triggers are different verdict classes —
 *    an attempt that died on a usage wall versus a pending job whose
 *    lane measured zero quota — and the lane names the wall's
 *    subject, so (rate-limit, claude) and (quota-exhausted, claude)
 *    are different recorded evidence. `lane` reads the advisory's
 *    own `lane` field verbatim — for `rate-limit` the lane whose
 *    run died, for `quota-exhausted` the lane that measured zero
 *    quota, which need not be the lane the job ran on (the market's
 *    `target` reroute is the response, counted in `target_known`,
 *    not the cell key). An advisory whose lane dropped to null
 *    against the bounded lane-id shape still tallies under a
 *    null-lane cell — the trigger is recorded evidence, the lane is
 *    unknown, never guessed.
 *  - `target_known` counts the cell's advisories whose row
 *    recorded a reroute target (`handoff_target` non-null) — a
 *    coverage count of the recorded field, never a rate. Only
 *    `quota-exhausted` verdicts carry one; `rate-limit` cells read
 *    0 by the producer's contract.
 *  - The advisory is attempt or queue-side evidence, not a launch
 *    or terminal verdict: it competes with nothing, the newest
 *    recognized advisory row stands, and a job that recovered and
 *    merged still tallies — merge_rate is the walled cohort's
 *    realized yield, evidence worth seeing rather than hiding.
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
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    trigger, then lane (unrecorded lanes sort last on ties), so a
 *    refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most handoff cells one fold returns. The trigger vocabulary is
 * the producer's closed two-value set and the lane vocabulary is
 * the fleet's bounded lane-id set; the cap only bounds a
 * pathological ledger or future vocabulary growth, never the
 * honest signatures.
 */
export const HANDOFF_OUTCOMES_MAX_CELLS = 24;

export interface HandoffOutcomeTally {
  /**
   * The recorded wall verdict family — the advisory's `trigger`
   * verbatim in the producer's closed vocabulary: `rate-limit`
   * (the once-per-attempt receipt that the job's run died on a
   * usage-limit wall) or `quota-exhausted` (the pending-job
   * verdict that the job's lane measured zero quota).
   */
  trigger: string;
  /**
   * The advisory's recorded subject lane — the walled lane on
   * `rate-limit`, the zero-quota lane on `quota-exhausted` — in
   * the bounded lane-id shape. Null when the recorded value fell
   * outside that shape: the trigger still tallies, the lane is
   * unknown, never guessed.
   */
  lane: string | null;
  /** Outcomes in the set whose standing session-handoff advisory carries this recorded (trigger, lane) pair. */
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
  /** Of those, advisories whose row recorded a reroute target (`handoff_target` non-null) — a coverage count, never a rate. */
  target_known: number;
}

interface HandoffCell {
  trigger: string;
  lane: string | null;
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
  targetKnown: number;
}

/**
 * Pure: tally the recorded session-handoff (trigger, lane) pairs
 * across an outcome set. Cells sort by jobs descending, then
 * trigger, then lane (unrecorded lanes sort last on ties); the
 * result is capped at HANDOFF_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldHandoffOutcomes(outcomes: readonly RouterOutcome[]): HandoffOutcomeTally[] {
  const cells = new Map<string, HandoffCell>();
  for (const o of outcomes) {
    if (o.handoff_trigger === null) continue;
    // '|' cannot appear in either recorded field: trigger is the
    // producer's closed two-value vocabulary and lane joins only in
    // the bounded lane-id shape (or null).
    const key = `${o.handoff_trigger}|${o.handoff_lane ?? ''}`;
    const cell = cells.get(key) ?? {
      trigger: o.handoff_trigger, lane: o.handoff_lane,
      jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0, targetKnown: 0,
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
    if (o.handoff_target !== null) cell.targetKnown += 1;
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) => {
      if (b.jobs !== a.jobs) return b.jobs - a.jobs;
      const triggerCmp = a.trigger.localeCompare(b.trigger);
      if (triggerCmp !== 0) return triggerCmp;
      // Unrecorded lanes (null) sort last on trigger ties.
      if (a.lane !== b.lane) {
        if (a.lane === null) return 1;
        if (b.lane === null) return -1;
        return a.lane.localeCompare(b.lane);
      }
      return 0;
    })
    .slice(0, HANDOFF_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      trigger: c.trigger,
      lane: c.lane,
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
      target_known: c.targetKnown,
    }));
}
