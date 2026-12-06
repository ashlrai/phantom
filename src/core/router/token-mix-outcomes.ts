/**
 * token-mix-outcomes.ts — fold the finish row's recorded token
 * breakdown on router outcomes into per-lane composition tallies.
 *
 * dispatchd's job_usage spread (contrib/mac/dispatchd.py) records
 * the finish row's usage block beside `tokens_total`: `tokens_in`
 * (input-side tokens — uncached input plus the cache read/write
 * subsets), `tokens_out`, `tokens_cache_read` and
 * `tokens_cache_write`. The outcome fold keeps each figure
 * newest-explicit-wins as `o.tokens_in`/`o.tokens_out`/
 * `o.tokens_cache_read`/`o.tokens_cache_write`
 * (src/core/router/outcomes.ts) — the claude and devin lanes'
 * metered paths (claude-result-json, devin-sessions-db) record the
 * breakdown while the tokens-line fallback records the total
 * alone. `tokens_total` is input plus output by producer
 * construction, so the breakdown partitions it: fresh input is
 * `tokens_in - tokens_cache_read - tokens_cache_write`, and the
 * four shares — fresh input, cache reads, cache writes, output —
 * sum to one against the recorded total.
 *
 * `phm router outcomes` prints `tokens_total=` per job and the
 * `costs` block bands the recorded total on its tok_* ladder, and
 * the weight proposals report carries the breakdown's composition
 * shares per (work_class, lane) group as advisory evidence — but
 * per-lane aggregation of the composition behind the total is
 * this fold's job. Every sibling tally reports cost and wall as
 * dependent measures. None of them can show that two lanes' equal
 * token totals are not equal bills: cache reads bill at a
 * fraction of fresh input on the metered lanes, so a lane whose
 * recorded mix is cache-read-dominated spends its token figure
 * differently than one burning fresh context — the effective-cost
 * dimension `tokens_total` alone cannot carry, and the only usage
 * evidence subscription lanes record at all.
 *
 * foldTokenMixOutcomes is that rollup: one tally per recorded lane
 * over the caller's outcome set — the retained jobs-ledger window
 * `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The lane is the recorded label only, verbatim — the same
 *    `lane|pool|arm` dialect resolution every outcome carries.
 *    An outcome joins a cell when `lane` is non-null; outcomes
 *    whose lane stayed unrecorded contribute to no cell — the
 *    untallied remainder is the unlabeled cohort, never guessed
 *    onto a lane.
 *  - `mix_known` counts the cell's outcomes carrying a complete
 *    recorded breakdown — all four component figures non-null and
 *    non-negative — against a positive recorded `tokens_total`,
 *    with the producer's own consistency (`cache_read +
 *    cache_write <= tokens_in`) holding so fresh input cannot go
 *    negative. Each
 *    share mean divides by `mix_known` and stays null when it is
 *    zero — a lane whose jobs recorded only `tokens_total` (the
 *    tokens-line meter writes no breakdown) joins the cell's
 *    `jobs` count but contributes no mix evidence, coverage
 *    rather than failure. The shares are fractions of the
 *    recorded `tokens_total`; when the fold's per-field
 *    newest-wins ever mixes rows whose total and breakdown
 *    disagree, the shares report the recorded figures as they
 *    stand — they need not sum to exactly one, and nothing
 *    re-derives the total.
 *  - `tokens_total_known`/`tokens_total_mean` cover every
 *    recorded non-null total in the cell — the magnitude the mix
 *    composes, reported beside it so a high-share lane on tiny
 *    totals reads differently than the same share on heavy ones.
 *  - Every rate and mean carries its own recorded denominator
 *    and stays null when that denominator is zero — unknown
 *    never becomes zero. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    held follows the weight fold's convention (`merged ===
 *    true` with `reverted !== true`), and a merge recorded as
 *    reverted counts in `resolved`/`reverted`, never as held.
 *  - Deterministic order: cells sort by jobs descending, then
 *    lane, so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most lane cells one fold returns. The fleet's lane vocabulary is
 * a handful of executor labels; the cap only bounds a pathological
 * ledger, never the honest vocabulary.
 */
export const TOKEN_MIX_OUTCOMES_MAX_CELLS = 64;

export interface TokenMixOutcomeTally {
  /** The recorded executor lane — the jobs.jsonl `lane` cell (or its `pool`/`arm` dialect alias) as dispatchd stamped it. */
  lane: string;
  /** Outcomes in the set carrying this recorded lane. */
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
  /** Of those, outcomes with a recorded `tokens_total` figure. */
  tokens_total_known: number;
  /** Mean recorded tokens_total over tokens_total_known — the usage magnitude the mix composes; null when none recorded. */
  tokens_total_mean: number | null;
  /**
   * Of those, outcomes carrying a complete recorded token breakdown —
   * `tokens_in`/`tokens_out`/`tokens_cache_read`/`tokens_cache_write`
   * all non-null and non-negative — against a positive recorded
   * `tokens_total` with `cache_read + cache_write <= tokens_in`
   * holding. The four share
   * means below each divide by this count.
   */
  mix_known: number;
  /** Mean `(tokens_in - tokens_cache_read - tokens_cache_write) / tokens_total` over mix_known — the fresh-input share; null when mix_known is zero. */
  fresh_input_share_mean: number | null;
  /** Mean `tokens_cache_read / tokens_total` over mix_known — the cache-read share; null when mix_known is zero. */
  cache_read_share_mean: number | null;
  /** Mean `tokens_cache_write / tokens_total` over mix_known — the cache-write share; null when mix_known is zero. */
  cache_write_share_mean: number | null;
  /** Mean `tokens_out / tokens_total` over mix_known — the output share; null when mix_known is zero. */
  output_share_mean: number | null;
}

interface TokenMixCell {
  lane: string;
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
  tokensKnown: number;
  tokensSum: number;
  mixKnown: number;
  freshSum: number;
  readSum: number;
  writeSum: number;
  outSum: number;
}

/**
 * Pure: tally the recorded token breakdown per lane across an
 * outcome set. Cells sort by jobs descending then lane ascending;
 * the result is capped at TOKEN_MIX_OUTCOMES_MAX_CELLS with the
 * largest cells kept.
 */
export function foldTokenMixOutcomes(outcomes: readonly RouterOutcome[]): TokenMixOutcomeTally[] {
  const cells = new Map<string, TokenMixCell>();
  for (const o of outcomes) {
    if (o.lane === null) continue;
    const cell = cells.get(o.lane) ?? {
      lane: o.lane, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      tokensKnown: 0, tokensSum: 0,
      mixKnown: 0, freshSum: 0, readSum: 0, writeSum: 0, outSum: 0,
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
    if (o.tokens_total !== null) { cell.tokensKnown += 1; cell.tokensSum += o.tokens_total; }
    const { tokens_in: tin, tokens_out: tout, tokens_cache_read: tcr, tokens_cache_write: tcw, tokens_total: total } = o;
    if (tin !== null && tout !== null && tcr !== null && tcw !== null
      && tin >= 0 && tout >= 0 && tcr >= 0 && tcw >= 0
      && total !== null && total > 0 && tcr + tcw <= tin) {
      cell.mixKnown += 1;
      cell.freshSum += (tin - tcr - tcw) / total;
      cell.readSum += tcr / total;
      cell.writeSum += tcw / total;
      cell.outSum += tout / total;
    }
    cells.set(o.lane, cell);
  }
  const mixMean = (sum: number, known: number): number | null =>
    known === 0 ? null : round6(sum / known);
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.lane.localeCompare(b.lane))
    .slice(0, TOKEN_MIX_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      lane: c.lane,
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
      tokens_total_known: c.tokensKnown,
      tokens_total_mean: c.tokensKnown === 0 ? null : round6(c.tokensSum / c.tokensKnown),
      mix_known: c.mixKnown,
      fresh_input_share_mean: mixMean(c.freshSum, c.mixKnown),
      cache_read_share_mean: mixMean(c.readSum, c.mixKnown),
      cache_write_share_mean: mixMean(c.writeSum, c.mixKnown),
      output_share_mean: mixMean(c.outSum, c.mixKnown),
    }));
}
