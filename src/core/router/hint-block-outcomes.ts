/**
 * hint-block-outcomes.ts — fold the dispatch claim's recorded
 * lane-hint blocking codes on router outcomes into per-code tallies.
 *
 * dispatchd's `claim` rows journal the launch's routing decision
 * beside the lane it ran on: when the work market's route_decision
 * picked a lane other than the job's hint, the claim spreads the
 * rejected preferred lane's `reason_codes` as
 * `lane_hint_blocked_by` — the market's per-clause verdict for why
 * the hinted lane could not take the job (`quota_exhausted`,
 * `saturated`, `held`, `provider_backoff`, `hysteresis_*`,
 * `cost_class_*`, `unavailable`, `lower_rank` and the rest of the
 * decision row's closed vocabulary; contrib/mac/dispatchd.py,
 * docs/QUEUE.md). The outcome fold keeps the newest claim's list as
 * `o.lane_hint_blocked_by` (src/core/router/outcomes.ts) under the
 * same newest-claim-stands rule the lane-override pair follows: a
 * later claim that ran on its hint clears the codes, rows of every
 * other event leave them alone, and entries join only in the
 * bounded lowercase reason-code shape, deduplicated in recorded
 * order and capped. A recorded empty list stays `[]` — the market's
 * own "nothing blocked it" verdict (the preferred lane was unknown
 * to the market or merely outranked rather than rejected) — while a
 * missing or all-unrecognizable list reads as unrecorded (`null`).
 *
 * The coarser surfaces already exist: the per-job
 * `lane_hint_blocked_by=[...]` label prints on each outcome row, the
 * weight fold tallies the codes only as per-(work_class, lane)
 * group diagnostics (`lane_blocked_known`/`lane_blocked_reasons` —
 * counts inside each proposal group, never joined to realized
 * outcomes) alongside its `lane_override_reasons` and
 * `market_rejected_reasons` code tallies and `unknown_market_*`
 * cohort diagnostics, and the route-journal backlog quotes the
 * field inside its hunt text — none of which join the
 * clause-level record against the job's realized outcome. Until
 * now nothing answered the blocking-code
 * question the receipts exist for: of the jobs whose preferred lane
 * was blocked by quota_exhausted versus hysteresis holds versus
 * saturation, which recorded codes precede held merges and
 * first-pass CI, which precede work that never resolves or still
 * finishes empty — and is a recorded block a capacity-noise signal
 * or a predictor of bad outcomes?
 *
 * foldHintBlockOutcomes is that rollup: one tally per recorded
 * blocking code over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The code is the recorded label only, verbatim from the market's
 *    bounded reason-code shape. An outcome joins a cell for each
 *    distinct code its standing claim's list carries — cells overlap
 *    by design, the same rule the market_reasons fold keeps, since a
 *    claim blocked by several clauses honestly evidences each. Jobs
 *    whose standing claim recorded no override
 *    (`lane_hint_blocked_by` null — on-hint claims and claims whose
 *    override record never resolved), a recorded empty list (`[]` —
 *    the market's "nothing blocked it" verdict: unknown preference
 *    or merely outranked, not a rejection) and jobs with no claim
 *    row at all join no cell; the untallied remainder is the
 *    unblocked-or-unrecorded cohort, never guessed onto a code.
 *  - `hinted` counts the cell's outcomes whose claim also recorded
 *    the blocked lane (`lane_hint` non-null) — a coverage count,
 *    never a rate; consumers join `o.lane_hint` for which lane was
 *    refused.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The codes describe the job's newest
 *    recorded claim — a job that overrode its hint and then merged
 *    still tallies, so merge_rate is the blocked cohort's realized
 *    yield, correlation never a causal claim about the block.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending then code,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most hint-block cells one fold returns. The market's blocking-code
 * vocabulary is a bounded reason-code table of roughly two dozen
 * codes; the cap only bounds a pathological ledger or future
 * vocabulary growth, never the honest codes.
 */
export const HINT_BLOCK_OUTCOMES_MAX_CELLS = 32;

export interface HintBlockOutcomeTally {
  /**
   * The recorded blocking code — the claim's
   * `lane_hint_blocked_by` entry verbatim in the bounded lowercase
   * reason-code shape: the rejected preferred lane's recorded
   * `reason_codes` (`quota_exhausted`, `saturated`, `held`,
   * `provider_backoff`, `hysteresis_*`, `cost_class_*`,
   * `unavailable`, `lower_rank` and kin).
   */
  code: string;
  /**
   * Outcomes whose standing claim's blocking list carries this
   * code — a job joins once per distinct code it records, so cells
   * overlap by design.
   */
  jobs: number;
  /** Of those, claims that also recorded the blocked lane (`lane_hint` non-null) — a coverage count, never a rate. */
  hinted: number;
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

interface HintBlockCell {
  code: string;
  jobs: number;
  hinted: number;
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
 * Pure: tally the recorded lane-hint blocking codes across an
 * outcome set. An outcome joins each distinct code its
 * `lane_hint_blocked_by` list carries once; cells sort by jobs
 * descending then code ascending and the result is capped at
 * HINT_BLOCK_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldHintBlockOutcomes(outcomes: readonly RouterOutcome[]): HintBlockOutcomeTally[] {
  const cells = new Map<string, HintBlockCell>();
  for (const o of outcomes) {
    if (o.lane_hint_blocked_by === null || o.lane_hint_blocked_by.length === 0) continue;
    const joined = new Set<string>();
    for (const code of o.lane_hint_blocked_by) {
      if (joined.has(code)) continue;
      joined.add(code);
      const cell = cells.get(code) ?? {
        code, jobs: 0, hinted: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      };
      cell.jobs += 1;
      if (o.lane_hint !== null) cell.hinted += 1;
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
      cells.set(code, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.code.localeCompare(b.code))
    .slice(0, HINT_BLOCK_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      code: c.code,
      jobs: c.jobs,
      hinted: c.hinted,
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
