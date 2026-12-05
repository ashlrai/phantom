import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  SUBLANE_OUTCOMES_MAX_CELLS,
  foldSublaneOutcomes,
} from '../src/core/router/sublane-outcomes.js';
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

describe('foldSublaneOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded sublane', () => {
    expect(foldSublaneOutcomes([])).toEqual([]);
    expect(foldSublaneOutcomes([
      outcome('A', { sublane: null }),
      outcome('B', { sublane: null, lane: 'beta', ab: 'EXP-1', arm: 'control' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per sublane', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', merged: true, reverted: null }),
      outcome('B', { sublane: 'fable', merged: true, reverted: true }),
      outcome('C', { sublane: 'fable', merged: false, reverted: null }),
      outcome('D', { sublane: 'fable', merged: null, reverted: null }),
      outcome('E', { sublane: 'oracle', merged: true, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const fable = cells.find((c) => c.sublane === 'fable')!;
    expect(fable).toMatchObject({
      sublane: 'fable', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const oracle = cells.find((c) => c.sublane === 'oracle')!;
    expect(oracle).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(cells[0]!.sublane).toBe('fable');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { sublane: 'fable', merged: null }),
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

  it('blends every lane, model, tier and experiment label recorded under one sublane into a single cell', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', lane: 'alpha', model: 'm1', tier: 'work' }),
      outcome('B', { sublane: 'fable', lane: 'beta', model: 'm9', tier: 'fast', ab: 'EXP-1', arm: 'control' }),
      outcome('C', { sublane: 'fable', lane: 'alpha', model: 'm1', tier: 'frontier' }),
      outcome('D', { sublane: null, lane: 'alpha', model: 'm1' }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ sublane: 'fable', jobs: 3, resolved: 3, held: 3 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', empty: true, merged: false }),
      outcome('B', { sublane: 'fable', empty: true, merged: null }),
      outcome('C', { sublane: 'fable', empty: false, merged: true }),
      outcome('D', { sublane: 'fable', empty: null, merged: true }),
      outcome('E', { sublane: null, empty: false, merged: true }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
  });

  it('orders cells by jobs then sublane deterministically', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'mid' }),
      outcome('B', { sublane: 'fast' }),
      outcome('C', { sublane: 'work' }),
      outcome('D', { sublane: 'work' }),
      outcome('E', { sublane: 'frontier' }),
    ]);
    expect(cells.map((c) => c.sublane)).toEqual(['work', 'fast', 'frontier', 'mid']);
  });

  it('caps the cell list at SUBLANE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: SUBLANE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { sublane: `s-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { sublane: 's-big' }));
    outcomes.push(outcome('JY', { sublane: 's-big' }));
    const cells = foldSublaneOutcomes(outcomes);
    expect(cells).toHaveLength(SUBLANE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ sublane: 's-big', jobs: 2 });
  });
});

describe('router outcomes sublanes block', () => {
  it('reports sublanes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { sublane: 'fable', merged: true }),
        outcome('B', { sublane: 'oracle', merged: false }),
        outcome('C', { sublane: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.sublanes).toHaveLength(2);
    const fable = report.sublanes.find((c) => c.sublane === 'fable')!;
    expect(fable).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const oracle = report.sublanes.find((c) => c.sublane === 'oracle')!;
    expect(oracle).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per sublane cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { sublane: 'fable', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { sublane: 'fable', merged: false, empty: true }),
        outcome('C', { sublane: 'oracle' }),
        outcome('D', { sublane: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const sublaneLines = lines.filter((l) => l.startsWith('sublane='));
    expect(sublaneLines).toEqual([
      'sublane=fable jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 empty=0.5 (2 known)',
      'sublane=oracle jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Sublane lines precede the per-job outcome rows.
    expect(lines[lines.indexOf(sublaneLines[1]!) + 1]).toContain('merged=');
    // Sublane summary lines are the only lines starting with 'sublane=' (outcome rows lead with the job id and print sublane= mid-line).
    expect(lines.filter((l) => l.startsWith('sublane='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded sublane', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { sublane: null }), outcome('B', { sublane: null })],
    }), 100);
    expect(report.sublanes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('sublane='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-sublanes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 ran the fable share and merged; J2 is a lane-default launch that closed.
      '{"job":"J1","event":"launch","lane":"claude","sublane":"fable","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"claude","sublane":"fable","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":2.5,"wall_s":1200,"ci_first_pass":true,"empty":false}',
      '{"job":"J2","event":"launch","lane":"claude","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // J3's sublane stamp arrived on a later row and stands (newest recognized wins).
      '{"job":"J3","event":"launch","lane":"claude","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"J3","lane":"claude","sublane":"fable","phase":"CLOSED","ts":"2026-11-01T04:00:00Z"}',
      // J4 recorded a malformed sublane — never joined raw, joins no cell.
      '{"job":"J4","event":"launch","lane":"claude","sublane":"not a label!","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"claude","phase":"MERGED","ts":"2026-11-01T05:00:00Z","mergedAt":"2026-11-01T06:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.sublanes).toHaveLength(1);
    // J1 merged and J3 closed-unmerged under the fable stamp; J2 and J4 join no cell.
    expect(report.sublanes[0]).toMatchObject({
      sublane: 'fable', jobs: 2, resolved: 2, held: 1, reverted: 0,
      merge_rate: 0.5, ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 2.5, wall_known: 1, wall_s_mean: 1200,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
  });
});
