/**
 * merge-signal-outcomes.ts — fold the merge queue's recorded
 * per-PR signals on router outcomes into per-signal tallies.
 *
 * The host merge observer and `phm fleet merge-retry` append
 * `metrics/merge-events.jsonl` receipts per pull request — `opened`,
 * `queued`, `eligible`, `blocked` (with the queue's closed
 * required_checks/review/conflict/queue/other reason vocabulary),
 * `conflict`, `check_observed` (any conclusion, `required` split
 * out), `checks_passed` (the all-required-green boundary),
 * `retry_requested`/`retry_failed` (deduplicated by at+head_sha),
 * `recut_requested` and the `auto_merge_enabled`/
 * `auto_merge_disabled` toggles — and the outcome fold collapses
 * them per `owner/repo#n` key into `o.merge_queue`
 * (MergeQueueEvidence, src/core/router/outcomes.ts), joined through
 * the job's unambiguous canonical PR claim under the same
 * merge-events ledger health (`merge_events_state`/
 * `merge_events_truncated`). Every joined record carries at least
 * one qualifying row, so `merge_queue` non-null is itself recorded
 * queue evidence.
 *
 * The coarser surfaces already exist: the per-job `merge_queue=`
 * label prints the whole collapsed record on each outcome row,
 * `phm fleet merge-latency` and `phm fleet merge-wait` score queue
 * delay per PR without joining realized job outcomes, the weight
 * fold tallies the friction counts only as per-(work_class, lane)
 * group evidence (`merge_queue_*_known` coverage counts and the
 * unknown-cohort `unknown_merge_queue_*` diagnostics) — counts
 * inside proposal groups, never per-signal outcome tallies. Until
 * now nothing answered the queue-signal question the receipts
 * exist for: of the jobs whose PR recorded a conflict, a failed or
 * required-failed check observation, a merge-retry or retry
 * failure, a recut request, the all-green `checks_passed` boundary,
 * check observations of any conclusion, or a recorded auto-merge
 * toggle, which recorded signals precede held merges and first-pass
 * CI, which precede work that never resolves or still finishes
 * empty — and does friction recorded without any `blocked` row
 * (a conflict the queue never formally blocked on, a retry that
 * later passed, a recut that landed) carry the same outcome
 * profile as the formally blocked cohort?
 *
 * foldMergeSignalOutcomes is that rollup: one tally per recorded
 * signal kind over the caller's outcome set — the retained
 * jobs-ledger window `phm router outcomes` reports. It is
 * read-only analysis of evidence already folded; it writes
 * nothing, reads no ledger and touches no network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The signal is the recorded evidence only, verbatim from the
 *    collapsed MergeQueueEvidence. An outcome joins a cell for
 *    each signal kind its standing `merge_queue` record carries —
 *    cells overlap by design, the same rule the hint_blocks and
 *    market_reasons folds keep, since one PR's queue history
 *    honestly evidences several kinds at once (`check_failed`
 *    inside `check_observed`, `required_check_failed` inside
 *    `check_failed`, `retry_failed` beside `retried`, `blocked`
 *    beside whichever friction the block recorded). The
 *    `check_data_unavailable` cohort counts jobs with neither a
 *    check observation nor an all-required-green boundary, including
 *    jobs without an attributed PR or a readable merge-events ledger.
 *    Its observation count is zero.
 *  - `observations` counts the recorded instances of the cell's
 *    kind across its jobs — the sum of each job's own recorded
 *    magnitude: `blocked` sums the distinct recorded blocker
 *    reasons per job, the count kinds sum their row counts
 *    (conflicts, check observations, failed observations,
 *    required failures, green boundaries, retries, retry failures,
 *    recuts), and the two auto-merge state kinds count one per
 *    job — a magnitude count, never a rate, so a three-job cell
 *    with eleven recorded conflicts reads differently from three
 *    jobs with one each.
 *  - The signal describes the PR's whole retained queue record,
 *    not necessarily the attempt that produced the outcome, and
 *    the auto-merge fields record only the ledger's LAST toggle in
 *    append order — earlier toggles are history the collapse
 *    already dropped. A PR that recorded friction and then merged
 *    still tallies, so merge_rate is the recorded cohort's realized
 *    yield, correlation never a causal claim that the signal
 *    caused the outcome.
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
 *  - Deterministic order: cells sort by jobs descending then
 *    signal, so a refresh re-derives the same list.
 */
import type { MergeQueueEvidence, RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most merge-signal cells one fold returns. The recorded signal
 * vocabulary has fifteen kinds — every counted
 * dimension of MergeQueueEvidence; the cap only bounds a
 * pathological ledger or future vocabulary growth, never the
 * honest kinds.
 */
export const MERGE_SIGNAL_OUTCOMES_MAX_CELLS = 16;

/**
 * One recorded merge-queue signal kind and the magnitude the
 * outcome's collapsed record carries for it. `observe` returns 0
 * when the record evidences nothing of the kind — the join test —
 * and the positive count otherwise, which also feeds the cell's
 * `observations` total.
 */
interface MergeSignalSpec {
  signal: string;
  observe: (mq: MergeQueueEvidence) => number;
}

/**
 * The closed signal vocabulary — one entry per recorded
 * MergeQueueEvidence dimension that can evidence a kind. `events`
 * (the qualifying row count every non-null record carries) and the
 * untimed state/terminal row types (`opened`, `queued`,
 * `eligible`, `merged`, `closed`) have no dedicated collapsed
 * field; `check_observed` rows count under their own coverage kind
 * and under the recorded failure or pending classification.
 */
const MERGE_SIGNAL_SPECS: readonly MergeSignalSpec[] = [
  { signal: 'blocked', observe: (mq) => mq.blocked_reasons.length },
  { signal: 'conflict', observe: (mq) => mq.conflicts },
  { signal: 'check_observed', observe: (mq) => mq.check_observations },
  { signal: 'check_failed', observe: (mq) => mq.check_failures },
  { signal: 'required_check_failed', observe: (mq) => mq.required_check_failures },
  { signal: 'optional_check_failed', observe: (mq) => mq.optional_check_failures ?? 0 },
  { signal: 'unknown_requiredness_check_failed', observe: (mq) =>
    Math.max(0, mq.check_failures - mq.required_check_failures - (mq.optional_check_failures ?? 0)) },
  { signal: 'check_pending', observe: (mq) => mq.pending_checks ?? 0 },
  { signal: 'checks_passed', observe: (mq) => mq.checks_passed },
  { signal: 'retried', observe: (mq) => mq.retries },
  { signal: 'retry_failed', observe: (mq) => mq.retry_failures },
  { signal: 'recut', observe: (mq) => mq.recuts },
  { signal: 'auto_merge_enabled', observe: (mq) => (mq.auto_merge === 'enabled' ? 1 : 0) },
  { signal: 'auto_merge_disabled', observe: (mq) => (mq.auto_merge === 'disabled' ? 1 : 0) },
];

export interface MergeSignalOutcomeTally {
  /**
   * The recorded merge-queue signal kind — one of the closed
   * vocabulary: `blocked` (any recorded in-vocabulary blocker),
   * `conflict`, `check_observed` (check rows of any conclusion),
   * `check_failed`, `required_check_failed`, `optional_check_failed`,
   * `unknown_requiredness_check_failed`, `check_pending`,
   * `check_data_unavailable`, `checks_passed` (the
   * all-required-green boundary), `retried`, `retry_failed`,
   * `recut`, `auto_merge_enabled` and `auto_merge_disabled` (the
   * record's last recorded toggle).
   */
  signal: string;
  /**
   * Outcomes whose standing `merge_queue` record carries this
   * signal — a job joins once per evidenced kind, so cells overlap
   * by design.
   */
  jobs: number;
  /**
   * Recorded instances of this kind across the cell's jobs — the
   * summed per-job magnitudes (blocker-reason counts for `blocked`,
   * row counts for the count kinds, one per job for the auto-merge
   * states). Zero for the unavailable-data cohort.
   */
  observations: number;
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

interface MergeSignalCell {
  signal: string;
  jobs: number;
  observations: number;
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
 * Pure: tally the recorded merge-queue signal kinds across an
 * outcome set. An outcome joins each kind its `merge_queue` record
 * evidences once; cells sort by jobs descending then signal
 * ascending and the result is capped at
 * MERGE_SIGNAL_OUTCOMES_MAX_CELLS with the largest cells kept.
 * Every rate and mean carries its own recorded denominator and
 * stays null when that denominator is zero — unknown never
 * becomes zero.
 */
export function foldMergeSignalOutcomes(outcomes: readonly RouterOutcome[]): MergeSignalOutcomeTally[] {
  const cells = new Map<string, MergeSignalCell>();
  for (const o of outcomes) {
    const mq = o.merge_queue;
    const signals = mq === null ? [] : MERGE_SIGNAL_SPECS
      .map(spec => ({ signal: spec.signal, observed: spec.observe(mq) }))
      .filter(s => s.observed > 0);
    if (!mq || (!mq.check_observations && !mq.checks_passed)) {
      signals.push({ signal: 'check_data_unavailable', observed: 0 });
    }
    for (const { signal, observed } of signals) {
      const cell = cells.get(signal) ?? {
        signal, jobs: 0, observations: 0, resolved: 0, held: 0, reverted: 0,
        ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0,
        wallKnown: 0, wallSum: 0, emptyKnown: 0, empty: 0,
      };
      cell.jobs += 1;
      cell.observations += observed;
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
      cells.set(signal, cell);
    }
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.signal.localeCompare(b.signal))
    .slice(0, MERGE_SIGNAL_OUTCOMES_MAX_CELLS)
    .map((c) => ({
      signal: c.signal,
      jobs: c.jobs,
      observations: c.observations,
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
