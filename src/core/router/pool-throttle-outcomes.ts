/**
 * pool-throttle-outcomes.ts — fold the fleet's recorded slot-throttle
 * detections on router outcomes into per-kind tallies.
 *
 * dispatchd's per-tick `ratelimited()` scan appends one `pool` receipt
 * through metric() when a launched job's recent error-log tail matched
 * a provider-limit pattern — the fleet's recorded slot-throttle
 * detection, scan-time evidence rather than a launch or terminal
 * verdict (contrib/mac/dispatchd.py, mirrored in
 * src/core/router/outcomes.ts). The outcome fold keeps the newest
 * recognized pool row as `o.pool_kind`/`pool_mem_free_pct`/
 * `pool_swap_gb`: the kind inside the producer's closed CLS
 * vocabulary — `credits_exhausted`, `usage_limit`,
 * `model_capacity`, `rate_limit`, the same classes the finish row's
 * `pool_error` and the friction ledger's quota vocabulary share —
 * and the host `mem()` readings the detector captured at detection
 * time (`mem_free_pct` the macOS memory_pressure free percentage
 * inside [0, 100], `swap_gb` the vm.swapusage used figure
 * non-negative), each joining independently as a bounded number so
 * a malformed value drops to null without discarding the recorded
 * class. The receipt competes with nothing: the newest recognized
 * pool row replaces the triple wholesale — including a row whose
 * host readings came back unmeasured, which clears an earlier
 * detection's figures rather than attributing a stale posture — and
 * every other event leaves it alone. The detector fires once per
 * (job, class) via the producer's `.seen` markers, on a log-tail
 * match for any job whose `.base` still stands, so a recovered run,
 * an in-flight run and a finished run whose finish row never
 * recorded `pool_error` all carry the same receipt.
 *
 * Until now nothing aggregated detections against realized
 * outcomes. `phm router outcomes` prints the `pool_kind=`/
 * `pool_mem_free_pct=`/`pool_swap_gb=` labels per job but no block
 * rolls them up; the weight fold tallies kinds only as per-group
 * diagnostics (`pool_kinds`) and inside its unknown-outcome cohort
 * (`unknown_pool_kinds`); the sibling `provider_walls` block covers
 * the confirmed `autobackoff_hold` verdicts — a different, later
 * evidence family; and the launch-posture block bands the
 * dispatch-time `launch_*` readings, explicitly leaving this
 * detection-time triple as the in-flight pool tallies' domain. The
 * calibration question went unreported: which recorded throttle
 * classes precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty, and did the
 * detections fire while the host was memory-pressured or calm?
 *
 * foldPoolThrottleOutcomes is that rollup: one tally per recorded
 * `pool_kind` over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The detection is the recorded receipt only. An outcome joins a
 *    cell when `pool_kind` is non-null — the fold writes the kind
 *    only on a recognized `pool` row inside the producer's closed
 *    CLS vocabulary, so every cell member's kind is one of the four
 *    recorded classes. Outcomes whose retained window recorded no
 *    detection — every scan clean, the receipt aged out of the tail,
 *    or only unrecognized `kind` spellings — contribute to no cell.
 *    The untallied remainder is the no-recorded-detection cohort,
 *    never guessed onto a class.
 *  - The kind describes the job's newest recognized detection — a
 *    job that recovered and merged still tallies, so merge_rate is
 *    the detected cohort's yield, evidence worth seeing rather than
 *    hiding. A second detection under a different class replaces
 *    the first wholesale: the tally reads the standing verdict, not
 *    a per-attempt history.
 *  - The posture figures are detection-time host readings, not
 *    per-job workload and not launch posture: every detection in a
 *    tick shares that tick's `mem()` figures, so cell members are
 *    tick-correlated cohorts — same-tick detections carried
 *    identical readings by construction. `mem_free_pct_mean` and
 *    `swap_gb_mean` report the exact in-cell means of the recorded
 *    figures, each over its own coverage count — a detection whose
 *    host readings were unmeasured contributes jobs but not posture
 *    — and stay null when no member recorded the figure. The
 *    reading describes the dispatching host: lanes whose work
 *    executes off this machine keep null posture, so consumers
 *    judge per lane.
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
 *    `wall_s_mean` by `wall_known`, `empty_rate` by `empty_known`,
 *    `mem_free_pct_mean` by `mem_free_pct_known` and `swap_gb_mean`
 *    by `swap_gb_known` — each null when its denominator is zero.
 *  - Deterministic order: cells sort by jobs descending, then kind,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most pool-throttle cells one fold returns. The vocabulary is
 * closed — the producer's four-class CLS table — so the cap only
 * guards a pathological ledger or a future vocabulary growth,
 * never the honest classes.
 */
export const POOL_THROTTLE_OUTCOMES_MAX_CELLS = 8;

export interface PoolThrottleOutcomeTally {
  /**
   * The recorded throttle class — the `pool` receipt's `kind`
   * verbatim inside the producer's closed CLS vocabulary
   * (`credits_exhausted`, `usage_limit`, `model_capacity`,
   * `rate_limit`).
   */
  kind: string;
  /** Outcomes in the set whose standing slot-throttle detection carries this recorded kind. */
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
  /** Of those, outcomes whose standing detection recorded a bounded `pool_mem_free_pct` — a coverage count, never a rate. */
  mem_free_pct_known: number;
  /** Mean recorded detection-time free-memory percentage over mem_free_pct_known — percentage points; null when none recorded. */
  mem_free_pct_mean: number | null;
  /** Of those, outcomes whose standing detection recorded a bounded `pool_swap_gb` — a coverage count, never a rate. */
  swap_gb_known: number;
  /** Mean recorded detection-time swap figure over swap_gb_known — gigabytes; null when none recorded. */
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
 * Pure: tally the recorded slot-throttle kinds across an outcome
 * set. An outcome joins the cell its standing `pool_kind` names —
 * once, since the fold keeps a single newest detection per job.
 * Cells sort by jobs descending then kind; the result is capped at
 * POOL_THROTTLE_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldPoolThrottleOutcomes(outcomes: readonly RouterOutcome[]): PoolThrottleOutcomeTally[] {
  const cells = new Map<string, PoolCell>();
  for (const o of outcomes) {
    if (o.pool_kind === null) continue;
    const cell = cells.get(o.pool_kind) ?? {
      kind: o.pool_kind,
      jobs: 0, resolved: 0, held: 0, reverted: 0,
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
    .sort((a, b) => (b.jobs - a.jobs) || a.kind.localeCompare(b.kind))
    .slice(0, POOL_THROTTLE_OUTCOMES_MAX_CELLS)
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
