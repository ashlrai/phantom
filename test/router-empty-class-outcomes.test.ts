import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  EMPTY_CLASS_OUTCOMES_MAX_CELLS,
  foldEmptyClassOutcomes,
} from '../src/core/router/empty-class-outcomes.js';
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

describe('foldEmptyClassOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded empty-diff classification', () => {
    expect(foldEmptyClassOutcomes([])).toEqual([]);
    expect(foldEmptyClassOutcomes([
      outcome('A', { empty_class: null }),
      outcome('B', { empty_class: null, empty: true }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded empty class', () => {
    const cells = foldEmptyClassOutcomes([
      outcome('A', { empty_class: 'error', merged: true }),
      outcome('B', { empty_class: 'error', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { empty_class: 'error', merged: true, reverted: true }),
      outcome('D', { empty_class: 'no_diff', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { empty_class: 'no_diff', merged: true, empty: false }),
      // A productive finish carries no recorded class and joins no cell.
      outcome('F', { empty_class: null }),
    ]);
    expect(cells).toHaveLength(2);
    const error = cells.find((c) => c.empty_class === 'error')!;
    expect(error).toMatchObject({
      empty_class: 'error', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    const noDiff = cells.find((c) => c.empty_class === 'no_diff')!;
    expect(noDiff).toMatchObject({
      empty_class: 'no_diff', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // Largest cell first.
    expect(cells[0]!.empty_class).toBe('error');
  });

  it('keeps the producer\'s unknown label as its own cell, distinct from missing evidence', () => {
    const cells = foldEmptyClassOutcomes([
      outcome('A', { empty_class: 'unknown', merged: false }),
      outcome('B', { empty_class: 'unknown', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('C', { empty_class: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      empty_class: 'unknown', jobs: 2, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldEmptyClassOutcomes([
      outcome('A', { empty_class: 'error', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { empty_class: 'error', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      empty_class: 'error', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts a merge recorded as reverted in resolved, never in held', () => {
    const cells = foldEmptyClassOutcomes([
      outcome('A', { empty_class: 'no_diff', merged: true, reverted: true }),
      outcome('B', { empty_class: 'no_diff', merged: true }),
      outcome('C', { empty_class: 'no_diff', merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs descending then class deterministically', () => {
    const cells = foldEmptyClassOutcomes([
      outcome('A', { empty_class: 'unknown' }),
      outcome('B', { empty_class: 'error' }),
      outcome('C', { empty_class: 'error' }),
      outcome('D', { empty_class: 'no_diff' }),
      outcome('E', { empty_class: 'error' }),
    ]);
    expect(cells.map((c) => c.empty_class)).toEqual(['error', 'no_diff', 'unknown']);
  });

  it('caps the cell list at EMPTY_CLASS_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: EMPTY_CLASS_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { empty_class: `class-${i}` }));
    outcomes.push(outcome('JX', { empty_class: 'class-big' }));
    outcomes.push(outcome('JY', { empty_class: 'class-big' }));
    const cells = foldEmptyClassOutcomes(outcomes);
    expect(cells).toHaveLength(EMPTY_CLASS_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ empty_class: 'class-big', jobs: 2 });
  });
});

describe('router outcomes empty_classes block', () => {
  it('reports empty_classes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty_class: 'error', merged: true }),
        outcome('B', { empty_class: 'no_diff', merged: false }),
        outcome('C', { empty_class: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.empty_classes).toHaveLength(2);
    const error = report.empty_classes.find((c) => c.empty_class === 'error')!;
    expect(error).toMatchObject({ jobs: 1, held: 1, merge_rate: 1 });
    const noDiff = report.empty_classes.find((c) => c.empty_class === 'no_diff')!;
    expect(noDiff).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per class before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty_class: 'error', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: true }),
        outcome('B', { empty_class: 'no_diff', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C', { empty_class: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const classLines = lines.filter((l) => l.startsWith('empty_class='));
    expect(classLines).toEqual([
      'empty_class=error jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
      'empty_class=no_diff jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
    ]);
    // Class lines precede the per-job outcome rows; sibling blocks may
    // render between them and the rows.
    const afterClasses = lines.slice(lines.indexOf(classLines[1]!) + 1);
    expect(afterClasses.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded class label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('empty_class=error');
    expect(lines.find((l) => l.startsWith('C '))).toContain('empty_class=unknown');
  });

  it('stays empty when no retained outcome carried a recorded empty-diff classification', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { empty_class: null }), outcome('B', { empty_class: null })],
    }), 100);
    expect(report.empty_classes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('empty_class='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-empty-classes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // no_diff: a clean exit that produced nothing publishable.
      '{"job":"J1","lane":"alpha","event":"finish","empty":true,"exit_code":0,"empty_class":"no_diff","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T01:00:00Z","cost_usd":0.5,"wall_s":120}',
      // error: a nonzero exit — the infrastructure share.
      '{"job":"J2","lane":"alpha","event":"finish","empty":true,"exit_code":1,"empty_class":"error","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":2,"wall_s":900,"ci_first_pass":true}',
      // unknown: no exit status recorded — a capture gap.
      '{"job":"J3","lane":"beta","event":"finish","empty":true,"empty_class":"unknown","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"beta","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      // A productive finish carries no class and joins no cell.
      '{"job":"J4","lane":"beta","event":"finish","empty":false,"exit_code":0,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J4","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // An out-of-vocabulary spelling is skipped by the outcome fold —
      // J5 records no class.
      '{"job":"J5","lane":"beta","event":"finish","empty":true,"exit_code":0,"empty_class":"infra","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J5","lane":"beta","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.empty_classes).toHaveLength(3);
    const byClass = new Map(report.empty_classes.map((c) => [c.empty_class, c]));
    // The classification is episode evidence: J2's error-classified
    // empty finish still tallies after its later merge, and merge_rate
    // carries the realized outcome of the classified cohort.
    expect(byClass.get('no_diff')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    expect(byClass.get('error')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 2, wall_known: 1, wall_s_mean: 900,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    expect(byClass.get('unknown')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });
});
