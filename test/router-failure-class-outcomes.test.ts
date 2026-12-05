import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import { foldRouterOutcomes } from '../src/core/router/outcomes.js';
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
  it('returns no cells for an empty set or outcomes without a recorded failure class', () => {
    expect(foldFailureClassOutcomes([])).toEqual([]);
    expect(foldFailureClassOutcomes([
      outcome('A', { failure_class: null }),
      outcome('B', { failure_class: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per class', () => {
    const cells = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'rate_limit', merged: true, reverted: null }),
      outcome('B', { failure_class: 'rate_limit', merged: true, reverted: true }),
      outcome('C', { failure_class: 'rate_limit', merged: false, reverted: null }),
      outcome('D', { failure_class: 'rate_limit', merged: null, reverted: null }),
      outcome('E', { failure_class: 'agent_exit_nonzero', merged: false, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const rate = cells.find((c) => c.failure_class === 'rate_limit')!;
    expect(rate).toMatchObject({
      failure_class: 'rate_limit', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const exit = cells.find((c) => c.failure_class === 'agent_exit_nonzero')!;
    expect(exit).toMatchObject({ jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0 });
    // Largest cell first.
    expect(cells[0]!.failure_class).toBe('rate_limit');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'launch_timeout', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { failure_class: 'launch_timeout', merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('carries the standing empty verdict beside the merge figures — a classified job that recovered still tallies', () => {
    const cells = foldFailureClassOutcomes([
      // Classified provider_unavailable on a failed attempt; the standing
      // finish now records a diff and the job merged — the episode is
      // evidence, the standing verdicts are what they are.
      outcome('A', { failure_class: 'provider_unavailable', merged: true, empty: false }),
      outcome('B', { failure_class: 'provider_unavailable', merged: null, empty: true }),
      outcome('C', { failure_class: 'provider_unavailable', merged: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 1, held: 1, merge_rate: 1,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
  });

  it('orders cells by jobs then class deterministically', () => {
    const cells = foldFailureClassOutcomes([
      outcome('A', { failure_class: 'exit_status_missing' }),
      outcome('B', { failure_class: 'agent_exit_nonzero' }),
      outcome('C', { failure_class: 'authentication' }),
      outcome('D', { failure_class: 'agent_exit_nonzero' }),
      outcome('E', { failure_class: 'rate_limit' }),
    ]);
    expect(cells.map((c) => c.failure_class)).toEqual([
      'agent_exit_nonzero', 'authentication', 'exit_status_missing', 'rate_limit',
    ]);
  });

  it('caps the cell list at FAILURE_CLASS_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: FAILURE_CLASS_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { failure_class: `c-${i}` }));
    outcomes.push(outcome('JX', { failure_class: 'c-big' }));
    outcomes.push(outcome('JY', { failure_class: 'c-big' }));
    const cells = foldFailureClassOutcomes(outcomes);
    expect(cells).toHaveLength(FAILURE_CLASS_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ failure_class: 'c-big', jobs: 2 });
  });
});

describe('foldRouterOutcomes failure_class join feeds the tally', () => {
  it('folds finish-row classifications and give_up launch reasons onto outcomes the tally consumes', () => {
    const fold = foldRouterOutcomes([
      '{"job":"F1","event":"finish","lane":"alpha","failure_class":"rate_limit","empty":false,"exit_code":1,"ts":"2026-11-01T10:00:00Z"}',
      '{"job":"F1","event":"outcome","phase":"MERGED","ts":"2026-11-01T11:00:00Z"}',
      '{"job":"F2","event":"finish","lane":"alpha","pool_error":"agent_exit_nonzero","empty":true,"exit_code":1,"ts":"2026-11-01T10:00:00Z"}',
      '{"job":"F2","event":"outcome","phase":"CLOSED","ts":"2026-11-01T11:00:00Z"}',
      '{"job":"F3","event":"launch_failed","lane":"alpha","reason":"launch_timeout","class":"retryable","attempt":3,"action":"give_up","ts":"2026-11-01T10:00:00Z"}',
      '{"job":"F4","event":"finish","lane":"alpha","empty":false,"exit_code":0,"ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('F1')!.failure_class).toBe('rate_limit');
    expect(byId.get('F2')!.failure_class).toBe('agent_exit_nonzero');
    expect(byId.get('F3')!.failure_class).toBe('launch_timeout');
    expect(byId.get('F4')!.failure_class).toBeNull();
    const cells = foldFailureClassOutcomes(fold.outcomes);
    const rate = cells.find((c) => c.failure_class === 'rate_limit')!;
    expect(rate).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const timeout = cells.find((c) => c.failure_class === 'launch_timeout')!;
    expect(timeout).toMatchObject({ jobs: 1, resolved: 0, merge_rate: null });
  });
});

describe('router outcomes failure_classes block', () => {
  it('reports failure classes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { failure_class: 'rate_limit', merged: true }),
        outcome('B', { failure_class: 'agent_exit_nonzero', merged: false }),
        outcome('C', { failure_class: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.failure_classes).toHaveLength(2);
    const rate = report.failure_classes.find((c) => c.failure_class === 'rate_limit')!;
    expect(rate).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const exit = report.failure_classes.find((c) => c.failure_class === 'agent_exit_nonzero')!;
    expect(exit).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per class before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { failure_class: 'rate_limit', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { failure_class: 'launch_timeout', merged: null, empty: true }),
        outcome('C', { failure_class: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const classLines = lines.filter((l) => l.startsWith('failure_class='));
    expect(classLines).toEqual([
      'failure_class=launch_timeout jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
      'failure_class=rate_limit jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Class lines precede the per-job outcome rows.
    expect(lines[lines.indexOf(classLines[1]!) + 1]).toContain('merged=');
    // The per-job line carries the folded class label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('failure_class=rate_limit');
    expect(lines.find((l) => l.startsWith('B '))).toContain('failure_class=launch_timeout');
    expect(lines.find((l) => l.startsWith('C '))).toContain('failure_class=unknown');
  });

  it('stays empty when no retained outcome carried a recorded failure class', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { failure_class: null }), outcome('B', { failure_class: null })],
    }), 100);
    expect(report.failure_classes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('failure_class='))).toBe(false);
  });
});
