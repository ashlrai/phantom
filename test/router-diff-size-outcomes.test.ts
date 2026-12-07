import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  DIFF_SIZE_OUTCOMES_MAX_CELLS,
  foldDiffSizeOutcomes,
} from '../src/core/router/diff-size-outcomes.js';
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

describe('foldDiffSizeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded diff measurement', () => {
    expect(foldDiffSizeOutcomes([])).toEqual([]);
    expect(foldDiffSizeOutcomes([
      outcome('A', { diff_files: null, diff_lines: null }),
      // A recorded file count with no line total still joins a cell —
      // the probe ran and the untracked-files state is recorded.
      outcome('B', { diff_files: 4, diff_lines: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toHaveLength(1);
    expect(foldDiffSizeOutcomes([
      outcome('A', { diff_files: null, diff_lines: null }),
      outcome('B', { diff_files: null, diff_lines: null }),
    ])).toEqual([]);
  });

  it('bands the recorded diff_lines total on the fixed size ladder', () => {
    const cells = foldDiffSizeOutcomes([
      outcome('A', { diff_files: 0, diff_lines: 0, empty: true, merged: true }),
      outcome('B', { diff_files: 1, diff_lines: 1, empty: false, merged: false }),
      outcome('C', { diff_files: 2, diff_lines: 99, empty: false, merged: true }),
      outcome('D', { diff_files: 3, diff_lines: 100, empty: false, merged: true, reverted: true }),
      outcome('E', { diff_files: 4, diff_lines: 499, empty: false, merged: null }),
      outcome('F', { diff_files: 5, diff_lines: 500, empty: false, merged: false }),
      outcome('G', { diff_files: 6, diff_lines: 1999, empty: false, merged: true }),
      outcome('H', { diff_files: 7, diff_lines: 2000, empty: false, merged: null }),
      outcome('I', { diff_files: 8, diff_lines: 5000, empty: false, merged: false }),
    ]);
    expect(cells.map((c) => c.band)).toEqual([
      'lines_0', 'lines_1_99', 'lines_100_499', 'lines_500_1999', 'lines_2000_plus',
    ]);
    expect(cells.map((c) => c.jobs)).toEqual([1, 2, 2, 2, 2]);
    const large = cells.find((c) => c.band === 'lines_2000_plus')!;
    expect(large).toMatchObject({
      band: 'lines_2000_plus', jobs: 2, resolved: 1, held: 0, reverted: 0,
      diff_files_mean: 7.5, files_known: 2,
    });
  });

  it('collects recorded file counts without a line total under unmeasured, sorted last', () => {
    const cells = foldDiffSizeOutcomes([
      outcome('A', { diff_files: 4, diff_lines: null, merged: true }),
      outcome('B', { diff_files: 9, diff_lines: 50, merged: true }),
      outcome('C', { diff_files: 2, diff_lines: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells.map((c) => c.band)).toEqual(['lines_1_99', 'unmeasured']);
    const unmeasured = cells.find((c) => c.band === 'unmeasured')!;
    expect(unmeasured).toMatchObject({
      band: 'unmeasured', jobs: 2, resolved: 1, held: 1, reverted: 0,
      files_known: 2, diff_files_mean: 3,
    });
  });

  it('tallies jobs, the merge block and every mean per band with its own denominator', () => {
    const cells = foldDiffSizeOutcomes([
      outcome('A', { diff_files: 1, diff_lines: 10, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1, wall_s: 100, empty: false }),
      outcome('B', { diff_files: 2, diff_lines: 20, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 300, empty: true }),
      outcome('C', { diff_files: 3, diff_lines: 30, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { diff_files: 4, diff_lines: 40, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'lines_1_99', jobs: 4,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2,
      wall_known: 2, wall_s_mean: 200,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      files_known: 4, diff_files_mean: 2.5,
    });
  });

  it('keeps merge_rate, empty_rate, every mean and diff_files_mean null when nothing recorded them', () => {
    const cells = foldDiffSizeOutcomes([
      outcome('A', { diff_files: null, diff_lines: 10, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { diff_files: null, diff_lines: 10, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'lines_1_99', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      files_known: 0, diff_files_mean: null,
    });
  });

  it('caps the cell list at DIFF_SIZE_OUTCOMES_MAX_CELLS', () => {
    // The vocabulary is closed at six cells, so the cap can only bind
    // if a future band growth outgrows it — exercise the bound anyway.
    const outcomes = Array.from({ length: DIFF_SIZE_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { diff_files: 1, diff_lines: (i % 5) * 600 + 1 }));
    const cells = foldDiffSizeOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(DIFF_SIZE_OUTCOMES_MAX_CELLS);
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe('router outcomes diff_sizes block', () => {
  it('reports diff-size tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { diff_files: 1, diff_lines: 10, merged: true, reverted: false, empty: false }),
        outcome('B', { diff_files: 2, diff_lines: 10, merged: false, empty: true }),
        outcome('C', { diff_files: 5, diff_lines: 3000, merged: null, empty: null }),
        outcome('D', { diff_files: 3, diff_lines: null, merged: true }),
        outcome('E', { diff_files: null, diff_lines: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.diff_sizes.map((c) => c.band)).toEqual([
      'lines_1_99', 'lines_2000_plus', 'unmeasured',
    ]);
    expect(report.diff_sizes[0]).toMatchObject({ jobs: 2, resolved: 2, held: 1, merge_rate: 0.5 });
    expect(report.diff_sizes[2]).toMatchObject({ band: 'unmeasured', jobs: 1, files_known: 1, diff_files_mean: 3 });
    // E recorded no diff measurement and joins no cell.
    expect(report.diff_sizes.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });

  it('renders one text line per band before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { diff_files: 2, diff_lines: 150, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { diff_files: 4, diff_lines: null, merged: null, empty: null }),
        outcome('C', { diff_files: null, diff_lines: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('diff_band='));
    expect(blockLines).toEqual([
      'diff_band=lines_100_499 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) diff_files_mean=2 (1 known)',
      'diff_band=unmeasured jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown diff_files_mean=4 (1 known)',
    ]);
    // Diff-size lines precede the per-job outcome rows; the
    // merge_signals and wall_times blocks may render
    // between them and the rows.
    const afterBands = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterBands.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome recorded a diff measurement', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { diff_files: null, diff_lines: null }), outcome('B', { diff_files: null, diff_lines: null })],
    }), 100);
    expect(report.diff_sizes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('diff_band='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-diff-size-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // D1 finished a small measured diff, then merged.
      '{"job":"D1","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"D1","event":"finish","lane":"codex","ts":"2026-11-01T00:30:00Z","diff_files":2,"diff_lines":40,"empty":false,"wall_s":300,"ci_first_pass":true}',
      '{"job":"D1","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // D2 finished a large measured diff and closed unmerged.
      '{"job":"D2","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"D2","event":"finish","lane":"codex","ts":"2026-11-01T00:40:00Z","diff_files":9,"diff_lines":2400,"empty":false,"wall_s":900,"ci_first_pass":false}',
      '{"job":"D2","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // D3's probe recorded files but untracked files kept the line
      // total unknowable — the unmeasured cell.
      '{"job":"D3","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"D3","event":"finish","lane":"codex","ts":"2026-11-01T00:50:00Z","diff_files":3,"diff_lines":null,"empty":false}',
      // D4 measured an empty diff.
      '{"job":"D4","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"D4","event":"finish","lane":"codex","ts":"2026-11-01T01:00:00Z","diff_files":0,"diff_lines":0,"empty":true}',
      // D5 never reached a finish — no diff measurement, joins no cell.
      '{"job":"D5","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T01:10:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.diff_sizes.map((c) => c.band)).toEqual([
      'lines_0', 'lines_1_99', 'lines_2000_plus', 'unmeasured',
    ]);
    const byBand = new Map(report.diff_sizes.map((c) => [c.band, c]));
    expect(byBand.get('lines_0')).toMatchObject({ jobs: 1, files_known: 1, diff_files_mean: 0 });
    expect(byBand.get('lines_1_99')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 0, wall_known: 1, wall_s_mean: 300,
      empty_known: 1, empty: 0, empty_rate: 0,
      files_known: 1, diff_files_mean: 2,
    });
    expect(byBand.get('lines_2000_plus')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      wall_known: 1, wall_s_mean: 900,
      files_known: 1, diff_files_mean: 9,
    });
    expect(byBand.get('unmeasured')).toMatchObject({ jobs: 1, files_known: 1, diff_files_mean: 3 });
    // D5 recorded no diff measurement and joins no cell.
    expect(report.diff_sizes.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
