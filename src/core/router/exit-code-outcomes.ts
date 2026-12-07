/**
 * exit-code-outcomes.ts — fold the recorded run exit status on router
 * outcomes into per-exit-class tallies.
 *
 * The finish row's `exit_code` is the worker's recorded exit status —
 * launch.sh's `rcw` writes the agent pipeline's PIPESTATUS[0] to
 * `<job>.rc` and dispatchd's reap copies it onto the `finish` metric
 * (contrib/mac/dispatchd.py), local_job.py's supervised cap writes
 * the same field for its own timeout verdict, and the outcome fold
 * keeps the newest explicit `exit_code`/`exitCode` value as
 * `o.exit_code` (src/core/router/outcomes.ts) — negative values are
 * signal exits and stay recorded, like every other newest-explicit
 * finish field. It stays null when no retained row recorded one —
 * jobs that never reached a finish, pre-field rows and
 * vitals-less dialects — a recorded floor, never a zero.
 *
 * Until now the standing status reached only the per-job
 * `exit_code=` label and the weight fold's unknown-cohort
 * `unknown_nonzero_exit` count — nothing aggregated it against
 * realized outcomes, and the classified fields do not cover the
 * cohort: `empty_class` and `failure_reason` populate only when the
 * finish recorded `empty === true` (launch_precheck's
 * classify_empty returns null for a diff-producing finish), and
 * `failure_class` joins only the devin pool's devin_failure verdict
 * or a launch_failed give_up reason — so on the finishes that
 * produced publishable work, the raw exit status is the ONLY
 * recorded run verdict, and the fleet's two recorded abnormal
 * endings had no aggregate at all: `exit_code` 124, the reap's
 * max-runtime kill and local_job's supervised-cap verdict that
 * launch_precheck maps to `launch_timeout` in both classifiers and
 * session-lifecycle reads as the timeout cut-off, and signal
 * deaths, recorded both as negative values (the Python returncode
 * dialect) and as the shell 128+n convention PIPESTATUS writes —
 * the same convention src/core/connectors/exec.ts uses.
 *
 * foldExitCodeOutcomes is that rollup: one tally per recorded exit
 * class over the caller's outcome set — the retained jobs-ledger
 * window `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The class is the recorded shape only. An outcome joins a cell
 *    when its standing `exit_code` is non-null, classed by the
 *    fold's closed four-word derivation: `zero` (recorded 0 — the
 *    clean finish), `timeout` (recorded 124 — the fleet's
 *    recorded max-runtime kill verdict), `signal` (a recorded
 *    negative value, or a recorded 129–192 status — the two
 *    signal-death shapes the ledger's producers write) and
 *    `nonzero` (every other recorded nonzero status — agent and
 *    script error exits the ledger does not mark as the timeout
 *    verdict or a signal-death shape). A recorded 128 stays
 *    `nonzero` — it is not a signal-death shape under either
 *    convention. Outcomes whose standing exit status stayed null
 *    join no cell: the untallied remainder is the
 *    no-recorded-exit cohort, never guessed onto a class.
 *  - `exit_code` describes the job's standing figure — the newest
 *    recognized value across the retained rows, like the other
 *    finish fields: a recut or retry that finished again replaces
 *    it wholesale, and a later row without the field keeps the
 *    standing record. Attempt-level churn stays in the ledger.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides
 *    by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero. Every
 *    cell member carries a recorded `exit_code` by construction,
 *    so there is no per-cell coverage count to report — the class
 *    itself is the coverage.
 *  - Deterministic order: cells sort by jobs descending then
 *    class, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most exit-class cells one fold returns. The derivation is closed
 * at four classes (`zero`, `nonzero`, `timeout`, `signal`); the cap
 * only bounds a pathological ledger or future vocabulary growth,
 * never the honest cells.
 */
export const EXIT_CODE_OUTCOMES_MAX_CELLS = 8;

/**
 * The recorded exit-status class an outcome joins. The fold derives
 * it from the standing `exit_code` — never a recorded label:
 *  - `zero` — recorded 0, the clean finish;
 *  - `timeout` — recorded 124, the fleet's recorded max-runtime
 *    kill verdict (dispatchd's reap writes `.rc` 124 past the
 *    job's runtime limit and local_job.py's supervised cap
 *    returns it; launch_precheck maps it to `launch_timeout` in
 *    both classifiers and session-lifecycle reads it as the
 *    timeout cut-off);
 *  - `signal` — a recorded negative value (the Python returncode
 *    dialect, which the outcome fold documents as signal exits)
 *    or a recorded 129–192 status (the shell 128+n convention
 *    launch.sh's PIPESTATUS writes for signal deaths, the same
 *    convention src/core/connectors/exec.ts uses);
 *  - `nonzero` — every other recorded nonzero status: agent and
 *    script error exits the ledger does not mark as the timeout
 *    verdict or a signal-death shape.
 */
export type ExitCodeClass = 'zero' | 'nonzero' | 'timeout' | 'signal';

/**
 * The recorded exit status's class under the fold's closed
 * derivation. 124 is checked before the signal range so the
 * recorded timeout verdict never reads as a signal death; 128
 * itself is not a 128+n signal shape and stays `nonzero`.
 */
const classOf = (code: number): ExitCodeClass => {
  if (code === 0) return 'zero';
  if (code === 124) return 'timeout';
  if (code < 0 || (code > 128 && code <= 192)) return 'signal';
  return 'nonzero';
};

export interface ExitCodeOutcomeTally {
  /** The recorded exit-status class the standing `exit_code` derived. */
  exit_class: ExitCodeClass;
  /** Outcomes in the set whose standing recorded exit status classed here. */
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

interface ExitCodeCell {
  exitClass: ExitCodeClass;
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
 * Pure: tally the standing recorded exit status across an outcome
 * set. An outcome joins the cell its standing `exit_code` classes
 * into, once — the figure is a single newest-explicit scalar. Cells
 * sort by jobs descending then class; the result is capped at
 * EXIT_CODE_OUTCOMES_MAX_CELLS with the largest cells kept. `==
 * null` covers the absent key too: a hand-built outcome record
 * missing the field reads the same as the recorded-null the fold
 * emits. Every rate and mean carries its own
 * recorded denominator and stays null when that denominator is
 * zero — unknown never becomes zero.
 */
export function foldExitCodeOutcomes(outcomes: readonly RouterOutcome[]): ExitCodeOutcomeTally[] {
  const cells = new Map<ExitCodeClass, ExitCodeCell>();
  for (const o of outcomes) {
    // `== null` covers the absent key too: a hand-built outcome
    // record missing the field reads the same as the recorded-null
    // the fold emits.
    if (o.exit_code == null) continue;
    const exitClass = classOf(o.exit_code);
    const cell = cells.get(exitClass) ?? {
      exitClass, jobs: 0,
      resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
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
    cells.set(exitClass, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.exitClass.localeCompare(b.exitClass))
    .slice(0, EXIT_CODE_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      exit_class: c.exitClass,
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
