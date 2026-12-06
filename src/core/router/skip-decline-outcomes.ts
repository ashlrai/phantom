/**
 * skip-decline-outcomes.ts — fold the recorded skip-gate launch decline
 * on router outcomes into per-reason tallies.
 *
 * dispatchd's `empty_gate`/precheck skip paths and restock's empty gate
 * append `skipped_empty` receipts (the `precheck_skip` spelling the
 * sibling fleet readers honor for the same rows) when they decline a
 * ready line instead of launching it — `reason` carries the empty
 * gate's recorded vocabulary (`upkeep_empty_same_base`,
 * `prompt_empty_same_base_24h`, `task_empty_repeat_24h`), `code` the
 * precheck gate's exit status. The outcome fold keeps the standing
 * verdict per job as `o.skipped`/`skip_reason`/`skip_code`
 * (src/core/router/outcomes.ts): the newest decline stands until a
 * later `claim`/`batch_claim`/`launch` dispatch or the gate's own
 * `applied:false` dry-run receipt supersedes it to `false`, and
 * `finish`/`publish`/`outcome` rows never touch it. `phm jobs skipped`
 * folds the same rows into its per-job skip table, `phm fleet
 * skip-reasons`/`dead-heads` report the queue side, and the
 * empty-gate improvement backlog turns recurring declines into queue
 * items — none of which join the decline against the job's realized
 * outcome. The weight fold tallies the recorded reasons only inside
 * its unknown-outcome cohort (`unknown_skip_reasons`) to explain
 * unresolved jobs — it never sees the declines that resolved.
 *
 * Until now nothing answered the decline-precision question the
 * receipts exist for: of the jobs whose standing launch decision was
 * a recorded skip-gate decline, what did they go on to do — which
 * recorded decline reasons precede held merges (the fleet declined
 * the launch yet the work landed anyway, through a recut, a requeue
 * under a new key or a duplicate's merge), which precede work that
 * never resolves, and does the empty gate's own reason vocabulary
 * carry different outcome profiles?
 *
 * foldSkipDeclineOutcomes is that rollup: one tally per recorded
 * decline key over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded standing decline only: an outcome
 *    joins when `skipped === true`. `skipped === false` — a decline
 *    was recorded but a later dispatch superseded it — and `null` —
 *    no skip evidence — join no cell: their standing verdict is "not
 *    declined", and counting them would blur the cohort the tally
 *    exists to measure.
 *  - The cell key is the weight fold's own `unknown_skip_reasons`
 *    derivation so the two surfaces share vocabulary: `skip_reason`
 *    when the standing decline recorded a bounded label, else
 *    `code:<n>` for a gate-code-only decline (`skip_code`, the
 *    precheck exit status the reason fields left unrecorded), else
 *    `unlabeled` — a recorded decline carrying neither, an honest
 *    bucket distinct from missing evidence. A decline whose reason
 *    label was malformed still joins under its recorded code or
 *    `unlabeled`; the fold never guesses a cause.
 *  - A standing decline is a launch decision, not a terminal verdict.
 *    The declined job may still merge — merge/outcome rows never
 *    supersede the skip verdict, so a job declined and later merged
 *    through another path keeps `skipped === true` and tallies: its
 *    cell's `merge_rate` is the decline cohort's realized yield, the
 *    gate-precision evidence. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero. Declined jobs mostly
 *    never ran, so `empty_known`/`wall_known` stay honestly small —
 *    a low denominator is coverage, not a zero.
 *  - Deterministic order: cells sort by jobs descending, then key,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most skip-decline cells one fold returns. The recorded vocabulary
 * is the empty gate's fixed reasons, bounded `code` strings, the
 * precheck gate's small integer exit statuses and `unlabeled`; the
 * cap only bounds a pathological ledger or vocabulary growth, never
 * the honest labels.
 */
export const SKIP_DECLINE_OUTCOMES_MAX_CELLS = 32;

export interface SkipDeclineOutcomeTally {
  /**
   * The recorded decline key — the weight fold's `unknown_skip_reasons`
   * vocabulary verbatim: the standing decline's bounded `skip_reason`
   * label, `code:<n>` for a gate-code-only decline, or `unlabeled`
   * when the decline recorded neither.
   */
  reason: string;
  /** Outcomes in the set whose standing launch decision is this recorded decline. */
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

interface DeclineCell {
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
}

/**
 * Pure: tally the recorded skip-gate decline across an outcome set.
 * Cells sort by jobs descending then reason ascending; the result is
 * capped at SKIP_DECLINE_OUTCOMES_MAX_CELLS with the largest cells
 * kept.
 */
export function foldSkipDeclineOutcomes(outcomes: readonly RouterOutcome[]): SkipDeclineOutcomeTally[] {
  const cells = new Map<string, DeclineCell>();
  for (const o of outcomes) {
    if (o.skipped !== true) continue;
    const reason = o.skip_reason ?? (o.skip_code !== null ? `code:${o.skip_code}` : 'unlabeled');
    const cell = cells.get(reason) ?? {
      reason, jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    cells.set(reason, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, SKIP_DECLINE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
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
    }));
}
