/**
 * launch-cost-outcomes.ts — fold the fleet's recorded first-minute
 * launch resource probe on router outcomes into per-(signal, band)
 * tallies.
 *
 * contrib/mac/launch_cost.py is the fleet's only per-attempt
 * resource-cost probe: on each launch it samples the job session's
 * process count and CPU for the first minute and appends one
 * `fleet.launch-cost.v1` row to `<runs>/metrics/launch-cost.jsonl` —
 * the only resource-cost evidence subscription lanes record, since
 * their finish rows carry no `cost_usd`. The producer keys measured
 * rows by `<job>-<12 lowercase hex claim hash>` — one row per launch
 * attempt — and unknown probes by the bare job id;
 * src/core/router/outcomes.ts resolves each launchId against the
 * folded job window and keeps the standing row's verdict as
 * `o.launch_cost_status` (`measured` nearly-full 60-second window,
 * `partial` shorter recorded coverage, `unknown` the probe ran but
 * recorded no metrics) plus its three first-minute figures:
 * `o.launch_peak_processes` (peak session process count),
 * `o.launch_mean_cpu_pct` and `o.launch_peak_cpu_pct` (mean and peak
 * CPU as percent of one core). Under the producer's closed contract
 * a measured/partial row carries all three figures and an unknown
 * row carries none, so the standing status and the figure triple
 * move together: every outcome whose probe resolved to a
 * figure-carrying row joins this fold's cells, every other outcome —
 * unknown-status probes, jobs whose launchId resolved to nothing,
 * ledgers never read — contributes to none.
 *
 * Until now nothing aggregated the probe against realized outcomes.
 * `phm router outcomes` prints the four `launch_cost_*`/`launch_*`
 * labels per job but no block rolls them up; the weight fold reads
 * them only as per-group diagnostics (`launch_cost_known`,
 * `launch_cost_measured`, the three figure means) inside its
 * (work_class, lane) evidence and its unknown-outcome cohort; the
 * launch-cost backlog feed turns coverage gaps and storm-level rows
 * into work items but never joins them to merge/CI/cost verdicts;
 * and the sibling launch_postures block bands the dispatching
 * host's `mem()`/`vm.swapusage` readings — host-level posture at
 * dispatch time, a different evidence family from the per-session
 * first-minute process/CPU figures this probe records. The
 * calibration question went unreported: do launches whose first
 * minute ran process or CPU storms merge, pass CI first time and
 * finish cheap and fast at the same rate launches whose first
 * minute stayed calm did — and is the subscription fleet's only
 * per-attempt resource-cost signal worth weighting?
 *
 * foldLaunchCostOutcomes is that rollup: one tally per recorded
 * (signal, band) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The signal and band are the recorded labels only. An outcome
 *    joins a cell for each of its three probe figures that is
 *    non-null — up to three cells per outcome, once per recorded
 *    signal — banded by each signal's fixed ladder. Outcomes whose
 *    standing probe row recorded no figures — `unknown` status,
 *    missing custody, an invalid claim, unavailable process data —
 *    join no cell: the untallied remainder is the no-recorded-figure
 *    cohort, never guessed onto a band.
 *  - The figures describe the job's standing probe row — the read
 *    keeps the newest eligible row per job (newest recorded start
 *    for dated rows, last appended for undated ones), so a relaunch
 *    replaces the first attempt's figures wholesale. The probe
 *    covers only the FIRST MINUTE of that attempt: a storm that
 *    begins later, or a quiet first minute followed by a long burn,
 *    both read exactly as recorded — the tally reports first-minute
 *    evidence, never whole-run cost.
 *  - Coverage quality rides every cell: `measured`/`partial` count
 *    the members whose standing row recorded nearly-full versus
 *    shorter coverage. A `partial` row's peaks are lower bounds —
 *    its shorter window had fewer chances to observe the maximum —
 *    so consumers weigh a band dominated by partial rows as weaker
 *    evidence than the same band under full coverage. Both counts
 *    partition `jobs` inside a cell by construction: only
 *    figure-carrying rows join, and the producer's contract gives
 *    them exactly these two statuses.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by
 *    `empty_known` — each null when its denominator is zero.
 *    `figure_known`/`figure_mean` report the exact in-band mean of
 *    the cell's own signal figure — session process count for
 *    `peak_processes`, percent of one core for the two cpu signals,
 *    the unit riding the signal column — and `figure_known` equals
 *    `jobs` inside a cell by construction.
 *  - Deterministic order: cells present signal by signal —
 *    `peak_processes`, `mean_cpu_pct`, `peak_cpu_pct`, the fields'
 *    declaration order — each ladder running calm to pressured so
 *    the dose-response read the block exists for is immediate: the
 *    process bands ascend from `procs_1_4` toward the `procs_100_plus`
 *    storm bar, the cpu bands from `cpu_0_50` toward `cpu_800_plus`,
 *    both storm edges the launch-cost backlog feed's own documented
 *    bounds (LAUNCH_COST_PROCESSES_STORM /
 *    LAUNCH_COST_CPU_STORM_PCT). The result is capped at
 *    LAUNCH_COST_OUTCOMES_MAX_CELLS; the vocabulary is closed at
 *    fifteen cells, the cap only bounds a pathological ledger or
 *    future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most launch-cost cells one fold returns. The vocabulary is
 * closed — three signals on five-band ladders — so the cap only
 * guards a pathological ledger or a future vocabulary growth,
 * never the honest cells.
 */
export const LAUNCH_COST_OUTCOMES_MAX_CELLS = 20;

/**
 * The recorded probe figure a band belongs to.
 * `peak_processes` is the standing row's `launch_peak_processes` —
 * the first-minute peak session process count, a safe integer of at
 * least 1 on figure-carrying rows; `mean_cpu_pct` and `peak_cpu_pct`
 * are `launch_mean_cpu_pct`/`launch_peak_cpu_pct` — first-minute
 * mean and peak CPU as percent of one core, non-negative with mean
 * never exceeding peak under the producer's contract.
 */
export type LaunchCostSignal = 'peak_processes' | 'mean_cpu_pct' | 'peak_cpu_pct';

/**
 * The recorded probe band a signal figure lands in. The process
 * ladder spans the probe fixture's ~3-process normal shape up to
 * the backlog feed's storm bar: `procs_1_4`, `procs_5_16`,
 * `procs_17_64`, `procs_65_99`, then `procs_100_plus` — the
 * documented >=100-process storm threshold. The two cpu signals
 * share one ladder over percent-of-one-core figures, the fixture's
 * ~125% normal shape climbing to the documented >=800% storm bar:
 * `cpu_0_50`, `cpu_50_150`, `cpu_150_400`, `cpu_400_800`,
 * `cpu_800_plus`. Band edges are the fold's fixed ladder —
 * roughly-quadrupling steps landing on the feed's own storm bounds.
 */
export type LaunchCostBand =
  | 'procs_1_4'
  | 'procs_5_16'
  | 'procs_17_64'
  | 'procs_65_99'
  | 'procs_100_plus'
  | 'cpu_0_50'
  | 'cpu_50_150'
  | 'cpu_150_400'
  | 'cpu_400_800'
  | 'cpu_800_plus';

/** The band ladders in presentation order — calm to pressured within each signal. */
const BAND_ORDER: readonly LaunchCostBand[] = [
  'procs_1_4', 'procs_5_16', 'procs_17_64', 'procs_65_99', 'procs_100_plus',
  'cpu_0_50', 'cpu_50_150', 'cpu_150_400', 'cpu_400_800', 'cpu_800_plus',
];

const bandRank = (band: LaunchCostBand): number => BAND_ORDER.indexOf(band);

const procsBandOf = (n: number): LaunchCostBand => {
  if (n <= 4) return 'procs_1_4';
  if (n <= 16) return 'procs_5_16';
  if (n <= 64) return 'procs_17_64';
  if (n <= 99) return 'procs_65_99';
  return 'procs_100_plus';
};

const cpuBandOf = (pct: number): LaunchCostBand => {
  if (pct < 50) return 'cpu_0_50';
  if (pct < 150) return 'cpu_50_150';
  if (pct < 400) return 'cpu_150_400';
  if (pct < 800) return 'cpu_400_800';
  return 'cpu_800_plus';
};

/** The signal specs in presentation order — the cell sort's first key. */
const SIGNALS: readonly {
  signal: LaunchCostSignal;
  rank: number;
  bandOf: (v: number) => LaunchCostBand;
  figure: (o: RouterOutcome) => number | null;
}[] = [
  { signal: 'peak_processes', rank: 0, bandOf: procsBandOf, figure: (o) => o.launch_peak_processes },
  { signal: 'mean_cpu_pct', rank: 1, bandOf: cpuBandOf, figure: (o) => o.launch_mean_cpu_pct },
  { signal: 'peak_cpu_pct', rank: 2, bandOf: cpuBandOf, figure: (o) => o.launch_peak_cpu_pct },
];

export interface LaunchCostOutcomeTally {
  /** The recorded probe figure the band belongs to. */
  signal: LaunchCostSignal;
  /** The recorded probe band the standing figure landed in. */
  band: LaunchCostBand;
  /**
   * Outcome-signal memberships in the set whose standing probe row
   * recorded this band for this signal — an outcome joins once per
   * recorded figure, so the same job can appear in up to three
   * cells.
   */
  jobs: number;
  /** Of those memberships, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true` (the weight fold's held-merge rule). */
  held: number;
  /** Of those, merges recorded as reverted — counted in resolved, never in held. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those memberships, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those memberships, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those memberships, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those memberships, outcomes carrying a recorded empty-diff verdict (`empty` non-null on a finish row). */
  empty_known: number;
  /** Of those, finishes recorded as producing no diff (`empty === true`). */
  empty: number;
  /** empty / empty_known; null when no finish verdict was recorded. */
  empty_rate: number | null;
  /** Of those memberships, outcomes whose standing probe row recorded nearly-full coverage (`measured`) — a coverage count, never a rate. */
  measured: number;
  /** Of those, outcomes whose standing probe row recorded shorter coverage (`partial`) — measured + partial = jobs inside a cell by construction. */
  partial: number;
  /** Of those memberships, outcomes with a recorded figure for this signal — equals jobs inside a cell by construction. */
  figure_known: number;
  /** Mean recorded signal figure over figure_known — session process count for peak_processes, percent of one core for the cpu signals; null when none recorded (unreachable inside a cell, kept for shape parity). */
  figure_mean: number | null;
}

interface LaunchCostCell {
  signal: LaunchCostSignal;
  signalRank: number;
  band: LaunchCostBand;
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
  measured: number;
  partial: number;
  figureKnown: number;
  figureSum: number;
}

const newCell = (signal: LaunchCostSignal, signalRank: number, band: LaunchCostBand): LaunchCostCell => ({
  signal, signalRank, band,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  measured: 0, partial: 0,
  figureKnown: 0, figureSum: 0,
});

/**
 * Pure: tally the recorded launch-cost probe figures across an
 * outcome set. An outcome joins the cell its standing figure for
 * each signal bands into — once per signal whose figure is non-null,
 * so one outcome can feed up to three cells. Cells present signal by
 * signal in declaration order, each ladder running calm to
 * pressured; the result is capped at LAUNCH_COST_OUTCOMES_MAX_CELLS.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldLaunchCostOutcomes(outcomes: readonly RouterOutcome[]): LaunchCostOutcomeTally[] {
  const cells = new Map<string, LaunchCostCell>();
  for (const o of outcomes) {
    for (const spec of SIGNALS) {
      const figure = spec.figure(o);
      if (figure === null) continue;
      const band = spec.bandOf(figure);
      const key = `${spec.signal}:${band}`;
      const cell = cells.get(key) ?? newCell(spec.signal, spec.rank, band);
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
      if (o.launch_cost_status === 'measured') cell.measured += 1;
      else if (o.launch_cost_status === 'partial') cell.partial += 1;
      cell.figureKnown += 1;
      cell.figureSum += figure;
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => a.signalRank - b.signalRank || bandRank(a.band) - bandRank(b.band))
    .slice(0, LAUNCH_COST_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      signal: c.signal,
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
      measured: c.measured,
      partial: c.partial,
      figure_known: c.figureKnown,
      figure_mean: c.figureKnown === 0 ? null : round6(c.figureSum / c.figureKnown),
    }));
}
