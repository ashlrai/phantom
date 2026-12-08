import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import { foldRouterOutcomes } from '../src/core/router/outcomes.js';
import {
  LAUNCH_FAILURE_OUTCOMES_MAX_CELLS,
  foldLaunchFailureOutcomes,
} from '../src/core/router/launch-failure-outcomes.js';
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

describe('foldRouterOutcomes launch_failed receipt join', () => {
  it('folds the receipt reason, class, action and attempt onto the job outcome', () => {
    const fold = foldRouterOutcomes([
      '{"job":"L1","event":"launch_failed","lane":"alpha","reason":"provider_unavailable","class":"retryable","attempt":1,"max_attempts":3,"action":"retry","retry_at":1767225600,"ts":"2026-11-01T10:00:00Z"}',
      '{"job":"L1","event":"launch","lane":"alpha","ts":"2026-11-01T10:05:00Z"}',
      '{"job":"L2","event":"launch_failed","reason":"authentication","class":"permanent","attempt":1,"action":"give_up","ts":"2026-11-01T09:00:00Z"}',
      '{"job":"L3","event":"launch_failed","reason":"launch_timeout","class":"retryable","attempt":2,"action":"retry","ts":"2026-11-01T08:00:00Z"}',
      '{"job":"L3","event":"launch_failed","reason":"launch_timeout","class":"retryable","attempt":3,"action":"give_up","ts":"2026-11-01T09:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    // A retried-then-relaunched job keeps its failure history — the churn is the evidence.
    expect(byId.get('L1')).toMatchObject({
      launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable',
      launch_fail_action: 'retry', launch_fail_attempt: 1, lane: 'alpha',
    });
    expect(byId.get('L2')).toMatchObject({
      launch_fail_reason: 'authentication', launch_fail_class: 'permanent',
      launch_fail_action: 'give_up', launch_fail_attempt: 1,
      // The give_up reason still feeds failure_class as before.
      failure_class: 'authentication',
    });
    // The newest recognized receipt replaces the quad wholesale.
    expect(byId.get('L3')).toMatchObject({
      launch_fail_reason: 'launch_timeout', launch_fail_class: 'retryable',
      launch_fail_action: 'give_up', launch_fail_attempt: 3,
      failure_class: 'launch_timeout',
    });
  });

  it('keeps the standing receipt when a newer launch_failed row lacks a bounded reason', () => {
    const fold = foldRouterOutcomes([
      '{"job":"L4","event":"launch_failed","reason":"resource_exhausted","class":"retryable","attempt":1,"action":"retry","ts":"2026-11-01T09:00:00Z"}',
      // No reason: not a recognized receipt — it neither joins nor erases.
      '{"job":"L4","event":"launch_failed","class":"permanent","attempt":2,"action":"give_up","ts":"2026-11-01T10:00:00Z"}',
      // A malformed reason skips the row the same way.
      '{"job":"L5","event":"launch_failed","reason":"NOT A LABEL!","class":"retryable","attempt":1,"action":"retry","ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('L4')).toMatchObject({
      launch_fail_reason: 'resource_exhausted', launch_fail_class: 'retryable',
      launch_fail_action: 'retry', launch_fail_attempt: 1,
    });
    expect(byId.get('L5')).toMatchObject({
      launch_fail_reason: null, launch_fail_class: null,
      launch_fail_action: null, launch_fail_attempt: null,
    });
  });

  it('drops malformed class/action/attempt to null without discarding the recorded reason', () => {
    const fold = foldRouterOutcomes([
      // The no-line give_up shape writes reason/action/attempt only — class stays null.
      '{"job":"L6","event":"launch_failed","reason":"launch_interrupted","action":"give_up","attempt":1,"ts":"2026-11-01T09:00:00Z"}',
      // Out-of-vocabulary class/action and a non-positive attempt each drop independently.
      '{"job":"L7","event":"launch_failed","reason":"launch_script_error","class":"sometimes","action":"maybe","attempt":0,"ts":"2026-11-01T09:00:00Z"}',
      '{"job":"L8","event":"launch_failed","reason":"provider_unavailable","class":"retryable","action":"retry","attempt":2.5,"ts":"2026-11-01T09:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('L6')).toMatchObject({
      launch_fail_reason: 'launch_interrupted', launch_fail_class: null,
      launch_fail_action: 'give_up', launch_fail_attempt: 1,
    });
    expect(byId.get('L7')).toMatchObject({
      launch_fail_reason: 'launch_script_error', launch_fail_class: null,
      launch_fail_action: null, launch_fail_attempt: null,
    });
    expect(byId.get('L8')).toMatchObject({
      launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable',
      launch_fail_action: 'retry', launch_fail_attempt: null,
    });
  });

  it('never joins non-launch_failed rows or other events carrying the same fields', () => {
    const fold = foldRouterOutcomes([
      // A finish row carrying receipt-shaped fields is not launch evidence.
      '{"job":"L9","event":"finish","reason":"provider_unavailable","class":"retryable","action":"retry","attempt":1,"ts":"2026-11-01T10:00:00Z"}',
      // launch_terminal is a different receipt and never joins.
      '{"job":"L10","event":"launch_terminal","reason":"launcher-exited","ts":"2026-11-01T10:00:00Z"}',
      // The type/kind alias dialect joins like the sibling verdict folds.
      '{"job":"L11","type":"LAUNCH_FAILED","reason":"resource_exhausted","class":"retryable","attempt":1,"action":"retry","ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('L9')).toMatchObject({
      launch_fail_reason: null, launch_fail_class: null,
      launch_fail_action: null, launch_fail_attempt: null,
    });
    expect(byId.get('L10')).toMatchObject({
      launch_fail_reason: null, launch_fail_class: null,
      launch_fail_action: null, launch_fail_attempt: null,
    });
    expect(byId.get('L11')).toMatchObject({
      launch_fail_reason: 'resource_exhausted', launch_fail_class: 'retryable',
      launch_fail_action: 'retry', launch_fail_attempt: 1,
    });
  });
});

describe('foldLaunchFailureOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded launch failure', () => {
    expect(foldLaunchFailureOutcomes([])).toEqual([]);
    expect(foldLaunchFailureOutcomes([
      outcome('A', { launch_fail_reason: null }),
      outcome('B', { launch_fail_reason: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, action, class, attempt depth and the outcome block per reason', () => {
    const cells = foldLaunchFailureOutcomes([
      outcome('A', { launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable', launch_fail_action: 'retry', launch_fail_attempt: 1 }),
      outcome('B', { launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable', launch_fail_action: 'give_up', launch_fail_attempt: 3, merged: false }),
      outcome('C', { launch_fail_reason: 'provider_unavailable', launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null, merged: true, reverted: true }),
      outcome('D', { launch_fail_reason: 'authentication', launch_fail_class: 'permanent', launch_fail_action: 'give_up', launch_fail_attempt: 1, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { launch_fail_reason: 'authentication', launch_fail_class: 'permanent', launch_fail_action: 'give_up', launch_fail_attempt: 1 }),
    ]);
    expect(cells).toHaveLength(2);
    const provider = cells.find((c) => c.reason === 'provider_unavailable')!;
    expect(provider).toMatchObject({
      reason: 'provider_unavailable', jobs: 3,
      gave_up: 1, retried: 1, permanent: 0, retryable: 2,
      attempt_known: 2, attempt_mean: 2,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 1,
      cost_known: 3, cost_usd_mean: 1.5, wall_known: 3, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const auth = cells.find((c) => c.reason === 'authentication')!;
    expect(auth).toMatchObject({
      reason: 'authentication', jobs: 2,
      gave_up: 2, retried: 0, permanent: 2, retryable: 0,
      attempt_known: 2, attempt_mean: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('provider_unavailable');
  });

  it('keeps merge_rate, attempt_mean and empty_rate null when nothing recorded them', () => {
    const cells = foldLaunchFailureOutcomes([
      outcome('A', { launch_fail_reason: 'launch_script_error', launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { launch_fail_reason: 'launch_script_error', launch_fail_class: 'retryable', launch_fail_action: 'retry', launch_fail_attempt: 1 }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, gave_up: 0, retried: 1, permanent: 0, retryable: 1,
      attempt_known: 1, attempt_mean: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldLaunchFailureOutcomes([
      outcome('A', { launch_fail_reason: 'launch_timeout' }),
      outcome('B', { launch_fail_reason: 'provider_unavailable' }),
      outcome('C', { launch_fail_reason: 'authentication' }),
      outcome('D', { launch_fail_reason: 'provider_unavailable' }),
      outcome('E', { launch_fail_reason: 'launch_interrupted' }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual([
      'provider_unavailable', 'authentication', 'launch_interrupted', 'launch_timeout',
    ]);
  });

  it('caps the cell list at LAUNCH_FAILURE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: LAUNCH_FAILURE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { launch_fail_reason: `r-${i}` }));
    outcomes.push(outcome('JX', { launch_fail_reason: 'r-big' }));
    outcomes.push(outcome('JY', { launch_fail_reason: 'r-big' }));
    const cells = foldLaunchFailureOutcomes(outcomes);
    expect(cells).toHaveLength(LAUNCH_FAILURE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'r-big', jobs: 2 });
  });
});

describe('router outcomes launch_failures block', () => {
  it('reports launch-failure reasons folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable', launch_fail_action: 'retry', launch_fail_attempt: 1, merged: true }),
        outcome('B', { launch_fail_reason: 'authentication', launch_fail_class: 'permanent', launch_fail_action: 'give_up', launch_fail_attempt: 1, merged: false }),
        outcome('C', { launch_fail_reason: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.launch_failures).toHaveLength(2);
    const provider = report.launch_failures.find((c) => c.reason === 'provider_unavailable')!;
    expect(provider).toMatchObject({ jobs: 1, gave_up: 0, retried: 1, merge_rate: 1 });
    const auth = report.launch_failures.find((c) => c.reason === 'authentication')!;
    expect(auth).toMatchObject({ jobs: 1, gave_up: 1, retried: 0, merge_rate: 0 });
  });

  it('renders one text line per launch-failure reason before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { launch_fail_reason: 'provider_unavailable', launch_fail_class: 'retryable', launch_fail_action: 'retry', launch_fail_attempt: 2, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { launch_fail_reason: 'authentication', launch_fail_class: 'permanent', launch_fail_action: 'give_up', launch_fail_attempt: 1, merged: null, empty: null }),
        outcome('C', { launch_fail_reason: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const failureLines = lines.filter((l) => l.startsWith('reason='));
    expect(failureLines).toEqual([
      'reason=authentication jobs=1 gave_up=1 retried=0 permanent=1 retryable=0 attempt_mean=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'reason=provider_unavailable jobs=1 gave_up=0 retried=1 permanent=0 retryable=1 attempt_mean=2 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Failure lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterFailures = lines.slice(lines.indexOf(failureLines[1]!) + 1);
    expect(afterFailures.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded receipt labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('launch_fail_reason=provider_unavailable launch_fail_class=retryable launch_fail_action=retry launch_fail_attempt=2');
    expect(lines.find((l) => l.startsWith('B '))).toContain('launch_fail_reason=authentication launch_fail_class=permanent launch_fail_action=give_up launch_fail_attempt=1');
    expect(lines.find((l) => l.startsWith('C '))).toContain('launch_fail_reason=unknown launch_fail_class=unknown launch_fail_action=unknown launch_fail_attempt=unknown');
  });

  it('stays empty when no retained outcome carried a recorded launch failure', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { launch_fail_reason: null }), outcome('B', { launch_fail_reason: null })],
    }), 100);
    expect(report.launch_failures).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('reason='))).toBe(false);
  });
});
