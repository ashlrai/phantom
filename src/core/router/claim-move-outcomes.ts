/**
 * claim-move-outcomes.ts — fold the dispatch claim's recorded lane
 * moves on router outcomes into per-move tallies.
 *
 * dispatchd's `claim`/`batch_claim` rows journal the launch's own
 * routing decision beside the lane it ran on: when the newest claim
 * left the job's recorded lane hint, the row spreads the reason the
 * fleet moved it — the work market's `resource_fit` /
 * `unknown_preference` / `preferred_lane_fallback` chooser verdicts
 * on solo claims (the claim-side `lane_hint` names the market's
 * `preferred_lane` the launch left), the literal `batch_session`
 * when a batch member moved lanes with its session (`lane_hint`
 * names the member's own lane) — and the outcome fold keeps the
 * newest claim's verdict as `o.lane_override`/`o.lane_hint` with
 * `o.lane` naming the lane the job actually ran
 * (src/core/router/outcomes.ts): the launch record, explicitly not
 * the decision record — the claim rows' `lane` is where the job
 * actually ran, and a later hysteresis release, batch move or lane
 * change can legitimately diverge from the market's pick.
 *
 * Until now nothing joined that recorded launch move to realized
 * outcomes. `phm router outcomes` prints the three labels per job,
 * the weight fold tallies `lane_override` reasons only as
 * per-(work_class, lane) group diagnostics without outcomes, the
 * `lane_overrides` block rolls the reasons up per code and the
 * `hint_blocks` block rolls the preferred lane's blocking codes up
 * per code — all reason/code-side views that never name which lane
 * pair actually carried the work — while `market_moves` tallies
 * only the market's decision-side (preferred → chosen) pairs and
 * `phm fleet unfed` counts overridden launches fleet-wide without
 * outcomes. The launch-fidelity question the claim record exists
 * for went unreported: of the jobs dispatch actually moved
 * hint→lane, which recorded pairs precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty, did the launch follow the market's own recorded
 * move or improvise a different one, and do batch-session moves
 * perform differently from market-chooser moves?
 *
 * foldClaimMoveOutcomes is that rollup: one tally per recorded
 * (lane_hint → lane) pair over the caller's outcome set — the
 * retained jobs-ledger window `phm router outcomes` reports. It
 * is read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The pair is the recorded launch record only, verbatim. An
 *    outcome joins a cell when its standing claim recorded a lane
 *    move — `lane_override` non-null, the same cohort the
 *    lane_overrides fold keys on — under the same
 *    newest-claim-stands rule: a later claim that ran on its hint
 *    clears the pair, rows of every other event leave it alone.
 *    `lane_hint` joins only in the bounded lane shape and may stay
 *    null (an override reason without a recorded hint), and `lane`
 *    is the standing recorded lane — null when no retained row
 *    recorded one — so the (null → null) cell honestly collects
 *    moves whose hint and landing lane both stayed unrecorded.
 *    Outcomes whose newest claim ran on its hint, whose claim rows
 *    aged out of the tail, or that never recorded a claim join no
 *    cell: the untallied remainder is the on-hint-or-unrecorded
 *    cohort, never guessed onto a pair.
 *  - `reasons` tallies the cell's recorded `lane_override` codes —
 *    every cohort member carries one, and the same lane pair can
 *    be reached for different whys (`resource_fit` capacity moves
 *    and `batch_session` session moves share a pair shape), so the
 *    nested tally keeps the recorded why beside the pair. Codes
 *    sort by jobs descending then code and cap at
 *    CLAIM_MOVE_REASON_MAX — the producer's vocabulary is closed
 *    today but the fold records whatever bounded code a producer
 *    wrote, so the cap only bounds a pathological ledger.
 *  - `market_matched`/`market_diverged` measure launch-vs-decision
 *    fidelity, each a coverage count over the cell's jobs:
 *    `market_matched` counts outcomes whose claim's recorded
 *    (lane_hint → lane) pair equals the market's newest recorded
 *    (market_preferred → market_lane) pair — both halves recorded
 *    on both sides — and `market_diverged` counts the fully
 *    recorded comparisons that differ. The comparison joins the
 *    two newest recorded verdicts, so a later hysteresis release
 *    or re-decision reads diverged even when dispatch followed an
 *    earlier market pick — divergence is recorded-evidence
 *    disagreement, never proof the launch ignored the market.
 *    Outcomes missing either half on either side — no market
 *    decision, a decision that routed nowhere, an open hint, an
 *    unrecorded claim hint or an unrecorded standing lane — count
 *    in neither: the uncompared remainder is unknown, never
 *    guessed.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The pair describes the job's newest
 *    recorded claim — a job that moved lanes and then merged still
 *    tallies, so merge_rate is the moved cohort's realized yield,
 *    correlation never a causal claim that the move produced the
 *    outcome.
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
 * Most claim-move cells one fold returns. The pair vocabulary is
 * the lane-id cross product plus its null halves — open, but small
 * in practice — so the cap only bounds a pathological ledger or
 * vocabulary growth, never the honest cells; sorting keeps the
 * largest.
 */
export const CLAIM_MOVE_OUTCOMES_MAX_CELLS = 128;

/**
 * Most override reasons one cell's nested tally reports. The
 * recorded vocabulary is a handful of codes — the market's
 * `resource_fit` / `unknown_preference` /
 * `preferred_lane_fallback` chooser verdicts and `batch_session`
 * today — so the cap only bounds a pathological ledger or future
 * vocabulary growth, never the honest reasons.
 */
export const CLAIM_MOVE_REASON_MAX = 16;

export interface ClaimMoveReasonTally {
  /** The recorded `lane_override` code verbatim in the bounded lowercase shape. */
  reason: string;
  /** Outcomes in the cell whose standing claim recorded this override reason. */
  jobs: number;
}

export interface ClaimMoveOutcomeTally {
  /** The claim's recorded `lane_hint` — the lane the launch left; null when the override recorded no usable hint. */
  lane_hint: string | null;
  /** The lane the job actually ran — the outcome's standing recorded lane; null when no retained row recorded one. */
  lane: string | null;
  /** Outcomes in the set whose standing claim recorded this (lane_hint → lane) move. */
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
   * The cell's recorded `lane_override` codes tallied per reason —
   * every cohort member carries one, sorted by jobs descending then
   * code and capped at CLAIM_MOVE_REASON_MAX. Never null: a cell
   * exists only because a claim recorded a move, so at least one
   * reason always tallies.
   */
  reasons: ClaimMoveReasonTally[];
  /**
   * Of those, outcomes whose claim's recorded (lane_hint → lane)
   * pair equals the market's newest recorded (market_preferred →
   * market_lane) pair — both halves recorded on both sides. A
   * coverage count, never a rate.
   */
  market_matched: number;
  /**
   * Of those, outcomes whose fully recorded claim pair differs from
   * the market's newest recorded pair — the launch-vs-decision
   * disagreement count. Outcomes missing either half on either
   * side count in neither this nor market_matched.
   */
  market_diverged: number;
}

interface ClaimMoveCell {
  lane_hint: string | null;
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
  reasons: Map<string, number>;
  marketMatched: number;
  marketDiverged: number;
}

const newCell = (hint: string | null, lane: string | null): ClaimMoveCell => ({
  lane_hint: hint, lane,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  reasons: new Map(), marketMatched: 0, marketDiverged: 0,
});

/**
 * Pure: tally the recorded claim-side lane moves across an outcome
 * set. An outcome joins the cell its standing claim's
 * (lane_hint → lane) pair keys — both halves verbatim, nulls
 * included — once, since `lane_hint`/`lane_override` fold from the
 * same newest claim row and `lane` is the standing recorded lane.
 * Cells sort by jobs descending, then the recorded pair with null
 * halves first; the result is capped at
 * CLAIM_MOVE_OUTCOMES_MAX_CELLS. Every rate and mean carries its
 * own recorded denominator and stays null when that denominator is
 * zero — unknown never becomes zero.
 */
export function foldClaimMoveOutcomes(outcomes: readonly RouterOutcome[]): ClaimMoveOutcomeTally[] {
  const cells = new Map<string, ClaimMoveCell>();
  for (const o of outcomes) {
    if (o.lane_override === null) continue;
    const key = `${o.lane_hint ?? ''}\u0000${o.lane ?? ''}`;
    const cell = cells.get(key) ?? newCell(o.lane_hint, o.lane);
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
    cell.reasons.set(o.lane_override, (cell.reasons.get(o.lane_override) ?? 0) + 1);
    if (o.lane_hint !== null && o.lane !== null
      && o.market_preferred !== null && o.market_lane !== null) {
      if (o.market_preferred === o.lane_hint && o.market_lane === o.lane) cell.marketMatched += 1;
      else cell.marketDiverged += 1;
    }
    cells.set(key, cell);
  }
  return [...cells.values()]
    .sort((a, b) =>
      b.jobs - a.jobs ||
      (a.lane_hint ?? '').localeCompare(b.lane_hint ?? '') ||
      (a.lane ?? '').localeCompare(b.lane ?? ''))
    .slice(0, CLAIM_MOVE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      lane_hint: c.lane_hint,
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
      reasons: [...c.reasons.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, CLAIM_MOVE_REASON_MAX)
        .map(([reason, jobs]) => ({ reason, jobs })),
      market_matched: c.marketMatched,
      market_diverged: c.marketDiverged,
    }));
}
