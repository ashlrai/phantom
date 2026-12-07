import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  WORK_CLASS_OUTCOMES_MAX_CELLS,
  foldWorkClassOutcomes,
} from '../src/core/router/work-class-outcomes.js';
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

describe('foldWorkClassOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded class', () => {
    expect(foldWorkClassOutcomes([])).toEqual([]);
    expect(foldWorkClassOutcomes([
      outcome('A', { work_class: null }),
      outcome('B', { work_class: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per class', () => {
    const classes = foldWorkClassOutcomes([
      outcome('A', { work_class: 'feature', merged: true, reverted: null }),
      outcome('B', { work_class: 'feature', merged: true, reverted: true }),
      outcome('C', { work_class: 'feature', merged: false, reverted: null }),
      outcome('D', { work_class: 'feature', merged: null, reverted: null }),
      outcome('E', { work_class: 'repair', merged: true, reverted: null }),
    ]);
    expect(classes).toHaveLength(2);
    const feature = classes.find((c) => c.work_class === 'feature')!;
    expect(feature).toMatchObject({
      work_class: 'feature', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const repair = classes.find((c) => c.work_class === 'repair')!;
    expect(repair).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(classes[0]!.work_class).toBe('feature');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const classes = foldWorkClassOutcomes([
      outcome('A', { work_class: 'docs', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { work_class: 'docs', merged: null }),
    ]);
    expect(classes).toHaveLength(1);
    expect(classes[0]).toMatchObject({
      work_class: 'docs', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('blends every lane, model, tier, repo and experiment label recorded under one class into a single cell', () => {
    const classes = foldWorkClassOutcomes([
      outcome('A', { work_class: 'feature', lane: 'alpha', model: 'm1', tier: 'work', repo: 'phantom' }),
      outcome('B', { work_class: 'feature', lane: 'beta', model: 'm9', tier: 'frontier', repo: 'lexicon', ab: 'EXP-1', arm: 'control' }),
      outcome('C', { work_class: 'feature', lane: 'alpha', model: 'm1', tier: 'work', repo: 'phantom', sublane: 'fable' }),
      outcome('D', { work_class: 'repair', lane: 'alpha', model: 'm1', tier: 'work' }),
    ]);
    expect(classes).toHaveLength(2);
    const feature = classes.find((c) => c.work_class === 'feature')!;
    expect(feature).toMatchObject({ jobs: 3, resolved: 3, held: 3 });
    const repair = classes.find((c) => c.work_class === 'repair')!;
    expect(repair).toMatchObject({ jobs: 1 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const classes = foldWorkClassOutcomes([
      outcome('A', { work_class: 'chore', empty: true, merged: false }),
      outcome('B', { work_class: 'chore', empty: true, merged: null }),
      outcome('C', { work_class: 'chore', empty: false, merged: true }),
      outcome('D', { work_class: 'chore', empty: null, merged: true }),
      outcome('E', { work_class: 'docs', empty: false, merged: true }),
    ]);
    const chore = classes.find((c) => c.work_class === 'chore')!;
    expect(chore).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const docs = classes.find((c) => c.work_class === 'docs')!;
    expect(docs).toMatchObject({ empty_known: 1, empty: 0, empty_rate: 0 });
  });

  it('orders cells by jobs then work_class deterministically', () => {
    const classes = foldWorkClassOutcomes([
      outcome('A', { work_class: 'repair' }),
      outcome('B', { work_class: 'feature' }),
      outcome('C', { work_class: 'docs' }),
      outcome('D', { work_class: 'feature' }),
      outcome('E', { work_class: 'bulk' }),
    ]);
    expect(classes.map((c) => c.work_class)).toEqual(['feature', 'bulk', 'docs', 'repair']);
  });

  it('caps the cell list at WORK_CLASS_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: WORK_CLASS_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { work_class: `class-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { work_class: 'class-big' }));
    outcomes.push(outcome('JY', { work_class: 'class-big' }));
    const classes = foldWorkClassOutcomes(outcomes);
    expect(classes).toHaveLength(WORK_CLASS_OUTCOMES_MAX_CELLS);
    expect(classes[0]).toMatchObject({ work_class: 'class-big', jobs: 2 });
  });
});

describe('router outcomes classes block', () => {
  it('reports classes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { work_class: 'feature', merged: true }),
        outcome('B', { work_class: 'repair', merged: false }),
        outcome('C', { work_class: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.classes).toHaveLength(2);
    const feature = report.classes.find((c) => c.work_class === 'feature')!;
    expect(feature).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const repair = report.classes.find((c) => c.work_class === 'repair')!;
    expect(repair).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per class cell after the repo lines and before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { work_class: 'feature', repo: 'phantom', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { work_class: 'feature', repo: 'phantom', merged: false, empty: true }),
        outcome('C', { work_class: 'docs', repo: 'lexicon' }),
        outcome('D', { work_class: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const classLines = lines.filter((l) => l.startsWith('work_class='));
    expect(classLines).toEqual([
      'work_class=feature jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 empty=0.5 (2 known)',
      'work_class=docs jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Class lines follow the repo lines and precede the per-job outcome
    // rows; the merge_signals and wall_times blocks may render between them and the rows.
    const repoLines = lines.filter((l) => l.startsWith('repo='));
    expect(repoLines).toHaveLength(2);
    expect(lines.indexOf(classLines[0]!)).toBeGreaterThan(lines.indexOf(repoLines[repoLines.length - 1]!));
    const afterClasses = lines.slice(lines.indexOf(classLines[1]!) + 1);
    expect(afterClasses.some((l) => l.includes('merged='))).toBe(true);
    // Class summary lines are the only lines starting with 'work_class=' (outcome rows lead with the job id and print work_class= mid-line).
    expect(lines.filter((l) => l.startsWith('work_class='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded class', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { work_class: null }), outcome('B', { work_class: null })],
    }), 100);
    expect(report.classes).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('work_class='))).toBe(false);
  });
});
