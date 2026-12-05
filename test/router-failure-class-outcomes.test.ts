import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  FAILURE_CLASS_OUTCOMES_MAX_CELLS,
  foldFailureClassOutcomes,
} from '../src/core/router/failure-class-outcomes.js';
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
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  };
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
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  };
}

describe('foldFailureClassOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded failure classification', () => {
    expect(foldFailureClassOutcomes([])).toEqual([]);
    expect(foldFailureClassOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per failure class', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'launch_timeout', merged: true, reverted: null }),
      outcome('B', { failure_class: 'launch_timeout', merged: true, reverted: true }),
      outcome('C', { failure_class: 'launch_timeout', merged: false, reverted: null }),
      outcome('D', { failure_class: 'launch_timeout', merged: null, reverted: null }),
      outcome('E', { failure_class: 'quota', merged: true, reverted: null }),
      outcome('F', { failure_class: 'quota', merged: null, reverted: null }),
    ]);
    expect(classes).toHaveLength(2);
    const launchTimeout = classes.find((c) => c.failure_class === 'launch_timeout')!;
    expect(launchTimeout).toMatchObject({
      failure_class: 'launch_timeout', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const quota = classes.find((c) => c.failure_class === 'quota')!;
    expect(quota).toMatchObject({ jobs: 2, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(classes[0]!.failure_class).toBe('launch_timeout');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'authentication', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { failure_class: 'authentication', merged: null }),
    ]);
    expect(classes).toHaveLength(1);
    expect(classes[0]).toMatchObject({
      failure_class: 'authentication',
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('blends every lane, model and tier recorded under one class into a single cell', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'provider_unavailable', lane: 'alpha', model: 'm1', tier: 'work' }),
      outcome('B', { failure_class: 'provider_unavailable', lane: 'beta', model: 'm9', tier: 'fast', arm: 'control' }),
      outcome('C', { failure_class: 'provider_unavailable', lane: 'alpha', model: 'm1', tier: 'frontier', sublane: 'fable' }),
      outcome('D', { failure_class: 'quota', lane: 'alpha', model: 'm1' }),
    ]);
    expect(classes).toHaveLength(2);
    const provider = classes.find((c) => c.failure_class === 'provider_unavailable')!;
    expect(provider).toMatchObject({ jobs: 3, resolved: 3, held: 3 });
    const quota = classes.find((c) => c.failure_class === 'quota')!;
    expect(quota).toMatchObject({ jobs: 1 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'failed_empty_unknown', empty: true, merged: false }),
      outcome('B', { failure_class: 'failed_empty_unknown', empty: true, merged: null }),
      outcome('C', { failure_class: 'failed_empty_unknown', empty: false, merged: true }),
      outcome('D', { failure_class: 'failed_empty_unknown', empty: null, merged: true }),
      outcome('E', { failure_class: 'quota', empty: false, merged: true }),
    ]);
    const empty = classes.find((c) => c.failure_class === 'failed_empty_unknown')!;
    expect(empty).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const quota = classes.find((c) => c.failure_class === 'quota')!;
    expect(quota).toMatchObject({ empty_known: 1, empty: 0, empty_rate: 0 });
  });

  it('counts a job that recorded the cause and still reached a held merge in the same cell', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'launch_interrupted', merged: true, reverted: null }),
      outcome('B', { failure_class: 'launch_interrupted', merged: false, reverted: null }),
    ]);
    expect(classes).toHaveLength(1);
    expect(classes[0]).toMatchObject({
      failure_class: 'launch_interrupted', jobs: 2, resolved: 2, held: 1, merge_rate: 0.5,
    });
  });

  it('orders cells by jobs then class deterministically', () => {
    const classes = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'quota' }),
      outcome('B', { failure_class: 'authentication' }),
      outcome('C', { failure_class: 'launch_timeout' }),
      outcome('D', { failure_class: 'launch_timeout' }),
      outcome('E', { failure_class: 'provider_unavailable' }),
    ]);
    expect(classes.map((c) => c.failure_class)).toEqual([
      'launch_timeout', 'authentication', 'provider_unavailable', 'quota',
    ]);
  });

  it('caps the cell list at FAILURE_CLASS_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: FAILURE_CLASS_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { failure_class: `fc-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { failure_class: 'fc-big' }));
    outcomes.push(outcome('JY', { failure_class: 'fc-big' }));
    const classes = foldFailureClassOutcomes(outcomes);
    expect(classes).toHaveLength(FAILURE_CLASS_OUTCOMES_MAX_CELLS);
    expect(classes[0]).toMatchObject({ failure_class: 'fc-big', jobs: 2 });
  });
});

describe('router outcomes failure_classes block', () => {
  it('reports failure classes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { failure_class: 'launch_timeout', merged: true }),
        outcome('B', { failure_class: 'quota', merged: false }),
        outcome('C', { failure_class: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.failure_classes).toHaveLength(2);
    const launchTimeout = report.failure_classes.find((c) => c.failure_class === 'launch_timeout')!;
    expect(launchTimeout).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const quota = report.failure_classes.find((c) => c.failure_class === 'quota')!;
    expect(quota).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per failure-class cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { failure_class: 'launch_timeout', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { failure_class: 'launch_timeout', merged: false, empty: true }),
        outcome('C', { failure_class: 'quota' }),
        outcome('D', { failure_class: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const classLines = lines.filter((l) => l.startsWith('failure_class='));
    expect(classLines).toEqual([
      'failure_class=launch_timeout jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 empty=0.5 (2 known)',
      'failure_class=quota jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Failure-class lines precede the per-job outcome rows and follow the launch-failure lines.
    const launchFailureLines = lines.filter((l) => l.startsWith('launch_fail_reason='));
    const lastLaunchFailureLine = launchFailureLines[launchFailureLines.length - 1] ?? '';
    expect(lines.indexOf(classLines[0]!)).toBeGreaterThan(lines.indexOf(lastLaunchFailureLine));
    expect(lines[lines.indexOf(classLines[0]!) + 1]).toBe(classLines[1]);
    expect(lines[lines.indexOf(classLines[1]!) + 1]).toContain('merged=');
    // Failure-class summary lines are the only lines starting with 'failure_class=' (outcome rows lead with the job id and print failure_class= mid-line).
    expect(lines.filter((l) => l.startsWith('failure_class='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded failure classification', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B')],
    }), 100);
    expect(report.failure_classes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('failure_class='))).toBe(false);
  });
});
