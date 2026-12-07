import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';
import {
  SKIP_DECLINE_OUTCOMES_MAX_CELLS,
  foldSkipDeclineOutcomes,
} from '../src/core/router/skip-decline-outcomes.js';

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

describe('foldSkipDeclineOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a standing decline', () => {
    expect(foldSkipDeclineOutcomes([])).toEqual([]);
    expect(foldSkipDeclineOutcomes([
      outcome('A', { skipped: null }),
      // A decline superseded by a later dispatch is not the standing verdict.
      outcome('B', { skipped: false, skip_reason: 'task_empty_repeat_24h' }),
      outcome('C', { skipped: null, skip_reason: 'open_pr' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per decline reason', () => {
    const cells = foldSkipDeclineOutcomes([
      outcome('A', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true, reverted: null }),
      outcome('B', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true, reverted: true }),
      outcome('C', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: false, reverted: null }),
      outcome('D', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: null, reverted: null }),
      outcome('E', { skipped: true, skip_reason: 'upkeep_empty_same_base', merged: false, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const repeat = cells.find((c) => c.reason === 'task_empty_repeat_24h')!;
    expect(repeat).toMatchObject({
      reason: 'task_empty_repeat_24h', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const upkeep = cells.find((c) => c.reason === 'upkeep_empty_same_base')!;
    expect(upkeep).toMatchObject({ jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0 });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('task_empty_repeat_24h');
  });

  it('keeps merge_rate and the mean rates null when no verdict was recorded', () => {
    const cells = foldSkipDeclineOutcomes([
      outcome('A', { skipped: true, skip_reason: 'prompt_empty_same_base_24h', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { skipped: true, skip_reason: 'prompt_empty_same_base_24h', merged: null }),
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

  it('keys gate-code-only declines as code:<n> and reasonless declines as unlabeled — the weight fold\'s vocabulary', () => {
    const cells = foldSkipDeclineOutcomes([
      outcome('A', { skipped: true, skip_reason: null, skip_code: 14, merged: false }),
      outcome('B', { skipped: true, skip_reason: null, skip_code: 14, merged: true }),
      outcome('C', { skipped: true, skip_reason: null, skip_code: 3, merged: null }),
      outcome('D', { skipped: true, skip_reason: null, skip_code: null, merged: null }),
      // A recorded reason wins over a recorded code on the same decline.
      outcome('E', { skipped: true, skip_reason: 'open_pr', skip_code: 14, merged: true }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual(['code:14', 'code:3', 'open_pr', 'unlabeled']);
    const coded = cells.find((c) => c.reason === 'code:14')!;
    expect(coded).toMatchObject({ jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5 });
    const unlabeled = cells.find((c) => c.reason === 'unlabeled')!;
    expect(unlabeled).toMatchObject({ jobs: 1, resolved: 0, merge_rate: null });
  });

  it('carries the standing verdicts beside the merge figures — a declined job that merged anyway still tallies', () => {
    const cells = foldSkipDeclineOutcomes([
      // Declined, never ran, then merged through another path — the
      // decline cohort's realized yield is the gate-precision evidence.
      outcome('A', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true, empty: null, wall_s: null, cost_usd: null }),
      outcome('B', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: null, empty: true, wall_s: 30, cost_usd: 0.5 }),
      outcome('C', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: null, empty: null, wall_s: null, cost_usd: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 1, held: 1, merge_rate: 1,
      cost_known: 1, cost_usd_mean: 0.5,
      wall_known: 1, wall_s_mean: 30,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldSkipDeclineOutcomes([
      outcome('A', { skipped: true, skip_reason: 'unknown-ish' }),
      outcome('B', { skipped: true, skip_reason: 'blocked-ish' }),
      outcome('C', { skipped: true, skip_reason: 'already-ish' }),
      outcome('D', { skipped: true, skip_reason: 'blocked-ish' }),
      outcome('E', { skipped: true, skip_reason: 'pool-ish' }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual(['blocked-ish', 'already-ish', 'pool-ish', 'unknown-ish']);
  });

  it('caps the cell list at SKIP_DECLINE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: SKIP_DECLINE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { skipped: true, skip_reason: `r-${i}` }));
    outcomes.push(outcome('JX', { skipped: true, skip_reason: 'r-big' }));
    outcomes.push(outcome('JY', { skipped: true, skip_reason: 'r-big' }));
    const cells = foldSkipDeclineOutcomes(outcomes);
    expect(cells).toHaveLength(SKIP_DECLINE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'r-big', jobs: 2 });
  });
});

describe('router outcomes skip_declines block', () => {
  it('reports skip declines folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true }),
        outcome('B', { skipped: true, skip_reason: 'upkeep_empty_same_base', merged: false }),
        outcome('C', { skipped: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.skip_declines).toHaveLength(2);
    const repeat = report.skip_declines.find((c) => c.reason === 'task_empty_repeat_24h')!;
    expect(repeat).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const upkeep = report.skip_declines.find((c) => c.reason === 'upkeep_empty_same_base')!;
    expect(upkeep).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per decline key before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { skipped: true, skip_reason: null, skip_code: 14, merged: null, empty: true }),
        outcome('C', { skipped: false, skip_reason: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const declineLines = lines.filter((l) => l.startsWith('skip_reason='));
    expect(declineLines).toEqual([
      'skip_reason=code:14 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
      'skip_reason=task_empty_repeat_24h jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Decline lines precede the per-job outcome rows.
    const outcomeIdx = lines.findIndex((l) => l.startsWith('A '));
    expect(outcomeIdx).toBeGreaterThan(lines.indexOf(declineLines[1]!));
    // The per-job line carries the folded decline labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('skipped=true');
    expect(lines.find((l) => l.startsWith('A '))).toContain('skip_reason=task_empty_repeat_24h');
    expect(lines.find((l) => l.startsWith('B '))).toContain('skip_code=14');
  });

  it('stays empty when no retained outcome\'s standing verdict is a recorded decline', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { skipped: null }), outcome('B', { skipped: false })],
    }), 100);
    expect(report.skip_declines).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('skip_reason='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-skip-declines-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1: declined on the empty-gate repeat reason, then merged through
      // another path — merge rows never supersede the standing decline.
      '{"job":"J1","event":"skipped_empty","reason":"task_empty_repeat_24h","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // J2: a precheck code-only decline, still unresolved.
      '{"job":"J2","event":"precheck_skip","code":14,"ts":"2026-11-01T00:00:00Z"}',
      // J3: declined then dispatched — the standing verdict is not a decline.
      '{"job":"J3","event":"skipped_empty","reason":"upkeep_empty_same_base","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","event":"claim","lane":"alpha","ts":"2026-11-01T00:30:00Z"}',
      // J4: a reasonless decline — the unlabeled bucket.
      '{"job":"J4","event":"skipped_empty","ts":"2026-11-01T00:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.skip_declines).toHaveLength(3);
    const byReason = new Map(report.skip_declines.map((c) => [c.reason, c]));
    expect(byReason.get('task_empty_repeat_24h')).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    expect(byReason.get('code:14')).toMatchObject({ jobs: 1, resolved: 0, merge_rate: null });
    expect(byReason.get('unlabeled')).toMatchObject({ jobs: 1, resolved: 0, merge_rate: null });
    // J3's superseded decline joins no cell.
    expect(report.skip_declines.every((c) => c.jobs === 1)).toBe(true);
  });
});
