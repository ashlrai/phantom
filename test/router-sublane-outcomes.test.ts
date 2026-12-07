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

describe('foldSublaneOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded sublane', () => {
    expect(foldSublaneOutcomes([])).toEqual([]);
    expect(foldSublaneOutcomes([
      outcome('A', { sublane: null }),
      outcome('B', { sublane: null, lane: 'claude' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded sublane', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', lane: 'claude', merged: true }),
      outcome('B', { sublane: 'fable', lane: 'claude', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { sublane: 'fable', lane: 'claude', merged: true, reverted: true }),
      outcome('D', { sublane: 'reserve', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { sublane: 'reserve', merged: true, empty: false }),
      // Catalog-model work carries no recorded sublane and joins no cell.
      outcome('F', { sublane: null, lane: 'claude' }),
    ]);
    expect(cells).toHaveLength(2);
    const fable = cells.find((c) => c.sublane === 'fable')!;
    expect(fable).toMatchObject({
      sublane: 'fable', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    const reserve = cells.find((c) => c.sublane === 'reserve')!;
    expect(reserve).toMatchObject({
      sublane: 'reserve', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // Largest cell first.
    expect(cells[0]!.sublane).toBe('fable');
  });

  it('keeps every recorded word as its own cell — the producer vocabulary is open', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'Fable-Share', merged: false }),
      outcome('B', { sublane: 'fable', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('C', { sublane: null }),
    ]);
    expect(cells.map((c) => c.sublane).sort()).toEqual(['Fable-Share', 'fable']);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { sublane: 'fable', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      sublane: 'fable', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts a merge recorded as reverted in resolved, never in held', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'fable', merged: true, reverted: true }),
      outcome('B', { sublane: 'fable', merged: true }),
      outcome('C', { sublane: 'fable', merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs descending then sublane deterministically', () => {
    const cells = foldSublaneOutcomes([
      outcome('A', { sublane: 'reserve' }),
      outcome('B', { sublane: 'fable' }),
      outcome('C', { sublane: 'fable' }),
      outcome('D', { sublane: 'pilot' }),
      outcome('E', { sublane: 'fable' }),
    ]);
    expect(cells.map((c) => c.sublane)).toEqual(['fable', 'pilot', 'reserve']);
  });

  it('caps the cell list at SUBLANE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: SUBLANE_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { sublane: `share-${i}` }));
    outcomes.push(outcome('JX', { sublane: 'share-big' }));
    outcomes.push(outcome('JY', { sublane: 'share-big' }));
    const cells = foldSublaneOutcomes(outcomes);
    expect(cells).toHaveLength(SUBLANE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ sublane: 'share-big', jobs: 2 });
  });
});

describe('router outcomes sublanes block', () => {
  it('reports sublanes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { sublane: 'fable', lane: 'claude', merged: true }),
        outcome('B', { sublane: 'reserve', merged: false }),
        outcome('C', { sublane: null, lane: 'claude' }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.sublanes).toHaveLength(2);
    const fable = report.sublanes.find((c) => c.sublane === 'fable')!;
    expect(fable).toMatchObject({ jobs: 1, held: 1, merge_rate: 1 });
    const reserve = report.sublanes.find((c) => c.sublane === 'reserve')!;
    expect(reserve).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per sublane before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { sublane: 'fable', lane: 'claude', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: true }),
        outcome('B', { sublane: 'reserve', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C', { sublane: null, lane: 'claude' }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const sublaneLines = lines.filter((l) => l.startsWith('sublane='));
    expect(sublaneLines).toEqual([
      'sublane=fable jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
      'sublane=reserve jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
    ]);
    // Sublane lines precede the per-job outcome rows; sibling blocks may
    // render between them and the rows.
    const afterSublanes = lines.slice(lines.indexOf(sublaneLines[1]!) + 1);
    expect(afterSublanes.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded sublane label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('sublane=fable');
    expect(lines.find((l) => l.startsWith('C '))).toContain('sublane=unknown');
  });

  it('stays empty when no retained outcome carried a recorded sublane', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { sublane: null, lane: 'claude' }), outcome('B', { sublane: null })],
    }), 100);
    expect(report.sublanes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('sublane='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-sublanes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // fable: dispatchd stamps sublane on every row of a claude job whose
      // .base.meta declares SUBLANE claude:fable.
      '{"job":"J1","lane":"claude","sublane":"fable","event":"launch","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"claude","sublane":"fable","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":0.5,"wall_s":120,"ci_first_pass":true}',
      // A second recorded word — the producer vocabulary is open, so any
      // bounded label joins as its own cell.
      '{"job":"J2","lane":"beta","sublane":"reserve","event":"launch","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"beta","sublane":"reserve","phase":"CLOSED","ts":"2026-11-01T01:00:00Z","cost_usd":2,"wall_s":900}',
      // Catalog-model claude work records no sublane and joins no cell.
      '{"job":"J3","lane":"claude","event":"launch","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // A value outside the bounded identifier shape is skipped by the
      // outcome fold — J4 records no sublane.
      '{"job":"J4","lane":"claude","sublane":"fable share!","event":"launch","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J4","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.sublanes).toHaveLength(2);
    const bySublane = new Map(report.sublanes.map((c) => [c.sublane, c]));
    // The label is episode evidence: it stays recorded across the job's
    // later rows, and merge_rate carries the realized outcome of the
    // recorded-sublane cohort.
    expect(bySublane.get('fable')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 0.5, wall_known: 1, wall_s_mean: 120,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    expect(bySublane.get('reserve')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 1, cost_usd_mean: 2, wall_known: 1, wall_s_mean: 900,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });
});
