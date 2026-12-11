import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  LANE_OUTCOMES_MAX_CELLS,
  foldLaneOutcomes,
} from '../src/core/router/lane-outcomes.js';
import type { RouterOutcome, RouterOutcomeRead } from '../src/core/router/outcomes.js';

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    task_outcome: null, lane_hint_blocked_by: null,
    skipped: null, skip_reason: null, skip_code: null,
    deferred: null, defer_reason: null, defer_repeat_of: null,
    noop: null, noop_reason: null, noop_repeat_of: null,
    market_lane: null, market_preferred: null, market_override: null, market_reasons: null,
    market_rejected: null,
    market_view: null,
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    session_pool_outcome: null, session_pool_id: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
}

function read(over: Partial<RouterOutcomeRead> = {}): RouterOutcomeRead {
  return {
    state: 'read', path: '/runs/metrics/jobs.jsonl', eval_state: 'missing',
    spend_state: 'missing', spend_truncated: false,
    market_state: 'missing', market_truncated: false,
    empty_tag_state: 'missing', empty_tag_truncated: false,
    merge_events_state: 'missing', merge_events_truncated: false,
    revert_ledger_state: 'missing',
    authority_state: 'missing',
    reward_state: 'missing', reward_truncated: false,
    launch_cost_state: 'missing', launch_cost_truncated: false,
    cross_review_state: 'missing', cross_review_truncated: false,
    review_signal_state: 'missing', review_signal_truncated: false,
    job_cost_state: 'missing', job_cost_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  } as RouterOutcomeRead;
}

describe('foldLaneOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded lane', () => {
    expect(foldLaneOutcomes([])).toEqual([]);
    expect(foldLaneOutcomes([
      outcome('A', { lane: null }),
      outcome('B', { lane: null, model: 'm9' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per lane', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'alpha', merged: true, reverted: null }),
      outcome('B', { lane: 'alpha', merged: true, reverted: true }),
      outcome('C', { lane: 'alpha', merged: false, reverted: null }),
      outcome('D', { lane: 'alpha', merged: null, reverted: null }),
      outcome('E', { lane: 'beta', merged: true, reverted: null }),
    ]);
    expect(lanes).toHaveLength(2);
    const alpha = lanes.find((l) => l.lane === 'alpha')!;
    expect(alpha).toMatchObject({
      lane: 'alpha', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const beta = lanes.find((l) => l.lane === 'beta')!;
    expect(beta).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(lanes[0]!.lane).toBe('alpha');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'gamma', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { lane: 'gamma', merged: null }),
    ]);
    expect(lanes).toHaveLength(1);
    expect(lanes[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('blends every model, tier, repo, class and experiment label recorded under one lane into a single cell', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'alpha', model: 'm1', tier: 'frontier' }),
      outcome('B', { lane: 'alpha', model: 'm9', tier: 'fast', repo: 'ashlrai/phantom', work_class: 'docs', ab: 'EXP-1', arm: 'control' }),
      outcome('C', { lane: 'alpha', model: 'm1', tier: 'mid', sublane: 'fable' }),
      outcome('D', { lane: 'beta', model: 'm1', tier: 'work' }),
    ]);
    expect(lanes).toHaveLength(2);
    const alpha = lanes.find((l) => l.lane === 'alpha')!;
    expect(alpha).toMatchObject({ jobs: 3, resolved: 3, held: 3 });
    const beta = lanes.find((l) => l.lane === 'beta')!;
    expect(beta).toMatchObject({ jobs: 1 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'delta', empty: true, merged: false }),
      outcome('B', { lane: 'delta', empty: true, merged: null }),
      outcome('C', { lane: 'delta', empty: false, merged: true }),
      outcome('D', { lane: 'delta', empty: null, merged: true }),
      outcome('E', { lane: 'epsilon', empty: false, merged: true }),
    ]);
    const delta = lanes.find((l) => l.lane === 'delta')!;
    expect(delta).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const epsilon = lanes.find((l) => l.lane === 'epsilon')!;
    expect(epsilon).toMatchObject({ empty_known: 1, empty: 0, empty_rate: 0 });
  });

  it('tallies recorded merge latency and merge-queue friction per lane over their own coverage', () => {
    const mq = (over: Partial<NonNullable<RouterOutcome['merge_queue']>> = {}): NonNullable<RouterOutcome['merge_queue']> => ({
      events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
      required_check_failures: 0, checks_passed: 0, check_observations: 0,
      retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
      ...over,
    });
    const lanes = foldLaneOutcomes([
      // alpha: two ttm-known merges (1000 + 2000 → mean 1500) and two
      // merge-observed PRs — one clean-passed, one that recorded a
      // block, a required check failure, a conflict, a retry and a recut.
      outcome('A', { lane: 'alpha', merged: true, ttm_s: 1000, merge_queue: mq({ checks_passed: 2 }) }),
      outcome('B', { lane: 'alpha', merged: true, ttm_s: 2000, merge_queue: mq({ blocked_reasons: ['required_checks', 'conflict'], check_failures: 2, required_check_failures: 1, conflicts: 1, retries: 1, recuts: 1 }) }),
      // alpha: a third outcome with no ttm and no merge-queue evidence.
      outcome('C', { lane: 'alpha', merged: false, ttm_s: null, merge_queue: null }),
      // beta: merge-observed but no ttm recorded.
      outcome('D', { lane: 'beta', merged: true, ttm_s: null, merge_queue: mq({ blocked_reasons: ['review'] }) }),
    ]);
    const alpha = lanes.find((l) => l.lane === 'alpha')!;
    expect(alpha).toMatchObject({
      jobs: 3, ttm_known: 2, ttm_s_mean: 1500,
      mq_known: 2, mq_blocked: 1, mq_check_failures: 1, mq_required_check_failures: 1,
      mq_checks_passed: 1, mq_conflicts: 1, mq_retries: 1, mq_recuts: 1,
    });
    const beta = lanes.find((l) => l.lane === 'beta')!;
    expect(beta).toMatchObject({
      jobs: 1, ttm_known: 0, ttm_s_mean: null,
      mq_known: 1, mq_blocked: 1, mq_check_failures: 0, mq_required_check_failures: 0,
      mq_checks_passed: 0, mq_conflicts: 0, mq_retries: 0, mq_recuts: 0,
    });
  });

  it('keeps ttm_s_mean and the mq_* tallies at their honest empty coverage when nothing recorded them', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'gamma', ttm_s: null, merge_queue: null }),
      outcome('B', { lane: 'gamma' }),
    ]);
    expect(lanes[0]).toMatchObject({
      ttm_known: 0, ttm_s_mean: null,
      mq_known: 0, mq_blocked: 0, mq_check_failures: 0, mq_required_check_failures: 0,
      mq_checks_passed: 0, mq_conflicts: 0, mq_retries: 0, mq_recuts: 0,
    });
  });

  it('orders cells by jobs then lane deterministically', () => {
    const lanes = foldLaneOutcomes([
      outcome('A', { lane: 'mid' }),
      outcome('B', { lane: 'zeta' }),
      outcome('C', { lane: 'alpha' }),
      outcome('D', { lane: 'alpha' }),
      outcome('E', { lane: 'beta' }),
    ]);
    expect(lanes.map((l) => l.lane)).toEqual(['alpha', 'beta', 'mid', 'zeta']);
  });

  it('caps the cell list at LANE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: LANE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { lane: `lane-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { lane: 'lane-big' }));
    outcomes.push(outcome('JY', { lane: 'lane-big' }));
    const lanes = foldLaneOutcomes(outcomes);
    expect(lanes).toHaveLength(LANE_OUTCOMES_MAX_CELLS);
    expect(lanes[0]).toMatchObject({ lane: 'lane-big', jobs: 2 });
  });
});

describe('router outcomes lanes block', () => {
  it('reports lanes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', merged: true }),
        outcome('B', { lane: 'beta', merged: false }),
        outcome('C', { lane: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.lanes).toHaveLength(2);
    const alpha = report.lanes.find((l) => l.lane === 'alpha')!;
    expect(alpha).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const beta = report.lanes.find((l) => l.lane === 'beta')!;
    expect(beta).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per lane cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { lane: 'alpha', merged: false, empty: true }),
        outcome('C', { lane: 'beta' }),
        outcome('D', { lane: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    // Lane cells lead with 'lane=' but carry no ' model=' token — the
    // (lane, model) block's lines do, so the two prefixes stay distinct.
    const laneLines = lines.filter((l) => l.startsWith('lane=') && !l.includes(' model='));
    expect(laneLines).toEqual([
      'lane=alpha jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 ttm_s_mean=unknown empty=0.5 (2 known) mq_known=0',
      'lane=beta jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 ttm_s_mean=unknown empty=unknown mq_known=0',
    ]);
    // Lane lines precede the per-job outcome rows and follow the model
    // lines; the tier/repo/class and later blocks render between them
    // and the rows.
    const modelLines = lines.filter((l) => l.startsWith('lane=') && l.includes(' model='));
    expect(lines.indexOf(laneLines[0]!)).toBeGreaterThan(lines.indexOf(modelLines[modelLines.length - 1] ?? ''));
    expect(lines[lines.indexOf(laneLines[0]!) + 1]).toBe(laneLines[1]);
    const afterLanes = lines.slice(lines.indexOf(laneLines[1]!) + 1);
    expect(afterLanes.some((l) => l.includes('merged='))).toBe(true);
    // Lane summary lines are the only 'lane=' lines without a model token
    // (outcome rows lead with the job id and print lane= mid-line).
    expect(lines.filter((l) => l.startsWith('lane=') && !l.includes(' model='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded lane', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { lane: null }), outcome('B', { lane: null })],
    }), 100);
    expect(report.lanes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('lane=') && !l.includes(' model='))).toBe(false);
  });
});
