/**
 * empty-verdict-outcomes.ts — fold the fleet's recorded finish
 * productivity verdict on router outcomes into per-verdict tallies.
 *
 * dispatchd's job_diff_metrics writes `empty` on the finish metric —
 * `true` when the finished worktree held no publishable diff, `false`
 * when it held one (contrib/mac/dispatchd.py; local_job.py's
 * supervised finishes carry the same field) — and the outcome fold
 * keeps the newest explicit boolean as `o.empty`: `null` when no
 * retained finish row recorded the verdict at all.
 *
 * Until now nothing joined the verdict against the job's realized
 * outcome. Every per-group tally carries the recorded empty-finish
 * rate (`empty_known`/`empty`/`empty_rate`) inside its own cell — the
 * lanes, models, tiers, repos, classes and every verdict fold answer
 * "of THIS group's jobs, how many finished empty" — but no surface
 * answered the cohort-level question the verdict exists for: of the
 * jobs whose finish recorded a diff versus those whose finish
 * recorded none, what did each cohort realize? The per-job `empty=`
 * label prints the verdict one job at a time, `phm fleet empties`
 * groups the empty side by recorded cause, and the weight fold's
 * unknown-cohort `unknown_empty` count sees only the outcomes that
 * never resolved — the resolved-yield split between recorded-diff
 * and recorded-empty finishes went unreported.
 *
 * foldEmptyVerdicts is that rollup: one tally per recorded verdict —
 * `empty` (the finish recorded no diff) and `produced` (the finish
 * recorded a diff) — over the caller's outcome set, the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The cohort is the recorded verdict only: an outcome joins when
 *    `empty` is non-null. `null` — no retained finish row recorded
 *    the field — joins no cell: missing evidence is not a third
 *    verdict, and counting it would blur the cohort the tally
 *    exists to measure.
 *  - The cell key is the recorded boolean's own meaning, never a
 *    guess at cause: `empty` for `empty === true`, `produced` for
 *    `empty === false`. Why an empty finish stayed empty is the
 *    empty_class/empty_tag/failure_class folds' question; this
 *    fold asks only what each verdict's cohort realized.
 *  - Merge and outcome evidence lands independently of the finish
 *    verdict — a job recorded `empty` can still carry a later merge
 *    or close verdict from another phase, so a cell's `merge_rate`
 *    is the recorded cohort's realized yield, correlation never a
 *    causal claim that the verdict produced the outcome. `resolved`
 *    counts only outcomes whose standing merge verdict is recorded
 *    (`merged` non-null); `merge_rate` is held merges over resolved
 *    and stays null when no verdict was recorded — never zero-filled.
 *    Held follows the weight fold's own convention: `merged === true`
 *    with `reverted !== true`; a merge recorded as reverted counts
 *    in `reverted`, never as held.
 *  - The diff-size figures are the finish row's own recorded
 *    measurement, not a re-derivation: `diff_known` counts outcomes
 *    carrying a recorded `diff_files`, `diff_files_mean` and
 *    `diff_lines_mean` average the recorded values over their own
 *    known subsets (`diff_lines` stays null on rows whose untracked
 *    files made the total unmeasurable, so its mean divides only by
 *    the rows that recorded one). An `empty` cell reading a nonzero
 *    mean is recorded evidence of a diff the verdict called empty —
 *    reported, never reconciled.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` — each null when its denominator
 *    is zero. A low denominator is coverage, not a zero.
 *  - Deterministic order: cells sort by jobs descending then
 *    verdict, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most verdict cells one fold returns. The recorded vocabulary is
 * the two boolean verdicts; the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest labels.
 */
export const EMPTY_VERDICT_OUTCOMES_MAX_CELLS = 8;

export interface EmptyVerdictTally {
  /**
   * The recorded finish productivity verdict — `empty` when the
   * finish row recorded `empty: true` (no publishable diff),
   * `produced` when it recorded `empty: false` (a diff was
   * recorded).
   */
  verdict: 'empty' | 'produced';
  /** Outcomes in the set whose standing finish verdict is this recorded value. */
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
  /** Of those, outcomes carrying a recorded diff_files (the finish row's measured changed-file count). */
  diff_known: number;
  /** Mean recorded diff_files over diff_known; null when none recorded. */
  diff_files_mean: number | null;
  /** Of those, outcomes carrying a recorded diff_lines (null stays unmeasurable, never zero-filled). */
  diff_lines_known: number;
  /** Mean recorded diff_lines over diff_lines_known; null when none recorded. */
  diff_lines_mean: number | null;
}

interface EmptyCell {
  verdict: 'empty' | 'produced';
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
  diffKnown: number;
  diffFilesSum: number;
  diffLinesKnown: number;
  diffLinesSum: number;
}

/**
 * Pure: tally the recorded finish productivity verdict across an
 * outcome set. Cells sort by jobs descending then verdict ascending;
 * the result is capped at EMPTY_VERDICT_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldEmptyVerdicts(outcomes: readonly RouterOutcome[]): EmptyVerdictTally[] {
  const cells = new Map<'empty' | 'produced', EmptyCell>();
  for (const o of outcomes) {
    if (o.empty === null) continue;
    const verdict = o.empty ? 'empty' : 'produced';
    const cell = cells.get(verdict) ?? {
      verdict, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, diffKnown: 0, diffFilesSum: 0,
      diffLinesKnown: 0, diffLinesSum: 0,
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
    if (o.diff_files !== null) { cell.diffKnown += 1; cell.diffFilesSum += o.diff_files; }
    if (o.diff_lines !== null) { cell.diffLinesKnown += 1; cell.diffLinesSum += o.diff_lines; }
    cells.set(verdict, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.verdict.localeCompare(b.verdict))
    .slice(0, EMPTY_VERDICT_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      verdict: c.verdict,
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
      diff_known: c.diffKnown,
      diff_files_mean: c.diffKnown === 0 ? null : round6(c.diffFilesSum / c.diffKnown),
      diff_lines_known: c.diffLinesKnown,
      diff_lines_mean: c.diffLinesKnown === 0 ? null : round6(c.diffLinesSum / c.diffLinesKnown),
    }));
}
