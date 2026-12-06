/**
 * launch-posture-outcomes.ts — fold the recorded launch-time host
 * memory posture on router outcomes into per-(signal, band) tallies.
 *
 * contrib/mac/dispatchd.py's `launch` receipts stamp the dispatching
 * host's `mem()` reading on every launch row — `mem_free_pct` the
 * macOS `memory_pressure` free percentage and `swap_gb` the
 * `vm.swapusage` used figure — and the outcome fold keeps the newest
 * recognized launch row's pair as `o.launch_mem_free_pct`/
 * `o.launch_swap_gb` (src/core/router/outcomes.ts). The pair is
 * dispatch-time evidence: every launch in a tick carries that tick's
 * reading, the newest launch row replaces it wholesale — including a
 * launch whose own readings came back unmeasured, which clears an
 * earlier launch's figures rather than attributing a stale posture
 * to the last dispatch — and `launch_mem_free_pct` joins only inside
 * [0, 100] while `launch_swap_gb` joins only as a non-negative
 * figure. The reading describes the dispatching host: lanes whose
 * work executes off this machine (the devin lane's cloud sessions,
 * the node pool's rows) keep both null or record a posture that does
 * not describe their executor, and batch members never get their own
 * launch rows, so batched work reads null — a recorded floor, never
 * a guessed posture.
 *
 * Until now nothing aggregated host posture against realized
 * outcomes. `phm router outcomes` prints no launch_* fields on the
 * per-job line at all — the pair exists only inside the JSON
 * outcome record — the weight fold never reads them, and the
 * admission gate's memory-pressure and swap-growth thresholds
 * (contrib/mac/dispatchd.py's GATE_PRESSURE_MIN /
 * GATE_SWAP_GROWTH_GB decisions) act on per-tick readings with no
 * outcome evidence behind them: whether jobs launched while the
 * host was memory-pressured or carrying heavy swap debt merge, pass
 * CI first time and finish cheap and fast at the same rate jobs
 * launched into headroom had no aggregate answer. The sibling
 * pool_kind/pool_mem_free_pct/pool_swap_gb triple (the in-flight
 * pool tallies' domain) records host readings only at
 * throttle-detection time on detected jobs — a different evidence
 * family from every launch's dispatch-time posture.
 *
 * foldLaunchPostureOutcomes is that rollup: one tally per recorded
 * (signal, band) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The signal and band are the recorded labels only. An outcome
 *    joins a cell for each of its two posture figures that is
 *    non-null — up to two cells per outcome, once per recorded
 *    signal — banded by each signal's fixed ladder. Outcomes whose
 *    launch row recorded no usable reading for a signal — never
 *    launched through dispatchd on this host, off-host lanes,
 *    batched members, launches whose `mem()` readings came back
 *    unmeasured — join no cell for that signal: the untallied
 *    remainder is the no-recorded-posture cohort, never guessed
 *    onto a band.
 *  - The posture describes the job's LAST recorded launch's tick
 *    reading — the same newest-launch rule every launch-evidence
 *    field keeps — not the attempt that produced the merge verdict.
 *    A recut or retry that launched again replaces the pair
 *    wholesale; a launch with unmeasured readings clears an earlier
 *    launch's figures rather than keeping a stale posture.
 *  - The reading is host-level, not per-job workload: every launch
 *    in a tick shares that tick's `mem()` figures, so cell members
 *    are tick-correlated cohorts — same-tick launches carried
 *    identical readings by construction. The tally reports the
 *    recorded evidence honestly; causal claims about pressure
 *    belong to consumers that weigh the correlation.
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
 *    `posture_known`/`posture_mean` report the exact in-band mean
 *    of the cell's own signal figure — percentage points for
 *    `mem_free_pct`, gigabytes for `swap_gb`, the unit riding the
 *    signal column — and `posture_known` equals `jobs` inside a
 *    cell by construction.
 *  - Deterministic order: cells present signal by signal —
 *    `mem_free_pct` then `swap_gb`, the pair's declaration order —
 *    each ladder running calm to pressured so the dose-response
 *    read the block exists for is immediate: the free-memory bands
 *    descend from `pct_80_100` headroom to `pct_0_20` pressure, the
 *    swap bands ascend from `gb_0_1` to `gb_64_plus` debt. The
 *    result is capped at LAUNCH_POSTURE_OUTCOMES_MAX_CELLS; the
 *    vocabulary is closed at ten cells, the cap only bounds a
 *    pathological ledger or future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most launch-posture cells one fold returns. The vocabulary is
 * closed — two signals on five-band ladders — so the cap only
 * guards a pathological ledger or a future vocabulary growth,
 * never the honest cells.
 */
export const LAUNCH_POSTURE_OUTCOMES_MAX_CELLS = 16;

/**
 * The recorded host-posture signal a band belongs to. `mem_free_pct`
 * is the launch row's `mem_free_pct` — the macOS memory_pressure
 * free percentage, recorded inside [0, 100]; `swap_gb` is the row's
 * `swap_gb` — the vm.swapusage used figure in gigabytes, recorded
 * non-negative. Both describe the dispatching host at the job's
 * last recorded launch, never the executor's own resource use.
 */
export type LaunchPostureSignal = 'mem_free_pct' | 'swap_gb';

/**
 * The recorded posture band a signal figure lands in. The two
 * signals carry different units, so each owns its ladder: the
 * mem_free_pct quintiles over the recorded [0, 100] range presented
 * headroom-first (`pct_80_100` down to `pct_0_20`, pressure rising)
 * and the swap_gb ladder over non-negative gigabytes presented
 * low-debt-first (`gb_0_1` up to `gb_64_plus`, pressure rising).
 * Band edges are the fold's fixed ladder — equal-width quintiles
 * for the bounded percentage, doubling-then-widening edges for the
 * unbounded swap figure.
 */
export type LaunchPostureBand =
  | 'pct_80_100'
  | 'pct_60_80'
  | 'pct_40_60'
  | 'pct_20_40'
  | 'pct_0_20'
  | 'gb_0_1'
  | 'gb_1_4'
  | 'gb_4_16'
  | 'gb_16_64'
  | 'gb_64_plus';

/** The band ladders in presentation order — calm to pressured within each signal. */
const BAND_ORDER: readonly LaunchPostureBand[] = [
  'pct_80_100', 'pct_60_80', 'pct_40_60', 'pct_20_40', 'pct_0_20',
  'gb_0_1', 'gb_1_4', 'gb_4_16', 'gb_16_64', 'gb_64_plus',
];

const bandRank = (band: LaunchPostureBand): number => BAND_ORDER.indexOf(band);

const memBandOf = (pct: number): LaunchPostureBand => {
  if (pct >= 80) return 'pct_80_100';
  if (pct >= 60) return 'pct_60_80';
  if (pct >= 40) return 'pct_40_60';
  if (pct >= 20) return 'pct_20_40';
  return 'pct_0_20';
};

const swapBandOf = (gb: number): LaunchPostureBand => {
  if (gb < 1) return 'gb_0_1';
  if (gb < 4) return 'gb_1_4';
  if (gb < 16) return 'gb_4_16';
  if (gb < 64) return 'gb_16_64';
  return 'gb_64_plus';
};

/** The signal specs in presentation order — the cell sort's first key. */
const SIGNALS: readonly {
  signal: LaunchPostureSignal;
  rank: number;
  bandOf: (v: number) => LaunchPostureBand;
  figure: (o: RouterOutcome) => number | null;
}[] = [
  { signal: 'mem_free_pct', rank: 0, bandOf: memBandOf, figure: (o) => o.launch_mem_free_pct },
  { signal: 'swap_gb', rank: 1, bandOf: swapBandOf, figure: (o) => o.launch_swap_gb },
];

export interface LaunchPostureOutcomeTally {
  /** The recorded host-posture signal the band belongs to. */
  signal: LaunchPostureSignal;
  /** The recorded posture band the standing launch figure landed in. */
  band: LaunchPostureBand;
  /**
   * Outcome-signal memberships in the set whose standing launch
   * figure for this signal recorded this band — an outcome joins
   * once per recorded signal, so the same job can appear in up to
   * two cells.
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
  /** Of those memberships, outcomes with a recorded figure for this signal — equals jobs inside a cell by construction. */
  posture_known: number;
  /** Mean recorded signal figure over posture_known — percentage points for mem_free_pct, gigabytes for swap_gb; null when none recorded (unreachable inside a cell, kept for shape parity). */
  posture_mean: number | null;
}

interface LaunchPostureCell {
  signal: LaunchPostureSignal;
  signalRank: number;
  band: LaunchPostureBand;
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
  postureKnown: number;
  postureSum: number;
}

const newCell = (signal: LaunchPostureSignal, signalRank: number, band: LaunchPostureBand): LaunchPostureCell => ({
  signal, signalRank, band,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  postureKnown: 0, postureSum: 0,
});

/**
 * Pure: tally the recorded launch-time host posture across an
 * outcome set. An outcome joins the cell its standing figure for
 * each signal bands into — once per signal whose figure is non-null,
 * so one outcome can feed up to two cells. Cells present signal by
 * signal in declaration order, each ladder running calm to
 * pressured; the result is capped at LAUNCH_POSTURE_OUTCOMES_MAX_CELLS.
 * Every rate and mean carries its own recorded denominator and stays
 * null when that denominator is zero — unknown never becomes zero.
 */
export function foldLaunchPostureOutcomes(outcomes: readonly RouterOutcome[]): LaunchPostureOutcomeTally[] {
  const cells = new Map<string, LaunchPostureCell>();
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
      cell.postureKnown += 1;
      cell.postureSum += figure;
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => a.signalRank - b.signalRank || bandRank(a.band) - bandRank(b.band))
    .slice(0, LAUNCH_POSTURE_OUTCOMES_MAX_CELLS)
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
      posture_known: c.postureKnown,
      posture_mean: c.postureKnown === 0 ? null : round6(c.postureSum / c.postureKnown),
    }));
}
