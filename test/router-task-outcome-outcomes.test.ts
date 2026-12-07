import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  foldTaskOutcomeOutcomes,
  TASK_OUTCOME_OUTCOMES_MAX_CELLS,
} from '../src/core/router/task-outcome-outcomes.js';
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

describe('foldTaskOutcomeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded member word', () => {
    expect(foldTaskOutcomeOutcomes([])).toEqual([]);
    expect(foldTaskOutcomeOutcomes([
      outcome('A', { task_outcome: null }),
      outcome('B', { task_outcome: null }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded member word', () => {
    const cells = foldTaskOutcomeOutcomes([
      outcome('A', { task_outcome: 'done', merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { task_outcome: 'done', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { task_outcome: 'done', merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // A failed member that merged on its solo retry still tallies
      // under failed — the word is the session's verdict, not the
      // job's final state.
      outcome('D', { task_outcome: 'failed', merged: true, reverted: false, empty: null }),
      outcome('E', { task_outcome: 'unreported', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded word joins no cell.
      outcome('F', { task_outcome: null }),
    ]);
    expect(cells).toHaveLength(3);
    const done = cells.find((c) => c.task_outcome === 'done')!;
    expect(done).toMatchObject({
      task_outcome: 'done', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const failed = cells.find((c) => c.task_outcome === 'failed')!;
    expect(failed).toMatchObject({
      task_outcome: 'failed', jobs: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const unreported = cells.find((c) => c.task_outcome === 'unreported')!;
    expect(unreported).toMatchObject({
      task_outcome: 'unreported', jobs: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    // Largest cell first.
    expect(cells[0]!.task_outcome).toBe('done');
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldTaskOutcomeOutcomes([
      outcome('A', { task_outcome: 'skipped', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { task_outcome: 'skipped', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      task_outcome: 'skipped', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then word deterministically', () => {
    const cells = foldTaskOutcomeOutcomes([
      outcome('A', { task_outcome: 'done' }),
      outcome('B', { task_outcome: 'failed' }),
      outcome('C', { task_outcome: 'done' }),
      outcome('D', { task_outcome: 'deferred' }),
      outcome('E', { task_outcome: 'deferred' }),
      outcome('F', { task_outcome: 'deferred' }),
    ]);
    expect(cells.map((c) => c.task_outcome)).toEqual(['deferred', 'done', 'failed']);
  });

  it('caps the cell list at TASK_OUTCOME_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: TASK_OUTCOME_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { task_outcome: `w-${i}` }));
    outcomes.push(outcome('JX', { task_outcome: 'w-big' }));
    outcomes.push(outcome('JY', { task_outcome: 'w-big' }));
    const cells = foldTaskOutcomeOutcomes(outcomes);
    expect(cells).toHaveLength(TASK_OUTCOME_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ task_outcome: 'w-big', jobs: 2 });
  });
});

describe('router outcomes task_outcomes block', () => {
  it('reports member words folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { task_outcome: 'done', merged: true }),
        outcome('B', { task_outcome: 'failed', merged: false }),
        outcome('C', { task_outcome: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.task_outcomes).toHaveLength(2);
    const done = report.task_outcomes.find((c) => c.task_outcome === 'done')!;
    expect(done).toMatchObject({ jobs: 1, held: 1, merge_rate: 1 });
    const failed = report.task_outcomes.find((c) => c.task_outcome === 'failed')!;
    expect(failed).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per word before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { task_outcome: 'done', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { task_outcome: 'unreported', merged: null, empty: null }),
        outcome('C', { task_outcome: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const wordLines = lines.filter((l) => l.startsWith('task_outcome='));
    expect(wordLines).toEqual([
      'task_outcome=done jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'task_outcome=unreported jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Word lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterWords = lines.slice(lines.indexOf(wordLines[1]!) + 1);
    expect(afterWords.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded member word.
    expect(lines.find((l) => l.startsWith('A '))).toContain('task_outcome=done');
    expect(lines.find((l) => l.startsWith('C '))).toContain('task_outcome=unknown');
  });

  it('stays empty when no retained outcome carried a recorded member word', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { task_outcome: null }), outcome('B', { task_outcome: null })],
    }), 100);
    expect(report.task_outcomes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('task_outcome='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-task-outcomes-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // M1 done in the batch session, handed to its own publish, merged.
      '{"job":"M1","event":"batch_claim","batch":"RQ-BATCH-t00001","lane":"claude","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"M1","event":"task_outcome","batch":"RQ-BATCH-t00001","lane":"claude","outcome":"done","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"M1","lane":"claude","phase":"MERGED","ts":"2026-11-01T02:00:00Z","mergedAt":"2026-11-01T03:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // M2 recorded failed and requeued solo — merged anyway on the retry.
      '{"job":"M2","event":"task_outcome","batch":"RQ-BATCH-t00001","lane":"claude","outcome":"failed","ts":"2026-11-01T01:05:00Z"}',
      '{"job":"M2","lane":"claude","phase":"MERGED","ts":"2026-11-01T04:00:00Z","mergedAt":"2026-11-01T05:00:00Z"}',
      // M3 unreported, closed unmerged.
      '{"job":"M3","event":"task_outcome","batch":"RQ-BATCH-t00001","lane":"claude","outcome":"unreported","ts":"2026-11-01T01:10:00Z"}',
      '{"job":"M3","lane":"claude","phase":"CLOSED","ts":"2026-11-01T06:00:00Z"}',
      // S1 solo work records no word and joins no cell.
      '{"job":"S1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T02:30:00Z"}',
      '{"job":"S1","lane":"claude","phase":"MERGED","ts":"2026-11-01T07:00:00Z","mergedAt":"2026-11-01T08:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.task_outcomes).toHaveLength(3);
    const byWord = new Map(report.task_outcomes.map((c) => [c.task_outcome, c]));
    // done and failed cells each hold one resolved merge.
    expect(byWord.get('done')).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    expect(byWord.get('failed')).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    // unreported resolved closed-unmerged: resolved, never held.
    expect(byWord.get('unreported')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    const lines = routerOutcomeLines(report);
    expect(lines.some((l) => l.startsWith('task_outcome=done '))).toBe(true);
    expect(lines.some((l) => l.startsWith('task_outcome=failed '))).toBe(true);
    expect(lines.some((l) => l.startsWith('task_outcome=unreported '))).toBe(true);
  });
});
