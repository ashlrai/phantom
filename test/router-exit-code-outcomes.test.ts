import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  EXIT_CODE_OUTCOMES_MAX_CELLS,
  foldExitCodeOutcomes,
} from '../src/core/router/exit-code-outcomes.js';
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

describe('foldExitCodeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded exit status', () => {
    expect(foldExitCodeOutcomes([])).toEqual([]);
    expect(foldExitCodeOutcomes([
      outcome('A', { exit_code: null }),
      outcome('B', { exit_code: null }),
    ])).toEqual([]);
  });

  it('classes every recorded status under the closed four-word derivation', () => {
    const cells = foldExitCodeOutcomes([
      outcome('Z1', { exit_code: 0 }),
      outcome('Z2', { exit_code: 0 }),
      outcome('Z3', { exit_code: 0 }),
      // 124 is the recorded max-runtime kill verdict — checked before
      // the signal range so it never reads as a signal death.
      outcome('T1', { exit_code: 124 }),
      outcome('T2', { exit_code: 124 }),
      // Signal deaths in both recorded shapes: negative returncodes
      // and the shell 128+n convention.
      outcome('S1', { exit_code: -9 }),
      outcome('S2', { exit_code: 143 }),
      outcome('S3', { exit_code: 137 }),
      outcome('S4', { exit_code: 130 }),
      // Every other recorded nonzero status — including 128 itself,
      // which is not a 128+n signal shape.
      outcome('N1', { exit_code: 1 }),
      outcome('N2', { exit_code: 2 }),
      outcome('N3', { exit_code: 128 }),
      outcome('N4', { exit_code: 200 }),
      // No recorded exit status joins no cell.
      outcome('U1', { exit_code: null }),
    ]);
    // nonzero and signal tie on jobs and sort by class name; zero and
    // timeout follow on their own counts.
    expect(cells.map((c) => [c.exit_class, c.jobs])).toEqual([
      ['nonzero', 4], ['signal', 4], ['zero', 3], ['timeout', 2],
    ]);
    // The untallied remainder is the no-recorded-exit cohort.
    expect(cells.reduce((n, c) => n + c.jobs, 0)).toBe(13);
  });

  it('tallies jobs and the outcome block per exit class', () => {
    const cells = foldExitCodeOutcomes([
      outcome('A', { exit_code: 0, merged: true }),
      outcome('B', { exit_code: 0, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { exit_code: 0, merged: true, reverted: true }),
      outcome('D', { exit_code: 124, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { exit_code: 124, merged: true, empty: false }),
    ]);
    expect(cells).toHaveLength(2);
    const zero = cells.find((c) => c.exit_class === 'zero')!;
    expect(zero).toMatchObject({
      exit_class: 'zero', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    const timeout = cells.find((c) => c.exit_class === 'timeout')!;
    expect(timeout).toMatchObject({
      exit_class: 'timeout', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // Largest cell first.
    expect(cells[0]!.exit_class).toBe('zero');
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldExitCodeOutcomes([
      outcome('A', { exit_code: -15, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { exit_code: -15, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      exit_class: 'signal', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts a merge recorded as reverted in resolved, never in held', () => {
    const cells = foldExitCodeOutcomes([
      outcome('A', { exit_code: 1, merged: true, reverted: true }),
      outcome('B', { exit_code: 1, merged: true }),
      outcome('C', { exit_code: 1, merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      exit_class: 'nonzero', jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs descending then class deterministically', () => {
    const cells = foldExitCodeOutcomes([
      outcome('A', { exit_code: 124 }),
      outcome('B', { exit_code: 0 }),
      outcome('C', { exit_code: 0 }),
      outcome('D', { exit_code: -9 }),
      outcome('E', { exit_code: 0 }),
    ]);
    // zero leads on jobs; the 1-job signal and timeout cells tie and
    // sort by class name.
    expect(cells.map((c) => c.exit_class)).toEqual(['zero', 'signal', 'timeout']);
  });

  it('keeps every class the closed derivation admits — the cap bounds growth, never honest cells', () => {
    // The derivation is closed at four classes, so EXIT_CODE_OUTCOMES_MAX_CELLS
    // can never trim real evidence; assert the full vocabulary survives.
    expect(EXIT_CODE_OUTCOMES_MAX_CELLS).toBeGreaterThanOrEqual(4);
    const cells = foldExitCodeOutcomes([
      outcome('A', { exit_code: 0 }),
      outcome('B', { exit_code: 1 }),
      outcome('C', { exit_code: 124 }),
      outcome('D', { exit_code: -9 }),
    ]);
    expect(cells.map((c) => c.exit_class).sort()).toEqual(['nonzero', 'signal', 'timeout', 'zero']);
  });
});

describe('router outcomes exit_codes block', () => {
  it('reports exit_codes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { exit_code: 0, merged: true }),
        outcome('B', { exit_code: 124, merged: false }),
        outcome('C', { exit_code: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.exit_codes).toHaveLength(2);
    const zero = report.exit_codes.find((c) => c.exit_class === 'zero')!;
    expect(zero).toMatchObject({ jobs: 1, held: 1, merge_rate: 1 });
    const timeout = report.exit_codes.find((c) => c.exit_class === 'timeout')!;
    expect(timeout).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per class before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { exit_code: 0, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: true }),
        outcome('B', { exit_code: 124, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C', { exit_code: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    // The per-job outcome rows also print exit_code= — the block lines
    // are the ones carrying exit_class=.
    const blockLines = lines.filter((l) => l.startsWith('exit_class='));
    // Both cells carry one job; 'timeout' sorts before 'zero'.
    expect(blockLines).toEqual([
      'exit_class=timeout jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
      'exit_class=zero jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
    ]);
    const afterClasses = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterClasses.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome recorded an exit status', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { exit_code: null }), outcome('B', { exit_code: null })],
    }), 100);
    expect(report.exit_codes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('exit_class='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-exit-codes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 finished clean and merged.
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:00:00Z","mergedAt":"2026-11-01T01:00:00Z","exit_code":0,"cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // J2 hit the recorded max-runtime kill verdict, then closed unmerged.
      '{"job":"J2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T02:00:00Z","exit_code":124}',
      // J3 died on a signal — the shell 128+n shape.
      '{"job":"J3","lane":"beta","phase":"CLOSED","ts":"2026-11-01T03:00:00Z","exit_code":143,"empty":true}',
      // J4 exited nonzero, merged, then recorded a revert on the
      // standing PR.
      '{"job":"J4","lane":"beta","phase":"MERGED","ts":"2026-11-01T04:00:00Z","mergedAt":"2026-11-01T05:00:00Z","exit_code":2,"pr_url":"https://github.com/o/r/pull/44"}',
      '{"job":"J4","reverted":true,"pr_url":"https://github.com/o/r/pull/44","ts":"2026-11-01T05:30:00Z"}',
      // J5 never recorded an exit status — joins no cell.
      '{"job":"J5","lane":"beta","phase":"CLOSED","ts":"2026-11-01T06:00:00Z"}',
      // J6's newest explicit exit replaces the standing record: the
      // earlier 124 timeout verdict is superseded by the clean 0.
      '{"job":"J6","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T07:00:00Z","exit_code":124}',
      '{"job":"J6","lane":"alpha","phase":"MERGED","ts":"2026-11-01T08:00:00Z","mergedAt":"2026-11-01T09:00:00Z","exit_code":0}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.exit_codes).toHaveLength(4);
    const byClass = new Map(report.exit_codes.map((c) => [c.exit_class, c]));
    expect(byClass.get('zero')).toMatchObject({
      jobs: 2, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
    });
    // CLOSED is a recorded merge verdict of false — resolved counts it,
    // held does not, so the rate is 0 rather than unknown.
    expect(byClass.get('timeout')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    expect(byClass.get('signal')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0, empty_known: 1, empty: 1, empty_rate: 1 });
    expect(byClass.get('nonzero')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
    });
    // J5 joins no cell — six outcomes, four cells, five jobs tallied.
    expect(report.exit_codes.reduce((n, c) => n + c.jobs, 0)).toBe(5);
  });
});
