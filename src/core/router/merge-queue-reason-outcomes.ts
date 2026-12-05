/**
 * merge-queue-reason-outcomes.ts — fold the merge queue's recorded
 * per-PR blocker reasons on router outcomes into per-reason tallies.
 *
 * The merge-events ledger's observer records what the merge queue was
 * doing with each standing pull request: `blocked` rows carry the
 * queue's own blocker vocabulary — `required_checks`, `review`,
 * `conflict`, `queue`, `other` — alongside conflict, check-observation,
 * retry, recut and auto-merge-toggle receipts. The outcome fold joins
 * the per-PR evidence onto each router.outcome.v1 record as
 * `o.merge_queue` (src/core/router/outcomes.ts): `blocked_reasons`
 * holds the distinct recorded blocker codes in first-seen order, and
 * the sibling counters record the PR's conflicts, failed check
 * observations, merge-retry requests, recut requests and last
 * auto-merge toggle. The join rides the job's standing canonical PR
 * claim (`owner/repo#n`), so contested or foreign claims never
 * attribute another PR's queue record.
 *
 * Until now nothing joined those blocker reasons against realized
 * outcomes. `phm router outcomes` prints the whole merge_queue
 * record per job, the weight fold tallies the distinct reasons only
 * as `merge_queue_blocked_reasons` — a `{reason, jobs}` diagnostic
 * inside each (work_class, lane) proposal group that counts blocks
 * without ever joining that group's outcomes — and the merge-wait
 * and merge-latency readers score queue delay without splitting it
 * by recorded cause. The per-job `merge_queue=events:N,blocked:[...]`
 * label answers nothing in aggregate: which recorded merge-queue
 * blockers precede held merges and first-pass CI, which precede work
 * that never resolves or still finishes empty, and did the blocked
 * PRs also record conflict, check-failure, retry or recut friction —
 * the queue-friction calibration evidence merge-latency tuning runs
 * on.
 *
 * foldMergeQueueReasonOutcomes is that rollup: one tally per recorded
 * blocker reason over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is read-only
 * analysis of evidence already folded; it writes nothing, reads no
 * ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The reason is the recorded label only, verbatim from the
 *    producer's closed five-value vocabulary. An outcome joins a
 *    cell for each distinct reason its `merge_queue.blocked_reasons`
 *    carries — a PR routinely recorded several blockers across its
 *    queue lifetime, so cells overlap by design and `jobs` counts
 *    outcomes, not distinct PRs. Outcomes with `merge_queue` null —
 *    no merge-events evidence, an unreadable or cut merge ledger, or
 *    a job that never claimed a canonical PR — and outcomes whose
 *    record carried no `blocked` row join no cell. The untallied
 *    remainder is the no-recorded-block cohort, never guessed onto a
 *    reason.
 *  - The reason describes the PR's whole retained queue record, not
 *    necessarily the attempt that produced the outcome — the same
 *    standing-claim rule every merge_queue field keeps. A PR blocked
 *    on `review` that later merged still tallies: its cell's
 *    `merge_rate` is the blocked cohort's realized yield, correlation
 *    never a causal claim about which block cost the latency.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when no
 *    verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count, matching the
 *    RouterWeightEvidence convention: `ci_first_pass_rate` divides by
 *    `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known`
 *    — each null when its denominator is zero.
 *  - `conflicts`, `check_failures`, `retries` and `recuts` count the
 *    cell's jobs whose merge-queue record also recorded at least one
 *    of that friction kind — the same four exposures the weight
 *    fold's per-group merge_queue diagnostics count, here joined to
 *    realized outcomes per blocker reason. They are counts of jobs,
 *    never rates and never summed event totals.
 *  - Deterministic order: cells sort by jobs descending, then reason,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most blocker-reason cells one fold returns. The producer's blocker
 * vocabulary is a closed five-value set (`required_checks`, `review`,
 * `conflict`, `queue`, `other`); the cap only bounds a pathological
 * ledger or future vocabulary growth, never the honest labels.
 */
export const MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS = 16;

export interface MergeQueueReasonOutcomeTally {
  /**
   * The recorded merge-queue blocker reason — the merge-events
   * ledger's `blocked` row vocabulary (`required_checks`, `review`,
   * `conflict`, `queue`, `other`), verbatim.
   */
  reason: string;
  /** Outcomes whose standing PR's merge-queue record blocked it for this reason at least once (a job joins once per distinct reason it carries). */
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
  /** Of those, jobs whose merge-queue record also counted at least one merge conflict — a job count, never a rate. */
  conflicts: number;
  /** Of those, jobs whose merge-queue record counted at least one failed check observation. */
  check_failures: number;
  /** Of those, jobs whose merge-queue record counted at least one merge-retry request. */
  retries: number;
  /** Of those, jobs whose merge-queue record counted at least one recut request. */
  recuts: number;
}

interface ReasonCell {
  reason: string;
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
  conflicts: number;
  checkFailures: number;
  retries: number;
  recuts: number;
}

/**
 * Pure: tally the recorded merge-queue blocker reasons across an
 * outcome set. An outcome joins each distinct reason its
 * `merge_queue.blocked_reasons` list carries once; cells sort by jobs
 * descending then reason ascending and the result is capped at
 * MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldMergeQueueReasonOutcomes(outcomes: readonly RouterOutcome[]): MergeQueueReasonOutcomeTally[] {
  const cells = new Map<string, ReasonCell>();
  for (const o of outcomes) {
    const mq = o.merge_queue;
    if (mq === null) continue;
    const joined = new Set<string>();
    for (const reason of mq.blocked_reasons) {
      if (joined.has(reason)) continue;
      joined.add(reason);
      const cell = cells.get(reason) ?? {
        reason, jobs: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
        conflicts: 0, checkFailures: 0, retries: 0, recuts: 0,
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
      if (mq.conflicts > 0) cell.conflicts += 1;
      if (mq.check_failures > 0) cell.checkFailures += 1;
      if (mq.retries > 0) cell.retries += 1;
      if (mq.recuts > 0) cell.recuts += 1;
      cells.set(reason, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.reason.localeCompare(b.reason))
    .slice(0, MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      reason: c.reason,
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
      conflicts: c.conflicts,
      check_failures: c.checkFailures,
      retries: c.retries,
      recuts: c.recuts,
    }));
}
