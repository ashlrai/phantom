import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  EXPERIMENT_ARMS_MAX_CELLS,
  foldExperimentArms,
} from '../src/core/router/experiment-arms.js';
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

describe('foldExperimentArms', () => {
  it('returns no cells for an empty set or outcomes without labels', () => {
    expect(foldExperimentArms([])).toEqual([]);
    expect(foldExperimentArms([outcome('A'), outcome('B', { sublane: 'fable' })])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per pair', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'control', merged: true, reverted: null }),
      outcome('B', { ab: 'EXP-1', arm: 'control', merged: true, reverted: true }),
      outcome('C', { ab: 'EXP-1', arm: 'control', merged: false, reverted: null }),
      outcome('D', { ab: 'EXP-1', arm: 'control', merged: null, reverted: null }),
      outcome('E', { ab: 'EXP-1', arm: 'challenger', merged: true, reverted: null }),
    ]);
    expect(arms).toHaveLength(2);
    const control = arms.find((a) => a.arm === 'control')!;
    expect(control).toMatchObject({
      ab: 'EXP-1', arm: 'control', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
    });
    const challenger = arms.find((a) => a.arm === 'challenger')!;
    expect(challenger).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(arms[0]!.arm).toBe('control');
  });

  it('keeps merge_rate null when no merge verdict was recorded', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'control', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null }),
      outcome('B', { ab: 'EXP-1', arm: 'control', merged: null }),
    ]);
    expect(arms).toHaveLength(1);
    expect(arms[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
    });
  });

  it('keys cells on the recorded (ab, arm) pair, null halves included', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'control' }),
      outcome('B', { ab: 'EXP-2', arm: 'control' }),
      outcome('C', { ab: null, arm: 'control' }),
      outcome('D', { ab: 'EXP-1', arm: null }),
      outcome('E', { ab: 'EXP-1', arm: 'control' }),
    ]);
    expect(arms).toHaveLength(4);
    const byKey = new Map(arms.map((a) => [`${a.ab}|${a.arm}`, a]));
    expect(byKey.get('EXP-1|control')).toMatchObject({ jobs: 2 });
    expect(byKey.get('EXP-2|control')).toMatchObject({ jobs: 1 });
    expect(byKey.get('null|control')).toMatchObject({ jobs: 1 });
    expect(byKey.get('EXP-1|null')).toMatchObject({ jobs: 1 });
  });

  it('orders cells by jobs then ab then arm deterministically', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-2', arm: 'b' }),
      outcome('B', { ab: 'EXP-1', arm: 'z' }),
      outcome('C', { ab: 'EXP-1', arm: 'a' }),
      outcome('D', { ab: 'EXP-1', arm: 'a' }),
      outcome('E', { ab: null, arm: 'solo' }),
    ]);
    // jobs desc; ties break on ab then arm with the null half sorting as ''.
    expect(arms.map((a) => `${a.ab}|${a.arm}`)).toEqual(['EXP-1|a', 'null|solo', 'EXP-1|z', 'EXP-2|b']);
  });

  it('caps the cell list at EXPERIMENT_ARMS_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: EXPERIMENT_ARMS_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { ab: `EXP-${i}`, arm: `arm-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { ab: 'EXP-big', arm: 'arm-big' }));
    outcomes.push(outcome('JY', { ab: 'EXP-big', arm: 'arm-big' }));
    const arms = foldExperimentArms(outcomes);
    expect(arms).toHaveLength(EXPERIMENT_ARMS_MAX_CELLS);
    expect(arms[0]).toMatchObject({ ab: 'EXP-big', arm: 'arm-big', jobs: 2 });
  });

  it('reports null review blocks when no member recorded the joins', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'control' }),
      outcome('B', { ab: 'EXP-1', arm: 'control', cross_review: null, review_load: null }),
    ]);
    expect(arms).toHaveLength(1);
    expect(arms[0]).toMatchObject({
      cross_review_known: 0, cross_review: null,
      review_load_known: 0, review_load: null,
    });
  });

  it('tallies the advisory cross-review verdict mix per arm', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'candidate',
        cross_review: { outcome: 'approve', at: '2026-11-21T00:00:00Z', reasons: null } }),
      outcome('B', { ab: 'EXP-1', arm: 'candidate',
        cross_review: { outcome: 'reject', at: '2026-11-21T00:10:00Z', reasons: ['findings'] } }),
      outcome('C', { ab: 'EXP-1', arm: 'control',
        cross_review: { outcome: 'failed', at: null, reasons: null } }),
      outcome('D', { ab: 'EXP-1', arm: 'control',
        cross_review: { outcome: 'skipped', at: '2026-11-21T00:20:00Z', reasons: null } }),
      // No recorded verdict joins no tally.
      outcome('E', { ab: 'EXP-1', arm: 'control', cross_review: null }),
    ]);
    const candidate = arms.find((a) => a.arm === 'candidate')!;
    expect(candidate).toMatchObject({
      jobs: 2, cross_review_known: 2,
      cross_review: { approve: 1, reject: 1, failed: 0, skipped: 0 },
    });
    const control = arms.find((a) => a.arm === 'control')!;
    expect(control).toMatchObject({
      jobs: 3, cross_review_known: 2,
      cross_review: { approve: 0, reject: 0, failed: 1, skipped: 1 },
    });
  });

  it('tallies the advisory review-gate load per arm with findings coverage', () => {
    const arms = foldExperimentArms([
      outcome('A', { ab: 'EXP-1', arm: 'candidate',
        review_load: { state: 'triggered', findings: 4, sampled: 2, at: '2026-11-21T00:05:00Z' } }),
      outcome('B', { ab: 'EXP-1', arm: 'candidate',
        review_load: { state: 'triggered', findings: 2, sampled: 1, at: '2026-11-21T00:15:00Z' } }),
      outcome('C', { ab: 'EXP-1', arm: 'candidate',
        review_load: { state: 'refused', findings: null, sampled: 0, at: '2026-11-21T00:25:00Z' } }),
      outcome('D', { ab: 'EXP-1', arm: 'control',
        review_load: { state: 'triggered', findings: null, sampled: 0, at: '2026-11-21T00:35:00Z' } }),
    ]);
    const candidate = arms.find((a) => a.arm === 'candidate')!;
    expect(candidate).toMatchObject({
      review_load_known: 3,
      review_load: { triggered: 2, refused: 1, findings_mean: 3 },
    });
    const control = arms.find((a) => a.arm === 'control')!;
    // A triggered observation whose findings fetch failed records the
    // gate state but no count — findings_mean stays null, never zero.
    expect(control).toMatchObject({
      review_load_known: 1,
      review_load: { triggered: 1, refused: 0, findings_mean: null },
    });
  });
});

describe('router outcomes arms block', () => {
  it('reports arms folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ab: 'EXP-1', arm: 'control' }),
        outcome('B', { ab: 'EXP-1', arm: 'challenger', merged: false }),
        outcome('C'),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.arms).toHaveLength(2);
    const control = report.arms.find((a) => a.arm === 'control')!;
    expect(control).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const challenger = report.arms.find((a) => a.arm === 'challenger')!;
    expect(challenger).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per arm cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ab: 'EXP-1', arm: 'control', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300 }),
        outcome('B', { ab: 'EXP-1', arm: 'control', merged: false }),
        outcome('C'),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const armLines = lines.filter((l) => l.startsWith('ab='));
    expect(armLines).toEqual([
      'ab=EXP-1 arm=control jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 cross_review=unknown review_load=unknown',
    ]);
    // Arm, model, lane, tier, wall-time, cost and token-mix lines precede the per-job outcome rows (header, ledger, arms, models, lanes, tiers, merge_signals, wall_times, costs, token_mix, outcomes).
    expect(lines[2]).toBe(armLines[0]);
    expect(lines[9]).toContain('merged=');
    // Arm summary lines are the only lines starting with 'ab=' (outcome rows lead with the job id).
    expect(lines.filter((l) => l.startsWith('ab='))).toHaveLength(1);
  });

  it('renders the review columns on the arm line when members recorded them', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ab: 'EXP-1', arm: 'control',
          cross_review: { outcome: 'approve', at: '2026-11-21T00:00:00Z', reasons: null },
          review_load: { state: 'triggered', findings: 4, sampled: 2, at: '2026-11-21T00:05:00Z' } }),
        outcome('B', { ab: 'EXP-1', arm: 'control',
          cross_review: { outcome: 'reject', at: '2026-11-21T00:10:00Z', reasons: ['findings'] },
          review_load: { state: 'refused', findings: null, sampled: 0, at: '2026-11-21T00:15:00Z' } }),
      ],
    }), 100);
    const armLines = routerOutcomeLines(report).filter((l) => l.startsWith('ab='));
    expect(armLines).toEqual([
      'ab=EXP-1 arm=control jobs=2 resolved=2 held=2 reverted=0 merge_rate=1 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 ' +
      'cross_review=2(2)(approve:1,reject:1,failed:0,skipped:0) review_load=2(triggered:1,refused:1,findings:4)',
    ]);
  });

  it('stays empty when no retained outcome carried an experiment label', () => {
    const report = buildRouterOutcomesReport(read({ outcomes: [outcome('A'), outcome('B')] }), 100);
    expect(report.arms).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('ab='))).toBe(false);
  });
});
