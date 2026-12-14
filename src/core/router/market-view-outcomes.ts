/**
 * market-view-outcomes.ts — fold the work market's recorded per-lane
 * view at decision time on router outcomes into per-(signal, band)
 * tallies.
 *
 * Every `route_decision` row dispatchd's claim loop writes to
 * metrics/work-market.jsonl carries `ranking_inputs` — the
 * lane_view() snapshot choose() sorted the eligible lanes on at that
 * instant (contrib/mac/work_market.py): each lane's recorded
 * `empty_rate`/`yield_rate` (the fleet's own recent finish-derived
 * estimates, [0, 1] fractions), `latency_s` (recorded model-latency
 * estimate), `cost_class` and `posture` labels, the `running`/
 * `target` pair the market's saturation sort reads, and the
 * quota-window state the market's own sort leads with:
 * `deadline_priority` (the soonest expiring window still projected
 * to leave capacity unused — the sort's first key), `advisory_target`
 * (the fleet resource plan's per-lane ceiling behind the
 * `below_advisory_target` sort input) and `spend_down`'s
 * `projected_unused_pct` (the projected unspent subscription
 * allowance). The outcome fold
 * joins each job's newest decision row and attaches the entry for the
 * lane that actually ran the job as `o.market_view`
 * (src/core/router/outcomes.ts) — the market's recorded view of the
 * executor that produced the outcome.
 *
 * Until now nothing aggregated those decision-time readings against
 * realized outcomes. `phm router outcomes` prints the market verdict
 * fields per job and the market_moves/market_reasons/market_rejected
 * blocks tally the decision's own verdicts, the market-ranking
 * backlog folds the same ranking_inputs into recurring-adverse lane
 * items without touching outcomes at all, and the weight fold reads
 * only chosen_lane/override/work_class. The dose-response question
 * went unreported: do jobs whose executor's recorded yield estimate,
 * empty-rate, latency, utilization, advisory utilization, deadline
 * lead, spend-down projection, cost class or posture read one
 * way merge, pass CI first time and finish clean and fast at the same
 * rate jobs whose executor read another — and do the market's own
 * recorded lane-quality and quota-window signals actually predict
 * realized yield?
 *
 * foldMarketViewOutcomes is that rollup: one tally per recorded
 * (signal, band) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The signal and band are the recorded labels only. An outcome
 *    joins a cell for each of its nine view fields that is non-null —
 *    up to nine cells per outcome, once per recorded signal — banded
 *    by each signal's fixed ladder for the numeric figures and kept
 *    as the recorded bounded label for cost_class/posture. Outcomes
 *    with `market_view` null — no resolved decision, no standing
 *    lane, a lane the decision never named, or a decision without
 *    ranking_inputs — and outcomes whose view field stayed null for
 *    a given signal join no cell for that signal: the untallied
 *    remainder per signal is the no-recorded-reading cohort, never
 *    guessed onto a band. For the quota-window signals that means a
 *    lane with no recorded deadline, no advisory target or no fresh
 *    spend-down projection joins no cell — the no-pressure and
 *    no-projection cohorts stay untallied rather than banded as
 *    zero.
 *  - The view describes the lane that ran the job at its newest
 *    recorded decision — decision-time market evidence about the
 *    executor, correlation never a causal claim that the reading
 *    produced the outcome. A job re-routed after the decision keeps
 *    the newest decision's view of its standing lane.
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
 *    `empty_known` — each null when its denominator is zero.
 *    `figure_known`/`figure_mean` report the exact in-band mean of
 *    the cell's own signal figure — the recorded rate, latency
 *    seconds, utilization or advisory-utilization ratio, deadline
 *    lead seconds or projected-unused percentage — and
 *    `figure_known` equals `jobs` inside a numeric cell by
 *    construction. Label cells (cost_class, posture) carry no
 *    numeric figure: `figure_known` stays 0 and `figure_mean` null
 *    there, coverage honestly zero rather than a guessed mean.
 *  - The ladders are the fold's fixed choice, not producer
 *    thresholds: a shared quartile ladder for the two [0, 1]
 *    fractions (`frac_0_025` … `frac_075_1`), the fleet's canonical
 *    seconds ladder for latency (`secs_0_59` … `secs_7200_plus`,
 *    the same edges wall_times bands), a saturation-aware
 *    ladder for utilization and advisory utilization
 *    (`util_0_50`, `util_50_90`, `util_90_100`, `util_100_plus` —
 *    the market's own `running >= target` verdict lands inside the
 *    top band), a deadline ladder on the lead's own edges
 *    (`dl_0_3599` … `dl_259200_plus` — inside the hour, inside the
 *    work day, inside the day, inside three days, beyond) and a
 *    quartile ladder for the spend-down projected-unused
 *    percentage (`sdu_0_25` … `sdu_75_100`).
 *  - Deterministic order: cells present signal by signal in the
 *    fields' declaration order — `yield_rate`, `empty_rate`,
 *    `latency_s`, `utilization`, `advisory_utilization`,
 *    `deadline_lead_s`, `spend_down_projected_unused_pct`,
 *    `cost_class`, `posture` — numeric
 *    ladders running low to steep (the dose-response read the block
 *    exists for), label cells alphabetically. The result is capped
 *    at MARKET_VIEW_OUTCOMES_MAX_CELLS; the numeric vocabulary is
 *    closed at thirty-one cells and labels stay inside the
 *    producers' bounded words, the cap only bounds a pathological
 *    ledger or future vocabulary growth.
 */
import type { MarketViewEvidence, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most market-view cells one fold returns. The numeric vocabulary
 * is closed — seven signals banding to thirty-one cells across the
 * shared ladders — and the label signals stay inside the producers'
 * bounded words, so the cap only guards a pathological ledger or
 * future vocabulary growth, never the honest cells.
 */
export const MARKET_VIEW_OUTCOMES_MAX_CELLS = 48;

/**
 * The recorded market-view signal a cell belongs to.
 * `yield_rate`/`empty_rate` are the lane's recorded [0, 1] rate
 * estimates; `latency_s` its recorded model-latency seconds;
 * `utilization`/`advisory_utilization` the derived running/target
 * and running/advisory-target saturation ratios; `deadline_lead_s`
 * the derived seconds until the lane's soonest expiring quota
 * window; `spend_down_projected_unused_pct` the recorded projected
 * unspent subscription allowance; `cost_class`/`posture` the lane's
 * recorded bounded labels.
 */
export type MarketViewSignal =
  | 'yield_rate'
  | 'empty_rate'
  | 'latency_s'
  | 'utilization'
  | 'advisory_utilization'
  | 'deadline_lead_s'
  | 'spend_down_projected_unused_pct'
  | 'cost_class'
  | 'posture';

/**
 * The recorded band a market-view figure lands in. Numeric signals
 * band on the fold's fixed ladders — `frac_*` the shared [0, 1]
 * quartiles, `secs_*` the fleet's canonical duration ladder,
 * `util_*` the saturation-aware ratio ladder. Label signals keep
 * the recorded bounded word verbatim as the band (`included`,
 * `metered`, `burn`, `balanced`, `preserve` and kin). A null
 * figure joins no cell.
 */
export type MarketViewBand = string;

/** The [0, 1] fraction ladder shared by yield_rate and empty_rate — quartiles, cheap to steep. */
const fracBandOf = (v: number): MarketViewBand => {
  if (v < 0.25) return 'frac_0_025';
  if (v < 0.5) return 'frac_025_05';
  if (v < 0.75) return 'frac_05_075';
  return 'frac_075_1';
};

/** The fleet's canonical seconds ladder — the same edges wall_times bands. */
const secsBandOf = (v: number): MarketViewBand => {
  if (v < 60) return 'secs_0_59';
  if (v < 300) return 'secs_60_299';
  if (v < 900) return 'secs_300_899';
  if (v < 3600) return 'secs_900_3599';
  if (v < 7200) return 'secs_3600_7199';
  return 'secs_7200_plus';
};

/** The saturation-aware utilization ladder — the market's `running >= target` verdict lands in `util_100_plus`; advisory_utilization bands on the same edges. */
const utilBandOf = (v: number): MarketViewBand => {
  if (v < 0.5) return 'util_0_50';
  if (v < 0.9) return 'util_50_90';
  if (v < 1) return 'util_90_100';
  return 'util_100_plus';
};

/**
 * The deadline-lead ladder — seconds from the decision to the
 * lane's soonest expiring quota window, urgent lead first: inside
 * the hour, inside the six-hour work day, inside the day, inside
 * three days, beyond. The fold's fixed edges, not producer
 * thresholds; a lead recorded slightly negative (the window's end
 * preceding the row's timestamp) lands in the tightest band.
 */
const dlBandOf = (v: number): MarketViewBand => {
  if (v < 3600) return 'dl_0_3599';
  if (v < 21600) return 'dl_3600_21599';
  if (v < 86400) return 'dl_21600_86399';
  if (v < 259200) return 'dl_86400_259199';
  return 'dl_259200_plus';
};

/** The spend-down projected-unused ladder — quartiles of the recorded [0, 100] percentage. */
const sduBandOf = (v: number): MarketViewBand => {
  if (v < 25) return 'sdu_0_25';
  if (v < 50) return 'sdu_25_50';
  if (v < 75) return 'sdu_50_75';
  return 'sdu_75_100';
};

/** Ladder ranks for the numeric signals, cheap to steep; label signals rank alphabetically at sort time. */
const FRAC_ORDER: readonly MarketViewBand[] = ['frac_0_025', 'frac_025_05', 'frac_05_075', 'frac_075_1'];
const SECS_ORDER: readonly MarketViewBand[] = ['secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_900_3599', 'secs_3600_7199', 'secs_7200_plus'];
const UTIL_ORDER: readonly MarketViewBand[] = ['util_0_50', 'util_50_90', 'util_90_100', 'util_100_plus'];
const DL_ORDER: readonly MarketViewBand[] = ['dl_0_3599', 'dl_3600_21599', 'dl_21600_86399', 'dl_86400_259199', 'dl_259200_plus'];
const SDU_ORDER: readonly MarketViewBand[] = ['sdu_0_25', 'sdu_25_50', 'sdu_50_75', 'sdu_75_100'];

const SIGNAL_SPECS: readonly {
  signal: MarketViewSignal;
  rank: number;
  numeric: boolean;
  figure: (v: MarketViewEvidence) => number | string | null;
  bandOf: (raw: number | string) => MarketViewBand;
  order: readonly MarketViewBand[] | null;
}[] = [
  { signal: 'yield_rate', rank: 0, numeric: true, figure: (v) => v.yield_rate, bandOf: (r) => fracBandOf(r as number), order: FRAC_ORDER },
  { signal: 'empty_rate', rank: 1, numeric: true, figure: (v) => v.empty_rate, bandOf: (r) => fracBandOf(r as number), order: FRAC_ORDER },
  { signal: 'latency_s', rank: 2, numeric: true, figure: (v) => v.latency_s, bandOf: (r) => secsBandOf(r as number), order: SECS_ORDER },
  { signal: 'utilization', rank: 3, numeric: true, figure: (v) => v.utilization, bandOf: (r) => utilBandOf(r as number), order: UTIL_ORDER },
  { signal: 'advisory_utilization', rank: 4, numeric: true, figure: (v) => v.advisory_utilization, bandOf: (r) => utilBandOf(r as number), order: UTIL_ORDER },
  { signal: 'deadline_lead_s', rank: 5, numeric: true, figure: (v) => v.deadline_lead_s, bandOf: (r) => dlBandOf(r as number), order: DL_ORDER },
  { signal: 'spend_down_projected_unused_pct', rank: 6, numeric: true, figure: (v) => v.spend_down_projected_unused_pct, bandOf: (r) => sduBandOf(r as number), order: SDU_ORDER },
  { signal: 'cost_class', rank: 7, numeric: false, figure: (v) => v.cost_class, bandOf: (r) => r as string, order: null },
  { signal: 'posture', rank: 8, numeric: false, figure: (v) => v.posture, bandOf: (r) => r as string, order: null },
];

export interface MarketViewOutcomeTally {
  /** The recorded market-view signal the band belongs to. */
  signal: MarketViewSignal;
  /** The recorded band the standing figure landed in — a ladder band for numeric signals, the recorded bounded label for cost_class/posture. */
  band: MarketViewBand;
  /**
   * Outcome-signal memberships in the set whose standing market_view
   * recorded this band for this signal — an outcome joins once per
   * recorded signal, so the same job can appear in up to nine cells.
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
  /** Of those memberships, outcomes with a recorded numeric figure for this signal — equals jobs inside a numeric cell by construction; label signals carry no figure so this stays 0. */
  figure_known: number;
  /** Mean recorded signal figure over figure_known — the rate fraction, latency seconds, utilization or advisory-utilization ratio, deadline-lead seconds or projected-unused percentage; null when figure_known is 0 (always inside label cells). */
  figure_mean: number | null;
}

interface MarketViewCell {
  signal: MarketViewSignal;
  signalRank: number;
  numeric: boolean;
  order: readonly MarketViewBand[] | null;
  band: MarketViewBand;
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
  figureKnown: number;
  figureSum: number;
}

const newCell = (spec: (typeof SIGNAL_SPECS)[number], band: MarketViewBand): MarketViewCell => ({
  signal: spec.signal, signalRank: spec.rank, numeric: spec.numeric, order: spec.order, band,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  figureKnown: 0, figureSum: 0,
});

/**
 * Pure: tally the recorded market-view signals across an outcome
 * set. An outcome joins the cell its standing `market_view` field
 * for each signal bands into — once per signal whose field is
 * non-null, so one outcome can feed up to nine cells. Cells present
 * signal by signal in declaration order, numeric ladders running
 * low to steep and label cells alphabetically; the result is
 * capped at MARKET_VIEW_OUTCOMES_MAX_CELLS. Every rate and mean
 * carries its own recorded denominator and stays null when that
 * denominator is zero — unknown never becomes zero.
 */
export function foldMarketViewOutcomes(outcomes: readonly RouterOutcome[]): MarketViewOutcomeTally[] {
  const cells = new Map<string, MarketViewCell>();
  for (const o of outcomes) {
    // `== null` covers the absent key too: hand-built outcome records
    // in older suites predate the field and leave it undefined, which
    // reads the same as the recorded-null the fold emits.
    const view = o.market_view;
    if (view == null) continue;
    for (const spec of SIGNAL_SPECS) {
      const raw = spec.figure(view);
      if (raw === null) continue;
      const band = spec.bandOf(raw);
      const key = `${spec.signal}:${band}`;
      const cell = cells.get(key) ?? newCell(spec, band);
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
      if (spec.numeric) {
        cell.figureKnown += 1;
        cell.figureSum += raw as number;
      }
      cells.set(key, cell);
    }
  }
  const bandCompare = (a: MarketViewCell, b: MarketViewCell): number => {
    if (a.order !== null && b.order !== null) {
      return a.order.indexOf(a.band) - b.order.indexOf(b.band);
    }
    return a.band.localeCompare(b.band);
  };
  return [...cells.values()]
    .sort((a, b) => a.signalRank - b.signalRank || bandCompare(a, b))
    .slice(0, MARKET_VIEW_OUTCOMES_MAX_CELLS)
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
      figure_known: c.figureKnown,
      figure_mean: c.figureKnown === 0 ? null : round6(c.figureSum / c.figureKnown),
    }));
}
