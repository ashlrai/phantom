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
  USAGE_GAP_OUTCOMES_MAX_CELLS,
  foldUsageGapOutcomes,
} from '../src/core/router/usage-gap-outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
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
    job_cost_state: 'missing', job_cost_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  };
}

describe('foldUsageGapOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded usage gap', () => {
    expect(foldUsageGapOutcomes([])).toEqual([]);
    expect(foldUsageGapOutcomes([
      outcome('A', { usage_missing: null }),
      outcome('B', { usage_missing: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, usage_known, resolved, held, reverted and the held-merge rate per reason', () => {
    const cells = foldUsageGapOutcomes([
      outcome('A', { usage_missing: 'tokens-line-not-in-log', merged: true, reverted: null }),
      outcome('B', { usage_missing: 'tokens-line-not-in-log', merged: true, reverted: true }),
      outcome('C', { usage_missing: 'tokens-line-not-in-log', merged: false, reverted: null }),
      outcome('D', { usage_missing: 'tokens-line-not-in-log', merged: null, reverted: null }),
      outcome('E', { usage_missing: 'devin-usage-not-reported', merged: false, reverted: null, acus: 0.5 }),
    ]);
    expect(cells).toHaveLength(2);
    const tokens = cells.find((c) => c.reason === 'tokens-line-not-in-log')!;
    expect(tokens).toMatchObject({
      reason: 'tokens-line-not-in-log', jobs: 4, usage_known: 0, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const devin = cells.find((c) => c.reason === 'devin-usage-not-reported')!;
    expect(devin).toMatchObject({
      jobs: 1, usage_known: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
    });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('tokens-line-not-in-log');
  });

  it('counts usage_known from recorded tokens_total or acus beside the standing gap label', () => {
    const cells = foldUsageGapOutcomes([
      // A recovered capture: the standing gap label survives while a
      // later finish's token total joins — recorded evidence, counted.
      outcome('A', { usage_missing: 'claude-result-not-in-log', tokens_total: 1200 }),
      // A lane billing ACUs without token totals: partial evidence.
      outcome('B', { usage_missing: 'devin-usage-incomplete', acus: 1.25 }),
      // Total darkness: the gap label with no usage evidence at all.
      outcome('C', { usage_missing: 'devin-session-db-missing' }),
      outcome('D', { usage_missing: 'devin-session-db-missing', tokens_total: null, acus: null }),
    ]);
    const claude = cells.find((c) => c.reason === 'claude-result-not-in-log')!;
    expect(claude).toMatchObject({ jobs: 1, usage_known: 1 });
    const devinIncomplete = cells.find((c) => c.reason === 'devin-usage-incomplete')!;
    expect(devinIncomplete).toMatchObject({ jobs: 1, usage_known: 1 });
    const dbMissing = cells.find((c) => c.reason === 'devin-session-db-missing')!;
    expect(dbMissing).toMatchObject({ jobs: 2, usage_known: 0 });
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldUsageGapOutcomes([
      outcome('A', { usage_missing: 'tokens-line-not-in-log', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { usage_missing: 'tokens-line-not-in-log', merged: null }),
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

  it('treats each recorded label as its own cell, verbatim', () => {
    const cells = foldUsageGapOutcomes([
      outcome('A', { usage_missing: 'devin-session-db-unreadable', merged: true }),
      outcome('B', { usage_missing: 'devin-no-session-for-worktree', merged: false }),
      outcome('C', { usage_missing: 'claude-usage-incomplete', merged: null }),
      outcome('D', { usage_missing: null }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual([
      'claude-usage-incomplete', 'devin-no-session-for-worktree', 'devin-session-db-unreadable',
    ]);
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldUsageGapOutcomes([
      outcome('A', { usage_missing: 'tokens-line-not-in-log' }),
      outcome('B', { usage_missing: 'devin-usage-not-reported' }),
      outcome('C', { usage_missing: 'tokens-line-not-in-log' }),
      outcome('D', { usage_missing: 'devin-usage-incomplete' }),
      outcome('E', { usage_missing: 'tokens-line-not-in-log' }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual([
      'tokens-line-not-in-log', 'devin-usage-incomplete', 'devin-usage-not-reported',
    ]);
  });

  it('caps the cell list at USAGE_GAP_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: USAGE_GAP_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { usage_missing: `gap-${i}` }));
    outcomes.push(outcome('JX', { usage_missing: 'gap-big' }));
    outcomes.push(outcome('JY', { usage_missing: 'gap-big' }));
    const cells = foldUsageGapOutcomes(outcomes);
    expect(cells).toHaveLength(USAGE_GAP_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'gap-big', jobs: 2 });
  });
});

describe('router outcomes usage_gaps block', () => {
  it('reports usage gaps folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_missing: 'tokens-line-not-in-log', merged: true }),
        outcome('B', { usage_missing: 'devin-usage-not-reported', merged: false }),
        outcome('C', { usage_missing: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.usage_gaps).toHaveLength(2);
    const tokens = report.usage_gaps.find((c) => c.reason === 'tokens-line-not-in-log')!;
    expect(tokens).toMatchObject({ jobs: 1, usage_known: 0, resolved: 1, held: 1, merge_rate: 1 });
    const devin = report.usage_gaps.find((c) => c.reason === 'devin-usage-not-reported')!;
    expect(devin).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per reason before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_missing: 'tokens-line-not-in-log', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false, tokens_total: 900 }),
        outcome('B', { usage_missing: 'devin-session-db-missing', merged: null, empty: true }),
        outcome('C', { usage_missing: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const gapLines = lines.filter((l) => l.startsWith('usage_gap='));
    expect(gapLines).toEqual([
      'usage_gap=devin-session-db-missing jobs=1 usage_known=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
      'usage_gap=tokens-line-not-in-log jobs=1 usage_known=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Gap lines precede the per-job outcome rows.
    expect(lines.findIndex((l) => l.includes('merged='))).toBeGreaterThan(lines.indexOf(gapLines[1]!));
  });

  it('stays empty when no retained outcome carried a recorded usage gap', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { usage_missing: null }), outcome('B', { usage_missing: null })],
    }), 100);
    expect(report.usage_gaps).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('usage_gap='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger finish-row usage_missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-usage-gaps-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","lane":"alpha","event":"finish","usage_missing":"tokens-line-not-in-log","phase":"DONE","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"J2","lane":"devin","event":"finish","usage_missing":"devin-usage-not-reported","acus":0.75,"phase":"DONE","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"devin","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"J3","lane":"claude","event":"finish","usage_missing":null,"tokens_total":5000,"usage_source":"claude-result-json","phase":"DONE","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.usage_gaps).toHaveLength(2);
    const byReason = new Map(report.usage_gaps.map((c) => [c.reason, c]));
    // J1 merged after its recorded capture gap — the gap still tallies
    // and merge_rate carries the realized outcome.
    expect(byReason.get('tokens-line-not-in-log')).toMatchObject({
      jobs: 1, usage_known: 0, resolved: 1, held: 1, merge_rate: 1,
    });
    // J2's gap label stands beside its recorded ACU spend — partial
    // usage evidence counted in usage_known.
    expect(byReason.get('devin-usage-not-reported')).toMatchObject({
      jobs: 1, usage_known: 1, resolved: 1, held: 0, merge_rate: 0,
    });
    // J3 captured usage on its only finish — no gap label, no cell.
    expect(byReason.size).toBe(2);
  });
});
