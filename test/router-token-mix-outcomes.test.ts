import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  TOKEN_MIX_OUTCOMES_MAX_CELLS,
  foldTokenMixOutcomes,
} from '../src/core/router/token-mix-outcomes.js';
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

/** A complete recorded breakdown: fresh input 400, cache read 400, cache write 100, output 100 → total 1000. */
function mix(over: {
  tin?: number | null; tout?: number | null; tcr?: number | null; tcw?: number | null; total?: number | null;
} = {}): Partial<RouterOutcome> {
  return {
    tokens_in: over.tin === undefined ? 900 : over.tin,
    tokens_out: over.tout === undefined ? 100 : over.tout,
    tokens_cache_read: over.tcr === undefined ? 400 : over.tcr,
    tokens_cache_write: over.tcw === undefined ? 100 : over.tcw,
    tokens_total: over.total === undefined ? 1000 : over.total,
  };
}

describe('foldTokenMixOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded lane', () => {
    expect(foldTokenMixOutcomes([])).toEqual([]);
    expect(foldTokenMixOutcomes([
      outcome('A', { lane: null, ...mix() }),
      outcome('B', { lane: null }),
    ])).toEqual([]);
  });

  it('tallies the outcome block per recorded lane', () => {
    const cells = foldTokenMixOutcomes([
      outcome('A', { lane: 'alpha', ...mix(), merged: true, ci_first_pass: true, cost_usd: 2, wall_s: 300, empty: false }),
      outcome('B', { lane: 'alpha', ...mix({ tin: 500, tout: 500, tcr: 0, tcw: 0, total: 1000 }), merged: true, reverted: true, ci_first_pass: false, wall_s: 900, empty: true }),
      outcome('C', { lane: 'beta', merged: false, ci_first_pass: null, wall_s: null, empty: null }),
      // tokens_total only, no breakdown — joins beta's jobs, never its mix.
      outcome('D', { lane: 'beta', tokens_total: 5000, merged: null, ci_first_pass: null, wall_s: null, empty: null }),
    ]);
    expect(cells.map((c) => c.lane)).toEqual(['alpha', 'beta']);
    const alpha = cells[0]!;
    expect(alpha).toMatchObject({
      jobs: 2, resolved: 2, held: 1, reverted: 1, merge_rate: 0.5,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 1.75,
      wall_known: 2, wall_s_mean: 600,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      tokens_total_known: 2, tokens_total_mean: 1000,
      mix_known: 2,
    });
    // A: fresh (900-400-100)/1000=0.4, read 0.4, write 0.1, out 0.1.
    // B: fresh (500-0-0)/1000=0.5, read 0, write 0, out 0.5.
    expect(alpha.fresh_input_share_mean).toBe(0.45);
    expect(alpha.cache_read_share_mean).toBe(0.2);
    expect(alpha.cache_write_share_mean).toBe(0.05);
    expect(alpha.output_share_mean).toBe(0.3);
    const beta = cells[1]!;
    expect(beta).toMatchObject({
      jobs: 2, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      tokens_total_known: 1, tokens_total_mean: 5000,
      mix_known: 0,
      fresh_input_share_mean: null, cache_read_share_mean: null,
      cache_write_share_mean: null, output_share_mean: null,
    });
  });

  it('excludes partial, non-positive and inconsistent breakdowns from mix_known', () => {
    const cells = foldTokenMixOutcomes([
      // Missing one component — no mix.
      outcome('A', { lane: 'alpha', tokens_in: 900, tokens_out: 100, tokens_cache_read: 400, tokens_total: 1000 }),
      // Zero total — shares undefined.
      outcome('B', { lane: 'alpha', ...mix({ total: 0 }) }),
      // Cache sums exceed input — producer inconsistency, excluded.
      outcome('C', { lane: 'alpha', ...mix({ tin: 100, tcr: 400, tcw: 100 }) }),
      // Complete and consistent — the one mix member.
      outcome('D', { lane: 'alpha', ...mix() }),
      // Negative component figures are not a recorded mix either.
      outcome('E', { lane: 'alpha', ...mix({ tin: -5 }) }),
      // A negative cache figure that still satisfies the sum check is excluded too.
      outcome('F', { lane: 'alpha', ...mix({ tcr: -50 }) }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 6, mix_known: 1,
      fresh_input_share_mean: 0.4, cache_read_share_mean: 0.4,
      cache_write_share_mean: 0.1, output_share_mean: 0.1,
    });
  });

  it('keeps null denominators null rather than zero-filling', () => {
    const cells = foldTokenMixOutcomes([
      outcome('A', { lane: 'alpha', merged: null, ci_first_pass: null, wall_s: null, empty: null }),
    ]);
    expect(cells[0]).toMatchObject({
      jobs: 1, resolved: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      tokens_total_known: 0, tokens_total_mean: null,
      mix_known: 0,
      fresh_input_share_mean: null, cache_read_share_mean: null,
      cache_write_share_mean: null, output_share_mean: null,
    });
  });

  it('sorts by jobs descending then lane and caps at TOKEN_MIX_OUTCOMES_MAX_CELLS', () => {
    const outcomes = [
      outcome('A', { lane: 'gamma' }),
      outcome('B', { lane: 'alpha' }),
      outcome('C', { lane: 'alpha' }),
      outcome('D', { lane: 'beta' }),
    ];
    expect(foldTokenMixOutcomes(outcomes).map((c) => c.lane)).toEqual(['alpha', 'beta', 'gamma']);
    const many = Array.from({ length: TOKEN_MIX_OUTCOMES_MAX_CELLS + 10 }, (_, i) =>
      outcome(`J${i}`, { lane: `lane-${String(i).padStart(3, '0')}` }));
    expect(foldTokenMixOutcomes(many)).toHaveLength(TOKEN_MIX_OUTCOMES_MAX_CELLS);
  });
});

describe('token_mix report block', () => {
  it('appears in the JSON report and text lines after the costs block', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', ...mix(), merged: true }),
        outcome('B', { lane: 'beta' }),
      ],
    }), 10);
    expect(report.token_mix.map((c) => c.lane)).toEqual(['alpha', 'beta']);
    const lines = routerOutcomeLines(report);
    const mixLines = lines.filter((l) => l.includes('mix_known='));
    expect(mixLines).toHaveLength(2);
    expect(mixLines[0]).toContain('mix_lane=alpha');
    expect(mixLines[0]).toContain('mix_known=1');
    expect(mixLines[0]).toContain('fresh_input_share=0.4');
    expect(mixLines[1]).toContain('mix_known=0');
    expect(mixLines[1]).toContain('fresh_input_share=unknown');
    // Block lines precede the per-job outcome rows.
    const firstOutcome = lines.findIndex((l) => l.startsWith('A '));
    expect(lines.indexOf(mixLines[0]!)).toBeLessThan(firstOutcome);
  });
});
