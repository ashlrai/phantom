import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  LAUNCH_POSTURE_OUTCOMES_MAX_CELLS,
  foldLaunchPostureOutcomes,
} from '../src/core/router/launch-posture-outcomes.js';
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

describe('foldLaunchPostureOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded posture', () => {
    expect(foldLaunchPostureOutcomes([])).toEqual([]);
    expect(foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: null, launch_swap_gb: null }),
      outcome('B', { launch_mem_free_pct: null, launch_swap_gb: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toEqual([]);
  });

  it('bands the recorded figures on the fixed ladders, each running calm to pressured', () => {
    const cells = foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: 100, launch_swap_gb: 0 }),
      outcome('B', { launch_mem_free_pct: 80, launch_swap_gb: 0.9 }),
      outcome('C', { launch_mem_free_pct: 79.9, launch_swap_gb: 1 }),
      outcome('D', { launch_mem_free_pct: 60, launch_swap_gb: 3.9 }),
      outcome('E', { launch_mem_free_pct: 40, launch_swap_gb: 4 }),
      outcome('F', { launch_mem_free_pct: 20, launch_swap_gb: 15.9 }),
      outcome('G', { launch_mem_free_pct: 19.9, launch_swap_gb: 16 }),
      outcome('H', { launch_mem_free_pct: 0, launch_swap_gb: 63.9 }),
      outcome('I', { launch_mem_free_pct: 0, launch_swap_gb: 64 }),
    ]);
    // Every outcome carries both figures, so each joins one mem cell
    // and one swap cell; cells present mem_free_pct first (headroom
    // to pressure), then swap_gb (low debt to high).
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'mem_free_pct:pct_80_100', 'mem_free_pct:pct_60_80', 'mem_free_pct:pct_40_60',
      'mem_free_pct:pct_20_40', 'mem_free_pct:pct_0_20',
      'swap_gb:gb_0_1', 'swap_gb:gb_1_4', 'swap_gb:gb_4_16',
      'swap_gb:gb_16_64', 'swap_gb:gb_64_plus',
    ]);
    expect(cells.map((c) => c.jobs)).toEqual([2, 2, 1, 1, 3, 2, 2, 2, 2, 1]);
    // Boundary values land on the band's inclusive lower edge — 80
    // is headroom, 79.9 the band below; 1 GB is the second swap
    // step, 0.9 stays in the first.
    expect(cells.find((c) => c.band === 'pct_80_100')).toMatchObject({ posture_mean: 90 });
    expect(cells.find((c) => c.band === 'pct_0_20')).toMatchObject({ posture_mean: 6.633333 });
    expect(cells.find((c) => c.band === 'gb_0_1')).toMatchObject({ posture_mean: 0.45 });
    expect(cells.find((c) => c.band === 'gb_64_plus')).toMatchObject({ posture_mean: 64 });
  });

  it('joins an outcome once per recorded signal — a null figure joins no cell for that signal', () => {
    const cells = foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: 90, launch_swap_gb: null }),
      outcome('B', { launch_mem_free_pct: null, launch_swap_gb: 2 }),
      outcome('C', { launch_mem_free_pct: 90, launch_swap_gb: 2 }),
      outcome('D', { launch_mem_free_pct: null, launch_swap_gb: null }),
    ]);
    const mem = cells.filter((c) => c.signal === 'mem_free_pct');
    const swap = cells.filter((c) => c.signal === 'swap_gb');
    expect(mem).toHaveLength(1);
    expect(mem[0]).toMatchObject({ band: 'pct_80_100', jobs: 2, posture_mean: 90 });
    expect(swap).toHaveLength(1);
    expect(swap[0]).toMatchObject({ band: 'gb_1_4', jobs: 2, posture_mean: 2 });
    // D recorded no usable figure for either signal and joins nothing.
    expect(cells.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });

  it('tallies jobs, the merge block and every mean per cell with its own denominator', () => {
    const cells = foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: 85, launch_swap_gb: 0.5, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1, wall_s: 100, empty: false }),
      outcome('B', { launch_mem_free_pct: 82, launch_swap_gb: 0.7, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 300, empty: true }),
      outcome('C', { launch_mem_free_pct: 88, launch_swap_gb: 0.6, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { launch_mem_free_pct: 90, launch_swap_gb: 0.4, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(2);
    const mem = cells.find((c) => c.signal === 'mem_free_pct')!;
    const swap = cells.find((c) => c.signal === 'swap_gb')!;
    for (const cell of [mem, swap]) {
      expect(cell).toMatchObject({
        jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
        ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
        cost_known: 2, cost_usd_mean: 2,
        wall_known: 2, wall_s_mean: 200,
        empty_known: 2, empty: 1, empty_rate: 0.5,
      });
    }
    expect(mem).toMatchObject({ band: 'pct_80_100', posture_known: 4, posture_mean: 86.25 });
    expect(swap).toMatchObject({ band: 'gb_0_1', posture_known: 4, posture_mean: 0.55 });
  });

  it('keeps merge_rate, empty_rate and every mean null when the cohort recorded none', () => {
    const cells = foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: 15, launch_swap_gb: 70, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { launch_mem_free_pct: 10, launch_swap_gb: 80, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(2);
    for (const cell of cells) {
      expect(cell).toMatchObject({
        jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 0, ci_first_pass_rate: null,
        cost_known: 0, cost_usd_mean: null,
        wall_known: 0, wall_s_mean: null,
        empty_known: 0, empty: 0, empty_rate: null,
      });
    }
    expect(cells.find((c) => c.signal === 'mem_free_pct')).toMatchObject({ band: 'pct_0_20', posture_mean: 12.5 });
    expect(cells.find((c) => c.signal === 'swap_gb')).toMatchObject({ band: 'gb_64_plus', posture_mean: 75 });
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldLaunchPostureOutcomes([
      outcome('A', { launch_mem_free_pct: 85, merged: true, reverted: true }),
      outcome('B', { launch_mem_free_pct: 85, merged: true }),
      outcome('C', { launch_mem_free_pct: 85, merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333 });
  });

  it('caps the cell list at LAUNCH_POSTURE_OUTCOMES_MAX_CELLS', () => {
    // The vocabulary is closed at ten cells, so the cap can only bind
    // if a future band growth outgrows it — exercise the bound anyway.
    const outcomes = Array.from({ length: LAUNCH_POSTURE_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { launch_mem_free_pct: (i % 5) * 20 + 10, launch_swap_gb: (i % 5) * 20 }));
    const cells = foldLaunchPostureOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(LAUNCH_POSTURE_OUTCOMES_MAX_CELLS);
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe('router outcomes launch_postures block', () => {
  it('reports posture tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { launch_mem_free_pct: 90, launch_swap_gb: 0.5, merged: true, reverted: false }),
        outcome('B', { launch_mem_free_pct: 10, launch_swap_gb: 80, merged: false }),
        outcome('C', { launch_mem_free_pct: null, launch_swap_gb: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.launch_postures.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'mem_free_pct:pct_80_100', 'mem_free_pct:pct_0_20', 'swap_gb:gb_0_1', 'swap_gb:gb_64_plus',
    ]);
    expect(report.launch_postures[0]).toMatchObject({ jobs: 1, posture_mean: 90, held: 1, merge_rate: 1 });
    expect(report.launch_postures[1]).toMatchObject({ jobs: 1, posture_mean: 10, held: 0, merge_rate: 0 });
    // C recorded no usable figure for either signal and joins no cell.
    expect(report.launch_postures.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });

  it('renders one text line per cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { launch_mem_free_pct: 85, launch_swap_gb: 0.5, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { launch_mem_free_pct: 12, launch_swap_gb: 70, merged: null, empty: null }),
        outcome('C', { launch_mem_free_pct: null, launch_swap_gb: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('posture='));
    expect(blockLines).toEqual([
      'posture=mem_free_pct posture_band=pct_80_100 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) posture_mean=85',
      'posture=mem_free_pct posture_band=pct_0_20 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown posture_mean=12',
      'posture=swap_gb posture_band=gb_0_1 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) posture_mean=0.5',
      'posture=swap_gb posture_band=gb_64_plus jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown posture_mean=70',
    ]);
    // Posture lines precede the per-job outcome rows (other tally blocks may render between).
    const outcomeIdx = lines.findIndex((l) => l.includes(' merged='));
    expect(outcomeIdx).toBeGreaterThan(lines.indexOf(blockLines[blockLines.length - 1]!));
  });

  it('stays empty when no retained outcome carried a recorded posture', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { launch_mem_free_pct: null, launch_swap_gb: null }), outcome('B', { launch_mem_free_pct: null, launch_swap_gb: null })],
    }), 100);
    expect(report.launch_postures).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('posture='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger with launch receipts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-launch-posture-'));
    roots.push(root);
    const runs = join(root, 'runs');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // P1 and P2 launched while the host had headroom and merged.
      '{"job":"P1","event":"launch","lane":"alpha","model":"m1","mem_free_pct":85,"swap_gb":0.5,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"P1","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.5,"wall_s":600,"ci_first_pass":true}',
      '{"job":"P2","event":"launch","lane":"alpha","model":"m1","mem_free_pct":82,"swap_gb":0.7,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"P2","phase":"MERGED","ts":"2026-11-01T01:10:00Z","mergedAt":"2026-11-01T02:10:00Z","cost_usd":2.5,"wall_s":900,"ci_first_pass":false}',
      // P3 launched under memory pressure and closed unmerged.
      '{"job":"P3","event":"launch","lane":"beta","model":"m2","mem_free_pct":12,"swap_gb":70,"ts":"2026-11-01T00:20:00Z"}',
      '{"job":"P3","phase":"CLOSED","ts":"2026-11-01T01:20:00Z"}',
      // P4's launch row recorded no usable readings — joins no cell.
      '{"job":"P4","event":"launch","lane":"gamma","model":"m9","mem_free_pct":null,"swap_gb":null,"ts":"2026-11-01T00:30:00Z"}',
      '{"job":"P4","phase":"MERGED","ts":"2026-11-01T01:30:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: join(root, 'ashlar'), authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.launch_postures.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'mem_free_pct:pct_80_100', 'mem_free_pct:pct_0_20', 'swap_gb:gb_0_1', 'swap_gb:gb_64_plus',
    ]);
    const byKey = new Map(report.launch_postures.map((c) => [`${c.signal}:${c.band}`, c]));
    expect(byKey.get('mem_free_pct:pct_80_100')).toMatchObject({
      jobs: 2, posture_mean: 83.5, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2,
      wall_known: 2, wall_s_mean: 750,
    });
    expect(byKey.get('mem_free_pct:pct_0_20')).toMatchObject({
      jobs: 1, posture_mean: 12, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
    });
    expect(byKey.get('swap_gb:gb_0_1')).toMatchObject({ jobs: 2, posture_mean: 0.6 });
    expect(byKey.get('swap_gb:gb_64_plus')).toMatchObject({ jobs: 1, posture_mean: 70 });
    // P4's launch row recorded null readings — the outcome fold keeps
    // both figures null and the job joins no cell.
    expect(report.outcomes.find((o) => o.job_id === 'P4')?.launch_mem_free_pct).toBeNull();
    expect(report.launch_postures.reduce((n, c) => n + c.jobs, 0)).toBe(6);
  });
});
