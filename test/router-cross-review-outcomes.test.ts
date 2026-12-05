import { describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  CROSS_REVIEW_OUTCOMES_MAX_CELLS,
  foldCrossReviewOutcomes,
} from '../src/core/router/cross-review-outcomes.js';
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
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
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
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  };
}

const review = (outcomeWord: 'approve' | 'reject' | 'failed' | 'skipped', at: string | null = '2026-11-01T00:00:00Z') =>
  ({ outcome: outcomeWord, at });

describe('foldCrossReviewOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded review verdict', () => {
    expect(foldCrossReviewOutcomes([])).toEqual([]);
    expect(foldCrossReviewOutcomes([
      outcome('A', { cross_review: null }),
      outcome('B', { cross_review: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per verdict', () => {
    const reviews = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('approve'), merged: true, reverted: null }),
      outcome('B', { cross_review: review('approve'), merged: true, reverted: true }),
      outcome('C', { cross_review: review('approve'), merged: false, reverted: null }),
      outcome('D', { cross_review: review('approve'), merged: null, reverted: null }),
      outcome('E', { cross_review: review('reject'), merged: true, reverted: null }),
    ]);
    expect(reviews).toHaveLength(2);
    const approve = reviews.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({
      verdict: 'approve', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const reject = reviews.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({ jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1 });
    // Largest cell first.
    expect(reviews[0]!.verdict).toBe('approve');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const reviews = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('failed'), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { cross_review: review('failed'), merged: null }),
    ]);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      verdict: 'failed', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('blends every lane, model, tier, repo, class and experiment label recorded under one verdict into a single cell', () => {
    const reviews = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('approve'), lane: 'alpha', model: 'm1', tier: 'work', repo: 'phantom', work_class: 'feature' }),
      outcome('B', { cross_review: review('approve'), lane: 'beta', model: 'm9', tier: 'frontier', repo: 'lexicon', work_class: 'repair', ab: 'EXP-1', arm: 'control' }),
      outcome('C', { cross_review: review('approve'), lane: 'alpha', model: 'm1', tier: 'work', sublane: 'fable' }),
      outcome('D', { cross_review: review('skipped'), lane: 'alpha', model: 'm1', tier: 'work' }),
    ]);
    expect(reviews).toHaveLength(2);
    const approve = reviews.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({ jobs: 3, resolved: 3, held: 3 });
    const skipped = reviews.find((c) => c.verdict === 'skipped')!;
    expect(skipped).toMatchObject({ jobs: 1 });
  });

  it('tallies the recorded empty-finish verdict over its own known count', () => {
    const reviews = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('reject'), empty: true, merged: false }),
      outcome('B', { cross_review: review('reject'), empty: true, merged: null }),
      outcome('C', { cross_review: review('reject'), empty: false, merged: true }),
      outcome('D', { cross_review: review('reject'), empty: null, merged: true }),
      outcome('E', { cross_review: review('approve'), empty: false, merged: true }),
    ]);
    const reject = reviews.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({
      jobs: 4, empty_known: 3, empty: 2, empty_rate: 0.666667,
    });
    const approve = reviews.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({ empty_known: 1, empty: 0, empty_rate: 0 });
  });

  it('orders cells by jobs then verdict deterministically', () => {
    const reviews = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('reject') }),
      outcome('B', { cross_review: review('approve') }),
      outcome('C', { cross_review: review('skipped') }),
      outcome('D', { cross_review: review('approve') }),
      outcome('E', { cross_review: review('failed') }),
    ]);
    expect(reviews.map((c) => c.verdict)).toEqual(['approve', 'failed', 'reject', 'skipped']);
  });

  it('caps the cell list at CROSS_REVIEW_OUTCOMES_MAX_CELLS keeping the largest', () => {
    // The honest vocabulary is the closed four-word set; the cap only
    // bounds a pathological ledger, exercised here with cast labels.
    const reviews = foldCrossReviewOutcomes([
      ...Array.from({ length: CROSS_REVIEW_OUTCOMES_MAX_CELLS + 3 }, (_, i) =>
        outcome(`J${i}`, { cross_review: { outcome: `verdict-${i}` as never, at: null } })),
      outcome('JX', { cross_review: review('approve', null) }),
      outcome('JY', { cross_review: review('approve', null) }),
    ]);
    expect(reviews).toHaveLength(CROSS_REVIEW_OUTCOMES_MAX_CELLS);
    expect(reviews[0]).toMatchObject({ verdict: 'approve', jobs: 2 });
  });
});

describe('router outcomes cross_reviews block', () => {
  it('reports verdicts folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve'), merged: true }),
        outcome('B', { cross_review: review('reject'), merged: false }),
        outcome('C', { cross_review: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.cross_reviews).toHaveLength(2);
    const approve = report.cross_reviews.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const reject = report.cross_reviews.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per verdict cell after the area lines and before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve'), area: 'src/core', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { cross_review: review('approve'), area: 'src/core', merged: false, empty: true }),
        outcome('C', { cross_review: review('reject'), area: 'test/x' }),
        outcome('D', { cross_review: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const reviewLines = lines.filter((l) => l.startsWith('cross_review='));
    expect(reviewLines).toEqual([
      'cross_review=approve jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=1.75 wall_s_mean=450 empty=0.5 (2 known)',
      'cross_review=reject jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Review lines follow the area lines and precede the per-job outcome rows.
    const areaLines = lines.filter((l) => l.startsWith('area='));
    expect(areaLines.length).toBeGreaterThan(0);
    expect(lines.indexOf(reviewLines[0]!)).toBeGreaterThan(lines.indexOf(areaLines[areaLines.length - 1]!));
    expect(lines[lines.indexOf(reviewLines[1]!) + 1]).toContain('merged=');
    // Summary lines are the only lines starting with 'cross_review=' (outcome rows lead with the job id and print cross_review= mid-line).
    expect(lines.filter((l) => l.startsWith('cross_review='))).toHaveLength(2);
  });

  it('stays empty when no retained outcome carried a recorded review verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { cross_review: null }), outcome('B', { cross_review: null })],
    }), 100);
    expect(report.cross_reviews).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('cross_review='))).toBe(false);
  });
});
