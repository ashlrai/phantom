import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  PROVIDER_WALL_OUTCOMES_MAX_CELLS,
  foldProviderWallOutcomes,
} from '../src/core/router/provider-wall-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

describe('foldProviderWallOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded provider-wall hold', () => {
    expect(foldProviderWallOutcomes([])).toEqual([]);
    expect(foldProviderWallOutcomes([
      outcome('A', { provider_wall_pattern: null }),
      outcome('B', { provider_wall_pattern: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded (trigger, pattern) pair', () => {
    const cells = foldProviderWallOutcomes([
      outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude' }),
      outcome('B', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: null, merged: true, reverted: true }),
      outcome('D', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401', provider_wall_lane: 'claude', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401' }),
      // No recorded hold joins no cell.
      outcome('F', { provider_wall_pattern: null }),
    ]);
    expect(cells).toHaveLength(2);
    const usage = cells.find((c) => c.pattern === 'claude_usage_limit')!;
    expect(usage).toMatchObject({
      trigger: 'usage-limit', pattern: 'claude_usage_limit', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
      lane_known: 2,
    });
    const auth = cells.find((c) => c.pattern === 'claude_auth_401')!;
    expect(auth).toMatchObject({
      trigger: 'auth-failure', pattern: 'claude_auth_401', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      lane_known: 1,
    });
    // Largest cell first.
    expect(cells[0]!.pattern).toBe('claude_usage_limit');
  });

  it('keeps the same pattern under two trigger families as two honest cells', () => {
    const cells = foldProviderWallOutcomes([
      // claude_oauth_expired sits in the producer's usage table, but a
      // row carrying auth_failures derives auth-failure — the fold
      // records the pair verbatim, so both families tally separately.
      outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_oauth_expired' }),
      outcome('B', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_oauth_expired' }),
      outcome('C', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_oauth_expired' }),
    ]);
    expect(cells).toHaveLength(2);
    const usage = cells.find((c) => c.trigger === 'usage-limit')!;
    const auth = cells.find((c) => c.trigger === 'auth-failure')!;
    expect(usage).toMatchObject({ pattern: 'claude_oauth_expired', jobs: 1 });
    expect(auth).toMatchObject({ pattern: 'claude_oauth_expired', jobs: 2 });
  });

  it('tallies an unresolved-family hold with trigger null, distinct from missing evidence', () => {
    const cells = foldProviderWallOutcomes([
      outcome('A', { provider_wall_trigger: null, provider_wall_pattern: 'claude_mystery_wall', provider_wall_lane: 'claude' }),
      outcome('B', { provider_wall_trigger: null, provider_wall_pattern: 'claude_mystery_wall' }),
      outcome('C', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'devin_usage_limit' }),
      outcome('D', { provider_wall_pattern: null }),
    ]);
    expect(cells.map((c) => `${c.trigger ?? 'null'}/${c.pattern}`)).toEqual([
      'null/claude_mystery_wall', 'usage-limit/devin_usage_limit',
    ]);
    const mystery = cells[0]!;
    expect(mystery).toMatchObject({
      trigger: null, pattern: 'claude_mystery_wall', jobs: 2,
      resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      lane_known: 1,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldProviderWallOutcomes([
      outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'devin_acu_exhausted', provider_wall_lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'devin_acu_exhausted', provider_wall_lane: 'devin' }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      trigger: 'usage-limit', pattern: 'devin_acu_exhausted', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      lane_known: 1,
    });
  });

  it('keeps every rate and mean null when the whole cell recorded nothing measurable', () => {
    const cells = foldProviderWallOutcomes([
      outcome('A', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'codex_auth_failure', provider_wall_lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'codex_auth_failure', provider_wall_lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      lane_known: 0,
    });
  });

  it('orders cells by jobs then trigger then pattern deterministically', () => {
    const cells = foldProviderWallOutcomes([
      outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'devin_weekly_quota' }),
      outcome('B', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_not_logged_in' }),
      outcome('C', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      outcome('D', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      outcome('E', { provider_wall_trigger: null, provider_wall_pattern: 'mystery_wall' }),
    ]);
    expect(cells.map((c) => `${c.trigger ?? 'null'}/${c.pattern}`)).toEqual([
      'usage-limit/claude_usage_limit',
      'auth-failure/claude_not_logged_in',
      'usage-limit/devin_weekly_quota',
      'null/mystery_wall',
    ]);
  });

  it('caps the cell list at PROVIDER_WALL_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: PROVIDER_WALL_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { provider_wall_trigger: 'usage-limit', provider_wall_pattern: `w-${i}` }));
    outcomes.push(outcome('JX', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'w-big' }));
    outcomes.push(outcome('JY', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'w-big' }));
    const cells = foldProviderWallOutcomes(outcomes);
    expect(cells).toHaveLength(PROVIDER_WALL_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ pattern: 'w-big', jobs: 2 });
  });
});

describe('router outcomes provider_walls block', () => {
  it('reports provider walls folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude', merged: true }),
        outcome('B', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401', merged: false }),
        outcome('C', { provider_wall_pattern: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.provider_walls).toHaveLength(2);
    const usage = report.provider_walls.find((c) => c.pattern === 'claude_usage_limit')!;
    expect(usage).toMatchObject({ trigger: 'usage-limit', jobs: 1, held: 1, merge_rate: 1, lane_known: 1 });
    const auth = report.provider_walls.find((c) => c.pattern === 'claude_auth_401')!;
    expect(auth).toMatchObject({ trigger: 'auth-failure', jobs: 1, held: 0, merge_rate: 0, lane_known: 0 });
  });

  it('renders one text line per wall before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401', merged: null, empty: null }),
        outcome('C', { provider_wall_pattern: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const wallLines = lines.filter((l) => l.startsWith('provider_wall_trigger='));
    expect(wallLines).toEqual([
      'provider_wall_trigger=auth-failure provider_wall_pattern=claude_auth_401 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown lane_known=0',
      'provider_wall_trigger=usage-limit provider_wall_pattern=claude_usage_limit jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) lane_known=1',
    ]);
    // Wall lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterWalls = lines.slice(lines.indexOf(wallLines[1]!) + 1);
    expect(afterWalls.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded wall labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('provider_wall_trigger=usage-limit provider_wall_pattern=claude_usage_limit provider_wall_lane=claude');
    expect(lines.find((l) => l.startsWith('C '))).toContain('provider_wall_trigger=unknown provider_wall_pattern=unknown provider_wall_lane=unknown');
  });

  it('stays empty when no retained outcome carried a recorded provider-wall hold', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { provider_wall_pattern: null }), outcome('B', { provider_wall_pattern: null })],
    }), 100);
    expect(report.provider_walls).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('provider_wall_trigger='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-provider-walls-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","event":"autobackoff_hold","lane":"claude","pattern":"claude_usage_limit","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      '{"job":"J2","event":"autobackoff_hold","lane":"claude","pattern":"claude_auth_401","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      // claude_oauth_expired under an auth_failures streak derives auth-failure.
      '{"job":"J3","event":"autobackoff_hold","lane":"claude","pattern":"claude_oauth_expired","auth_failures":2,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // Helper-unavailable skip receipts record no verdict and never join.
      '{"job":"J4","event":"autobackoff_skip","lane":"claude","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J4","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.provider_walls).toHaveLength(3);
    const byPattern = new Map(report.provider_walls.map((c) => [`${c.trigger ?? 'null'}/${c.pattern}`, c]));
    // J1 hit a usage wall and still merged — the walled cohort's yield.
    expect(byPattern.get('usage-limit/claude_usage_limit')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, lane_known: 1,
    });
    expect(byPattern.get('auth-failure/claude_auth_401')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0, lane_known: 1,
    });
    expect(byPattern.get('auth-failure/claude_oauth_expired')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, lane_known: 1,
    });
  });
});
