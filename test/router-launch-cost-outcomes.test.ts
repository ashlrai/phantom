import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  LAUNCH_COST_OUTCOMES_MAX_CELLS,
  foldLaunchCostOutcomes,
} from '../src/core/router/launch-cost-outcomes.js';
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

/** A recorded probe verdict with its three first-minute figures, as the outcome fold carries them. */
function probe(
  status: 'measured' | 'partial' | 'unknown',
  figures: { procs?: number; meanCpu?: number; peakCpu?: number } = {},
): Partial<RouterOutcome> {
  if (status === 'unknown') {
    return { launch_cost_status: 'unknown', launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null };
  }
  return {
    launch_cost_status: status,
    launch_peak_processes: figures.procs ?? null,
    launch_mean_cpu_pct: figures.meanCpu ?? null,
    launch_peak_cpu_pct: figures.peakCpu ?? null,
  };
}

describe('foldLaunchCostOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded probe figure', () => {
    expect(foldLaunchCostOutcomes([])).toEqual([]);
    expect(foldLaunchCostOutcomes([
      outcome('A', { launch_cost_status: null }),
      outcome('B', { ...probe('unknown'), lane: 'beta' }),
      // A figure-carrying row always records measured or partial under
      // the producer contract; unknown status carries no figures.
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded (signal, band)', () => {
    const cells = foldLaunchCostOutcomes([
      // Calm launch: 3 processes, ~1.25-core mean, ~2-core peak.
      outcome('A', { ...probe('measured', { procs: 3, meanCpu: 125, peakCpu: 200 }), merged: true, ci_first_pass: true, cost_usd: 1, wall_s: 300, empty: false }),
      // Storm launch: 120 processes, sub-core mean, 9-core peak — merged anyway.
      outcome('B', { ...probe('partial', { procs: 120, meanCpu: 50, peakCpu: 900 }), merged: true, ci_first_pass: false, cost_usd: 4, wall_s: 1200, empty: true }),
      // Mid-band launch that closed unmerged.
      outcome('C', { ...probe('measured', { procs: 30, meanCpu: 300, peakCpu: 500 }), merged: false, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded figures join no cell.
      outcome('D', { ...probe('unknown') }),
      outcome('E', { launch_cost_status: null }),
    ]);
    // peak_processes: A→procs_1_4, C→procs_17_64, B→procs_100_plus.
    // mean_cpu_pct: A(125),B(50)→cpu_50_150; C(300)→cpu_150_400.
    // peak_cpu_pct: A(200)→cpu_150_400; C(500)→cpu_400_800; B(900)→cpu_800_plus.
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'peak_processes:procs_1_4',
      'peak_processes:procs_17_64',
      'peak_processes:procs_100_plus',
      'mean_cpu_pct:cpu_50_150',
      'mean_cpu_pct:cpu_150_400',
      'peak_cpu_pct:cpu_150_400',
      'peak_cpu_pct:cpu_400_800',
      'peak_cpu_pct:cpu_800_plus',
    ]);
    const calm = cells.find((c) => c.signal === 'peak_processes' && c.band === 'procs_1_4')!;
    expect(calm).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1,
      wall_known: 1, wall_s_mean: 300,
      empty_known: 1, empty: 0, empty_rate: 0,
      measured: 1, partial: 0,
      figure_known: 1, figure_mean: 3,
    });
    const storm = cells.find((c) => c.signal === 'peak_processes' && c.band === 'procs_100_plus')!;
    expect(storm).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      empty_known: 1, empty: 1, empty_rate: 1,
      measured: 0, partial: 1,
      figure_known: 1, figure_mean: 120,
    });
    // The two calm-ish mean-cpu members share one cell; the mean rides the band.
    const meanCalm = cells.find((c) => c.signal === 'mean_cpu_pct' && c.band === 'cpu_50_150')!;
    expect(meanCalm).toMatchObject({
      jobs: 2, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      measured: 1, partial: 1,
      figure_known: 2, figure_mean: 87.5,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when the cohort recorded none', () => {
    const cells = foldLaunchCostOutcomes([
      outcome('A', { ...probe('measured', { procs: 10, meanCpu: 100, peakCpu: 200 }), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { ...probe('measured', { procs: 12, meanCpu: 110, peakCpu: 210 }), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    // Both land in procs_5_16 for peak_processes; the cpu signals each get their own cells.
    const procs = cells.find((c) => c.signal === 'peak_processes')!;
    expect(procs).toMatchObject({
      band: 'procs_5_16', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      measured: 2, partial: 0,
      figure_known: 2, figure_mean: 11,
    });
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldLaunchCostOutcomes([
      outcome('A', { ...probe('measured', { procs: 3, meanCpu: 100, peakCpu: 150 }), merged: true, reverted: true }),
      outcome('B', { ...probe('measured', { procs: 3, meanCpu: 100, peakCpu: 150 }), merged: true, reverted: null }),
      outcome('C', { ...probe('measured', { procs: 3, meanCpu: 100, peakCpu: 150 }), merged: false }),
      outcome('D', { ...probe('measured', { procs: 3, meanCpu: 100, peakCpu: 150 }), merged: null }),
    ]);
    const procs = cells.find((c) => c.signal === 'peak_processes')!;
    expect(procs).toMatchObject({
      jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('presents cells signal by signal, each ladder calm to pressured', () => {
    const cells = foldLaunchCostOutcomes([
      outcome('A', { ...probe('measured', { procs: 200, meanCpu: 40, peakCpu: 1000 }) }),
      outcome('B', { ...probe('measured', { procs: 2, meanCpu: 900, peakCpu: 30 }) }),
      outcome('C', { ...probe('measured', { procs: 40, meanCpu: 200, peakCpu: 500 }) }),
    ]);
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'peak_processes:procs_1_4',
      'peak_processes:procs_17_64',
      'peak_processes:procs_100_plus',
      'mean_cpu_pct:cpu_0_50',
      'mean_cpu_pct:cpu_150_400',
      'mean_cpu_pct:cpu_800_plus',
      'peak_cpu_pct:cpu_0_50',
      'peak_cpu_pct:cpu_400_800',
      'peak_cpu_pct:cpu_800_plus',
    ]);
    // The vocabulary is closed at three signals on five-band ladders —
    // every honest fold stays under the cap.
    expect(cells.length).toBeLessThanOrEqual(LAUNCH_COST_OUTCOMES_MAX_CELLS);
  });
});

describe('router outcomes launch_costs block', () => {
  it('reports launch costs folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ...probe('measured', { procs: 3, meanCpu: 125, peakCpu: 200 }), merged: true }),
        outcome('B', { ...probe('partial', { procs: 130, meanCpu: 500, peakCpu: 950 }), merged: false }),
        outcome('C', { ...probe('unknown') }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    // A joins three cells (one per signal); B joins three; C joins none.
    expect(report.launch_costs).toHaveLength(6);
    const storm = report.launch_costs.find((c) => c.signal === 'peak_processes' && c.band === 'procs_100_plus')!;
    expect(storm).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, measured: 0, partial: 1, figure_mean: 130 });
    const calm = report.launch_costs.find((c) => c.signal === 'peak_processes' && c.band === 'procs_1_4')!;
    expect(calm).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, measured: 1, partial: 0, figure_mean: 3 });
  });

  it('renders one text line per (signal, band) before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ...probe('measured', { procs: 3, meanCpu: 125, peakCpu: 200 }), merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { ...probe('partial', { procs: 40, meanCpu: 500, peakCpu: 700 }), merged: null, empty: null }),
        outcome('C', { ...probe('unknown') }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const costLines = lines.filter((l) => l.startsWith('signal='));
    expect(costLines).toEqual([
      'signal=peak_processes band=procs_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) figure_mean=3 measured=1 partial=0',
      'signal=peak_processes band=procs_17_64 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=40 measured=0 partial=1',
      'signal=mean_cpu_pct band=cpu_50_150 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) figure_mean=125 measured=1 partial=0',
      'signal=mean_cpu_pct band=cpu_400_800 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=500 measured=0 partial=1',
      'signal=peak_cpu_pct band=cpu_150_400 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) figure_mean=200 measured=1 partial=0',
      'signal=peak_cpu_pct band=cpu_400_800 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=700 measured=0 partial=1',
    ]);
    // Cost lines precede the per-job outcome rows; the other tally
    // blocks may render between them and the rows.
    const afterCosts = lines.slice(lines.indexOf(costLines[costLines.length - 1]!) + 1);
    expect(afterCosts.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded probe labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('launch_cost_status=measured launch_peak_processes=3 launch_mean_cpu_pct=125 launch_peak_cpu_pct=200');
    expect(lines.find((l) => l.startsWith('C '))).toContain('launch_cost_status=unknown launch_peak_processes=unknown');
  });

  it('stays empty when no retained outcome carried a recorded probe figure', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { ...probe('unknown') }), outcome('B', { launch_cost_status: null })],
    }), 100);
    expect(report.launch_costs).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('signal='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and launch-cost journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-launch-costs-'));
    roots.push(root);
    const runs = join(root, 'runs');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // J1 stormed through its first minute and still merged.
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:00:00Z","mergedAt":"2026-11-01T01:00:00Z","cost_usd":2.5,"wall_s":1200,"ci_first_pass":false}',
      // J2 stayed calm, closed unmerged.
      '{"job":"J2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T00:10:00Z"}',
      // J3's probe recorded nothing — unknown status, no figures.
      '{"job":"J3","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:20:00Z","mergedAt":"2026-11-01T01:20:00Z"}',
      // J4 recorded no probe row at all.
      '{"job":"J4","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T00:30:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'launch-cost.jsonl'), [
      // Measured rows key <job>-<12-hex claim hash> — the suffix strips to the job.
      JSON.stringify({
        schema: 'fleet.launch-cost.v1', lane: 'alpha', launchId: 'J1-aaaabbbbcccc',
        startedAt: '2026-11-01T00:00:00Z', windowSeconds: 60,
        sampledSeconds: 60, samples: 60,
        peakProcesses: 140, meanCpuPercentOneCore: 900, peakCpuPercentOneCore: 1400,
        status: 'measured',
      }),
      JSON.stringify({
        schema: 'fleet.launch-cost.v1', lane: 'alpha', launchId: 'J2-ddddeeeeffff',
        startedAt: '2026-11-01T00:10:00Z', windowSeconds: 60,
        sampledSeconds: 30, samples: 6,
        peakProcesses: 3, meanCpuPercentOneCore: 120, peakCpuPercentOneCore: 190,
        status: 'partial',
      }),
      // Unknown probes key the bare job id and carry no metrics.
      JSON.stringify({
        schema: 'fleet.launch-cost.v1', lane: 'alpha', launchId: 'J3',
        startedAt: null, windowSeconds: 60,
        sampledSeconds: 0, samples: 0,
        peakProcesses: null, meanCpuPercentOneCore: null, peakCpuPercentOneCore: null,
        status: 'unknown',
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: join(root, 'ashlar'), authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    const byJob = new Map(result.outcomes.map((o) => [o.job_id, o]));
    expect(byJob.get('J1')).toMatchObject({
      launch_cost_status: 'measured', launch_peak_processes: 140,
      launch_mean_cpu_pct: 900, launch_peak_cpu_pct: 1400,
    });
    expect(byJob.get('J2')).toMatchObject({
      launch_cost_status: 'partial', launch_peak_processes: 3,
      launch_mean_cpu_pct: 120, launch_peak_cpu_pct: 190,
    });
    expect(byJob.get('J3')).toMatchObject({ launch_cost_status: 'unknown', launch_peak_processes: null });
    expect(byJob.get('J4')).toMatchObject({ launch_cost_status: null, launch_peak_processes: null });

    // J1 joins three storm cells; J2 joins three calm cells; J3 and J4 join none.
    expect(report.launch_costs).toHaveLength(6);
    const byCell = new Map(report.launch_costs.map((c) => [`${c.signal}:${c.band}`, c]));
    expect(byCell.get('peak_processes:procs_100_plus')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 1, cost_usd_mean: 2.5, wall_known: 1, wall_s_mean: 1200,
      measured: 1, partial: 0, figure_known: 1, figure_mean: 140,
    });
    expect(byCell.get('peak_processes:procs_1_4')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      measured: 0, partial: 1, figure_known: 1, figure_mean: 3,
    });
    expect(byCell.get('mean_cpu_pct:cpu_800_plus')).toMatchObject({
      jobs: 1, held: 1, figure_mean: 900,
    });
    expect(byCell.get('peak_cpu_pct:cpu_800_plus')).toMatchObject({
      jobs: 1, held: 1, figure_mean: 1400,
    });
    // The unknown-status and unprobed jobs contribute to no cell.
    expect(report.launch_costs.reduce((n, c) => n + c.jobs, 0)).toBe(6);
  });
});
