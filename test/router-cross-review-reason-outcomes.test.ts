import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS,
  foldCrossReviewReasonOutcomes,
} from '../src/core/router/cross-review-reason-outcomes.js';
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

const review = (
  outcome: 'approve' | 'reject' | 'failed' | 'skipped',
  at: string | null = '2026-11-21T00:00:00Z',
  reasons: string[] | null = null,
) => ({ outcome, at, reasons });

describe('foldCrossReviewReasonOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded reason code', () => {
    expect(foldCrossReviewReasonOutcomes([])).toEqual([]);
    expect(foldCrossReviewReasonOutcomes([
      outcome('A', { cross_review: null }),
      // A recorded verdict with no usable reason list joins no cell —
      // `reasons` null is the unrecorded state, `[]` the recorded-empty
      // one `failed`/`skipped` rows carry.
      outcome('B', { cross_review: review('approve', '2026-11-21T00:00:00Z', null) }),
      outcome('C', { cross_review: review('skipped', '2026-11-21T00:00:00Z', []) }),
      outcome('D', { cross_review: review('reject', '2026-11-21T00:00:00Z', []) }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block and at_known per recorded (verdict, code) pair', () => {
    const cells = foldCrossReviewReasonOutcomes([
      outcome('A', { cross_review: review('approve', '2026-11-21T00:00:00Z', ['correct-and-scoped']), merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { cross_review: review('approve', '2026-11-21T00:00:00Z', ['correct-and-scoped']), merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { cross_review: review('approve', null, ['correct-and-scoped']), merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['missing-tests']), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // The same code under a different verdict is a different cell.
      outcome('E', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['correct-and-scoped']), merged: true }),
      // No recorded review joins no cell.
      outcome('F', { cross_review: null }),
    ]);
    expect(cells).toHaveLength(3);
    const approve = cells.find((c) => c.verdict === 'approve' && c.code === 'correct-and-scoped')!;
    expect(approve).toMatchObject({
      verdict: 'approve', code: 'correct-and-scoped', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      at_known: 2,
    });
    const missing = cells.find((c) => c.code === 'missing-tests')!;
    expect(missing).toMatchObject({
      verdict: 'reject', code: 'missing-tests', jobs: 1,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      at_known: 1,
    });
    const rejectApprove = cells.find((c) => c.verdict === 'reject' && c.code === 'correct-and-scoped')!;
    expect(rejectApprove).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    // Largest cell first.
    expect(cells[0]!.jobs).toBe(3);
  });

  it('joins an outcome once per distinct code however often the review repeated it', () => {
    const cells = foldCrossReviewReasonOutcomes([
      outcome('A', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['missing-tests', 'missing-tests', 'incorrect-logic', 'missing-tests']) }),
    ]);
    expect(cells.map((c) => [c.verdict, c.code, c.jobs])).toEqual([
      ['reject', 'incorrect-logic', 1], ['reject', 'missing-tests', 1],
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldCrossReviewReasonOutcomes([
      outcome('A', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['out-of-scope']), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['out-of-scope']), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      verdict: 'reject', code: 'out-of-scope', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      at_known: 2,
    });
  });

  it('orders cells by jobs then verdict then code deterministically', () => {
    const cells = foldCrossReviewReasonOutcomes([
      outcome('A', { cross_review: review('reject', null, ['missing-tests']) }),
      outcome('B', { cross_review: review('approve', null, ['correct-and-scoped']) }),
      outcome('C', { cross_review: review('reject', null, ['missing-tests']) }),
      outcome('D', { cross_review: review('approve', null, ['correct-and-scoped']) }),
      outcome('E', { cross_review: review('approve', null, ['correct-and-scoped']) }),
      outcome('F', { cross_review: review('reject', null, ['incorrect-logic']) }),
    ]);
    expect(cells.map((c) => [c.verdict, c.code, c.jobs])).toEqual([
      ['approve', 'correct-and-scoped', 3],
      ['reject', 'missing-tests', 2],
      ['reject', 'incorrect-logic', 1],
    ]);
  });

  it('caps the cell list at CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { cross_review: review('reject', null, [`code-${i}`]) }));
    outcomes.push(outcome('JX', { cross_review: review('reject', null, ['code-big']) }));
    outcomes.push(outcome('JY', { cross_review: review('reject', null, ['code-big']) }));
    const cells = foldCrossReviewReasonOutcomes(outcomes);
    expect(cells).toHaveLength(CROSS_REVIEW_REASON_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ verdict: 'reject', code: 'code-big', jobs: 2 });
  });
});

describe('router outcomes cross_review_reasons block', () => {
  it('reports (verdict, code) tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve', '2026-11-21T00:00:00Z', ['correct-and-scoped']), merged: true, reverted: false, empty: true }),
        outcome('B', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['missing-tests']), merged: false }),
        outcome('C', { cross_review: review('approve', null, ['correct-and-scoped']), merged: null, empty: null }),
        outcome('D', { cross_review: review('skipped', '2026-11-21T00:00:00Z', []) }),
        outcome('E', { cross_review: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.cross_review_reasons).toHaveLength(2);
    const approve = report.cross_review_reasons.find((c) => c.verdict === 'approve')!;
    expect(approve).toMatchObject({ code: 'correct-and-scoped', jobs: 2, resolved: 1, held: 1, merge_rate: 1, at_known: 1 });
    const reject = report.cross_review_reasons.find((c) => c.verdict === 'reject')!;
    expect(reject).toMatchObject({ code: 'missing-tests', jobs: 1, resolved: 1, held: 0, merge_rate: 0, at_known: 1 });
  });

  it('renders one text line per (verdict, code) pair before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('reject', '2026-11-21T00:00:00Z', ['incorrect-logic', 'missing-tests']), merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { cross_review: review('approve', '2026-11-21T00:00:00Z', ['correct-and-scoped']), merged: false, empty: null }),
        outcome('C', { cross_review: review('failed', '2026-11-21T00:00:00Z', []) }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('cross_review=') && l.includes('cross_review_reason='));
    expect(blockLines).toEqual([
      'cross_review=approve cross_review_reason=correct-and-scoped jobs=1 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown at_known=1',
      'cross_review=reject cross_review_reason=incorrect-logic jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) at_known=1',
      'cross_review=reject cross_review_reason=missing-tests jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) at_known=1',
    ]);
    // Reason-pair lines render after the per-verdict cross_review=
    // lines and before the per-job outcome rows.
    const afterPairs = lines.slice(lines.indexOf(blockLines[2]!) + 1);
    expect(afterPairs.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded review label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('cross_review=reject@2026-11-21T00:00:00Z');
  });

  it('stays empty when no retained outcome recorded a usable reason list', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { cross_review: review('approve', '2026-11-21T00:00:00Z', null) }),
        outcome('B', { cross_review: review('skipped', '2026-11-21T00:00:00Z', []) }),
        outcome('C', { cross_review: null }),
      ],
    }), 100);
    expect(report.cross_review_reasons).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.includes('cross_review_reason='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and cross-review journal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-xreview-reasons-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // R1 claimed PR 42, drew an approve verdict citing two codes, then merged.
      '{"job":"R1","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"R1","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/42","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // R2 claimed PR 43, drew a reject verdict citing two findings, and closed unmerged.
      '{"job":"R2","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"R2","lane":"codex","phase":"CLOSED","pr_url":"https://github.com/ashlrai/phantom/pull/43","ts":"2026-11-01T01:10:00Z"}',
      // R3 claimed PR 44 and drew a skipped verdict — the producer's
      // recorded-empty reason list joins no cell.
      '{"job":"R3","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/44","ts":"2026-11-01T00:20:00Z"}',
      // R4 claimed PR 48, drew an approve verdict whose reason list
      // carried only off-vocabulary entries — reasons read unrecorded
      // and the job joins no reason cell (its verdict still tallies).
      '{"job":"R4","event":"claim","lane":"codex","repo":"phantom","pr_url":"https://github.com/ashlrai/phantom/pull/48","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"R4","lane":"codex","phase":"MERGED","pr_url":"https://github.com/ashlrai/phantom/pull/48","ts":"2026-11-01T01:30:00Z"}',
      // PR 46 has a review but no jobs outcome claims it: joins nothing.
    ].join('\n'));
    const reviewRow = (pr: number, outcome: string, reasons: string[], at: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      schemaVersion: 1, kind: 'review', at,
      repo: 'ashlrai/phantom', pr,
      prUrl: `https://github.com/ashlrai/phantom/pull/${pr}`,
      reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
      producerPool: 'mac-a', producerFamily: 'openai',
      reviewerPool: 'mac-b', reviewerFamily: 'claude',
      outcome, reasons, failure: null, skippedFor: [], ...extra,
    });
    writeFileSync(join(ashlar, 'fleet', 'cross-review.jsonl'), [
      reviewRow(42, 'approve', ['correct-and-scoped', 'tests-adequate'], '2026-11-01T00:30:00Z'),
      reviewRow(43, 'reject', ['missing-tests', 'incorrect-logic'], '2026-11-01T00:40:00Z'),
      reviewRow(44, 'skipped', [], 'not a time', { skippedFor: ['head-moved'] }),
      reviewRow(48, 'approve', ['not-a-code'], '2026-11-01T00:50:00Z'),
      // A decision row is merge-action evidence, never a review verdict.
      JSON.stringify({
        schemaVersion: 1, kind: 'decision', at: '2026-11-01T00:55:00Z',
        repo: 'ashlrai/phantom', pr: 45, action: 'enable-auto-merge',
      }),
      reviewRow(46, 'approve', ['other'], '2026-11-01T01:00:00Z'),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.cross_review_state).toBe('read');
    // The reasons joined onto each outcome's standing review evidence.
    const byId = new Map(result.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('R1')?.cross_review).toEqual({
      outcome: 'approve', at: '2026-11-01T00:30:00Z', reasons: ['correct-and-scoped', 'tests-adequate'],
    });
    expect(byId.get('R4')?.cross_review).toEqual({
      outcome: 'approve', at: '2026-11-01T00:50:00Z', reasons: null,
    });
    // Four recorded (verdict, code) pairs: R1's two approval codes and
    // R2's two rejection codes; R3's empty list, R4's unrecognizable
    // list and PR 46's unclaimed review join no cell.
    expect(report.cross_review_reasons).toHaveLength(4);
    const byPair = new Map(report.cross_review_reasons.map((c) => [`${c.verdict}${c.code}`, c]));
    expect(byPair.get('approvecorrect-and-scoped')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25, wall_known: 1, wall_s_mean: 900,
      at_known: 1,
    });
    expect(byPair.get('approvetests-adequate')).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    expect(byPair.get('rejectmissing-tests')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0, at_known: 1,
    });
    expect(byPair.get('rejectincorrect-logic')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    expect(report.cross_review_reasons.reduce((n, c) => n + c.jobs, 0)).toBe(4);
    // The verdict block still scores R3/R4 — only the reason block
    // excludes them.
    expect(report.cross_reviews.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
