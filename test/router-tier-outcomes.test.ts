import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  TIER_OUTCOMES_MAX_CELLS,
  foldTierOutcomes,
} from '../src/core/router/tier-outcomes.js';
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

describe('foldTierOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded tier', () => {
    expect(foldTierOutcomes([])).toEqual([]);
    expect(foldTierOutcomes([
      outcome('A', { tier: null }),
      outcome('B', { tier: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per tier', () => {
    const tiers = foldTierOutcomes([
      outcome('A', { tier: 'work', merged: true, reverted: null }),
      outcome('B', { tier: 'work', merged: true, reverted: true }),
      outcome('C', { tier: 'work', merged: false, reverted: null }),
      outcome('D', { tier: 'work', merged: null, reverted: null }),
      outcome('E', { tier: 'fast', merged: true, reverted: null }),
    ]);
    expect(tiers).toHaveLength(2);
    const work = tiers.find((t) => t.tier === 'work')!;
    expect(work).toMatchObject({
      tier: 'work', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const fast = tiers.find((t) => t.tier === 'fast')!;
    expect(fast).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(tiers[0]!.tier).toBe('work');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const tiers = foldTierOutcomes([
      outcome('A', { tier: 'mid', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { tier: 'mid', merged: null }),
    ]);
    expect(tiers).toHaveLength(1);
    expect(tiers[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('blends every lane, model and experiment label recorded under one tier into a single cell', () => {
    const tiers = foldTierOutcomes([
      outcome('A', { tier: 'frontier', lane: 'alpha', model: 'm1' }),
      outcome('B', { tier: 'frontier', lane: 'beta', model: 'm9', ab: 'EXP-1', arm: 'control' }),
      outcome('C', { tier: 'frontier', lane: 'alpha', model: 'm1', sublane: 'fable' }),
      outcome('D', { tier: 'work', lane: 'alpha', model: 'm1' }),
    ]);
    expect(tiers).toHaveLength(2);
    const frontier = tiers.find((t) => t.tier === 'frontier')!;
    expect(frontier).toMatchObject({ jobs: 3, resolved: 3, held: 3 });
    const work = tiers.find((t) => t.tier === 'work')!;
    expect(work).toMatchObject({ jobs: 1 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const tiers = foldTierOutcomes([
      outcome('A', { tier: 'fast', empty: true, merged: false }),
      outcome('B', { tier: 'fast', empty: true, merged: null }),
      outcome('C', { tier: 'fast', empty: false, merged: true }),
      outcome('D', { tier: 'fast', empty: null, merged: true }),
      outcome('E', { tier: 'work', empty: false, merged: true }),
    ]);
    const fast = tiers.find((t) => t.tier === 'fast')!;
    expect(fast).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const work = tiers.find((t) => t.tier === 'work')!;
    expect(work).toMatchObject({ empty_known: 1, empty: 0, empty_rate: 0 });
  });

  it('orders cells by jobs then tier deterministically', () => {
    const tiers = foldTierOutcomes([
      outcome('A', { tier: 'mid' }),
      outcome('B', { tier: 'fast' }),
      outcome('C', { tier: 'work' }),
      outcome('D', { tier: 'work' }),
      outcome('E', { tier: 'frontier' }),
    ]);
    expect(tiers.map((t) => t.tier)).toEqual(['work', 'fast', 'frontier', 'mid']);
  });

  it('caps the cell list at TIER_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: TIER_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { tier: `t-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { tier: 't-big' }));
    outcomes.push(outcome('JY', { tier: 't-big' }));
    const tiers = foldTierOutcomes(outcomes);
    expect(tiers).toHaveLength(TIER_OUTCOMES_MAX_CELLS);
    expect(tiers[0]).toMatchObject({ tier: 't-big', jobs: 2 });
  });
});

describe('router outcomes tiers block', () => {
  it('reports tiers folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { tier: 'work', merged: true }),
        outcome('B', { tier: 'fast', merged: false }),
        outcome('C', { tier: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.tiers).toHaveLength(2);
    const work = report.tiers.find((t) => t.tier === 'work')!;
    expect(work).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const fast = report.tiers.find((t) => t.tier === 'fast')!;
    expect(fast).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per tier cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { tier: 'work', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { tier: 'work', merged: false, empty: true }),
        outcome('C', { tier: 'fast' }),
        outcome('D', { tier: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const tierLines = lines.filter((l) => l.startsWith('tier='));
    expect(tierLines).toEqual([
      'tier=work jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 empty=0.5 (2 known)',
      'tier=fast jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Tier lines precede the per-job outcome rows and follow the model
    // and lane lines; the merge_signals and wall_times blocks may render
    // between them and the rows. Model cells are the 'lane=' lines
    // carrying a ' model=' token — the lanes block's own lines do not.
    const modelLines = lines.filter((l) => l.startsWith('lane=') && l.includes(' model='));
    expect(lines.indexOf(tierLines[0]!)).toBeGreaterThan(lines.indexOf(modelLines[modelLines.length - 1] ?? ''));
    expect(lines[lines.indexOf(tierLines[0]!) + 1]).toBe(tierLines[1]);
    const afterTiers = lines.slice(lines.indexOf(tierLines[1]!) + 1);
    expect(afterTiers.some((l) => l.includes('merged='))).toBe(true);
    // Tier summary lines are the only lines starting with 'tier=' (outcome rows lead with the job id and print tier= mid-line).
    expect(lines.filter((l) => l.startsWith('tier='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded tier', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { tier: null }), outcome('B', { tier: null })],
    }), 100);
    expect(report.tiers).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('tier='))).toBe(false);
  });
});
