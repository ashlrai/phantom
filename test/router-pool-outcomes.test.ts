import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  POOL_OUTCOMES_MAX_CELLS,
  foldPoolOutcomes,
} from '../src/core/router/pool-outcomes.js';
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

describe('foldPoolOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded throttle detection', () => {
    expect(foldPoolOutcomes([])).toEqual([]);
    expect(foldPoolOutcomes([
      outcome('A', { pool_kind: null }),
      outcome('B', { pool_kind: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded kind, with detection-time host means', () => {
    const cells = foldPoolOutcomes([
      outcome('A', { pool_kind: 'usage_limit', pool_mem_free_pct: 40, pool_swap_gb: 2 }),
      outcome('B', { pool_kind: 'usage_limit', pool_mem_free_pct: 20, pool_swap_gb: 4, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { pool_kind: 'usage_limit', pool_mem_free_pct: null, pool_swap_gb: null, merged: true, reverted: true }),
      outcome('D', { pool_kind: 'credits_exhausted', pool_mem_free_pct: 10, pool_swap_gb: 8, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { pool_kind: 'credits_exhausted', pool_mem_free_pct: 30, pool_swap_gb: 4 }),
      // No recorded detection joins no cell.
      outcome('F', { pool_kind: null }),
    ]);
    expect(cells).toHaveLength(2);
    const usage = cells.find((c) => c.kind === 'usage_limit')!;
    expect(usage).toMatchObject({
      kind: 'usage_limit', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
      mem_free_pct_known: 2, mem_free_pct_mean: 30,
      swap_gb_known: 2, swap_gb_mean: 3,
    });
    const credits = cells.find((c) => c.kind === 'credits_exhausted')!;
    expect(credits).toMatchObject({
      kind: 'credits_exhausted', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 2, mem_free_pct_mean: 20,
      swap_gb_known: 2, swap_gb_mean: 6,
    });
    // Largest cell first.
    expect(cells[0]!.kind).toBe('usage_limit');
  });

  it('keeps merge_rate, empty_rate and the host means null when nothing recorded them', () => {
    const cells = foldPoolOutcomes([
      outcome('A', { pool_kind: 'rate_limit', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, pool_mem_free_pct: null, pool_swap_gb: null }),
      outcome('B', { pool_kind: 'rate_limit', pool_mem_free_pct: 55 }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'rate_limit', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 1, mem_free_pct_mean: 55,
      swap_gb_known: 0, swap_gb_mean: null,
    });
  });

  it('keeps every rate and mean null when the whole cell recorded nothing measurable', () => {
    const cells = foldPoolOutcomes([
      outcome('A', { pool_kind: 'model_capacity', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, pool_mem_free_pct: null, pool_swap_gb: null }),
      outcome('B', { pool_kind: 'model_capacity', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, pool_mem_free_pct: null, pool_swap_gb: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 0, mem_free_pct_mean: null,
      swap_gb_known: 0, swap_gb_mean: null,
    });
  });

  it('orders cells by jobs then kind deterministically', () => {
    const cells = foldPoolOutcomes([
      outcome('A', { pool_kind: 'rate_limit' }),
      outcome('B', { pool_kind: 'usage_limit' }),
      outcome('C', { pool_kind: 'credits_exhausted' }),
      outcome('D', { pool_kind: 'usage_limit' }),
      outcome('E', { pool_kind: 'model_capacity' }),
    ]);
    expect(cells.map((c) => c.kind)).toEqual([
      'usage_limit', 'credits_exhausted', 'model_capacity', 'rate_limit',
    ]);
  });

  it('caps the cell list at POOL_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: POOL_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { pool_kind: `k-${i}` }));
    outcomes.push(outcome('JX', { pool_kind: 'k-big' }));
    outcomes.push(outcome('JY', { pool_kind: 'k-big' }));
    const cells = foldPoolOutcomes(outcomes);
    expect(cells).toHaveLength(POOL_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ kind: 'k-big', jobs: 2 });
  });
});

describe('router outcomes pool_kinds block', () => {
  it('reports pool kinds folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { pool_kind: 'usage_limit', pool_mem_free_pct: 30, pool_swap_gb: 1, merged: true }),
        outcome('B', { pool_kind: 'credits_exhausted', merged: false }),
        outcome('C', { pool_kind: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.pool_kinds).toHaveLength(2);
    const usage = report.pool_kinds.find((c) => c.kind === 'usage_limit')!;
    expect(usage).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, mem_free_pct_mean: 30, swap_gb_mean: 1 });
    const credits = report.pool_kinds.find((c) => c.kind === 'credits_exhausted')!;
    expect(credits).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, mem_free_pct_mean: null, swap_gb_mean: null });
  });

  it('renders one text line per pool kind before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { pool_kind: 'usage_limit', pool_mem_free_pct: 42.5, pool_swap_gb: 3.25, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { pool_kind: 'credits_exhausted', merged: null, empty: null }),
        outcome('C', { pool_kind: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const poolLines = lines.filter((l) => l.startsWith('pool_kind='));
    expect(poolLines).toEqual([
      'pool_kind=credits_exhausted jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown mem_free_pct_mean=unknown swap_gb_mean=unknown',
      'pool_kind=usage_limit jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) mem_free_pct_mean=42.5 swap_gb_mean=3.25',
    ]);
    // Pool lines precede the per-job outcome rows.
    expect(lines[lines.indexOf(poolLines[1]!) + 1]).toContain('merged=');
    // The per-job line carries the folded pool labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('pool_kind=usage_limit pool_mem_free_pct=42.5 pool_swap_gb=3.25');
    expect(lines.find((l) => l.startsWith('C '))).toContain('pool_kind=unknown pool_mem_free_pct=unknown pool_swap_gb=unknown');
  });

  it('stays empty when no retained outcome carried a recorded throttle detection', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { pool_kind: null }), outcome('B', { pool_kind: null })],
    }), 100);
    expect(report.pool_kinds).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('pool_kind='))).toBe(false);
  });
});
