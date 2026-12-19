import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MODEL_OUTCOMES_MAX_CELLS,
  foldModelOutcomes,
} from '../src/core/router/model-outcomes.js';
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

describe('foldModelOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded model', () => {
    expect(foldModelOutcomes([])).toEqual([]);
    expect(foldModelOutcomes([
      outcome('A', { model: null }),
      outcome('B', { model: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per (lane, model)', () => {
    const models = foldModelOutcomes([
      outcome('A', { model: 'm1', merged: true, reverted: null }),
      outcome('B', { model: 'm1', merged: true, reverted: true }),
      outcome('C', { model: 'm1', merged: false, reverted: null }),
      outcome('D', { model: 'm1', merged: null, reverted: null }),
      outcome('E', { model: 'm2', merged: true, reverted: null }),
    ]);
    expect(models).toHaveLength(2);
    const m1 = models.find((m) => m.model === 'm1')!;
    expect(m1).toMatchObject({
      lane: 'alpha', model: 'm1', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
    });
    const m2 = models.find((m) => m.model === 'm2')!;
    expect(m2).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(models[0]!.model).toBe('m1');
  });

  it('keeps merge_rate null when no merge verdict was recorded', () => {
    const models = foldModelOutcomes([
      outcome('A', { model: 'm1', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null }),
      outcome('B', { model: 'm1', merged: null }),
    ]);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
    });
  });

  it('keys cells on the recorded (lane, model) pair — the same model on two lanes never blends', () => {
    const models = foldModelOutcomes([
      outcome('A', { lane: 'alpha', model: 'shared' }),
      outcome('B', { lane: 'beta', model: 'shared' }),
      outcome('C', { lane: 'alpha', model: 'shared' }),
      outcome('D', { lane: null, model: 'shared' }),
    ]);
    expect(models).toHaveLength(3);
    const byKey = new Map(models.map((m) => [`${m.lane}|${m.model}`, m]));
    expect(byKey.get('alpha|shared')).toMatchObject({ jobs: 2 });
    expect(byKey.get('beta|shared')).toMatchObject({ jobs: 1 });
    expect(byKey.get('null|shared')).toMatchObject({ lane: null, jobs: 1 });
  });

  it('orders cells by jobs then lane then model deterministically', () => {
    const models = foldModelOutcomes([
      outcome('A', { lane: 'beta', model: 'm2' }),
      outcome('B', { lane: 'alpha', model: 'm9' }),
      outcome('C', { lane: 'alpha', model: 'm1' }),
      outcome('D', { lane: 'alpha', model: 'm1' }),
      outcome('E', { lane: null, model: 'solo' }),
    ]);
    // jobs desc; ties break on lane (null sorts as '') then model.
    expect(models.map((m) => `${m.lane}|${m.model}`)).toEqual(['alpha|m1', 'null|solo', 'alpha|m9', 'beta|m2']);
  });

  it('caps the cell list at MODEL_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: MODEL_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { model: `m-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { model: 'm-big' }));
    outcomes.push(outcome('JY', { model: 'm-big' }));
    const models = foldModelOutcomes(outcomes);
    expect(models).toHaveLength(MODEL_OUTCOMES_MAX_CELLS);
    expect(models[0]).toMatchObject({ model: 'm-big', jobs: 2 });
  });
});

describe('router outcomes models block', () => {
  it('reports models folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { model: 'm1', merged: true }),
        outcome('B', { model: 'm2', merged: false }),
        outcome('C', { model: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.models).toHaveLength(2);
    const m1 = report.models.find((m) => m.model === 'm1')!;
    expect(m1).toMatchObject({ lane: 'alpha', jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const m2 = report.models.find((m) => m.model === 'm2')!;
    expect(m2).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per model cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', model: 'm1', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300 }),
        outcome('B', { lane: 'alpha', model: 'm1', merged: false }),
        outcome('C', { lane: null, model: 'm2' }),
        outcome('D', { model: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    // Model cells lead with 'lane=' but carry a ' model=' token; the lanes
    // block's own 'lane=' lines do not, so the compound filter isolates them.
    const modelLines = lines.filter((l) => l.startsWith('lane=') && l.includes(' model='));
    expect(modelLines).toEqual([
      'lane=alpha model=m1 jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450',
      'lane=unknown model=m2 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600',
    ]);
    // Model, lane, tier, wall-time, cost and token-mix lines precede the per-job outcome rows (header, ledger, models, lanes, tiers, merge_signals, wall_times, costs, token_mix, outcomes — no arms here).
    expect(lines[2]).toBe(modelLines[0]);
    expect(lines[3]).toBe(modelLines[1]);
    expect(lines[10]).toContain('merged=');
    // Model summary lines are the only 'lane=' lines carrying a model token
    // (outcome rows lead with the job id and print lane= mid-line).
    expect(lines.filter((l) => l.startsWith('lane=') && l.includes(' model='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded model', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { model: null }), outcome('B', { model: null })],
    }), 100);
    expect(report.models).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('lane=') && l.includes(' model='))).toBe(false);
  });
});
