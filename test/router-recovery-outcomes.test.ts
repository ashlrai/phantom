import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  foldRecoveryOutcomes,
  RECOVERY_OUTCOMES_MAX_CELLS,
} from '../src/core/router/recovery-outcomes.js';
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

describe('foldRecoveryOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded spawn link', () => {
    expect(foldRecoveryOutcomes([])).toEqual([]);
    expect(foldRecoveryOutcomes([
      outcome('A', { recovery_parent: null, recovery_reason: null }),
      outcome('B', { spawned_recovery: true, spawned_recovery_child: 'B-CR1' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded spawn cause', () => {
    const cells = foldRecoveryOutcomes([
      outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('C2', { recovery_parent: 'P2', recovery_reason: 'claude_exit_1_empty_repeated', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C3', { recovery_parent: 'P3', recovery_reason: 'claude_exit_1_empty_repeated', merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // A respawned child that merged still tallies under its recorded cause.
      outcome('D1', { recovery_parent: 'P4', recovery_reason: 'other_cause', merged: true, reverted: false, empty: null }),
      outcome('E1', { recovery_parent: 'P5', recovery_reason: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded link joins no cell — parents alone are not children.
      outcome('F1', { spawned_recovery: true, spawned_recovery_child: 'F1-CR1' }),
    ]);
    expect(cells).toHaveLength(3);
    const cause = cells.find((c) => c.reason === 'claude_exit_1_empty_repeated')!;
    expect(cause).toMatchObject({
      reason: 'claude_exit_1_empty_repeated', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      parents_known: 0, parent_resolved: 0, parent_held: 0, parent_reverted: 0,
      parent_merge_rate: null,
    });
    const other = cells.find((c) => c.reason === 'other_cause')!;
    expect(other).toMatchObject({
      reason: 'other_cause', jobs: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      parents_known: 0, parent_merge_rate: null,
    });
    // A recorded link with no usable cause tallies under unlabeled.
    const unlabeled = cells.find((c) => c.reason === 'unlabeled')!;
    expect(unlabeled).toMatchObject({
      reason: 'unlabeled', jobs: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      parents_known: 0, parent_merge_rate: null,
    });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('claude_exit_1_empty_repeated');
  });

  it('joins the parent side through recovery_parent inside the same window', () => {
    const cells = foldRecoveryOutcomes([
      // Two children of one parent count that parent once.
      outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: true }),
      outcome('C2', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: false }),
      // Parent resolved closed-unmerged: known, never held.
      outcome('P1', { merged: false, reverted: null }),
      // Parent merged then reverted: resolved, never held.
      outcome('C3', { recovery_parent: 'P2', recovery_reason: 'claude_exit_1_empty_repeated', merged: true }),
      outcome('P2', { merged: true, reverted: true }),
      // Parent merged and held.
      outcome('C4', { recovery_parent: 'P3', recovery_reason: 'claude_exit_1_empty_repeated', merged: true }),
      outcome('P3', { merged: true, reverted: null }),
      // Parent with no recorded merge verdict stays unresolved.
      outcome('C5', { recovery_parent: 'P4', recovery_reason: 'claude_exit_1_empty_repeated', merged: null }),
      outcome('P4', { merged: null }),
      // Parent aged out of the window: unknown, joins no parent figure.
      outcome('C6', { recovery_parent: 'P9', recovery_reason: 'claude_exit_1_empty_repeated', merged: true }),
    ]);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell).toMatchObject({
      reason: 'claude_exit_1_empty_repeated', jobs: 6,
      parents_known: 4,
      parent_resolved: 3, parent_held: 1, parent_reverted: 1,
      parent_merge_rate: 0.333333,
    });
  });

  it('keeps merge_rate, parent_merge_rate and every mean null when nothing recorded them', () => {
    const cells = foldRecoveryOutcomes([
      outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('P1', { merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      reason: 'claude_exit_1_empty_repeated', jobs: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      parents_known: 1, parent_resolved: 0, parent_held: 0, parent_reverted: 0,
      parent_merge_rate: null,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldRecoveryOutcomes([
      outcome('A', { recovery_parent: 'PA', recovery_reason: 'beta_cause' }),
      outcome('B', { recovery_parent: 'PB', recovery_reason: 'alpha_cause' }),
      outcome('C', { recovery_parent: 'PC', recovery_reason: 'alpha_cause' }),
      outcome('D', { recovery_parent: 'PD', recovery_reason: 'alpha_cause' }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual(['alpha_cause', 'beta_cause']);
  });

  it('caps the cell list at RECOVERY_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: RECOVERY_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { recovery_parent: `P${i}`, recovery_reason: `cause-${i}` }));
    outcomes.push(outcome('JX', { recovery_parent: 'PX', recovery_reason: 'cause-big' }));
    outcomes.push(outcome('JY', { recovery_parent: 'PY', recovery_reason: 'cause-big' }));
    const cells = foldRecoveryOutcomes(outcomes);
    expect(cells).toHaveLength(RECOVERY_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'cause-big', jobs: 2 });
  });
});

describe('router outcomes recoveries block', () => {
  it('reports spawn causes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: true }),
        outcome('P1', { merged: false }),
        outcome('C2', { recovery_parent: 'P2', recovery_reason: 'claude_exit_1_empty_repeated', merged: false }),
        outcome('S1', { recovery_parent: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.recoveries).toHaveLength(1);
    expect(report.recoveries[0]).toMatchObject({
      reason: 'claude_exit_1_empty_repeated', jobs: 2,
      resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
      // Only P1 resolved inside the window; C2's recorded parent P2
      // has no outcome row here, so it stays unknown.
      parents_known: 1, parent_resolved: 1, parent_held: 0, parent_reverted: 0,
      parent_merge_rate: 0,
    });
  });

  it('renders one text line per cause before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('P1', { merged: true, reverted: null }),
        outcome('C2', { recovery_parent: 'P9', recovery_reason: null, merged: null, empty: null }),
        outcome('S1', { recovery_parent: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const recoveryLines = lines.filter((l) => l.startsWith('recovery_reason='));
    expect(recoveryLines).toEqual([
      'recovery_reason=claude_exit_1_empty_repeated jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) parents_known=1 parent_resolved=1 parent_held=1 parent_reverted=0 parent_merge_rate=1',
      'recovery_reason=unlabeled jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown parents_known=0 parent_resolved=0 parent_held=0 parent_reverted=0 parent_merge_rate=unknown',
    ]);
    // Recovery lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterRecoveries = lines.slice(lines.indexOf(recoveryLines[1]!) + 1);
    expect(afterRecoveries.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded link fields.
    expect(lines.find((l) => l.startsWith('C1 '))).toContain('recovery_parent=P1');
    expect(lines.find((l) => l.startsWith('C1 '))).toContain('recovery_reason=claude_exit_1_empty_repeated');
    expect(lines.find((l) => l.startsWith('S1 '))).toContain('recovery_parent=unknown');
  });

  it('stays empty when no retained outcome carried a recorded spawn link', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { recovery_parent: null }), outcome('B', { spawned_recovery: true, spawned_recovery_child: 'B-CR1' })],
    }), 100);
    expect(report.recoveries).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('recovery_reason='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-recovery-outcomes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // P1 failed twice on the claude lane and earned a respawn; the
      // child merged while the parent stayed closed unmerged.
      '{"job":"P1","event":"finish","lane":"claude","exit_code":1,"empty":true,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"P1","event":"finish","lane":"claude","exit_code":1,"empty":true,"ts":"2026-11-01T00:40:00Z"}',
      '{"job":"P1-CR1","event":"claude_recovery","parent_job":"P1","reason":"claude_exit_1_empty_repeated","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"P1","lane":"claude","phase":"CLOSED","ts":"2026-11-01T02:00:00Z"}',
      '{"job":"P1-CR1","lane":"claude","phase":"MERGED","ts":"2026-11-01T03:00:00Z","mergedAt":"2026-11-01T04:00:00Z","cost_usd":2.5,"wall_s":1200,"ci_first_pass":true}',
      // P2's child merged too, and P2 itself merged on a later attempt.
      '{"job":"P2-CR1","event":"claude_recovery","parent_job":"P2","reason":"claude_exit_1_empty_repeated","ts":"2026-11-01T01:05:00Z"}',
      '{"job":"P2","lane":"claude","phase":"MERGED","ts":"2026-11-01T05:00:00Z","mergedAt":"2026-11-01T06:00:00Z"}',
      '{"job":"P2-CR1","lane":"claude","phase":"MERGED","ts":"2026-11-01T07:00:00Z","mergedAt":"2026-11-01T08:00:00Z"}',
      // S1 solo work records no link and joins no cell.
      '{"job":"S1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T02:30:00Z"}',
      '{"job":"S1","lane":"claude","phase":"MERGED","ts":"2026-11-01T09:00:00Z","mergedAt":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.recoveries).toHaveLength(1);
    expect(report.recoveries[0]).toMatchObject({
      reason: 'claude_exit_1_empty_repeated', jobs: 2,
      resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      parents_known: 2,
      // P1 resolved closed-unmerged, P2 held — one held of two resolved.
      parent_resolved: 2, parent_held: 1, parent_reverted: 0,
      parent_merge_rate: 0.5,
    });
    const lines = routerOutcomeLines(report);
    expect(lines.some((l) => l.startsWith('recovery_reason=claude_exit_1_empty_repeated '))).toBe(true);
  });
});
