import { describe, expect, it } from 'vitest';

import {
  MARKET_VIEW_CALIBRATION_MAX_LANES,
  foldMarketViewCalibration,
} from '../src/core/router/market-view-calibration.js';
import type {
  MarketViewEvidence,
  RouterOutcome,
} from '../src/core/router/outcomes.js';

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
    market_rejected: null, market_view: null,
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

/** A recorded market view of the lane that ran the job — every signal null unless overridden. */
const view = (lane: string, over: Partial<MarketViewEvidence> = {}): MarketViewEvidence => ({
  lane,
  empty_rate: null, yield_rate: null, latency_s: null,
  cost_class: null, posture: null, utilization: null,
  advisory_utilization: null, deadline_lead_s: null,
  spend_down_projected_unused_pct: null,
  ...over,
});

describe('foldMarketViewCalibration', () => {
  it('returns no rows for an empty set or outcomes whose market_view stayed unrecorded', () => {
    expect(foldMarketViewCalibration([])).toEqual([]);
    expect(foldMarketViewCalibration([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
  });

  it('keeps a lane row for a recorded view but leaves every signal null when none was recorded', () => {
    const rows = foldMarketViewCalibration([
      outcome('A', { market_view: view('alpha'), merged: true }),
      outcome('B', { market_view: view('alpha'), lane: 'alpha', merged: false, reverted: null }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lane: 'alpha', jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      yield_known: 0, yield_mean: null, yield_scored: 0, yield_held: 0,
      yield_brier: null, yield_gap: null,
      empty_known: 0, empty_mean: null, empty_scored: 0, empty_realized: 0,
      empty_brier: null, empty_gap: null,
    });
  });

  it('scores yield_rate against the held-merge verdict with its own denominators', () => {
    const rows = foldMarketViewCalibration([
      // yield 0.9, held merge -> brier (0.9-1)^2 = 0.01
      outcome('A', { market_view: view('alpha', { yield_rate: 0.9 }), merged: true, reverted: null }),
      // yield 0.9, closed unmerged -> brier 0.81
      outcome('B', { market_view: view('alpha', { yield_rate: 0.9 }), merged: false, reverted: null }),
      // yield 0.9, merged then reverted -> held verdict 0, brier 0.81, resolved+reverted
      outcome('C', { market_view: view('alpha', { yield_rate: 0.9 }), merged: true, reverted: true }),
      // yield 0.9, merge verdict unrecorded -> known but never scored
      outcome('D', { market_view: view('alpha', { yield_rate: 0.9 }), merged: null, reverted: null }),
      // no yield recorded, resolved merge -> resolved/held tallies only
      outcome('E', { market_view: view('alpha', {}), merged: true, reverted: null }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lane: 'alpha', jobs: 5, resolved: 4, held: 2, reverted: 1, merge_rate: 0.5,
      yield_known: 4, yield_mean: 0.9,
      yield_scored: 3, yield_held: 1,
      // (0.01 + 0.81 + 0.81) / 3 = 0.543333; gap = 0.9 - 1/3 = 0.566667
      yield_brier: 0.543333, yield_gap: 0.566667,
    });
  });

  it('scores empty_rate against the recorded empty-diff verdict only where both are known', () => {
    const rows = foldMarketViewCalibration([
      // empty_rate 0.8, empty true -> brier 0.04
      outcome('A', { market_view: view('alpha', { empty_rate: 0.8 }), empty: true }),
      // empty_rate 0.8, empty false -> brier 0.64
      outcome('B', { market_view: view('alpha', { empty_rate: 0.8 }), empty: false }),
      // empty_rate 0.8, empty verdict unrecorded -> known, never scored
      outcome('C', { market_view: view('alpha', { empty_rate: 0.8 }), empty: null }),
      // no empty_rate, empty true -> joins nothing for the signal
      outcome('D', { market_view: view('alpha', {}), empty: true }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lane: 'alpha', jobs: 4,
      empty_known: 3, empty_mean: 0.8,
      empty_scored: 2, empty_realized: 1,
      // (0.04 + 0.64) / 2 = 0.34; gap = 0.8 - 1/2 = 0.3
      empty_brier: 0.34, empty_gap: 0.3,
      yield_known: 0, yield_scored: 0, yield_brier: null, yield_gap: null,
    });
  });

  it('groups by the recorded market_view lane and sorts alphabetically', () => {
    const rows = foldMarketViewCalibration([
      outcome('A', { market_view: view('zeta', { yield_rate: 0.5 }), merged: true }),
      outcome('B', { market_view: view('alpha', { yield_rate: 0.5 }), merged: true }),
      outcome('C', { market_view: view('mid', { yield_rate: 0.5 }), merged: false, reverted: null }),
    ]);
    expect(rows.map((r) => r.lane)).toEqual(['alpha', 'mid', 'zeta']);
    expect(rows.map((r) => r.jobs)).toEqual([1, 1, 1]);
  });

  it('caps the result at MARKET_VIEW_CALIBRATION_MAX_LANES', () => {
    const outcomes = Array.from({ length: MARKET_VIEW_CALIBRATION_MAX_LANES + 5 }, (_, i) =>
      outcome(`j${i}`, {
        market_view: view(`lane-${String(i).padStart(3, '0')}`, { yield_rate: 0.5 }),
        merged: i % 2 === 0,
        reverted: null,
      }));
    const rows = foldMarketViewCalibration(outcomes);
    expect(rows).toHaveLength(MARKET_VIEW_CALIBRATION_MAX_LANES);
    // Alphabetical order keeps the first lanes of the sorted vocabulary.
    expect(rows[0]!.lane).toBe('lane-000');
    expect(rows.at(-1)!.lane).toBe(`lane-${String(MARKET_VIEW_CALIBRATION_MAX_LANES - 1).padStart(3, '0')}`);
  });

  it('keeps gap and brier null at zero scored coverage even when estimates were recorded', () => {
    const rows = foldMarketViewCalibration([
      // yield recorded but every merge verdict unrecorded: known, never scored.
      outcome('A', { market_view: view('alpha', { yield_rate: 0.9 }), merged: null, reverted: null }),
      outcome('B', { market_view: view('alpha', { yield_rate: 0.9 }), merged: null, reverted: null }),
    ]);
    expect(rows[0]).toMatchObject({
      lane: 'alpha', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      yield_known: 2, yield_mean: 0.9, yield_scored: 0, yield_held: 0,
      yield_brier: null, yield_gap: null,
    });
  });
});
