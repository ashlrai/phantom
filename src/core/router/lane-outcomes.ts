/**
 * lane-outcomes.ts — fold the recorded executor lane on router outcomes
 * into per-lane verdict tallies.
 *
 * contrib/mac/dispatchd.py's metric() stamps `lane` on every jobs.jsonl
 * row it writes for a job — the queue line's lane cell copied onto
 * enqueue/claim/launch/skip/defer/outcome/task_outcome rows alike — and
 * the outcome fold carries the newest recognized value as `o.lane`
 * (src/core/router/outcomes.ts), reading the `lane|pool|arm` dialect
 * and setting it only from rows whose job actually launched. The lane
 * is the fleet's primary routing dimension: the dispatch claim picks
 * the executor, the lane_hint/lane_override pair records when the
 * market's preferred lane lost to capacity, the work market's
 * route_decision receipts rank lanes per job, and every routing label
 * — sublane, ab, arm — hangs off it.
 *
 * `phm router outcomes` prints the lane per job and its `models`
 * block rolls the recorded launch model up per (lane, model) pair —
 * but until now nothing aggregated the lane itself. Every existing
 * per-lane consumer reads a different evidence class or a different
 * window: lane-yield-weight's lanes.yield.v1 rows tally merge yield
 * over each lane's last 50 launches to feed the admission ranker,
 * lane-yield-verdict answers the empty-rate skip question over
 * finished jobs, `phm lanes health` reports operational calls and
 * errors, the weight fold's (work_class, lane) pairs need 20+ samples
 * before they speak, lane-auto-score's fused index keys on
 * (lane, tier, work_class, model), and the `models` block splits every
 * lane by its recorded model — a lane whose model label stayed
 * unrecorded joins no models cell at all. None of them answers the
 * calibration question the lane cell exists for: over the whole
 * retained outcome window, which lanes actually produce held merges,
 * first-pass CI and diffs at what cost and wall — and which lanes
 * burn sessions finishing empty while the market keeps routing them
 * work?
 *
 * The merge-pipeline half of that question had no per-lane answer.
 * The per-job `merge_queue` record and `ttm_s` already ride every
 * outcome — the merge-events ledger's blocked reasons, check
 * failures, conflicts, retries and recuts on the job's standing PR,
 * and the recorded opened-to-merged seconds — but every consumer
 * pooled them away from the lane: the `models` block splits by
 * (lane, model) so a lane's merge latency hides inside whichever
 * model ran, the merge_queue_reasons and merge_signals blocks tally
 * each signal across every lane at once, and the weight fold's
 * (work_class, lane) proposal groups carry the same counts inside
 * per-class evidence a lane-level reader cannot pool. foldLaneOutcomes
 * now carries the lane's own merge-pipeline verdict beside its
 * outcome-quality tallies: `ttm_s_mean` is the mean recorded
 * opened-to-merged seconds over the lane's ttm-known outcomes — how
 * fast the lane's work actually lands, queue and review waits
 * included, not just how fast the run itself was — and the `mq_*`
 * tallies count, over the lane's merge_queue-known outcomes, how many
 * standing PRs recorded each queue signal: a formal block, a failed
 * or merge-blocking check observation, the all-required-green
 * `checks_passed` boundary, a merge conflict, a merge-retry request
 * or a recut request. Together they answer the question merge_rate
 * alone cannot: a lane whose merges land fast and whose PRs traverse
 * the queue clean is a different bet than a lane whose merges land
 * slowly or whose every PR fights a conflict, a red check or a recut
 * before it lands — the per-lane queue-friction calibration the
 * per-(work_class, lane) proposal evidence cannot show pooled across
 * classes.
 *
 * foldLaneOutcomes is that rollup: one tally per recorded lane over
 * the caller's outcome set — the retained jobs-ledger window `phm
 * router outcomes` reports. It is read-only analysis of evidence
 * already folded; it writes nothing, reads no ledger and touches no
 * network.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - The lane is the recorded label only, verbatim. An outcome joins
 *    a cell when `lane` is non-null; outcomes whose lane stayed
 *    unrecorded contribute to no cell — the untallied remainder is
 *    the unlabeled cohort, never guessed onto a lane. The `pool` and
 *    `arm` dialect aliases already resolved into `o.lane` at fold
 *    time, so one recorded executor never splits across spellings.
 *  - 'unknown' never counts. `resolved` counts only outcomes whose
 *    standing merge verdict is recorded (`merged` non-null);
 *    `merge_rate` is held merges over resolved and stays null when
 *    no verdict was recorded — never zero-filled. Held follows the
 *    weight fold's own convention: `merged === true` with
 *    `reverted !== true`; a merge recorded as reverted counts in
 *    `reverted`, never as held.
 *  - Every mean carries its own coverage count. `ci_first_pass_rate`
 *    divides by `ci_first_pass_known`, `cost_usd_mean` by `cost_known`,
 *    `wall_s_mean` by `wall_known` and `empty_rate` by `empty_known` —
 *    each null when its denominator is zero, matching the
 *    RouterWeightEvidence convention. `empty` counts finishes recorded
 *    as producing no diff (`empty === true` on the finish row's
 *    recorded verdict) — the lane-relevant waste signal merge_rate
 *    cannot see, since a job that finishes empty never reaches a
 *    merge verdict at all.
 *  - Merge latency and queue friction carry their own coverage too.
 *    `ttm_s_mean` divides by `ttm_known` — outcomes whose standing
 *    merge verdict recorded a `ttm_s`, the same fill-only evidence
 *    the weight fold's per-group `ttm_s_mean` reads — and stays null
 *    when none recorded one, never a zeroed figure. The `mq_*` counts
 *    are member counts over `mq_known` — outcomes whose standing PR
 *    carried any merge-events observation (`merge_queue` non-null) —
 *    so a lane whose retained window recorded no queue evidence
 *    reports `mq_known` 0 and every `mq_*` count 0: no coverage is
 *    unknown, never zero friction. Each `mq_*` count is outcomes, not events —
 *    one PR's whole retained queue record contributes once per signal
 *    kind it carries, the same member-count convention the tune and
 *    weight-proposal folds apply, so cells overlap by design.
 *  - Deterministic order: cells sort by jobs descending, then lane,
 *    so a refresh re-derives the same list.
 */
import type { RouterOutcome } from './outcomes.js';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Most lane cells one fold returns. The fleet's lane vocabulary is a
 * handful of executor labels (the companion lanes plus bounded
 * `local-*`/node-pool spellings the dialect records); the cap only
 * bounds a pathological ledger, never the honest vocabulary.
 */
export const LANE_OUTCOMES_MAX_CELLS = 64;

export interface LaneOutcomeTally {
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
  /** Of those, outcomes whose standing merge verdict recorded a `ttm_s` — the opened-to-merged seconds the weight fold's per-group `ttm_s_mean` reads. */
  ttm_known: number;
  /** Mean recorded ttm_s over ttm_known; null when none recorded. */
  ttm_s_mean: number | null;
  /** Of those, outcomes whose standing PR carried any merge-events observation (`merge_queue` non-null) — the queue-friction coverage denominator. */
  mq_known: number;
  /** Of mq_known, outcomes whose PR recorded at least one `blocked` reason. */
  mq_blocked: number;
  /** Of mq_known, outcomes whose PR recorded at least one failed check observation. */
  mq_check_failures: number;
  /** Of mq_known, outcomes whose PR recorded a merge-blocking (`required: true`) check failure. */
  mq_required_check_failures: number;
  /** Of mq_known, outcomes whose PR recorded the `checks_passed` all-required-green boundary verdict. */
  mq_checks_passed: number;
  /** Of mq_known, outcomes whose PR recorded at least one merge conflict. */
  mq_conflicts: number;
  /** Of mq_known, outcomes whose PR recorded at least one merge-retry request. */
  mq_retries: number;
  /** Of mq_known, outcomes whose PR recorded at least one recut request. */
  mq_recuts: number;
}

interface LaneCell {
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
  ttmKnown: number;
  ttmSum: number;
  mqKnown: number;
  mqBlocked: number;
  mqCheckFailures: number;
  mqRequiredCheckFailures: number;
  mqChecksPassed: number;
  mqConflicts: number;
  mqRetries: number;
  mqRecuts: number;
}

/**
 * Pure: tally the recorded executor lane across an outcome set. Cells
 * sort by jobs descending then lane ascending; the result is capped at
 * LANE_OUTCOMES_MAX_CELLS with the largest cells kept.
 */
export function foldLaneOutcomes(outcomes: readonly RouterOutcome[]): LaneOutcomeTally[] {
  const cells = new Map<string, LaneCell>();
  for (const o of outcomes) {
    if (o.lane === null) continue;
    const cell = cells.get(o.lane) ?? {
      lane: o.lane, jobs: 0, resolved: 0, held: 0, reverted: 0,
      ciKnown: 0, ciPass: 0, costKnown: 0, costSum: 0, wallKnown: 0, wallSum: 0,
      emptyKnown: 0, empty: 0,
      ttmKnown: 0, ttmSum: 0,
      mqKnown: 0, mqBlocked: 0, mqCheckFailures: 0, mqRequiredCheckFailures: 0,
      mqChecksPassed: 0, mqConflicts: 0, mqRetries: 0, mqRecuts: 0,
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
    if (o.ttm_s !== null) { cell.ttmKnown += 1; cell.ttmSum += o.ttm_s; }
    if (o.merge_queue !== null) {
      cell.mqKnown += 1;
      if (o.merge_queue.blocked_reasons.length > 0) cell.mqBlocked += 1;
      if (o.merge_queue.check_failures > 0) cell.mqCheckFailures += 1;
      if (o.merge_queue.required_check_failures > 0) cell.mqRequiredCheckFailures += 1;
      if (o.merge_queue.checks_passed > 0) cell.mqChecksPassed += 1;
      if (o.merge_queue.conflicts > 0) cell.mqConflicts += 1;
      if (o.merge_queue.retries > 0) cell.mqRetries += 1;
      if (o.merge_queue.recuts > 0) cell.mqRecuts += 1;
    }
    cells.set(o.lane, cell);
  }
  return [...cells.values()]
    .sort((a, b) => b.jobs - a.jobs || a.lane.localeCompare(b.lane))
    .slice(0, LANE_OUTCOMES_MAX_CELLS)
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
      ttm_known: c.ttmKnown,
      ttm_s_mean: c.ttmKnown === 0 ? null : round6(c.ttmSum / c.ttmKnown),
      mq_known: c.mqKnown,
      mq_blocked: c.mqBlocked,
      mq_check_failures: c.mqCheckFailures,
      mq_required_check_failures: c.mqRequiredCheckFailures,
      mq_checks_passed: c.mqChecksPassed,
      mq_conflicts: c.mqConflicts,
      mq_retries: c.mqRetries,
      mq_recuts: c.mqRecuts,
    }));
}
