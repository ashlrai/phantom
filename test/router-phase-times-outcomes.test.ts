import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  PHASE_TIME_OUTCOMES_MAX_CELLS,
  foldPhaseTimesOutcomes,
} from '../src/core/router/phase-times-outcomes.js';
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

describe('foldPhaseTimesOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded phase duration', () => {
    expect(foldPhaseTimesOutcomes([])).toEqual([]);
    expect(foldPhaseTimesOutcomes([
      outcome('A', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null }),
      outcome('B', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toEqual([]);
    // A recorded phase figure joins exactly one cell for that phase;
    // an unrecorded one joins none.
    const cells = foldPhaseTimesOutcomes([
      outcome('A', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null }),
      outcome('B', { queue_wait_s: 100, publish_wait_s: null, ci_wall_s: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ phase: 'queue_wait', band: 'secs_60_299', jobs: 1 });
  });

  it('bands the recorded phase seconds on the fixed duration ladder, ascending inside each phase', () => {
    const cells = foldPhaseTimesOutcomes([
      outcome('A', { queue_wait_s: 0, publish_wait_s: null, ci_wall_s: null }),
      outcome('B', { queue_wait_s: 59, publish_wait_s: null, ci_wall_s: null }),
      outcome('C', { queue_wait_s: 60, publish_wait_s: null, ci_wall_s: null }),
      outcome('D', { queue_wait_s: 299, publish_wait_s: null, ci_wall_s: null }),
      outcome('E', { queue_wait_s: 300, publish_wait_s: null, ci_wall_s: null }),
      outcome('F', { queue_wait_s: 899, publish_wait_s: null, ci_wall_s: null }),
      outcome('G', { queue_wait_s: 900, publish_wait_s: null, ci_wall_s: null }),
      outcome('H', { queue_wait_s: 3599, publish_wait_s: null, ci_wall_s: null }),
      outcome('I', { queue_wait_s: 3600, publish_wait_s: null, ci_wall_s: null }),
      outcome('J', { queue_wait_s: 14399, publish_wait_s: null, ci_wall_s: null }),
      outcome('K', { queue_wait_s: 14400, publish_wait_s: null, ci_wall_s: null }),
      outcome('L', { queue_wait_s: 100000, publish_wait_s: null, ci_wall_s: null }),
    ]);
    expect(cells.map((c) => c.band)).toEqual([
      'secs_0_59', 'secs_60_299', 'secs_300_899', 'secs_900_3599', 'secs_3600_14399', 'secs_14400_plus',
    ]);
    expect(cells.map((c) => c.jobs)).toEqual([2, 2, 2, 2, 2, 2]);
    const overCap = cells.find((c) => c.band === 'secs_14400_plus')!;
    expect(overCap).toMatchObject({
      phase: 'queue_wait', band: 'secs_14400_plus', jobs: 2,
      wait_known: 2, wait_s_mean: 57200,
    });
  });

  it('joins one outcome once per recorded phase and presents cells phase by phase in lifecycle order', () => {
    const cells = foldPhaseTimesOutcomes([
      // All three phases recorded — joins three cells.
      outcome('A', { queue_wait_s: 30, publish_wait_s: 2000, ci_wall_s: 400 }),
      // Only the queue wait recorded — joins one cell.
      outcome('B', { queue_wait_s: 5000, publish_wait_s: null, ci_wall_s: null }),
      // Only CI wall recorded — joins one cell, presented after the waits.
      outcome('C', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: 45 }),
    ]);
    expect(cells.map((c) => `${c.phase}:${c.band}`)).toEqual([
      'queue_wait:secs_0_59',
      'queue_wait:secs_3600_14399',
      'publish_wait:secs_900_3599',
      'ci_wall:secs_0_59',
      'ci_wall:secs_300_899',
    ]);
    // A's three memberships each carry its standing outcome evidence.
    expect(cells[0]).toMatchObject({ jobs: 1, resolved: 1, held: 1, wait_known: 1, wait_s_mean: 30 });
    expect(cells[2]).toMatchObject({ jobs: 1, phase: 'publish_wait', wait_s_mean: 2000 });
    expect(cells[4]).toMatchObject({ jobs: 1, phase: 'ci_wall', band: 'secs_300_899', wait_s_mean: 400 });
  });

  it('tallies jobs, the merge block and every mean per cell with its own denominator', () => {
    const cells = foldPhaseTimesOutcomes([
      outcome('A', { queue_wait_s: 100, publish_wait_s: 100, ci_wall_s: 100, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1, wall_s: 500, empty: false }),
      outcome('B', { queue_wait_s: 150, publish_wait_s: 150, ci_wall_s: 150, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 700, empty: true }),
      outcome('C', { queue_wait_s: 200, publish_wait_s: 200, ci_wall_s: 200, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { queue_wait_s: 250, publish_wait_s: 250, ci_wall_s: 250, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    // Every outcome recorded all three phases in the same band, so
    // each phase presents one secs_60_299 cell with all four members.
    expect(cells).toHaveLength(3);
    for (const cell of cells) {
      expect(cell).toMatchObject({
        band: 'secs_60_299', jobs: 4,
        resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
        ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
        cost_known: 2, cost_usd_mean: 2,
        wall_known: 2, wall_s_mean: 600,
        empty_known: 2, empty: 1, empty_rate: 0.5,
        wait_known: 4,
      });
    }
    expect(cells.map((c) => c.phase)).toEqual(['queue_wait', 'publish_wait', 'ci_wall']);
    // wait_s_mean is the exact in-band mean of that phase's seconds.
    expect(cells.map((c) => c.wait_s_mean)).toEqual([175, 175, 175]);
  });

  it('keeps merge_rate, empty_rate, every mean and wait_s_mean honest when nothing recorded them', () => {
    const cells = foldPhaseTimesOutcomes([
      outcome('A', { queue_wait_s: 100, publish_wait_s: null, ci_wall_s: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { queue_wait_s: 100, publish_wait_s: null, ci_wall_s: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      phase: 'queue_wait', band: 'secs_60_299', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      wait_known: 2, wait_s_mean: 100,
    });
  });

  it('caps the cell list at PHASE_TIME_OUTCOMES_MAX_CELLS', () => {
    // The vocabulary is closed at eighteen cells, so the cap can only
    // bind if a future band or phase growth outgrows it — exercise
    // the bound anyway.
    const outcomes = Array.from({ length: PHASE_TIME_OUTCOMES_MAX_CELLS + 12 }, (_, i) =>
      outcome(`J${i}`, {
        queue_wait_s: (i % 6) * 800 + 10,
        publish_wait_s: (i % 3) * 5000 + 30,
        ci_wall_s: (i % 2) * 20000 + 45,
      }));
    const cells = foldPhaseTimesOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(PHASE_TIME_OUTCOMES_MAX_CELLS);
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe('router outcomes phase_times block', () => {
  it('reports phase-time tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { queue_wait_s: 45, publish_wait_s: 5000, ci_wall_s: null, merged: true, reverted: false, empty: false }),
        outcome('B', { queue_wait_s: 200, publish_wait_s: null, ci_wall_s: 8000, merged: false, empty: true }),
        outcome('C', { queue_wait_s: 20000, publish_wait_s: null, ci_wall_s: null, merged: null, empty: null }),
        outcome('D', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null, merged: true }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.phase_times.map((c) => `${c.phase}:${c.band}`)).toEqual([
      'queue_wait:secs_0_59',
      'queue_wait:secs_60_299',
      'queue_wait:secs_14400_plus',
      'publish_wait:secs_3600_14399',
      'ci_wall:secs_3600_14399',
    ]);
    expect(report.phase_times[0]).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1, wait_s_mean: 45 });
    // D recorded no phase duration and joins no cell.
    const memberships = report.phase_times.reduce((n, c) => n + c.jobs, 0);
    expect(memberships).toBe(5);
  });

  it('renders one text line per cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { queue_wait_s: 150, publish_wait_s: null, ci_wall_s: 5000, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 800, empty: false }),
        outcome('B', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('phase='));
    expect(blockLines).toEqual([
      'phase=queue_wait phase_band=secs_60_299 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=800 wait_s_mean=150 empty=0 (1 known)',
      'phase=ci_wall phase_band=secs_3600_14399 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=800 wait_s_mean=5000 empty=0 (1 known)',
    ]);
    // Phase-time lines precede the per-job outcome rows (other tally blocks may render between).
    const outcomeIdx = lines.findIndex((l) => l.includes(' merged='));
    expect(outcomeIdx).toBeGreaterThan(lines.indexOf(blockLines[1]!));
  });

  it('stays empty when no retained outcome carried a recorded phase duration', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null }), outcome('B', { queue_wait_s: null, publish_wait_s: null, ci_wall_s: null })],
    }), 100);
    expect(report.phase_times).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('phase='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-phase-times-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // Q1 admitted in two minutes, published in thirty seconds, CI in one minute; merged.
      '{"job":"Q1","event":"enqueue","lane":"codex","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"Q1","event":"claim","lane":"codex","ts":"2026-11-01T00:02:00Z"}',
      '{"job":"Q1","event":"finish","lane":"codex","ts":"2026-11-01T00:10:00Z","wall_s":480,"empty":false,"ci_first_pass":true}',
      '{"job":"Q1","event":"publish","lane":"codex","ts":"2026-11-01T00:10:30Z"}',
      '{"job":"Q1","event":"ci_start","lane":"codex","ts":"2026-11-01T00:11:00Z"}',
      '{"job":"Q1","event":"ci_complete","lane":"codex","ts":"2026-11-01T00:12:00Z"}',
      '{"job":"Q1","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      // Q2 starved forty minutes in queue, waited thirty in publish, CI ran sixty-five minutes; closed unmerged.
      '{"job":"Q2","event":"enqueue","lane":"claude","repo":"phantom","ts":"2026-11-01T00:05:00Z"}',
      '{"job":"Q2","event":"claim","lane":"claude","ts":"2026-11-01T00:45:00Z"}',
      '{"job":"Q2","event":"finish","lane":"claude","ts":"2026-11-01T00:50:00Z","wall_s":300,"empty":true,"ci_first_pass":false}',
      '{"job":"Q2","event":"publish","lane":"claude","ts":"2026-11-01T01:20:00Z"}',
      '{"job":"Q2","event":"ci_start","lane":"claude","ts":"2026-11-01T01:25:00Z"}',
      '{"job":"Q2","event":"ci_complete","lane":"claude","ts":"2026-11-01T02:30:00Z"}',
      '{"job":"Q2","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // Q3 waited five hours in queue and merged; no publish or CI evidence recorded.
      '{"job":"Q3","event":"enqueue","lane":"codex","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"Q3","event":"claim","lane":"codex","ts":"2026-11-01T05:10:00Z"}',
      '{"job":"Q3","event":"finish","lane":"codex","ts":"2026-11-01T05:20:00Z","wall_s":600,"empty":false,"ci_first_pass":true}',
      '{"job":"Q3","phase":"MERGED","ts":"2026-11-01T06:00:00Z","mergedAt":"2026-11-01T07:00:00Z"}',
      // Q4 finished but recorded no phase boundaries at all — joins no cell.
      '{"job":"Q4","event":"finish","lane":"claude","ts":"2026-11-01T06:30:00Z","wall_s":120,"empty":false,"ci_first_pass":true}',
      '{"job":"Q4","phase":"CLOSED","ts":"2026-11-01T07:30:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.phase_times.map((c) => `${c.phase}:${c.band}`)).toEqual([
      'queue_wait:secs_60_299',
      'queue_wait:secs_900_3599',
      'queue_wait:secs_14400_plus',
      'publish_wait:secs_0_59',
      'publish_wait:secs_900_3599',
      'ci_wall:secs_60_299',
      'ci_wall:secs_3600_14399',
    ]);
    const byKey = new Map(report.phase_times.map((c) => [`${c.phase}:${c.band}`, c]));
    expect(byKey.get('queue_wait:secs_60_299')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      wall_known: 1, wall_s_mean: 480,
      wait_known: 1, wait_s_mean: 120,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    expect(byKey.get('queue_wait:secs_900_3599')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      wall_known: 1, wall_s_mean: 300,
      wait_known: 1, wait_s_mean: 2400,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    expect(byKey.get('queue_wait:secs_14400_plus')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      wait_known: 1, wait_s_mean: 18000,
    });
    expect(byKey.get('publish_wait:secs_0_59')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, wait_s_mean: 30,
    });
    expect(byKey.get('publish_wait:secs_900_3599')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0, wait_s_mean: 1800,
    });
    expect(byKey.get('ci_wall:secs_60_299')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, wait_s_mean: 60,
    });
    expect(byKey.get('ci_wall:secs_3600_14399')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0, wait_s_mean: 3900,
    });
    // Q4 recorded no phase duration and joins no cell.
    expect(report.phase_times.reduce((n, c) => n + c.jobs, 0)).toBe(7);
  });
});
