/**
 * noop-outcomes.ts — fold the fleet's recorded terminal no-op verdict
 * on router outcomes into per-reason tallies.
 *
 * dispatchd's admission check, recut-skip and repair-freshness
 * verdicts and restock's precheck retirements write
 * `{event:'outcome', state:'DONE-NOOP'}` rows — the canonical
 * empty-family phase the sibling readers share (EMPTY,
 * EMPTY_DONE, SKIPPED-EMPTY and NOOP are the defensive dialect
 * spellings; SKIPPED stays out so a batch member's task_outcome
 * word never mints a job verdict) — when they find the job's
 * target already resolved and no publishable work is needed
 * (contrib/mac/dispatchd.py, mirrored in
 * src/core/router/outcomes.ts): `already-merged` when the job
 * itself already merged, `target_pr_merged`/`target_pr_closed`
 * and the `target_pr_*_resolved` freshness verdicts when the
 * job's standing pull request reached a terminal state,
 * `recut-already-merged` when a recut's prior attempt already
 * landed (carrying `repeatOf`/`repeat_of` naming that attempt),
 * and the precheck retirement labels when restock retires the
 * line. The outcome fold keeps the standing verdict per job as
 * `o.noop`/`noop_reason`/`noop_repeat_of`: the newest
 * empty-family row marks it and resolves any standing
 * `skipped`/`deferred` verdict, while every newer launch-decision
 * receipt — a `claim`/`batch_claim`/`launch` dispatch, a
 * skip-gate row, a keep-queued receipt or a `recut_admission`
 * verdict — supersedes it to `false`.
 *
 * Until now nothing joined the no-op verdict against the job's
 * realized outcome. `phm router outcomes` prints the triple per
 * job and counts `noop=` in its summary line, the weight fold
 * tallies the recorded reasons only inside its unknown-outcome
 * cohort (`unknown_noop`/`unknown_noop_reasons`) — which sees
 * the verdicts that never resolved and never the ones that did —
 * the `covers` block joins only the verdicts that recorded a
 * covering job (`noop_repeat_of` non-null), and the admission
 * and recut backlogs turn recurring verdicts into queue items
 * without joining outcomes. The verdict-precision question the
 * receipts exist for went unreported: of the jobs whose standing
 * launch decision was a recorded terminal no-op, which recorded
 * reasons coincide with held merges — the fleet judged the work
 * already covered and the merge evidence stands — and which
 * precede work that never resolves or closed unmerged?
 *
 * foldNoopOutcomes is that rollup: one tally per recorded no-op
 * reason over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded standing verdict only: an
 *    outcome joins when `noop === true`. `noop === false` — a
 *    verdict was recorded but a later launch decision
 *    superseded it — and `null` — no empty-family evidence —
 *    join no cell: their standing verdict is "not a no-op", and
 *    counting them would blur the cohort the tally exists to
 *    measure.
 *  - The cell key is the weight fold's own `unknown_noop_reasons`
 *    derivation so the two surfaces share vocabulary:
 *    `noop_reason` when the standing verdict recorded a bounded
 *    label, else `unlabeled` — a recorded verdict carrying no
 *    reason, an honest bucket distinct from missing evidence.
 *    The writers' vocabulary is closed today (`already-merged`,
 *    the `target_pr_*` family, `recut-already-merged`, the
 *    precheck retirement labels) but the fold records whatever
 *    bounded label a producer wrote; it never guesses a cause.
 *  - `covered` counts the cell's verdicts whose row recorded a
 *    covering job (`noop_repeat_of` non-null — the recut
 *    verdict's in-flight or merged prior attempt; the dispatchd
 *    admission, repair-freshness and restock retirements record
 *    no cover, so their cells read covered 0). A coverage count
 *    of the recorded field, never a rate and never a guess at
 *    intent.
 *  - The verdict is terminal in intent — the fleet judged no
 *    publishable work needed — yet merge and outcome evidence
 *    still lands independently: merge/outcome rows of other
 *    phases are not launch decisions and never supersede the
 *    no-op verdict, so a job no-op'd and later recorded as
 *    merged still tallies. A cell's `merge_rate` is therefore
 *    the recorded no-op cohort's realized yield — for the
 *    already-covered reasons (`already-merged`,
 *    `target_pr_merged`, `recut-already-merged`) a high held
 *    count is the expected precision signature, while
 *    `target_pr_closed` and the precheck retirement labels
 *    measure retired work whose cover never landed —
 *    correlation never a causal claim that the verdict produced
 *    the outcome. `resolved` counts only outcomes whose standing
 *    merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null
 *    when no verdict was recorded — never zero-filled. Held
 *    follows the weight fold's own convention: `merged === true`
 *    with `reverted !== true`; a merge recorded as reverted
 *    counts in `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by
 *    `cost_known`, `wall_s_mean` by `wall_known` and
 *    `empty_rate` by `empty_known` — each null when its
 *    denominator is zero. No-op'd jobs mostly never ran since
 *    the verdict, so `empty_known`/`wall_known` stay honestly
 *    small — a low denominator is coverage, not a zero.
 *  - Deterministic order: cells sort by jobs descending, then
 *    reason, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most no-op cells one fold returns. The recorded vocabulary is
 * the producers' closed reason set plus `unlabeled`; the cap only
 * bounds a pathological ledger or future vocabulary growth,
 * never the honest labels.
 */
export const NOOP_OUTCOMES_MAX_CELLS = 32;

export interface NoopOutcomeTally {
  /**
   * The recorded terminal no-op reason — the weight fold's
   * `unknown_noop_reasons` vocabulary verbatim: the standing
   * verdict's bounded `noop_reason` label (`already-merged`,
   * the `target_pr_*` family, `recut-already-merged`, the
   * precheck retirement labels) or `unlabeled` when the verdict
   * recorded no reason.
   */
  reason: string;
  /** Outcomes in the set whose standing launch decision is this recorded terminal no-op verdict. */
  jobs: number;
  /** Of those, verdicts whose row recorded a covering job (`noop_repeat_of` non-null) — a coverage count, never a rate. */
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

interface NoopCell {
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
 * Pure: tally the recorded terminal no-op verdict across an
 * outcome set. Cells sort by jobs descending then reason
 * ascending; the result is capped at NOOP_OUTCOMES_MAX_CELLS
 * with the largest cells kept.
 */
export function foldNoopOutcomes(outcomes: readonly RouterOutcome[]): NoopOutcomeTally[] {
  const cells = new Map<string, NoopCell>();
  for (const o of outcomes) {
    if (o.noop !== true) continue;
    const reason = o.noop_reason ?? 'unlabeled';
    const cell = cells.get(reason) ?? {
      reason, jobs: 0, covered: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
    };
    cell.jobs += 1;
    if (o.noop_repeat_of !== null) cell.covered += 1;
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
    .slice(0, NOOP_OUTCOMES_MAX_CELLS)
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
