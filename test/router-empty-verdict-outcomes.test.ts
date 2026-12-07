import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  EMPTY_VERDICT_OUTCOMES_MAX_CELLS,
  foldEmptyVerdicts,
} from '../src/core/router/empty-verdict-outcomes.js';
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
    lane_hint: null, lane_override: null, claimed: false,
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
  };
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
  };
}

describe('foldEmptyVerdicts', () => {
  it('returns no cells for an empty set or outcomes whose finish rows never recorded the verdict', () => {
    expect(foldEmptyVerdicts([])).toEqual([]);
    expect(foldEmptyVerdicts([
      outcome('A', { empty: null }),
      outcome('B', { empty: null, diff_files: 4, diff_lines: 40 }),
    ])).toEqual([]);
  });

  it('tallies jobs, merge figures and recorded means per verdict', () => {
    const cells = foldEmptyVerdicts([
      // produced cohort: finishes that recorded a diff.
      outcome('A', { empty: false, merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, diff_files: 4, diff_lines: 40 }),
      outcome('B', { empty: false, merged: true, reverted: true, ci_first_pass: false, cost_usd: 3, wall_s: 900, diff_files: 2, diff_lines: null }),
      outcome('C', { empty: false, merged: false, ci_first_pass: null, cost_usd: null, wall_s: null, diff_files: null, diff_lines: null }),
      // empty cohort: finishes that recorded no publishable diff.
      outcome('D', { empty: true, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, diff_files: 0, diff_lines: 0 }),
      outcome('E', { empty: true, merged: false, ci_first_pass: false, cost_usd: 0.5, wall_s: 300, diff_files: null, diff_lines: null }),
      // No recorded verdict joins no cell.
      outcome('F', { empty: null }),
    ]);
    expect(cells).toHaveLength(2);
    const produced = cells.find((c) => c.verdict === 'produced')!;
    expect(produced).toMatchObject({
      verdict: 'produced', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      diff_known: 2, diff_files_mean: 3, diff_lines_known: 1, diff_lines_mean: 40,
    });
    const empty = cells.find((c) => c.verdict === 'empty')!;
    expect(empty).toMatchObject({
      verdict: 'empty', jobs: 2,
      resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 1, cost_usd_mean: 0.5,
      wall_known: 1, wall_s_mean: 300,
      diff_known: 1, diff_files_mean: 0, diff_lines_known: 1, diff_lines_mean: 0,
    });
    // Largest cell first.
    expect(cells[0]!.verdict).toBe('produced');
  });

  it('keeps every rate and mean null when nothing recorded them', () => {
    const cells = foldEmptyVerdicts([
      outcome('A', { empty: true, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, diff_files: null, diff_lines: null }),
      outcome('B', { empty: true, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, diff_files: null, diff_lines: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      verdict: 'empty', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      diff_known: 0, diff_files_mean: null, diff_lines_known: 0, diff_lines_mean: null,
    });
  });

  it('orders cells by jobs then verdict deterministically and never exceeds the cap', () => {
    const cells = foldEmptyVerdicts([
      outcome('A', { empty: false }),
      outcome('B', { empty: true }),
      outcome('C', { empty: false }),
      outcome('D', { empty: true }),
      outcome('E', { empty: true }),
    ]);
    expect(cells.map((c) => c.verdict)).toEqual(['empty', 'produced']);
    expect(cells.length).toBeLessThanOrEqual(EMPTY_VERDICT_OUTCOMES_MAX_CELLS);
  });
});

describe('router outcomes empty_verdicts block', () => {
  it('reports verdict cohorts folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty: false, merged: true }),
        outcome('B', { empty: true, merged: false }),
        outcome('C', { empty: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.empty_verdicts).toHaveLength(2);
    const produced = report.empty_verdicts.find((c) => c.verdict === 'produced')!;
    expect(produced).toMatchObject({ jobs: 1, held: 1, merge_rate: 1 });
    const empty = report.empty_verdicts.find((c) => c.verdict === 'empty')!;
    expect(empty).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per verdict before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty: false, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, diff_files: 5, diff_lines: 50 }),
        outcome('B', { empty: true, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, diff_files: null, diff_lines: null }),
        outcome('C', { empty: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const verdictLines = lines.filter((l) => l.startsWith('empty_verdict='));
    // Equal job counts sort by verdict ascending: empty before produced.
    expect(verdictLines).toEqual([
      'empty_verdict=empty jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown diff_files_mean=unknown diff_lines_mean=unknown',
      'empty_verdict=produced jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 diff_files_mean=5 diff_lines_mean=50',
    ]);
    // Verdict lines precede the per-job outcome rows.
    const afterVerdicts = lines.slice(lines.indexOf(verdictLines[1]!) + 1);
    expect(afterVerdicts.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the recorded verdict label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('empty=false');
    expect(lines.find((l) => l.startsWith('C '))).toContain('empty=unknown');
  });

  it('stays empty when no retained outcome recorded the finish verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { empty: null }), outcome('B', { empty: null })],
    }), 100);
    expect(report.empty_verdicts).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('empty_verdict='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-empty-verdicts-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 produced a diff and merged.
      '{"job":"J1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","event":"finish","exit_code":0,"empty":false,"diff_files":6,"diff_lines":120,"ts":"2026-11-01T01:00:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T02:00:00Z","mergedAt":"2026-11-01T03:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // J2 finished empty and closed unmerged.
      '{"job":"J2","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","event":"finish","exit_code":0,"empty":true,"diff_files":0,"diff_lines":0,"ts":"2026-11-01T01:10:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T04:00:00Z","cost_usd":0.5,"wall_s":300,"ci_first_pass":false}',
      // J3 produced a diff, merged, then the merge was reverted.
      '{"job":"J3","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"J3","event":"finish","exit_code":0,"empty":false,"diff_files":3,"diff_lines":45,"ts":"2026-11-01T01:20:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T02:20:00Z","mergedAt":"2026-11-01T03:20:00Z","reverted":true,"cost_usd":2,"wall_s":600,"ci_first_pass":true}',
      // J4 never recorded the verdict — joins no cell.
      '{"job":"J4","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"claude","phase":"CLOSED","ts":"2026-11-01T05:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.empty_verdicts).toHaveLength(2);
    const byVerdict = new Map(report.empty_verdicts.map((c) => [c.verdict, c]));
    expect(byVerdict.get('produced')).toMatchObject({
      jobs: 2, resolved: 2, held: 1, reverted: 1, merge_rate: 0.5,
      ci_first_pass_known: 2, ci_first_pass_rate: 1,
      cost_known: 2, cost_usd_mean: 1.625,
      wall_known: 2, wall_s_mean: 750,
      diff_known: 2, diff_files_mean: 4.5, diff_lines_known: 2, diff_lines_mean: 82.5,
    });
    expect(byVerdict.get('empty')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 1, cost_usd_mean: 0.5,
      wall_known: 1, wall_s_mean: 300,
      diff_known: 1, diff_files_mean: 0, diff_lines_known: 1, diff_lines_mean: 0,
    });
  });
});
