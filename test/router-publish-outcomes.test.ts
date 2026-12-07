import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import { foldRouterOutcomes } from '../src/core/router/outcomes.js';
import {
  PUBLISH_OUTCOMES_MAX_CELLS,
  foldPublishOutcomes,
} from '../src/core/router/publish-outcomes.js';
import type { RouterOutcome, RouterOutcomeRead } from '../src/core/router/outcomes.js';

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

describe('foldRouterOutcomes publish verdict join', () => {
  it('folds the publish receipt class and inferred marker onto the job outcome', () => {
    const fold = foldRouterOutcomes([
      '{"job":"P1","event":"publish","lane":"alpha","url":"https://github.com/o/r/pull/1","class":"pr","ts":"2026-11-01T10:00:00Z"}',
      '{"job":"P1","phase":"MERGED","ts":"2026-11-01T11:00:00Z"}',
      '{"job":"P2","event":"publish","class":"empty","inferred":true,"ts":"2026-11-01T10:00:00Z"}',
      '{"job":"P3","event":"publish","class":"abort_secret_shape","ts":"2026-11-01T09:00:00Z"}',
      '{"job":"P3","event":"publish","class":"pr","ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('P1')).toMatchObject({ publish_class: 'pr', publish_inferred: false, merged: true });
    expect(byId.get('P2')).toMatchObject({ publish_class: 'empty', publish_inferred: true, merged: null });
    // The newest recognized publish row supersedes the earlier abort.
    expect(byId.get('P3')).toMatchObject({ publish_class: 'pr', publish_inferred: false });
  });

  it('keeps the standing verdict when a newer publish row records no recognized class', () => {
    const fold = foldRouterOutcomes([
      '{"job":"P4","event":"publish","class":"denied","ts":"2026-11-01T09:00:00Z"}',
      '{"job":"P4","event":"publish","url":"https://github.com/o/r/pull/4","ts":"2026-11-01T10:00:00Z"}',
      // A malformed class skips the row — it neither joins nor erases.
      '{"job":"P5","event":"publish","class":"denied","ts":"2026-11-01T09:00:00Z"}',
      '{"job":"P5","event":"publish","class":"NOT A CLASS!","ts":"2026-11-01T10:00:00Z"}',
      // A class outside the bounded label shape never joins at all.
      '{"job":"P6","event":"publish","class":"PR","ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('P4')).toMatchObject({ publish_class: 'denied', publish_inferred: false });
    expect(byId.get('P5')).toMatchObject({ publish_class: 'denied', publish_inferred: false });
    expect(byId.get('P6')).toMatchObject({ publish_class: null, publish_inferred: null });
  });

  it('never counts the reconciler\'s terminal publish copies or non-publish rows', () => {
    const fold = foldRouterOutcomes([
      // The outcomes reconciler's {event:'publish', outcome:'MERGED'} copy
      // is merge evidence at verdict time — never a second publish, so its
      // class field stays out of the publish verdict.
      '{"job":"P7","event":"publish","outcome":"MERGED","class":"pr","ts":"2026-11-01T10:00:00Z"}',
      // A PUBLISHED phase on any row is the publish claim itself.
      '{"job":"P8","outcome":"PUBLISHED","class":"archived","ts":"2026-11-01T10:00:00Z"}',
      // The published event dialect joins like publish.
      '{"job":"P9","event":"published","class":"unknown","ts":"2026-11-01T10:00:00Z"}',
      // A finish row carrying a class field is not publish evidence.
      '{"job":"P10","event":"finish","class":"pr","phase":"DONE","ts":"2026-11-01T10:00:00Z"}',
    ].join('\n'));
    const byId = new Map(fold.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('P7')).toMatchObject({ merged: true, publish_class: null, publish_inferred: null });
    expect(byId.get('P8')).toMatchObject({ publish_class: 'archived', publish_inferred: false });
    expect(byId.get('P9')).toMatchObject({ publish_class: 'unknown', publish_inferred: false });
    expect(byId.get('P10')).toMatchObject({ publish_class: null, publish_inferred: null });
  });
});

describe('foldPublishOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded publish verdict', () => {
    expect(foldPublishOutcomes([])).toEqual([]);
    expect(foldPublishOutcomes([
      outcome('A', { publish_class: null }),
      outcome('B', { publish_class: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per publish class', () => {
    const cells = foldPublishOutcomes([
      outcome('A', { publish_class: 'pr', merged: true, reverted: null }),
      outcome('B', { publish_class: 'pr', merged: true, reverted: true }),
      outcome('C', { publish_class: 'pr', merged: false, reverted: null }),
      outcome('D', { publish_class: 'pr', merged: null, reverted: null }),
      outcome('E', { publish_class: 'denied', merged: false, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const pr = cells.find((c) => c.publish_class === 'pr')!;
    expect(pr).toMatchObject({
      publish_class: 'pr', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null, inferred: 0,
    });
    const denied = cells.find((c) => c.publish_class === 'denied')!;
    expect(denied).toMatchObject({ jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0 });
    // Largest cell first.
    expect(cells[0]!.publish_class).toBe('pr');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldPublishOutcomes([
      outcome('A', { publish_class: 'abort_secret_shape', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { publish_class: 'abort_secret_shape', merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null, inferred: 0,
    });
  });

  it('counts the reaper-inferred standing publish verdicts inside their class cell', () => {
    const cells = foldPublishOutcomes([
      outcome('A', { publish_class: 'empty', publish_inferred: true, merged: null, empty: true }),
      outcome('B', { publish_class: 'empty', publish_inferred: true, merged: null, empty: true }),
      outcome('C', { publish_class: 'empty', publish_inferred: false, merged: null, empty: false }),
      outcome('D', { publish_class: 'empty', publish_inferred: null, merged: null, empty: null }),
      outcome('E', { publish_class: 'pr', publish_inferred: false }),
    ]);
    const empty = cells.find((c) => c.publish_class === 'empty')!;
    expect(empty).toMatchObject({
      jobs: 4, inferred: 2,
      empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const pr = cells.find((c) => c.publish_class === 'pr')!;
    expect(pr).toMatchObject({ jobs: 1, inferred: 0 });
  });

  it('orders cells by jobs then class deterministically', () => {
    const cells = foldPublishOutcomes([
      outcome('A', { publish_class: 'unknown' }),
      outcome('B', { publish_class: 'pr' }),
      outcome('C', { publish_class: 'archived' }),
      outcome('D', { publish_class: 'pr' }),
      outcome('E', { publish_class: 'empty' }),
    ]);
    expect(cells.map((c) => c.publish_class)).toEqual(['pr', 'archived', 'empty', 'unknown']);
  });

  it('caps the cell list at PUBLISH_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: PUBLISH_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { publish_class: `c-${i}` }));
    outcomes.push(outcome('JX', { publish_class: 'c-big' }));
    outcomes.push(outcome('JY', { publish_class: 'c-big' }));
    const cells = foldPublishOutcomes(outcomes);
    expect(cells).toHaveLength(PUBLISH_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ publish_class: 'c-big', jobs: 2 });
  });
});

describe('router outcomes publishes block', () => {
  it('reports publish classes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { publish_class: 'pr', merged: true }),
        outcome('B', { publish_class: 'denied', merged: false }),
        outcome('C', { publish_class: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.publishes).toHaveLength(2);
    const pr = report.publishes.find((c) => c.publish_class === 'pr')!;
    expect(pr).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const denied = report.publishes.find((c) => c.publish_class === 'denied')!;
    expect(denied).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per publish class before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { publish_class: 'pr', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false, publish_inferred: false }),
        outcome('B', { publish_class: 'empty', publish_inferred: true, merged: null, empty: true }),
        outcome('C', { publish_class: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const publishLines = lines.filter((l) => l.startsWith('publish_class='));
    expect(publishLines).toEqual([
      'publish_class=empty jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) inferred=1',
      'publish_class=pr jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) inferred=0',
    ]);
    // Publish lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterPublishes = lines.slice(lines.indexOf(publishLines[1]!) + 1);
    expect(afterPublishes.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded verdict labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('publish_class=pr publish_inferred=false');
    expect(lines.find((l) => l.startsWith('B '))).toContain('publish_class=empty publish_inferred=true');
    expect(lines.find((l) => l.startsWith('C '))).toContain('publish_class=unknown publish_inferred=unknown');
  });

  it('stays empty when no retained outcome carried a recorded publish verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { publish_class: null }), outcome('B', { publish_class: null })],
    }), 100);
    expect(report.publishes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('publish_class='))).toBe(false);
  });
});
