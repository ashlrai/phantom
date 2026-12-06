/**
 * diff-size-outcomes.ts — fold the finish row's recorded diff size on
 * router outcomes into per-size-band tallies.
 *
 * contrib/mac/dispatchd.py's job_diff_metrics measures every finished
 * job's final tracked tree against its launch base — `diff_files` the
 * changed-path count (tracked diff paths union untracked files,
 * BRIDGE_NOTES.md excluded) and `diff_lines` the additions-plus-
 * deletions total — and stamps both on the finish row the outcome
 * fold keeps newest-explicit-wins as `o.diff_files`/`o.diff_lines`
 * (src/core/router/outcomes.ts). `diff_lines` stays null when
 * untracked files made the line total unmeasurable — a recorded
 * partial measurement, never a zero — and both stay null when the
 * probe never ran (pre-field rows, non-dispatchd dialects, jobs that
 * never reached a finish).
 *
 * Until now nothing aggregated change size against realized outcomes.
 * The per-job `diff_files=`/`diff_lines=` labels are not even printed
 * on the outcome line — the weight fold reads the pair only as
 * per-(work_class, lane) group means (`diff_files_mean`/
 * `diff_lines_mean`), the outside-PR backlogs quote means for
 * reverted merges only, and eval-report averages them per cohort —
 * so the dose question went unreported: do jobs whose recorded diff
 * stayed small merge, pass CI first time and finish cheap and fast
 * at the same rate jobs whose recorded diff ran large, do the
 * recorded-empty band and the untracked-files band hide different
 * yields, and where does the fleet's own scope-budget ladder
 * (docs/QUEUE.md's tier-scaled file/line budgets) sit against the
 * merge evidence?
 *
 * foldDiffSizeOutcomes is that rollup: one tally per recorded size
 * band over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The band is the recorded label only. An outcome joins a cell
 *    when its standing finish row recorded a usable `diff_lines` —
 *    the producer's own measured total, banded by the fold's fixed
 *    ladder (`lines_0` through `lines_2000_plus`). An outcome whose
 *    probe recorded `diff_files` but left `diff_lines` null —
 *    untracked files made the line total unknowable — joins the
 *    `unmeasured` cell: a recorded coverage state, distinct from
 *    missing evidence. Outcomes with neither figure recorded —
 *    never finished, pre-field rows, vitals-less dialects — join no
 *    cell: the untallied remainder is the no-recorded-size cohort,
 *    never guessed onto a band.
 *  - The size describes the job's final tree at its last recorded
 *    finish, not the attempt that produced the merge verdict — the
 *    same newest-finish rule every finish field keeps. A job whose
 *    diff was measured once and later rows dropped the figures keeps
 *    the standing record; a recut or retry that finished again
 *    replaces it wholesale.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held. The `lines_0` band overlaps the
 *    recorded-empty cohort by construction — a zero-line measured
 *    diff is what `empty === true` records — plus the rarer
 *    zero-delta file touches (mode-only changes); both are real
 *    recorded states, tallied as measured.
 *  - `diff_files_mean` divides by `files_known` — the cell's
 *    outcomes whose standing row also recorded the file count —
 *    and stays null when that denominator is zero, matching the
 *    mean-with-coverage convention every sibling tally keeps. In
 *    practice the producer writes the pair together, so coverage
 *    is near-total inside measured cells; the count stays explicit
 *    because a partial row could record one figure without the
 *    other.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *  - Deterministic order: measured bands present ascending on the
 *    size ladder — the dose-response read the block exists for —
 *    then `unmeasured` last, so a refresh re-derives the same list.
 *    The vocabulary is closed at six cells; the cap only bounds a
 *    pathological ledger or future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most diff-size cells one fold returns. The band vocabulary is
 * closed — five measured line bands plus `unmeasured` — so the cap
 * only guards a pathological ledger or a future vocabulary growth,
 * never the honest cells.
 */
export const DIFF_SIZE_OUTCOMES_MAX_CELLS = 16;

/** The cell key for outcomes whose probe recorded files but no usable line total. */
export const DIFF_SIZE_OUTCOMES_UNMEASURED = 'unmeasured';

/**
 * The recorded size band an outcome joins. Measured bands key on
 * the standing `diff_lines` total — additions plus deletions across
 * the job's final tracked tree — on the fold's fixed ladder;
 * `unmeasured` collects outcomes whose probe recorded `diff_files`
 * while `diff_lines` stayed null (untracked files made the line
 * total unknowable). Both figures null — no recorded finish
 * measurement — joins no cell.
 */
export type DiffSizeBand =
  | 'lines_0'
  | 'lines_1_99'
  | 'lines_100_499'
  | 'lines_500_1999'
  | 'lines_2000_plus'
  | typeof DIFF_SIZE_OUTCOMES_UNMEASURED;

/** The measured-band ladder in presentation order; `unmeasured` sorts last. */
const BAND_ORDER: readonly DiffSizeBand[] = [
  'lines_0', 'lines_1_99', 'lines_100_499', 'lines_500_1999', 'lines_2000_plus', DIFF_SIZE_OUTCOMES_UNMEASURED,
];

const bandRank = (band: DiffSizeBand): number => BAND_ORDER.indexOf(band);

const bandOf = (lines: number): DiffSizeBand => {
  if (lines === 0) return 'lines_0';
  if (lines < 100) return 'lines_1_99';
  if (lines < 500) return 'lines_100_499';
  if (lines < 2000) return 'lines_500_1999';
  return 'lines_2000_plus';
};

export interface DiffSizeOutcomeTally {
  /** The recorded size band the standing finish row's diff measurement landed in. */
  band: DiffSizeBand;
  /** Outcomes in the set whose standing finish recorded this band. */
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
  /** Of those, outcomes whose standing row also recorded the diff_files count. */
  files_known: number;
  /** Mean recorded diff_files over files_known; null when none recorded. */
  diff_files_mean: number | null;
}

interface DiffSizeCell {
  band: DiffSizeBand;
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
  filesKnown: number;
  filesSum: number;
}

const newCell = (band: DiffSizeBand): DiffSizeCell => ({
  band, jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
  emptyKnown: 0, empty: 0, filesKnown: 0, filesSum: 0,
});

/**
 * Pure: tally the recorded diff-size bands across an outcome set. An
 * outcome joins the cell its standing finish row's `diff_lines`
 * bands into — `unmeasured` when the probe recorded `diff_files`
 * but the line total stayed null — once, since both figures come
 * from the same newest finish measurement. Cells present ascending
 * on the size ladder with `unmeasured` last; the result is capped
 * at DIFF_SIZE_OUTCOMES_MAX_CELLS. Every rate and mean carries its
 * own recorded denominator and stays null when that denominator is
 * zero — unknown never becomes zero.
 */
export function foldDiffSizeOutcomes(outcomes: readonly RouterOutcome[]): DiffSizeOutcomeTally[] {
  const cells = new Map<DiffSizeBand, DiffSizeCell>();
  for (const o of outcomes) {
    const band = o.diff_lines !== null
      ? bandOf(o.diff_lines)
      : o.diff_files !== null ? DIFF_SIZE_OUTCOMES_UNMEASURED : null;
    if (band === null) continue;
    const cell = cells.get(band) ?? newCell(band);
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
    if (o.diff_files !== null) { cell.filesKnown += 1; cell.filesSum += o.diff_files; }
    cells.set(band, cell);
  }
  return [...cells.values()]
    .sort((a, b) => bandRank(a.band) - bandRank(b.band))
    .slice(0, DIFF_SIZE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      band: c.band,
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
      files_known: c.filesKnown,
      diff_files_mean: c.filesKnown === 0 ? null : round6(c.filesSum / c.filesKnown),
    }));
}
