/**
 * queue-reroute-outcomes.ts — fold the Leader's recorded queue
 * re-routes on router outcomes into per-move tallies.
 *
 * The Leader's board hook runs `routeExpiringCapacity`
 * (src/core/fleet/resource-queue-route.ts) on every live tick: when a
 * lane's included quota or reset bank expires before it can be spent,
 * the pass rewrites the ready.tsv hints of waiting rows toward the
 * under-target lane and appends one `work-market.v1` `queue_reroute`
 * receipt per moved row — `preferred_lane` the hint the row carried
 * (null for open work), `target_lane` the lane it was pointed at,
 * `deadline_at` the allowance deadline driving the move and
 * `reason_codes` (`resource_plan_under_target` plus
 * `expiring_included_quota`/`expiring_reset_bank`). The outcome fold
 * keeps each job's newest receipt as `o.queue_reroute_from`/
 * `o.queue_reroute_to`/`o.queue_reroute_reasons`/
 * `o.queue_reroute_deadline_at` (src/core/router/outcomes.ts):
 * queue-side intent recorded before dispatch — explicitly not the
 * launch record, since the market's own `route_decision` still
 * evaluates the rewritten hint and a later market pick, hysteresis
 * release or lane change can legitimately diverge from the target.
 *
 * Until now nothing joined that recorded re-route to realized
 * outcomes. `phm router outcomes` prints the four labels per job and
 * the `phm improve` queue-reroute backlog turns recurring receipts
 * into queue items without joining outcomes, so the calibration
 * question the receipt exists for went unreported: of the jobs the
 * fleet re-hinted toward expiring quota, which recorded (from → to)
 * moves precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty, did the job actually
 * run on the hinted target, and which allowance deadlines and reason
 * codes drive the moves that pay off?
 *
 * foldQueueRerouteOutcomes is that rollup: one tally per recorded
 * (queue_reroute_from → queue_reroute_to) pair over the caller's
 * outcome set — the retained jobs-ledger window `phm router outcomes`
 * reports. It is read-only analysis of evidence already folded; it
 * writes nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded receipt only, verbatim. An outcome
 *    joins a cell when any queue_reroute_* field recorded a value —
 *    the receipt is atomic, so a real join always carries `to`, but
 *    the presence test keeps a partially recorded fixture honest
 *    rather than guessed. The (null → null) cell collects receipts
 *    whose halves all stayed unrecorded. Outcomes whose job the
 *    Leader never re-hinted — no receipt, an unread market ledger,
 *    or rows that aged out of the tail — join no cell: the untallied
 *    remainder is the never-rerouted cohort, never guessed onto a
 *    pair.
 *  - `reasons` tallies the cell's recorded `queue_reroute_reasons`
 *    codes — a coverage count, not a rate, since a receipt whose
 *    reason list stayed unrecorded contributes to the cell without
 *    naming a why. Codes sort by jobs descending then code and cap
 *    at QUEUE_REROUTE_REASON_MAX — the producer's vocabulary is two
 *    codes today (`resource_plan_under_target` behind every move,
 *    `expiring_included_quota`/`expiring_reset_bank` naming the
 *    allowance) but the fold records whatever bounded codes a
 *    producer wrote, so the cap only bounds a pathological ledger.
 *  - `landed`/`diverged`/`ran_from` measure re-hint fidelity, each a
 *    coverage count over the cell's jobs: `landed` counts outcomes
 *    whose standing claim lane equals the receipt's recorded
 *    `queue_reroute_to` (both recorded); `diverged` counts outcomes
 *    whose standing lane is a different recorded lane; `ran_from`
 *    counts outcomes that ran on the receipt's recorded `from` lane
 *    — the move the re-route made did not take, the subset of
 *    diverged that names the ignored hint specifically (a null
 *    `from` — open work — can never ran_from). An outcome whose
 *    lane stayed unrecorded counts in none of them: the remainder
 *    is the lane-unrecorded cohort, never guessed. The target is
 *    queue-side intent, not a routing commitment — the market still
 *    decides, so these are fidelity counts, never a causal claim.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. A receipt describes the job's newest
 *    recorded re-route — a job re-hinted twice tallies once under
 *    the newest move — so merge_rate is the rerouted cohort's
 *    realized yield, correlation never a causal claim that the
 *    re-hint produced the outcome.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then the
 *    recorded pair with null halves first, so a refresh re-derives
 *    the same list. The vocabulary is open — lane ids cross product
 *    with their null halves — so the cap keeps the largest cells
 *    and drops the tail deterministically.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most queue-reroute cells one fold returns. The pair vocabulary is
 * the lane-id cross product plus its null halves — open, but small
 * in practice — so the cap only bounds a pathological ledger or
 * vocabulary growth, never the honest cells; sorting keeps the
 * largest.
 */
export const QUEUE_REROUTE_OUTCOMES_MAX_CELLS = 128;

/**
 * Most reason codes one cell's nested tally reports. The recorded
 * vocabulary is `resource_plan_under_target` behind every move plus
 * `expiring_included_quota`/`expiring_reset_bank` naming the
 * allowance today, so the cap only bounds a pathological ledger or
 * future vocabulary growth, never the honest reasons.
 */
export const QUEUE_REROUTE_REASON_MAX = 16;

export interface QueueRerouteReasonTally {
  /** The recorded `queue_reroute_reasons` code verbatim in the bounded lowercase shape. */
  reason: string;
  /** Outcomes in the cell whose standing receipt recorded this reason code. */
  jobs: number;
}

export interface QueueRerouteOutcomeTally {
  /** The receipt's recorded `preferred_lane` — the hint the re-route moved the job off; null for open work or an unrecorded hint inside a recorded receipt. */
  queue_reroute_from: string | null;
  /** The receipt's recorded `target_lane` — where the re-route pointed the job; null when the recorded receipt named no target. */
  queue_reroute_to: string | null;
  /** Outcomes in the set whose standing receipt recorded this (from → to) move. */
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
   * The cell's recorded `queue_reroute_reasons` codes tallied per
   * reason — sorted by jobs descending then code and capped at
   * QUEUE_REROUTE_REASON_MAX. Never null: a cell exists only because
   * a receipt recorded, but a receipt whose reason list stayed
   * unrecorded contributes no code, so the list can be empty.
   */
  reasons: QueueRerouteReasonTally[];
  /** Of those, outcomes whose standing claim lane equals the receipt's recorded target. */
  landed: number;
  /** Of those, outcomes whose standing claim lane is a different recorded lane than the receipt's target. */
  diverged: number;
  /** Of those, outcomes that ran on the receipt's recorded from-lane — the re-route's move did not take; always 0 on cells whose from half is null. */
  ran_from: number;
}

interface QueueRerouteCell {
  queue_reroute_from: string | null;
  queue_reroute_to: string | null;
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
  reasons: Map<string, number>;
  landed: number;
  diverged: number;
  ranFrom: number;
}

const newCell = (from: string | null, to: string | null): QueueRerouteCell => ({
  queue_reroute_from: from, queue_reroute_to: to,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  reasons: new Map(), landed: 0, diverged: 0, ranFrom: 0,
});

/**
 * Whether the outcome's standing queue_reroute fields recorded any
 * receipt at all — the same newest-receipt presence test the market
 * fold's hasDecision keeps. Loose null checks: outcome fixtures that
 * predate the fields carry `undefined`, which reads unrecorded like
 * `null`, never a guessed receipt.
 */
const hasReroute = (o: RouterOutcome): boolean =>
  o.queue_reroute_from != null || o.queue_reroute_to != null ||
  o.queue_reroute_reasons != null || o.queue_reroute_deadline_at != null;

/**
 * Pure: tally the recorded queue re-routes across an outcome set.
 * An outcome joins the cell its standing receipt's
 * (queue_reroute_from → queue_reroute_to) pair keys — both halves
 * verbatim, nulls included — once, since every queue_reroute_*
 * field folds from the same newest receipt row. Cells sort by jobs
 * descending, then the recorded pair with null halves first; the
 * result is capped at QUEUE_REROUTE_OUTCOMES_MAX_CELLS. Every rate
 * and mean carries its own recorded denominator and stays null when
 * that denominator is zero — unknown never becomes zero.
 */
export function foldQueueRerouteOutcomes(outcomes: readonly RouterOutcome[]): QueueRerouteOutcomeTally[] {
  const cells = new Map<string, QueueRerouteCell>();
  for (const o of outcomes) {
    if (!hasReroute(o)) continue;
    const from = o.queue_reroute_from ?? null;
    const to = o.queue_reroute_to ?? null;
    const key = `${from ?? ''}\u0000${to ?? ''}`;
    const cell = cells.get(key) ?? newCell(from, to);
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
    if (o.queue_reroute_reasons != null) {
      for (const code of o.queue_reroute_reasons) cell.reasons.set(code, (cell.reasons.get(code) ?? 0) + 1);
    }
    if (o.lane !== null) {
      if (to !== null && o.lane === to) cell.landed += 1;
      else if (to !== null) cell.diverged += 1;
      if (from !== null && o.lane === from) cell.ranFrom += 1;
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) =>
      b.jobs - a.jobs ||
      (a.queue_reroute_from ?? '').localeCompare(b.queue_reroute_from ?? '') ||
      (a.queue_reroute_to ?? '').localeCompare(b.queue_reroute_to ?? ''))
    .slice(0, QUEUE_REROUTE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      queue_reroute_from: c.queue_reroute_from,
      queue_reroute_to: c.queue_reroute_to,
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
      reasons: [...c.reasons.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, QUEUE_REROUTE_REASON_MAX)
        .map(([reason, jobs]) => ({ reason, jobs })),
      landed: c.landed,
      diverged: c.diverged,
      ran_from: c.ranFrom,
    }));
}
