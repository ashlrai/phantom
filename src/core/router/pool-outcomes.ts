/**
 * pool-outcomes.ts — fold the fleet's recorded slot-throttle
 * detections on router outcomes into per-kind tallies.
 *
 * dispatchd's per-tick `ratelimited()` scan (contrib/mac/dispatchd.py)
 * matches every launched job's recent error-log tail against the
 * producer's closed CLS table and appends one `{"event":"pool",...}`
 * receipt per (job, class) detection — the `.seen` marker caps each
 * pair at one row ever — carrying the throttle `kind`
 * (`credits_exhausted`, `usage_limit`, `model_capacity`,
 * `rate_limit`) plus the host `mem_free_pct`/`swap_gb` readings the
 * detector captured at detection time. The outcome fold joins the
 * newest recognized receipt onto each router.outcome.v1 record as
 * `o.pool_kind`/`pool_mem_free_pct`/`pool_swap_gb`
 * (src/core/router/outcomes.ts).
 *
 * Until now nothing aggregated those detections against realized
 * outcomes. `phm fleet router-weights`' weight fold tallies the
 * recorded kinds only as diagnostic context inside each proposal
 * group — and the router-weights backlog counts them inside its
 * unknown-outcome cohort alone, so a job whose throttle detection
 * later merged contributes its kind to no tally anywhere — while
 * poolDetectBacklogItems (src/core/improve/pool-detect-backlog.ts)
 * turns recurring (lane, kind) cells into improvement items without
 * joining outcomes at all, and the per-job `pool_kind=` label prints
 * on each outcome row but answers nothing in aggregate. The
 * calibration question the receipt exists for went unreported: which
 * recorded throttle classes precede held merges and first-pass CI,
 * which precede work that never resolves or finishes empty, and did
 * the detections fire while the host was memory-pressured — the
 * recorded mem/swap pair is the only per-attempt host-posture
 * evidence subscription lanes carry besides the launch receipt's.
 *
 * foldPoolOutcomes is that rollup: one tally per recorded pool_kind
 * over the caller's outcome set — the retained jobs-ledger window
 * `phm router outcomes` reports. It is read-only analysis of
 * evidence already folded; it writes nothing, reads no ledger and
 * touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The kind is the recorded label only. An outcome joins a cell
 *    when `pool_kind` is non-null; outcomes whose retained window
 *    recorded no recognized pool receipt — every run's log tail
 *    stayed clean, the detection evidence aged out of the tail, or
 *    only rows with a kind outside the closed vocabulary — contribute
 *    to no cell. The untallied remainder is the
 *    no-recorded-throttle-detection cohort, never guessed onto a
 *    class.
 *  - The kind describes the job's NEWEST recognized pool row, not
 *    every detection the job saw: the producer caps each (job,
 *    class) pair at one row ever, so a job detected under several
 *    classes keeps only the last row's triple — cells therefore
 *    undercount multi-class jobs by design, the same
 *    newest-recognized-wins rule every pool_* field keeps. And the
 *    receipt is scan-time evidence, not a launch or terminal
 *    verdict: a recovered run, an in-flight run and a finished run
 *    whose finish row never recorded `pool_error` all carry it, so
 *    `merge_rate` is the recorded correlation, never a causal claim
 *    that the throttle caused the outcome.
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
 *    `wall_s_mean` by `wall_known`, `empty_rate` by `empty_known`,
 *    `mem_free_pct_mean` by `mem_free_pct_known` and
 *    `swap_gb_mean` by `swap_gb_known` — each null when its
 *    denominator is zero. The host readings describe the
 *    dispatching machine at detection time: lanes whose work
 *    executes off it keep both null, and a malformed or absent
 *    reading already dropped to null in the fold — the means cover
 *    recorded figures only, never a guessed posture.
 *  - Deterministic order: cells sort by jobs descending, then kind,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most pool-kind cells one fold returns. The producer's kind
 * vocabulary is a closed four-label table; the cap only bounds a
 * pathological ledger, never the honest vocabulary.
 */
export const POOL_OUTCOMES_MAX_CELLS = 8;

export interface PoolOutcomeTally {
  /** The recorded throttle class — dispatchd's pool receipt `kind` in the producer's closed CLS vocabulary, verbatim. */
  kind: string;
  /** Outcomes in the set whose standing pool receipt carries this recorded kind. */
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
  /** Of those, standing pool receipts carrying a recorded host free-memory percentage. */
  mem_free_pct_known: number;
  /** Mean recorded pool_mem_free_pct over mem_free_pct_known — the host posture at detection; null when none recorded. */
  mem_free_pct_mean: number | null;
  /** Of those, standing pool receipts carrying a recorded host swap figure. */
  swap_gb_known: number;
  /** Mean recorded pool_swap_gb over swap_gb_known — the host posture at detection; null when none recorded. */
  swap_gb_mean: number | null;
}

interface PoolCell {
  kind: string;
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
  memKnown: number;
  memSum: number;
  swapKnown: number;
  swapSum: number;
}

/**
 * Pure: tally the recorded slot-throttle kind across an outcome
 * set. Cells sort by jobs descending then kind ascending; the
 * result is capped at POOL_OUTCOMES_MAX_CELLS with the largest
 * cells kept.
 */
export function foldPoolOutcomes(outcomes: readonly RouterOutcome[]): PoolOutcomeTally[] {
  const cells = new Map<string, PoolCell>();
  for (const o of outcomes) {
    if (o.pool_kind === null) continue;
    const cell = cells.get(o.pool_kind) ?? {
      kind: o.pool_kind, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
      wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      memKnown: 0, memSum: 0, swapKnown: 0, swapSum: 0,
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
    if (o.pool_mem_free_pct !== null) { cell.memKnown += 1; cell.memSum += o.pool_mem_free_pct; }
    if (o.pool_swap_gb !== null) { cell.swapKnown += 1; cell.swapSum += o.pool_swap_gb; }
    cells.set(o.pool_kind, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.kind.localeCompare(b.kind))
    .slice(0, POOL_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      kind: c.kind,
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
      mem_free_pct_known: c.memKnown,
      mem_free_pct_mean: c.memKnown === 0 ? null : round6(c.memSum / c.memKnown),
      swap_gb_known: c.swapKnown,
      swap_gb_mean: c.swapKnown === 0 ? null : round6(c.swapSum / c.swapKnown),
    }));
}
