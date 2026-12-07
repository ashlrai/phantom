import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  DEFER_OUTCOMES_MAX_CELLS,
  foldDeferOutcomes,
} from '../src/core/router/defer-outcomes.js';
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

describe('foldDeferOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a standing keep-queued verdict', () => {
    expect(foldDeferOutcomes([])).toEqual([]);
    expect(foldDeferOutcomes([
      outcome('A', { deferred: null }),
      // A superseded hold reads deferred:false — its standing verdict is
      // "not held", so it joins no cell.
      outcome('B', { deferred: false, defer_reason: 'duplicate-request', defer_repeat_of: 'J0' }),
      outcome('C', { deferred: null, defer_reason: 'recut-in-flight' }),
    ])).toEqual([]);
  });

  it('tallies jobs, coverage and the outcome block per recorded defer reason', () => {
    const cells = foldDeferOutcomes([
      outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J0', merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J9', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: null, merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { deferred: true, defer_reason: 'recut-in-flight', defer_repeat_of: 'RQ-PHX-RECUT1L2', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No standing hold joins no cell.
      outcome('E', { deferred: false, defer_reason: 'duplicate-request' }),
      outcome('F', { deferred: null }),
    ]);
    expect(cells).toHaveLength(2);
    const dup = cells.find((c) => c.reason === 'duplicate-request')!;
    expect(dup).toMatchObject({
      reason: 'duplicate-request', jobs: 3, covered: 2,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const recut = cells.find((c) => c.reason === 'recut-in-flight')!;
    expect(recut).toMatchObject({
      reason: 'recut-in-flight', jobs: 1, covered: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('duplicate-request');
  });

  it('buckets a standing hold with no recorded reason as unlabeled, distinct from missing evidence', () => {
    const cells = foldDeferOutcomes([
      outcome('A', { deferred: true, defer_reason: null, defer_repeat_of: null, merged: true }),
      outcome('B', { deferred: true, defer_reason: null, defer_repeat_of: 'J-self', merged: false }),
      outcome('C', { deferred: true, defer_reason: 'active-attempt', defer_repeat_of: 'C' }),
    ]);
    expect(cells).toHaveLength(2);
    const unlabeled = cells.find((c) => c.reason === 'unlabeled')!;
    expect(unlabeled).toMatchObject({
      reason: 'unlabeled', jobs: 2, covered: 1,
      resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
    });
    expect(cells.find((c) => c.reason === 'active-attempt')).toMatchObject({
      jobs: 1, covered: 1,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldDeferOutcomes([
      outcome('A', { deferred: true, defer_reason: 'files_and_tests_exist', defer_repeat_of: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { deferred: true, defer_reason: 'files_and_tests_exist', defer_repeat_of: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      reason: 'files_and_tests_exist', jobs: 2, covered: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldDeferOutcomes([
      outcome('A', { deferred: true, defer_reason: 'duplicate-request' }),
      outcome('B', { deferred: true, defer_reason: 'active-attempt' }),
      outcome('C', { deferred: true, defer_reason: 'duplicate-request' }),
      outcome('D', { deferred: true, defer_reason: 'recut-in-flight' }),
      outcome('E', { deferred: true, defer_reason: 'recut-in-flight' }),
      outcome('F', { deferred: true, defer_reason: 'recut-in-flight' }),
    ]);
    expect(cells.map((c) => c.reason)).toEqual([
      'recut-in-flight', 'duplicate-request', 'active-attempt',
    ]);
  });

  it('caps the cell list at DEFER_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: DEFER_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { deferred: true, defer_reason: `r-${i}` }));
    outcomes.push(outcome('JX', { deferred: true, defer_reason: 'r-big' }));
    outcomes.push(outcome('JY', { deferred: true, defer_reason: 'r-big' }));
    const cells = foldDeferOutcomes(outcomes);
    expect(cells).toHaveLength(DEFER_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ reason: 'r-big', jobs: 2 });
  });
});

describe('router outcomes defers block', () => {
  it('reports keep-queued holds folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J0', merged: true }),
        outcome('B', { deferred: true, defer_reason: 'files_and_tests_exist', merged: false }),
        outcome('C', { deferred: false }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.defers).toHaveLength(2);
    const dup = report.defers.find((c) => c.reason === 'duplicate-request')!;
    expect(dup).toMatchObject({ jobs: 1, covered: 1, held: 1, merge_rate: 1 });
    const park = report.defers.find((c) => c.reason === 'files_and_tests_exist')!;
    expect(park).toMatchObject({ jobs: 1, covered: 0, held: 0, merge_rate: 0 });
  });

  it('renders one text line per reason before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J0', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { deferred: true, defer_reason: 'recut-in-flight', defer_repeat_of: 'RQ-PHX-RECUT1L2', merged: null, empty: null }),
        outcome('C', { deferred: false }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const deferLines = lines.filter((l) => l.startsWith('defer_reason='));
    expect(deferLines).toEqual([
      'defer_reason=duplicate-request jobs=1 covered=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'defer_reason=recut-in-flight jobs=1 covered=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Defer lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterDefers = lines.slice(lines.indexOf(deferLines[1]!) + 1);
    expect(afterDefers.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded hold labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('deferred=true defer_reason=duplicate-request defer_repeat_of=J0');
    expect(lines.find((l) => l.startsWith('C '))).toContain('deferred=false defer_reason=unknown defer_repeat_of=unknown');
  });

  it('stays empty when no retained outcome stands on a recorded keep-queued verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { deferred: null }), outcome('B', { deferred: false, defer_reason: 'duplicate-request' })],
    }), 100);
    expect(report.defers).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('defer_reason='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-defers-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 merged on an earlier attempt, then a duplicate request held it queued.
      '{"job":"J1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      '{"job":"J1","event":"dispatch_deferred","repo":"phantom","reason":"duplicate-request","repeatOf":"J0","ts":"2026-11-01T03:00:00Z"}',
      // J2 parked by the precheck for a bounded retry; no cover recorded.
      '{"job":"J2","event":"precheck_parked","repo":"phantom","code":13,"reason":"files_and_tests_exist","retry_at":"2026-11-01T04:00:00Z","ts":"2026-11-01T03:30:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T05:00:00Z"}',
      // J3 deferred behind an in-flight recut owner, then merged anyway.
      '{"job":"J3","event":"recut_admission","repo":"phantom","action":"defer","reason":"recut-in-flight","repeatOf":"RQ-PHX-RECUT1L2","ts":"2026-11-01T03:45:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T06:00:00Z","mergedAt":"2026-11-01T07:00:00Z"}',
      // J4's hold was superseded by a later dispatch — it joins no cell.
      '{"job":"J4","event":"dispatch_deferred","repo":"phantom","reason":"active-attempt","repeatOf":"J4","ts":"2026-11-01T03:50:00Z"}',
      '{"job":"J4","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T04:10:00Z"}',
      '{"job":"J4","lane":"claude","phase":"CLOSED","ts":"2026-11-01T08:00:00Z"}',
      // J5 held with no recorded reason — the unlabeled bucket.
      '{"job":"J5","event":"dispatch_deferred","repo":"phantom","ts":"2026-11-01T03:55:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.defers).toHaveLength(4);
    const byReason = new Map(report.defers.map((c) => [c.reason, c]));
    // J1 held for a duplicate yet its earlier attempt merged — the
    // hold cohort's realized yield.
    expect(byReason.get('duplicate-request')).toMatchObject({
      jobs: 1, covered: 1, resolved: 1, held: 1, merge_rate: 1,
    });
    expect(byReason.get('files_and_tests_exist')).toMatchObject({
      jobs: 1, covered: 0, resolved: 1, held: 0, merge_rate: 0,
    });
    expect(byReason.get('recut-in-flight')).toMatchObject({
      jobs: 1, covered: 1, resolved: 1, held: 1, merge_rate: 1,
    });
    // J4's superseded hold and J5's unlabeled hold: J5 tallies under
    // unlabeled, J4 nowhere.
    expect(byReason.get('unlabeled')).toMatchObject({ jobs: 1, covered: 0 });
    expect(byReason.has('active-attempt')).toBe(false);
  });
});
