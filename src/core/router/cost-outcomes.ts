/**
 * cost-outcomes.ts — fold the fleet's recorded per-job cost figures
 * on router outcomes into per-(signal, band) tallies.
 *
 * Every router.outcome.v1 record carries up to five recorded cost
 * figures, each in its own unit and never summed with the others
 * (src/core/router/outcomes.ts):
 *
 *  - `cost_usd` — recorded USD spend: an explicit cost field on a
 *    jobs.jsonl row, the api-spend.jsonl per-call join, or the
 *    reward-signal row's `cost.costUsd` last resort. Null when no
 *    source reported one — a job whose calls carried no cost is
 *    unknown, never zero.
 *  - `tokens_total` — the finish row's recorded usage total in
 *    tokens (`tokens_total`/`tokensTotal`), with the token breakdown
 *    (`tokens_in`/`tokens_out`/`tokens_cache_read`/
 *    `tokens_cache_write`) joined beside it. The only usage figure
 *    subscription lanes record.
 *  - `acus` — the Devin lane's billed ACU spend from the same
 *    finish-row usage block, in a different unit than cost_usd.
 *  - `pool_pct_used` — recorded subscription-pool percentage points
 *    the job consumed, the reward-signals ledger's
 *    `cost.pctUsedDelta` in the bounded [0, 100] shape — the only
 *    per-job subscription-quota cost evidence (subscription lanes
 *    record no cost_usd).
 *  - `modeled_cost_usd` — the job-cost-model ledger's summed modeled
 *    USD estimate for the job (metrics/job-cost-model.jsonl's
 *    ashlr.job-cost-model/v1 `modeledValueUsd` rows): the only
 *    per-job dollar figure subscription lanes produce, since their
 *    finish rows carry no cost_usd. A modeled estimate against list
 *    price or plan-window share — never billed spend, and a
 *    different unit than cost_usd it is never summed with.
 *
 * Until now nothing aggregated the figures against realized
 * outcomes. `phm router outcomes` prints `cost_usd=`/`acus=`/
 * `tokens_total=`/`pool_pct_used=`/`modeled_cost_usd=` per job but
 * no block rolls them up; the weight fold reads them only as
 * per-(work_class, lane) group means (`cost_usd_mean`,
 * `tokens_total_mean`, `acus_mean`, `pool_pct_used_mean`,
 * `modeled_cost_usd_mean`) inside its evidence and unknown-cohort
 * diagnostics; and every sibling tally reports cost_usd_mean as a
 * dependent measure — cost as an outcome, never cost as the signal
 * under test. The dose-response question went unreported: do
 * expensive, token-heavy, ACU-burning, pool-draining or
 * modeled-pricey jobs merge, pass CI first time, finish clean and
 * run fast at the same rate cheap ones did — and which recorded
 * unit's bands actually separate held merges from reverted ones
 * and empty finishes from shipped diffs?
 *
 * foldCostOutcomes is that rollup: one tally per recorded
 * (signal, band) pair over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The signal and band are the recorded labels only. An outcome
 *    joins a cell for each of its five figures that is non-null —
 *    up to five cells per outcome, once per recorded unit — banded
 *    by each signal's fixed ladder. Outcomes whose figure stayed
 *    null join no cell for that signal: the untallied remainder is
 *    the no-recorded-figure cohort per unit, never guessed onto a
 *    band. The five units describe different billing evidence —
 *    metered USD, token counts, Devin ACU, subscription-pool
 *    percentage points and modeled USD estimates — and are never
 *    summed, averaged or compared as one number; each cell's
 *    `figure_mean` reports only its own signal's unit.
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
 *    the cell's own signal figure — dollars for `cost_usd`,
 *    tokens for `tokens_total`, ACU for `acus`, percentage points
 *    for `pool_pct_used`, modeled dollars for `modeled_cost_usd`,
 *    the unit riding the signal column — and
 *    `figure_known` equals `jobs` inside a cell by construction.
 *  - The ladders are the fold's fixed choice, not producer
 *    thresholds: roughly-quadrupling edges per unit — dollars
 *    `usd_0_1` … `usd_16_64` then `usd_64_plus`, tokens
 *    `tok_0_250k` … `tok_4m_16m` then `tok_16m_plus`, ACU
 *    `acu_0_2` … `acu_32_128` then `acu_128_plus`, pool points
 *    `pct_0_1` … `pct_16_64` then `pct_64_plus`, modeled dollars
 *    `mod_0_1` … `mod_16_64` then `mod_64_plus` — spanning the
 *    cheap-to-steep range each unit's evidence covers.
 *    `pool_pct_used`'s
 *    ladder additionally respects the figure's bounded [0, 100]
 *    range: `pct_64_plus` collects the 64-to-100 tail.
 *    `modeled_cost_usd`'s `mod_*` ladder reuses the dollar edges
 *    under its own prefix: the figure is USD-denominated but a
 *    modeled estimate, so its bands never read as billed spend.
 *  - Deterministic order: cells present signal by signal —
 *    `cost_usd`, `tokens_total`, `acus`, `pool_pct_used`,
 *    `modeled_cost_usd`, the fold's fixed signal order — each
 *    ladder running cheap to steep so the dose-response read the
 *    block exists for is immediate. The result is capped at
 *    COST_OUTCOMES_MAX_CELLS; the vocabulary is closed at
 *    twenty-five cells, the cap only bounds a pathological ledger
 *    or future band growth.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most cost cells one fold returns. The vocabulary is closed —
 * five signals on five-band ladders — so the cap only guards a
 * pathological ledger or a future vocabulary growth, never the
 * honest cells.
 */
export const COST_OUTCOMES_MAX_CELLS = 30;

/**
 * The recorded cost figure a band belongs to. `cost_usd` is the
 * standing USD spend (jobs-row cost field, api-spend join or
 * reward costUsd, non-negative); `tokens_total` the finish row's
 * usage total in tokens; `acus` the Devin lane's billed ACU
 * spend; `pool_pct_used` the reward ledger's subscription-pool
 * percentage points in [0, 100]; `modeled_cost_usd` the
 * job-cost-model ledger's summed modeled USD estimate — the only
 * per-job dollar figure subscription lanes produce, a modeled
 * estimate never billed spend. The five units never mix.
 */
export type CostSignal = 'cost_usd' | 'tokens_total' | 'acus' | 'pool_pct_used' | 'modeled_cost_usd';

/**
 * The recorded cost band a signal figure lands in. Each signal
 * keeps its own ladder on the fold's fixed roughly-quadrupling
 * edges: `usd_*` bands key on dollars (`usd_0_1` under one dollar
 * through `usd_16_64`, then `usd_64_plus`); `tok_*` on tokens
 * (`tok_0_250k`, `tok_250k_1m`, `tok_1m_4m`, `tok_4m_16m`, then
 * `tok_16m_plus`); `acu_*` on billed ACU (`acu_0_2` through
 * `acu_32_128`, then `acu_128_plus`); `pct_*` on subscription
 * percentage points (`pct_0_1` through `pct_16_64`, then
 * `pct_64_plus` — the figure's bounded [0, 100] tail); `mod_*` on
 * modeled USD dollars (`mod_0_1` through `mod_16_64`, then
 * `mod_64_plus` — the same dollar edges under a modeled prefix so
 * an estimate never reads as billed spend). A null
 * figure joins no cell.
 */
export type CostBand =
  | 'usd_0_1'
  | 'usd_1_4'
  | 'usd_4_16'
  | 'usd_16_64'
  | 'usd_64_plus'
  | 'tok_0_250k'
  | 'tok_250k_1m'
  | 'tok_1m_4m'
  | 'tok_4m_16m'
  | 'tok_16m_plus'
  | 'acu_0_2'
  | 'acu_2_8'
  | 'acu_8_32'
  | 'acu_32_128'
  | 'acu_128_plus'
  | 'pct_0_1'
  | 'pct_1_4'
  | 'pct_4_16'
  | 'pct_16_64'
  | 'pct_64_plus'
  | 'mod_0_1'
  | 'mod_1_4'
  | 'mod_4_16'
  | 'mod_16_64'
  | 'mod_64_plus';

/** The band ladders in presentation order — cheap to steep within each signal. */
const BAND_ORDER: readonly CostBand[] = [
  'usd_0_1', 'usd_1_4', 'usd_4_16', 'usd_16_64', 'usd_64_plus',
  'tok_0_250k', 'tok_250k_1m', 'tok_1m_4m', 'tok_4m_16m', 'tok_16m_plus',
  'acu_0_2', 'acu_2_8', 'acu_8_32', 'acu_32_128', 'acu_128_plus',
  'pct_0_1', 'pct_1_4', 'pct_4_16', 'pct_16_64', 'pct_64_plus',
  'mod_0_1', 'mod_1_4', 'mod_4_16', 'mod_16_64', 'mod_64_plus',
];

const bandRank = (band: CostBand): number => BAND_ORDER.indexOf(band);

const usdBandOf = (usd: number): CostBand => {
  if (usd < 1) return 'usd_0_1';
  if (usd < 4) return 'usd_1_4';
  if (usd < 16) return 'usd_4_16';
  if (usd < 64) return 'usd_16_64';
  return 'usd_64_plus';
};

const tokBandOf = (tokens: number): CostBand => {
  if (tokens < 250_000) return 'tok_0_250k';
  if (tokens < 1_000_000) return 'tok_250k_1m';
  if (tokens < 4_000_000) return 'tok_1m_4m';
  if (tokens < 16_000_000) return 'tok_4m_16m';
  return 'tok_16m_plus';
};

const acuBandOf = (acus: number): CostBand => {
  if (acus < 2) return 'acu_0_2';
  if (acus < 8) return 'acu_2_8';
  if (acus < 32) return 'acu_8_32';
  if (acus < 128) return 'acu_32_128';
  return 'acu_128_plus';
};

const pctBandOf = (pct: number): CostBand => {
  if (pct < 1) return 'pct_0_1';
  if (pct < 4) return 'pct_1_4';
  if (pct < 16) return 'pct_4_16';
  if (pct < 64) return 'pct_16_64';
  return 'pct_64_plus';
};

const modBandOf = (usd: number): CostBand => {
  if (usd < 1) return 'mod_0_1';
  if (usd < 4) return 'mod_1_4';
  if (usd < 16) return 'mod_4_16';
  if (usd < 64) return 'mod_16_64';
  return 'mod_64_plus';
};

/** The signal specs in presentation order — the cell sort's first key. */
const SIGNALS: readonly {
  signal: CostSignal;
  rank: number;
  bandOf: (v: number) => CostBand;
  figure: (o: RouterOutcome) => number | null;
}[] = [
  { signal: 'cost_usd', rank: 0, bandOf: usdBandOf, figure: (o) => o.cost_usd },
  { signal: 'tokens_total', rank: 1, bandOf: tokBandOf, figure: (o) => o.tokens_total },
  { signal: 'acus', rank: 2, bandOf: acuBandOf, figure: (o) => o.acus },
  { signal: 'pool_pct_used', rank: 3, bandOf: pctBandOf, figure: (o) => o.pool_pct_used },
  { signal: 'modeled_cost_usd', rank: 4, bandOf: modBandOf, figure: (o) => o.modeled_cost_usd },
];

export interface CostOutcomeTally {
  /** The recorded cost figure the band belongs to. */
  signal: CostSignal;
  /** The recorded cost band the standing figure landed in. */
  band: CostBand;
  /**
   * Outcome-signal memberships in the set whose standing figure for
   * this signal recorded this band — an outcome joins once per
   * recorded unit, so the same job can appear in up to five cells.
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
  figure_known: number;
  /** Mean recorded signal figure over figure_known — dollars for cost_usd, tokens for tokens_total, ACU for acus, percentage points for pool_pct_used, modeled dollars for modeled_cost_usd; null when none recorded (unreachable inside a cell, kept for shape parity). */
  figure_mean: number | null;
}

interface CostCell {
  signal: CostSignal;
  signalRank: number;
  band: CostBand;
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

const newCell = (signal: CostSignal, signalRank: number, band: CostBand): CostCell => ({
  signal, signalRank, band,
  jobs: 0, resolved: 0, held: 0, reverted: 0,
  ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
  wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
  figureKnown: 0, figureSum: 0,
});

/**
 * Pure: tally the recorded per-job cost figures across an outcome
 * set. An outcome joins the cell its standing figure for each
 * signal bands into — once per signal whose figure is non-null, so
 * one outcome can feed up to five cells. Cells present signal by
 * signal in declaration order, each ladder running cheap to steep;
 * the result is capped at COST_OUTCOMES_MAX_CELLS. Every rate and
 * mean carries its own recorded denominator and stays null when
 * that denominator is zero — unknown never becomes zero.
 */
export function foldCostOutcomes(outcomes: readonly RouterOutcome[]): CostOutcomeTally[] {
  const cells = new Map<string, CostCell>();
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
      cell.figureKnown += 1;
      cell.figureSum += figure;
      cells.set(key, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => a.signalRank - b.signalRank || bandRank(a.band) - bandRank(b.band))
    .slice(0, COST_OUTCOMES_MAX_CELLS)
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
