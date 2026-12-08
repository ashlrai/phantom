import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  WALL_TIME_OUTCOMES_MAX_CELLS,
  foldWallTimeOutcomes,
} from '../src/core/router/wall-time-outcomes.js';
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

describe('foldWallTimeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded wall time', () => {
    expect(foldWallTimeOutcomes([])).toEqual([]);
    expect(foldWallTimeOutcomes([
      outcome('A', { wall_s: null }),
      outcome('B', { wall_s: null, merged: null, ci_first_pass: null, cost_usd: null, empty: null }),
    ])).toEqual([]);
    // A recorded wall joins exactly one cell; an unrecorded one joins none.
    const cells = foldWallTimeOutcomes([
      outcome('A', { wall_s: null }),
      outcome('B', { wall_s: 100 }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ band: 'secs_60_299', jobs: 1 });
  });

  it('bands the recorded wall_s seconds on the fixed duration ladder, ascending', () => {
    const cells = foldWallTimeOutcomes([
      outcome('A', { wall_s: 0 }),
      outcome('B', { wall_s: 59 }),
      outcome('C', { wall_s: 60 }),
      outcome('D', { wall_s: 299 }),
      outcome('E', { wall_s: 300 }),
      outcome('F', { wall_s: 899 }),
      outcome('G', { wall_s: 900 }),
      outcome('H', { wall_s: 3599 }),
      outcome('I', { wall_s: 3600 }),
      outcome('J', { wall_s: 7199 }),
      outcome('K', { wall_s: 7200 }),
      outcome('L', { wall_s: 100000 }),
    ]);
    expect(cells.map((c) => c.band)).toEqual([
      'secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_900_3599', 'secs_3600_7199', 'secs_7200_plus',
    ]);
    expect(cells.map((c) => c.jobs)).toEqual([2, 2, 2, 2, 2, 2]);
    const overCap = cells.find((c) => c.band === 'secs_7200_plus')!;
    expect(overCap).toMatchObject({
      band: 'secs_7200_plus', jobs: 2,
      wall_known: 2, wall_s_mean: 53600,
    });
  });

  it('tallies jobs, the merge block and every mean per band with its own denominator', () => {
    const cells = foldWallTimeOutcomes([
      outcome('A', { wall_s: 100, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1, empty: false }),
      outcome('B', { wall_s: 150, merged: false, ci_first_pass: false, cost_usd: 3, empty: true }),
      outcome('C', { wall_s: 200, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, empty: null }),
      outcome('D', { wall_s: 250, merged: null, ci_first_pass: null, cost_usd: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'secs_60_299', jobs: 4,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2,
      // Every cell member carries a recorded wall_s by construction.
      wall_known: 4, wall_s_mean: 175,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
  });

  it('keeps merge_rate, empty_rate, every mean and wall_s_mean null when nothing recorded them', () => {
    const cells = foldWallTimeOutcomes([
      outcome('A', { wall_s: 100, merged: null, ci_first_pass: null, cost_usd: null, empty: null }),
      outcome('B', { wall_s: 100, merged: null, ci_first_pass: null, cost_usd: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'secs_60_299', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 2, wall_s_mean: 100,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('caps the cell list at WALL_TIME_OUTCOMES_MAX_CELLS', () => {
    // The vocabulary is closed at six cells, so the cap can only bind
    // if a future band growth outgrows it — exercise the bound anyway.
    const outcomes = Array.from({ length: WALL_TIME_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { wall_s: (i % 6) * 800 + 10 }));
    const cells = foldWallTimeOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(WALL_TIME_OUTCOMES_MAX_CELLS);
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe('router outcomes wall_times block', () => {
  it('reports wall-time tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { wall_s: 45, merged: true, reverted: false, empty: false }),
        outcome('B', { wall_s: 200, merged: false, empty: true }),
        outcome('C', { wall_s: 7000, merged: null, empty: null }),
        outcome('D', { wall_s: null, merged: true }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.wall_times.map((c) => c.band)).toEqual([
      'secs_0_59', 'secs_60_299', 'secs_3600_7199',
    ]);
    expect(report.wall_times[0]).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    expect(report.wall_times[1]).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    // D recorded no wall time and joins no cell.
    expect(report.wall_times.reduce((n, c) => n + c.jobs, 0)).toBe(3);
  });

  it('renders one text line per band before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { wall_s: 150, merged: true, ci_first_pass: false, cost_usd: 2, empty: false }),
        outcome('B', { wall_s: 5000, merged: null, ci_first_pass: null, cost_usd: null, empty: null }),
        outcome('C', { wall_s: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('wall_band='));
    expect(blockLines).toEqual([
      'wall_band=secs_60_299 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=150 empty=0 (1 known)',
      'wall_band=secs_3600_7199 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=5000 empty=unknown',
    ]);
    // Wall-time lines precede the per-job outcome rows (other tally blocks may render between).
    const outcomeIdx = lines.findIndex((l) => l.includes(' merged='));
    expect(outcomeIdx).toBeGreaterThan(lines.indexOf(blockLines[1]!));
  });

  it('stays empty when no retained outcome carried a recorded wall time', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { wall_s: null }), outcome('B', { wall_s: null })],
    }), 100);
    expect(report.wall_times).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('wall_band='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-wall-time-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // W1 finished in 45 seconds and merged.
      '{"job":"W1","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"W1","event":"finish","lane":"codex","ts":"2026-11-01T00:00:45Z","wall_s":45,"empty":false,"ci_first_pass":true}',
      '{"job":"W1","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // W2 finished in 200 seconds and closed unmerged.
      '{"job":"W2","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"W2","event":"finish","lane":"codex","ts":"2026-11-01T00:13:20Z","wall_s":200,"empty":false,"ci_first_pass":false}',
      '{"job":"W2","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // W3 finished in 700 seconds and merged.
      '{"job":"W3","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"W3","event":"finish","lane":"claude","ts":"2026-11-01T00:31:40Z","wall_s":700,"empty":false,"ci_first_pass":true}',
      '{"job":"W3","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // W4 ran past the default two-hour cap and merged.
      '{"job":"W4","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"W4","event":"finish","lane":"codex","ts":"2026-11-01T02:35:00Z","wall_s":7500,"empty":false,"ci_first_pass":true}',
      '{"job":"W4","phase":"MERGED","ts":"2026-11-01T03:00:00Z","mergedAt":"2026-11-01T04:00:00Z"}',
      // W5 never reached a finish — no recorded wall, joins no cell.
      '{"job":"W5","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T01:10:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.wall_times.map((c) => c.band)).toEqual([
      'secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_7200_plus',
    ]);
    const byBand = new Map(report.wall_times.map((c) => [c.band, c]));
    expect(byBand.get('secs_0_59')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      wall_known: 1, wall_s_mean: 45,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    expect(byBand.get('secs_60_299')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      wall_known: 1, wall_s_mean: 200,
    });
    expect(byBand.get('secs_300_899')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      wall_known: 1, wall_s_mean: 700,
    });
    expect(byBand.get('secs_7200_plus')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      wall_known: 1, wall_s_mean: 7500,
    });
    // W5 recorded no wall time and joins no cell.
    expect(report.wall_times.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
