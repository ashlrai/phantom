import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MARKET_REASON_OUTCOMES_MAX_CELLS,
  foldMarketReasonOutcomes,
} from '../src/core/router/market-reason-outcomes.js';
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

describe('foldMarketReasonOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded market decision', () => {
    expect(foldMarketReasonOutcomes([])).toEqual([]);
    expect(foldMarketReasonOutcomes([
      outcome('A', { market_reasons: null }),
      outcome('B', { market_reasons: [] }),
      outcome('C', { market_reasons: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('joins each outcome once per distinct recorded code', () => {
    const cells = foldMarketReasonOutcomes([
      // A routed decision records the chosen-lane code plus an override code.
      outcome('A', { market_reasons: ['healthy_capacity', 'resource_fit'] }),
      outcome('B', { market_reasons: ['healthy_capacity', 'resource_fit'] }),
      outcome('C', { market_reasons: ['healthy_capacity'] }),
      // A duplicated code inside one list still counts the job once.
      outcome('D', { market_reasons: ['healthy_capacity', 'healthy_capacity'] }),
    ]);
    expect(cells).toHaveLength(2);
    const healthy = cells.find((c) => c.reason === 'healthy_capacity')!;
    expect(healthy.jobs).toBe(4);
    const fit = cells.find((c) => c.reason === 'resource_fit')!;
    expect(fit.jobs).toBe(2);
  });

  it('tallies resolved, held, reverted, CI, cost, wall and empty per code', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['preferred_lane_fallback'], merged: true, ci_first_pass: true, cost_usd: 2, wall_s: 300, empty: false }),
      outcome('B', { market_reasons: ['preferred_lane_fallback'], merged: false, ci_first_pass: false, cost_usd: 1, wall_s: 900, empty: true }),
      outcome('C', { market_reasons: ['preferred_lane_fallback'], merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { market_reasons: ['no_runnable_lane'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { market_reasons: ['no_runnable_lane'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null }),
    ]);
    expect(cells).toHaveLength(2);
    const fallback = cells.find((c) => c.reason === 'preferred_lane_fallback')!;
    expect(fallback).toMatchObject({
      reason: 'preferred_lane_fallback', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 1.5,
      wall_known: 2, wall_s_mean: 600,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const unrouted = cells.find((c) => c.reason === 'no_runnable_lane')!;
    expect(unrouted).toMatchObject({
      reason: 'no_runnable_lane', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    // Largest cell first; the two-job no_runnable_lane cell trails.
    expect(cells.map((c) => c.reason)).toEqual(['preferred_lane_fallback', 'no_runnable_lane']);
  });

  it('keeps every rate and mean null when its denominator recorded nothing', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['global_admission'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { market_reasons: ['global_admission'], merged: null, ci_first_pass: null, wall_s: null, cost_usd: 4 }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      reason: 'global_admission', jobs: 2, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 1, cost_usd_mean: 4, wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['hysteresis_move_cap'] }),
      outcome('B', { market_reasons: ['healthy_capacity'] }),
      outcome('C', { market_reasons: ['resource_fit'] }),
      outcome('D', { market_reasons: ['healthy_capacity'] }),
      outcome('E', { market_reasons: ['preferred_lane'] }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual([
      'healthy_capacity', 'hysteresis_move_cap', 'preferred_lane', 'resource_fit',
    ]);
  });

  it('caps the cell list at MARKET_REASON_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: MARKET_REASON_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { market_reasons: [`r-${i}`] }));
    outcomes.push(outcome('JX', { market_reasons: ['r-big'] }));
    outcomes.push(outcome('JY', { market_reasons: ['r-big'] }));
    const cells = foldMarketReasonOutcomes(outcomes);
    expect(cells).toHaveLength(MARKET_REASON_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'r-big', jobs: 2 });
  });
});

describe('router outcomes market_reasons block', () => {
  it('reports reason codes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { market_reasons: ['healthy_capacity', 'resource_fit'], merged: true }),
        outcome('B', { market_reasons: ['no_runnable_lane'], merged: null }),
        outcome('C', { market_reasons: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.market_reasons).toHaveLength(3);
    const healthy = report.market_reasons.find((c) => c.reason === 'healthy_capacity')!;
    expect(healthy).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const unrouted = report.market_reasons.find((c) => c.reason === 'no_runnable_lane')!;
    expect(unrouted).toMatchObject({ jobs: 1, resolved: 0, merge_rate: null });
  });

  it('renders one text line per reason code before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { market_reasons: ['healthy_capacity', 'resource_fit'], merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { market_reasons: ['no_runnable_lane'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C', { market_reasons: [] }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const reasonLines = lines.filter((l) => l.startsWith('reason='));
    expect(reasonLines).toEqual([
      'reason=healthy_capacity jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'reason=no_runnable_lane jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
      'reason=resource_fit jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Reason lines render after the other tally blocks and before the outcome rows.
    expect(lines[lines.indexOf(reasonLines[2]!) + 1]).toContain('merged=');
    // The per-job line already carries the recorded rationale list.
    expect(lines.find((l) => l.startsWith('A '))).toContain('market_reasons=[healthy_capacity,resource_fit]');
  });

  it('stays empty when no retained outcome carried a recorded market reason', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { market_reasons: null }), outcome('B', { market_reasons: [] })],
    }), 100);
    expect(report.market_reasons).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('reason='))).toBe(false);
  });
});
