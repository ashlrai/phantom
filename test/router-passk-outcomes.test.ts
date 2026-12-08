import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  PASSK_OUTCOMES_MAX_CELLS,
  foldPasskOutcomes,
} from '../src/core/router/passk-outcomes.js';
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

describe('foldPasskOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded score', () => {
    expect(foldPasskOutcomes([])).toEqual([]);
    expect(foldPasskOutcomes([
      outcome('A', { passk: null }),
      outcome('B', { passk: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toEqual([]);
  });

  it('bands the recorded passk score on the fixed ladder, floor split from the open-low band', () => {
    const cells = foldPasskOutcomes([
      outcome('A', { passk: 0 }),
      outcome('B', { passk: 0.1 }),
      outcome('C', { passk: 0.24 }),
      outcome('D', { passk: 0.25 }),
      outcome('E', { passk: 0.49 }),
      outcome('F', { passk: 0.5 }),
      outcome('G', { passk: 0.74 }),
      outcome('H', { passk: 0.75 }),
      outcome('I', { passk: 1 }),
    ]);
    expect(cells.map((c) => c.band)).toEqual([
      'score_0', 'score_0_0_25', 'score_0_25_0_50', 'score_0_50_0_75', 'score_0_75_1_00',
    ]);
    expect(cells.map((c) => c.jobs)).toEqual([1, 2, 2, 2, 2]);
    // Boundary values land on the inclusive lower edge of the next band.
    expect(cells.find((c) => c.band === 'score_0_25_0_50')).toMatchObject({ jobs: 2, passk_mean: 0.37 });
    expect(cells.find((c) => c.band === 'score_0_75_1_00')).toMatchObject({ jobs: 2, passk_mean: 0.875 });
  });

  it('joins no cell for a null, non-finite or out-of-range score', () => {
    expect(foldPasskOutcomes([
      outcome('A', { passk: null }),
      outcome('B', { passk: Number.NaN }),
      outcome('C', { passk: Number.POSITIVE_INFINITY }),
      // passPowK is (passes/trials)^k — a value outside [0, 1] is
      // corrupt projection evidence, never guessed onto a band.
      outcome('D', { passk: 1.5 }),
      outcome('E', { passk: -0.1 }),
      outcome('F', { passk: 0.5 }),
    ])).toHaveLength(1);
  });

  it('counts the distinct recorded (lane, model) pairs each cell was looked up under', () => {
    const cells = foldPasskOutcomes([
      outcome('A', { lane: 'alpha', model: 'm1', passk: 0.8 }),
      outcome('B', { lane: 'alpha', model: 'm1', passk: 0.8 }),
      outcome('C', { lane: 'alpha', model: 'm2', passk: 0.8 }),
      outcome('D', { lane: 'beta', model: 'm1', passk: 0.1 }),
      // A synthetic outcome carrying a score with a null half still
      // counts as its recorded pair.
      outcome('E', { lane: null, model: null, passk: 0.1 }),
    ]);
    const high = cells.find((c) => c.band === 'score_0_75_1_00')!;
    expect(high).toMatchObject({ jobs: 3, pairs: 2 });
    const low = cells.find((c) => c.band === 'score_0_0_25')!;
    expect(low).toMatchObject({ jobs: 2, pairs: 2 });
  });

  it('tallies jobs, the merge block, pair breadth and every mean per band with its own denominator', () => {
    const cells = foldPasskOutcomes([
      outcome('A', { lane: 'alpha', model: 'm1', passk: 0.7, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1, wall_s: 100, empty: false }),
      outcome('B', { lane: 'alpha', model: 'm2', passk: 0.65, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 300, empty: true }),
      outcome('C', { lane: 'beta', model: 'm1', passk: 0.6, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { lane: 'beta', model: 'm2', passk: 0.55, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'score_0_50_0_75', jobs: 4, pairs: 4,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2,
      wall_known: 2, wall_s_mean: 200,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      passk_mean: 0.625,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when the cohort recorded none', () => {
    const cells = foldPasskOutcomes([
      outcome('A', { passk: 0.4, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { passk: 0.4, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      band: 'score_0_25_0_50', jobs: 2, pairs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      passk_mean: 0.4,
    });
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldPasskOutcomes([
      outcome('A', { passk: 0.9, merged: true, reverted: true }),
      outcome('B', { passk: 0.9, merged: true }),
      outcome('C', { passk: 0.9, merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333 });
  });

  it('caps the cell list at PASSK_OUTCOMES_MAX_CELLS', () => {
    // The vocabulary is closed at five cells, so the cap can only bind
    // if a future band growth outgrows it — exercise the bound anyway.
    const outcomes = Array.from({ length: PASSK_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { passk: (i % 5) / 10 }));
    const cells = foldPasskOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(PASSK_OUTCOMES_MAX_CELLS);
    expect(cells.length).toBeGreaterThan(0);
  });
});

describe('router outcomes passk_bands block', () => {
  it('reports passk tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', model: 'm1', passk: 0.9, merged: true, reverted: false }),
        outcome('B', { lane: 'beta', model: 'm2', passk: 0, merged: false }),
        outcome('C', { passk: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.passk_bands.map((c) => c.band)).toEqual(['score_0', 'score_0_75_1_00']);
    expect(report.passk_bands[0]).toMatchObject({ jobs: 1, pairs: 1, held: 0, merge_rate: 0 });
    expect(report.passk_bands[1]).toMatchObject({ jobs: 1, pairs: 1, held: 1, merge_rate: 1 });
    // C recorded no score and joins no cell.
    expect(report.passk_bands.reduce((n, c) => n + c.jobs, 0)).toBe(2);
  });

  it('renders one text line per band before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', model: 'm1', passk: 0.9, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { lane: 'beta', model: 'm2', passk: 0.1, merged: null, empty: null }),
        outcome('C', { passk: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('passk_band='));
    expect(blockLines).toEqual([
      'passk_band=score_0_0_25 jobs=1 pairs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown passk_mean=0.1',
      'passk_band=score_0_75_1_00 jobs=1 pairs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) passk_mean=0.9',
    ]);
    // Passk lines precede the per-job outcome rows (other tally blocks may render between).
    const outcomeIdx = lines.findIndex((l) => l.includes(' merged='));
    expect(outcomeIdx).toBeGreaterThan(lines.indexOf(blockLines[blockLines.length - 1]!));
  });

  it('stays empty when no retained outcome carried a recorded score', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { passk: null }), outcome('B', { passk: null })],
    }), 100);
    expect(report.passk_bands).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('passk_band='))).toBe(false);
  });

  it('populates the block end-to-end from real jobs and lane-scores ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-passk-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlar');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'eval', 'passk'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // P1 and P2 ran on the high-scoring pair and merged.
      '{"job":"P1","event":"claim","lane":"alpha","model":"m1","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"P1","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.5,"wall_s":600,"ci_first_pass":true}',
      '{"job":"P2","event":"claim","lane":"alpha","model":"m1","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"P2","phase":"MERGED","ts":"2026-11-01T01:10:00Z","mergedAt":"2026-11-01T02:10:00Z","cost_usd":2.5,"wall_s":900,"ci_first_pass":false}',
      // P3 ran on the eval-floor pair and closed unmerged.
      '{"job":"P3","event":"claim","lane":"beta","model":"m2","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"P3","phase":"CLOSED","ts":"2026-11-01T01:20:00Z"}',
      // P4 ran on a pair the projection never scored — joins no cell.
      '{"job":"P4","event":"claim","lane":"gamma","model":"m9","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"P4","phase":"MERGED","ts":"2026-11-01T01:30:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
    ].join('\n'));
    writeFileSync(join(ashlar, 'eval', 'passk', 'lane-scores.json'), JSON.stringify({
      schema: 'eval.lane-scores.v1',
      generatedAt: '2026-11-01T00:00:00Z',
      reportId: 'passk-test',
      k: 4,
      trials: 32,
      lanes: [
        { lane: 'alpha', model: 'm1', tasks: 4, trials: 32, passes: 24, pass1: 0.75, ci95: null, passAtK: 0.3, passPowK: 0.31640625 },
        { lane: 'beta', model: 'm2', tasks: 4, trials: 32, passes: 0, pass1: 0, ci95: null, passAtK: 0, passPowK: 0 },
      ],
    }));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.eval_state).toBe('healthy');
    expect(report.passk_bands.map((c) => c.band)).toEqual(['score_0', 'score_0_25_0_50']);
    const byBand = new Map(report.passk_bands.map((c) => [c.band, c]));
    expect(byBand.get('score_0')).toMatchObject({
      jobs: 1, pairs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      passk_mean: 0,
    });
    expect(byBand.get('score_0_25_0_50')).toMatchObject({
      jobs: 2, pairs: 1, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2,
      wall_known: 2, wall_s_mean: 750,
      passk_mean: 0.316406,
    });
    // P4's pair carries no projection row — passk stays null, no cell.
    expect(report.passk_bands.reduce((n, c) => n + c.jobs, 0)).toBe(3);
    expect(report.outcomes.find((o) => o.job_id === 'P4')?.passk).toBeNull();
  });
});
