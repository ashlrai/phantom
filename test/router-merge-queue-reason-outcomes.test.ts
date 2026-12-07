import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS,
  foldMergeQueueReasonOutcomes,
} from '../src/core/router/merge-queue-reason-outcomes.js';
import {
  readRouterOutcomes,
  type MergeQueueEvidence,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function queue(over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence {
  return {
    events: 0, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 0, check_observations: 0,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null, ...over,
  };
}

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

describe('foldMergeQueueReasonOutcomes', () => {
  it('returns no cells for an empty set or outcomes without recorded merge-queue blocks', () => {
    expect(foldMergeQueueReasonOutcomes([])).toEqual([]);
    expect(foldMergeQueueReasonOutcomes([
      outcome('A', { merge_queue: null }),
      // Merge-queue evidence with no blocked row is the unblocked
      // cohort — it joins no cell.
      outcome('B', { merge_queue: queue({ events: 3, checks_passed: 1, check_observations: 2 }) }),
      outcome('C', { merge_queue: queue({ events: 1, blocked_reasons: [] }) }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block and the friction mix per recorded blocker reason', () => {
    const cells = foldMergeQueueReasonOutcomes([
      outcome('A', {
        merge_queue: queue({
          events: 6, blocked_reasons: ['required_checks', 'review'], conflicts: 1,
          check_failures: 2, required_check_failures: 1, check_observations: 4,
          retries: 1, retry_failures: 0, recuts: 0, checks_passed: 1,
        }),
        merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      }),
      outcome('B', {
        merge_queue: queue({
          events: 4, blocked_reasons: ['required_checks'], conflicts: 0,
          check_failures: 1, check_observations: 2, retries: 0, recuts: 1,
        }),
        merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      }),
      outcome('C', {
        merge_queue: queue({
          events: 2, blocked_reasons: ['required_checks', 'conflict'],
          conflicts: 2, check_failures: 0, retries: 1, recuts: 0,
        }),
        merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // No recorded block joins no cell.
      outcome('D', { merge_queue: queue({ events: 2, checks_passed: 1 }) }),
      outcome('E', { merge_queue: null }),
    ]);
    expect(cells).toHaveLength(3);
    const required = cells.find((c) => c.reason === 'required_checks')!;
    expect(required).toMatchObject({
      reason: 'required_checks', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      conflicts: 2, check_failures: 2, retries: 2, recuts: 1,
    });
    // A joins each distinct reason once: review sees only A, conflict
    // sees A and C.
    expect(cells.find((c) => c.reason === 'review')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      conflicts: 1, check_failures: 1, retries: 1, recuts: 0,
    });
    expect(cells.find((c) => c.reason === 'conflict')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
      conflicts: 1, check_failures: 0, retries: 1, recuts: 0,
    });
    // Largest cell first.
    expect(cells[0]!.reason).toBe('required_checks');
  });

  it('joins each distinct reason once even if a record repeats one', () => {
    const cells = foldMergeQueueReasonOutcomes([
      outcome('A', { merge_queue: queue({ blocked_reasons: ['review', 'review', 'queue'] }) }),
    ]);
    expect(cells.map((c) => [c.reason, c.jobs])).toEqual([['queue', 1], ['review', 1]]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldMergeQueueReasonOutcomes([
      outcome('A', {
        merge_queue: queue({ blocked_reasons: ['other'] }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        merge_queue: queue({ blocked_reasons: ['other'] }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      reason: 'other', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      conflicts: 0, check_failures: 0, retries: 0, recuts: 0,
    });
  });

  it('orders cells by jobs then reason deterministically', () => {
    const cells = foldMergeQueueReasonOutcomes([
      outcome('A', { merge_queue: queue({ blocked_reasons: ['review'] }) }),
      outcome('B', { merge_queue: queue({ blocked_reasons: ['required_checks'] }) }),
      outcome('C', { merge_queue: queue({ blocked_reasons: ['review', 'required_checks'] }) }),
      outcome('D', { merge_queue: queue({ blocked_reasons: ['conflict'] }) }),
    ]);
    expect(cells.map((c) => [c.reason, c.jobs])).toEqual([
      ['required_checks', 2], ['review', 2], ['conflict', 1],
    ]);
  });

  it('caps the cell list at MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const reasons = ['queue', 'review', 'conflict', 'required_checks', 'other'];
    const outcomes = Array.from({ length: MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { merge_queue: queue({ blocked_reasons: [`r-${i}`] }) }));
    for (const reason of reasons) {
      outcomes.push(outcome(`K-${reason}`, { merge_queue: queue({ blocked_reasons: [reason] }) }));
      outcomes.push(outcome(`L-${reason}`, { merge_queue: queue({ blocked_reasons: [reason] }) }));
    }
    const cells = foldMergeQueueReasonOutcomes(outcomes);
    expect(cells).toHaveLength(MERGE_QUEUE_REASON_OUTCOMES_MAX_CELLS);
    // The five producer reasons each carry two jobs and outrank the
    // one-job synthetic cells.
    expect(cells.filter((c) => reasons.includes(c.reason))).toHaveLength(5);
    expect(cells.every((c) => c.jobs >= 1)).toBe(true);
    expect(cells[0]!.jobs).toBe(2);
  });
});

describe('router outcomes merge_queue_reasons block', () => {
  it('reports blocked PRs folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { merge_queue: queue({ blocked_reasons: ['required_checks'], check_failures: 1 }), merged: true, ci_first_pass: true }),
        outcome('B', { merge_queue: queue({ blocked_reasons: ['review', 'required_checks'] }), merged: false }),
        outcome('C', { merge_queue: queue({ checks_passed: 1 }) }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.merge_queue_reasons).toHaveLength(2);
    const required = report.merge_queue_reasons.find((c) => c.reason === 'required_checks')!;
    expect(required).toMatchObject({ jobs: 2, held: 1, merge_rate: 0.5, check_failures: 1 });
    const review = report.merge_queue_reasons.find((c) => c.reason === 'review')!;
    expect(review).toMatchObject({ jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per reason before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          merge_queue: queue({
            blocked_reasons: ['conflict', 'required_checks'], conflicts: 1,
            check_failures: 2, retries: 1, recuts: 0,
          }),
          merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false,
        }),
        outcome('B', { merge_queue: queue({ blocked_reasons: ['queue'] }), merged: null, empty: null }),
        outcome('C', { merge_queue: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const mqLines = lines.filter((l) => l.startsWith('merge_queue_reason='));
    expect(mqLines).toEqual([
      'merge_queue_reason=conflict jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) conflicts=1 check_failures=1 retries=1 recuts=0',
      'merge_queue_reason=queue jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown conflicts=0 check_failures=0 retries=0 recuts=0',
      'merge_queue_reason=required_checks jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) conflicts=1 check_failures=1 retries=1 recuts=0',
    ]);
    // Blocker lines precede the per-job outcome rows.
    expect(lines.findIndex((l) => l.includes('merged='))).toBeGreaterThan(lines.indexOf(mqLines[2]!));
    // The per-job line still carries the folded merge_queue record.
    expect(lines.find((l) => l.startsWith('A '))).toContain('merge_queue=events:0,blocked:[conflict,required_checks]');
  });

  it('stays empty when no retained outcome recorded a merge-queue block', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { merge_queue: null }),
        outcome('B', { merge_queue: queue({ events: 2, checks_passed: 1, blocked_reasons: [] }) }),
      ],
    }), 100);
    expect(report.merge_queue_reasons).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('merge_queue_reason='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and merge-events tail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-mq-reasons-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 merged after its PR was blocked on required checks and a
      // review hold, with a conflict and a failed required check.
      '{"job":"J1","event":"launch","lane":"claude","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","event":"publish","jobId":"J1","prUrl":"https://github.com/ashlrai/phantom/pull/101","outcome":"MERGED","mergedAt":"2026-11-01T02:00:00Z","ts":"2026-11-01T02:01:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":false}',
      // J2 closed unmerged; its PR was blocked on the queue itself.
      '{"job":"J2","event":"launch","lane":"claude","repo":"phantom","ts":"2026-11-01T03:00:00Z"}',
      '{"job":"J2","event":"publish","jobId":"J2","prUrl":"https://github.com/ashlrai/phantom/pull/102","outcome":"CLOSED","closedAt":"2026-11-01T05:00:00Z","ts":"2026-11-01T05:01:00Z"}',
      // J3 merged clean — its PR recorded no blocked row, so it joins
      // no cell even though merge-queue evidence exists for it.
      '{"job":"J3","event":"launch","lane":"claude","repo":"phantom","ts":"2026-11-01T06:00:00Z"}',
      '{"job":"J3","event":"publish","jobId":"J3","prUrl":"https://github.com/ashlrai/phantom/pull/103","outcome":"MERGED","mergedAt":"2026-11-01T07:00:00Z","ts":"2026-11-01T07:01:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'merge-events.jsonl'), [
      '{"repo":"ashlrai/phantom","pr":101,"type":"blocked","reason":"required_checks","at":"2026-11-01T00:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"blocked","reason":"review","at":"2026-11-01T00:40:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"conflict","at":"2026-11-01T00:45:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"check_observed","conclusion":"failure","required":true,"at":"2026-11-01T00:50:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"retry_requested","head_sha":"abc123","at":"2026-11-01T01:00:00Z"}',
      '{"repo":"ashlrai/phantom","pr":102,"type":"blocked","reason":"queue","at":"2026-11-01T03:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":103,"type":"checks_passed","at":"2026-11-01T06:30:00Z"}',
      // A blocked row for a PR no job claims joins nothing.
      '{"repo":"ashlrai/phantom","pr":999,"type":"blocked","reason":"other","at":"2026-11-01T08:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.merge_events_state).toBe('read');
    expect(report.merge_queue_reasons).toHaveLength(3);
    const byReason = new Map(report.merge_queue_reasons.map((c) => [c.reason, c]));
    // J1's PR carried two blockers: both cells see the held merge and
    // the conflict/check-failure/retry friction.
    expect(byReason.get('required_checks')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      conflicts: 1, check_failures: 1, retries: 1, recuts: 0,
    });
    expect(byReason.get('review')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      conflicts: 1, check_failures: 1, retries: 1, recuts: 0,
    });
    // J2's queue block ended closed-unmerged — merge_rate 0.
    expect(byReason.get('queue')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      conflicts: 0, check_failures: 0, retries: 0, recuts: 0,
    });
    // J3's unblocked PR and the unclaimed pull/999 join no cell.
    expect(byReason.has('other')).toBe(false);
    expect(byReason.get('required_checks')!.jobs).toBe(1);
  });
});
