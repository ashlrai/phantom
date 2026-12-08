import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import { foldRouterOutcomes } from '../src/core/router/outcomes.js';
import {
  BATCH_SIZE_OUTCOMES_MAX_CELLS,
  foldBatchSizeOutcomes,
} from '../src/core/router/batch-size-outcomes.js';
import type { RouterOutcome, RouterOutcomeRead } from '../src/core/router/outcomes.js';

const SESSION = 'RQ-BATCH-PHANTOM-SRC-CORE-1a2b3c4d';
const SESSION_B = 'RQ-BATCH-PHANTOM-TEST-FIX-5e6f7a8b';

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

describe('foldRouterOutcomes batch_size join', () => {
  it('joins the session row\'s recorded batch_size onto every member outcome through the shared session id', () => {
    const fold = foldRouterOutcomes([
      `{"job":"${SESSION}","event":"launch","lane":"claude","batch_size":4,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"M2","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"M3","event":"task_outcome","batch":"${SESSION}","outcome":"done","ts":"2026-11-01T10:00:00Z"}`,
      `{"job":"S1","event":"launch","lane":"claude","batch_size":null,"ts":"2026-11-01T09:02:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: 4 });
    expect(byId.get('M2')).toMatchObject({ batch: SESSION, batch_size: 4 });
    expect(byId.get('M3')).toMatchObject({ batch: SESSION, batch_size: 4 });
    // The solo launch's explicit null batch_size is not a session row and
    // the job recorded no batch membership — unknown stays null.
    expect(byId.get('S1')).toMatchObject({ batch: null, batch_size: null });
    // The session wrapper itself is infrastructure, never an outcome.
    expect(byId.has(SESSION)).toBe(false);
    expect(fold.session_rows).toBe(1);
  });

  it('takes the newest retained session row\'s count — the finish receipt supersedes the launch receipt', () => {
    const fold = foldRouterOutcomes([
      `{"job":"${SESSION}","event":"launch","batch_size":4,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"${SESSION}","event":"finish","batch_size":3,"wall_s":600,"ts":"2026-11-01T10:00:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: 3 });
  });

  it('joins from a finish receipt alone when the launch row aged out of the retained tail', () => {
    const fold = foldRouterOutcomes([
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"${SESSION}","event":"finish","batch_size":6,"wall_s":600,"ts":"2026-11-01T10:00:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: 6 });
  });

  it('keeps batch_size null when the member\'s batch evidence outlived its session rows', () => {
    const fold = foldRouterOutcomes([
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"${SESSION}","event":"launch","batch_size":"eight","ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"${SESSION}","event":"launch","batch_size":0,"ts":"2026-11-01T09:00:30Z"}`,
      `{"job":"${SESSION}","event":"launch","batch_size":2.5,"ts":"2026-11-01T09:00:45Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    // Every session batch_size was outside the positive safe-integer
    // shape — skipped, never recorded, so the join stays unknown.
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: null });
  });

  it('never lets a non-session row\'s batch_size field join — only the RQ-BATCH-* wrapper\'s own rows count', () => {
    const fold = foldRouterOutcomes([
      `{"job":"M1","event":"launch","batch_size":9,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"${SESSION}","event":"launch","batch_size":4,"ts":"2026-11-01T09:02:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    // M1's own launch row carried a stray batch_size — ignored; only the
    // session wrapper's count joins, and it is the session's 4.
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: 4 });
  });

  it('keeps sessions distinct — each member reads its own session\'s recorded count', () => {
    const fold = foldRouterOutcomes([
      `{"job":"${SESSION}","event":"launch","batch_size":4,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"${SESSION_B}","event":"launch","batch_size":8,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"M2","event":"batch_claim","batch":"${SESSION_B}","ts":"2026-11-01T09:01:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')).toMatchObject({ batch: SESSION, batch_size: 4 });
    expect(byId.get('M2')).toMatchObject({ batch: SESSION_B, batch_size: 8 });
  });

  it('clears batch_size with the standing batch receipt — a later solo claim leaves both null', () => {
    const fold = foldRouterOutcomes([
      `{"job":"${SESSION}","event":"launch","batch_size":4,"ts":"2026-11-01T09:00:00Z"}`,
      `{"job":"M1","event":"batch_claim","batch":"${SESSION}","ts":"2026-11-01T09:01:00Z"}`,
      `{"job":"M1","event":"claim","lane":"claude","ts":"2026-11-01T11:00:00Z"}`,
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('M1')).toMatchObject({ batch: null, batch_size: null });
  });
});

describe('foldBatchSizeOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded batch size', () => {
    expect(foldBatchSizeOutcomes([])).toEqual([]);
    expect(foldBatchSizeOutcomes([
      outcome('A', { batch_size: null }),
      outcome('B', { batch: SESSION, batch_size: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per recorded size', () => {
    const cells = foldBatchSizeOutcomes([
      outcome('A', { batch_size: 4, merged: true, reverted: null }),
      outcome('B', { batch_size: 4, merged: true, reverted: true }),
      outcome('C', { batch_size: 4, merged: false, reverted: null }),
      outcome('D', { batch_size: 4, merged: null, reverted: null }),
      outcome('E', { batch_size: 8, merged: false, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const four = cells.find((c) => c.batch_size === 4)!;
    expect(four).toMatchObject({
      batch_size: 4, jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const eight = cells.find((c) => c.batch_size === 8)!;
    expect(eight).toMatchObject({ jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0 });
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldBatchSizeOutcomes([
      outcome('A', { batch_size: 2, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { batch_size: 2, merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by member count ascending — the size ladder — then jobs', () => {
    const cells = foldBatchSizeOutcomes([
      outcome('A', { batch_size: 8 }),
      outcome('B', { batch_size: 2 }),
      outcome('C', { batch_size: 8 }),
      outcome('D', { batch_size: 4 }),
      outcome('E', { batch_size: 2 }),
    ]);
    expect(cells.map((c) => [c.batch_size, c.jobs])).toEqual([[2, 2], [4, 1], [8, 2]]);
  });

  it('caps the cell list at BATCH_SIZE_OUTCOMES_MAX_CELLS keeping the best-evidenced cells, presented ascending', () => {
    const outcomes = Array.from({ length: BATCH_SIZE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { batch_size: i + 2 }));
    outcomes.push(outcome('JX', { batch_size: 100 }));
    outcomes.push(outcome('JY', { batch_size: 100 }));
    const cells = foldBatchSizeOutcomes(outcomes);
    expect(cells).toHaveLength(BATCH_SIZE_OUTCOMES_MAX_CELLS);
    // The two-job size-100 cell outranks every singleton for the cap and
    // still presents last under the ascending-size order.
    expect(cells[cells.length - 1]).toMatchObject({ batch_size: 100, jobs: 2 });
    const sizes = cells.map((c) => c.batch_size);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
  });
});

describe('router outcomes batch_sizes block', () => {
  it('reports batch sizes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { batch: SESSION, batch_size: 4, merged: true }),
        outcome('B', { batch: SESSION, batch_size: 4, merged: false }),
        outcome('C', { batch_size: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.batch_sizes).toHaveLength(1);
    expect(report.batch_sizes[0]).toMatchObject({
      batch_size: 4, jobs: 2, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
    });
  });

  it('renders one text line per size before the outcome rows and carries batch_size= per job', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { batch: SESSION, batch_size: 4, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { batch: SESSION_B, batch_size: 8, merged: null, empty: true }),
        outcome('C', { batch_size: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const sizeLines = lines.filter((l) => l.startsWith('batch_size='));
    expect(sizeLines).toEqual([
      'batch_size=4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'batch_size=8 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
    ]);
    // Size lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterSizes = lines.slice(lines.indexOf(sizeLines[1]!) + 1);
    expect(afterSizes.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded size label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('batch_size=4');
    expect(lines.find((l) => l.startsWith('B '))).toContain('batch_size=8');
    expect(lines.find((l) => l.startsWith('C '))).toContain('batch_size=unknown');
  });

  it('stays empty when no retained outcome\'s batch session recorded a member count', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { batch_size: null }), outcome('B', { batch: SESSION, batch_size: null })],
    }), 100);
    expect(report.batch_sizes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('batch_size='))).toBe(false);
  });
});
