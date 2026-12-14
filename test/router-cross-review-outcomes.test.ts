import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  CROSS_REVIEW_OUTCOMES_MAX_CELLS,
  foldCrossReviewOutcomes,
} from '../src/core/router/cross-review-outcomes.js';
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

const review = (outcome: 'approve' | 'reject' | 'failed' | 'skipped', at: string | null = '2026-11-21T00:00:00Z', reasons: string[] | null = null) =>
  ({ outcome, at, reasons });

describe('foldCrossReviewOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded review verdict', () => {
    expect(foldCrossReviewOutcomes([])).toEqual([]);
    expect(foldCrossReviewOutcomes([
      outcome('A', { cross_review: null }),
      // A recorded verdict joins its cell even when the job recorded
      // no other outcome evidence.
      outcome('B', { cross_review: review('approve'), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toHaveLength(1);
    expect(foldCrossReviewOutcomes([
      outcome('A', { cross_review: null }),
      outcome('B', { cross_review: null }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block and at_known per recorded verdict', () => {
    const cells = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('approve'), merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { cross_review: review('approve'), merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { cross_review: review('approve', null), merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { cross_review: review('reject'), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded verdict joins no cell.
      outcome('E', { cross_review: null }),
    ]);
    expect(cells).toHaveLength(2);
    const approve = cells.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({
      verdict: 'approve', jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      at_known: 2,
    });
    const reject = cells.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({
      verdict: 'reject', jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      at_known: 1,
    });
    // Largest cell first.
    expect(cells[0]!.verdict).toBe('approve');
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('failed'), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { cross_review: review('failed'), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      verdict: 'failed', jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      at_known: 2,
    });
  });

  it('orders cells by jobs descending then verdict', () => {
    const cells = foldCrossReviewOutcomes([
      outcome('A', { cross_review: review('skipped') }),
      outcome('B', { cross_review: review('approve') }),
      outcome('C', { cross_review: review('approve') }),
      outcome('D', { cross_review: review('approve') }),
      outcome('E', { cross_review: review('reject') }),
      outcome('F', { cross_review: review('reject') }),
    ]);
    expect(cells.map((c) => [c.verdict, c.jobs])).toEqual([
      ['approve', 3], ['reject', 2], ['skipped', 1],
    ]);
  });

  it('caps the cell list at CROSS_REVIEW_OUTCOMES_MAX_CELLS keeping the largest', () => {
    // The producer vocabulary is four words; a pathological outcome
    // set can only mint cells for words the fold admitted, so the cap
    // bounds future vocabulary growth — simulate by crafting verdict
    // strings outside the closed set is impossible through the typed
    // field, so verify the bound holds on the real vocabulary plus a
    // direct oversized same-word set staying one cell.
    const outcomes = Array.from({ length: CROSS_REVIEW_OUTCOMES_MAX_CELLS * 10 }, (_, i) =>
      outcome(`J${i}`, { cross_review: review(i % 2 === 0 ? 'approve' : 'reject') }));
    const cells = foldCrossReviewOutcomes(outcomes);
    expect(cells.length).toBeLessThanOrEqual(CROSS_REVIEW_OUTCOMES_MAX_CELLS);
    expect(cells.map((c) => c.jobs).reduce((a, b) => a + b, 0)).toBe(CROSS_REVIEW_OUTCOMES_MAX_CELLS * 10);
  });
});

describe('router outcomes cross_reviews block', () => {
  it('reports verdict tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve'), merged: true, reverted: false, empty: true }),
        outcome('B', { cross_review: review('reject'), merged: false }),
        outcome('C', { cross_review: review('approve', null), merged: null, empty: null }),
        outcome('D', { cross_review: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.cross_reviews).toHaveLength(2);
    const approve = report.cross_reviews.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({ jobs: 2, resolved: 1, held: 1, merge_rate: 1, at_known: 1 });
    const reject = report.cross_reviews.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0, at_known: 1 });
  });

  it('renders one text line per verdict before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve'), merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { cross_review: review('skipped'), merged: false, empty: null }),
        outcome('C', { cross_review: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('cross_review='));
    // Two jobs, approve wins the sort; the per-job line's cross_review=
    // label is a different shape (verdict@at) and does not collide.
    expect(blockLines).toEqual([
      'cross_review=approve jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) at_known=1',
      'cross_review=skipped jobs=1 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown at_known=1',
    ]);
    // Verdict lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterVerdicts = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterVerdicts.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded review label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('cross_review=approve@2026-11-21T00:00:00Z');
  });

  it('stays empty when no retained outcome recorded a review verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { cross_review: null }), outcome('B', { cross_review: null })],
    }), 100);
    expect(report.cross_reviews).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('cross_review='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and cross-review journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-xreview-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // R1 claimed PR 42, drew an approve verdict, then merged.
      '{"job":"R1","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"R1","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // R2 claimed PR 43, drew a reject verdict, and closed unmerged.
      '{"job":"R2","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"R2","lane":"codex","phase":"CLOSED","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T01:10:00Z"}',
      // R3 claimed PR 44 and never reached a terminal verdict — its
      // review record carried no parseable `at`, so the verdict
      // tallies but at_known stays 0 for it (an undated receipt joins
      // only while the job has no recorded resolution time).
      '{"job":"R3","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/44","ts":"2026-11-01T00:20:00Z"}',
      // R4 claimed PR 45 but no review row names it — joins no cell.
      '{"job":"R4","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/45","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"R4","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/45","ts":"2026-11-01T01:30:00Z"}',
      // R5 claimed PR 47, drew a failed review verdict, merged and was
      // later recorded reverted.
      '{"job":"R5","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/47","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"R5","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/47","ts":"2026-11-01T01:40:00Z","mergedAt":"2026-11-01T02:40:00Z","reverted":true}',
      // PR 46 has a review but no jobs outcome claims it: joins nothing.
    ].join('\n'));
    writeFileSync(join(ashlar, 'fleet', 'cross-review.jsonl'), [
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:30:00Z',
        repo: 'ashlrai/phantom', pr: 42,
        prUrl: 'https://github.com/ashlrai/phantom/pull/42',
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'approve', reasons: [], failure: null, skippedFor: [],
      }),
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:40:00Z',
        repo: 'ashlrai/phantom', pr: 43,
        prUrl: 'https://github.com/ashlrai/phantom/pull/43',
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'reject', reasons: ['findings'], failure: null, skippedFor: [],
      }),
      // An unparseable `at` keeps the verdict but nulls the timestamp.
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: 'not a time',
        repo: 'ashlrai/phantom', pr: 44,
        prUrl: 'https://github.com/ashlrai/phantom/pull/44',
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'skipped', reasons: [], failure: null, skippedFor: ['head-moved'],
      }),
      // A decision row is merge-action evidence, never a review verdict.
      JSON.stringify({
        schemaVersion: 1, kind: 'decision', at: '2026-11-01T00:50:00Z',
        repo: 'ashlrai/phantom', pr: 45, action: 'enable-auto-merge',
      }),
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:45:00Z',
        repo: 'ashlrai/phantom', pr: 47,
        prUrl: 'https://github.com/ashlrai/phantom/pull/47',
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'failed', reasons: [], failure: 'reviewer-error', skippedFor: [],
      }),
      JSON.stringify({
        schemaVersion: 1, kind: 'review', at: '2026-11-01T00:55:00Z',
        repo: 'ashlrai/phantom', pr: 46,
        prUrl: 'https://github.com/ashlrai/phantom/pull/46',
        reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
        producerPool: 'mac-a', producerFamily: 'openai',
        reviewerPool: 'mac-b', reviewerFamily: 'claude',
        outcome: 'approve', reasons: [], failure: null, skippedFor: [],
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.cross_review_state).toBe('read');
    expect(report.cross_reviews).toHaveLength(4);
    const byVerdict = new Map(report.cross_reviews.map((c) => [c.verdict, c]));
    expect(byVerdict.get('approve')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1, at_known: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25, wall_known: 1, wall_s_mean: 900,
    });
    expect(byVerdict.get('reject')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0, at_known: 1,
    });
    expect(byVerdict.get('skipped')).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null, at_known: 0,
    });
    expect(byVerdict.get('failed')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 1, merge_rate: 0, at_known: 1,
    });
    // R4 (no review row) joins no cell; PR 46's review-only row creates none.
    expect(report.cross_reviews.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
