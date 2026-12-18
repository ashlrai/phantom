import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  foldMergeSignalOutcomes,
} from '../src/core/router/merge-signal-outcomes.js';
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

/** A collapsed merge_queue record with every counted dimension zeroed. */
function mq(over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence {
  return {
    events: 1, blocked_reasons: [], conflicts: 0,
    check_failures: 0, required_check_failures: 0, checks_passed: 0,
    check_observations: 0, retries: 0, retry_failures: 0, recuts: 0,
    auto_merge: null,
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
  } as RouterOutcomeRead;
}

describe('foldMergeSignalOutcomes', () => {
  it('reports unavailable check data for both missing and check-free queue records', () => {
    expect(foldMergeSignalOutcomes([])).toEqual([]);
    expect(foldMergeSignalOutcomes([
      outcome('A', { merge_queue: null }),
      // A record whose rows were all untallied kinds — bare
      // opened/queued/eligible/state rows with no counted signal —
      // also has unavailable check data.
      outcome('B', { merge_queue: mq({ events: 4 }) }),
    ])).toMatchObject([{ signal: 'check_data_unavailable', jobs: 2, observations: 0 }]);
  });

  it('tallies jobs, summed observations and the outcome block per recorded signal kind', () => {
    const cells = foldMergeSignalOutcomes([
      // A: a full friction history plus the green boundary and an armed
      // auto-merge, including an explicitly optional failure.
      outcome('A', {
        merge_queue: mq({
          events: 9, blocked_reasons: ['required_checks', 'review'], conflicts: 2,
          check_failures: 2, required_check_failures: 1, optional_check_failures: 1, checks_passed: 1,
          check_observations: 4, retries: 1, retry_failures: 1, recuts: 1,
          auto_merge: 'enabled',
        }),
        merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      }),
      // B: friction without any blocked row — a conflict, a failed
      // check observation with unknown requiredness, two retries and a dropped
      // auto-merge toggle.
      outcome('B', {
        merge_queue: mq({
          events: 5, conflicts: 1, check_failures: 1, check_observations: 1,
          retries: 2, auto_merge: 'disabled',
        }),
        merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      }),
      // C: pending check observations only — coverage with no failure, no
      // boundary, no toggle.
      outcome('C', {
        merge_queue: mq({ events: 3, check_observations: 3, pending_checks: 3 }),
        merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // D and E have unavailable check data.
      outcome('D', { merge_queue: null }),
      outcome('E', { merge_queue: mq({ events: 2 }) }),
    ]);
    expect(cells).toHaveLength(15);
    const bySignal = new Map(cells.map((c) => [c.signal, c]));
    expect(bySignal.get('check_observed')).toMatchObject({
      signal: 'check_observed', jobs: 3, observations: 8,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    expect(bySignal.get('check_failed')).toMatchObject({ jobs: 2, observations: 3 });
    expect(bySignal.get('conflict')).toMatchObject({ jobs: 2, observations: 3 });
    expect(bySignal.get('retried')).toMatchObject({ jobs: 2, observations: 3 });
    expect(bySignal.get('blocked')).toMatchObject({
      jobs: 1, observations: 2, resolved: 1, held: 1, merge_rate: 1,
    });
    expect(bySignal.get('required_check_failed')).toMatchObject({ jobs: 1, observations: 1 });
    expect(bySignal.get('optional_check_failed')).toMatchObject({ jobs: 1, observations: 1, held: 1 });
    expect(bySignal.get('unknown_requiredness_check_failed')).toMatchObject({ jobs: 1, observations: 1, held: 0 });
    expect(bySignal.get('check_pending')).toMatchObject({ jobs: 1, observations: 3, reverted: 1 });
    expect(bySignal.get('check_data_unavailable')).toMatchObject({ jobs: 2, observations: 0 });
    expect(bySignal.get('checks_passed')).toMatchObject({ jobs: 1, observations: 1 });
    expect(bySignal.get('retry_failed')).toMatchObject({ jobs: 1, observations: 1 });
    expect(bySignal.get('recut')).toMatchObject({ jobs: 1, observations: 1 });
    // The auto-merge state kinds count one observation per job —
    // observations equals jobs by construction.
    expect(bySignal.get('auto_merge_enabled')).toMatchObject({ jobs: 1, observations: 1 });
    expect(bySignal.get('auto_merge_disabled')).toMatchObject({ jobs: 1, observations: 1 });
    // Largest cell first, ties by signal name.
    expect(cells.map((c) => c.signal)).toEqual([
      'check_observed', 'check_data_unavailable', 'check_failed', 'conflict', 'retried',
      'auto_merge_disabled', 'auto_merge_enabled', 'blocked', 'check_pending',
      'checks_passed', 'optional_check_failed', 'recut', 'required_check_failed', 'retry_failed', 'unknown_requiredness_check_failed',
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when the cohort recorded none', () => {
    const cells = foldMergeSignalOutcomes([
      outcome('A', {
        merge_queue: mq({ conflicts: 1, auto_merge: 'enabled' }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        merge_queue: mq({ conflicts: 1, auto_merge: 'enabled' }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(3);
    for (const c of cells) {
      expect(c).toMatchObject({
        jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 0, ci_first_pass_rate: null,
        cost_known: 0, cost_usd_mean: null,
        wall_known: 0, wall_s_mean: null,
        empty_known: 0, empty: 0, empty_rate: null,
      });
    }
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldMergeSignalOutcomes([
      outcome('A', { merge_queue: mq({ recuts: 2 }), merged: true, reverted: true }),
      outcome('B', { merge_queue: mq({ recuts: 1 }), merged: true }),
      outcome('C', { merge_queue: mq({ recuts: 1 }), merged: false }),
    ]);
    const recut = cells.find((c) => c.signal === 'recut')!;
    expect(recut).toMatchObject({
      jobs: 3, observations: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });
});

describe('router outcomes merge_signals block', () => {
  it('reports signal tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { merge_queue: mq({ blocked_reasons: ['queue'], conflicts: 1 }), merged: true }),
        outcome('B', { merge_queue: mq({ auto_merge: 'disabled' }), merged: false }),
        outcome('C', { merge_queue: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.merge_signals).toHaveLength(4);
    const bySignal = new Map(report.merge_signals.map((c) => [c.signal, c]));
    expect(bySignal.get('blocked')).toMatchObject({ jobs: 1, observations: 1, held: 1 });
    expect(bySignal.get('conflict')).toMatchObject({ jobs: 1, observations: 1 });
    expect(bySignal.get('auto_merge_disabled')).toMatchObject({ jobs: 1, observations: 1, held: 0 });
    expect(bySignal.get('check_data_unavailable')).toMatchObject({ jobs: 3, observations: 0 });
  });

  it('renders one text line per signal before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          merge_queue: mq({
            blocked_reasons: ['required_checks'], conflicts: 2,
            check_failures: 1, required_check_failures: 1, check_observations: 3,
            retries: 1, auto_merge: 'enabled',
          }),
          merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false,
        }),
        outcome('B', { merge_queue: mq({ checks_passed: 1 }), merged: null, empty: null }),
        outcome('C', { merge_queue: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('merge_signal='));
    expect(blockLines).toEqual([
      'merge_signal=auto_merge_enabled jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=blocked jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=check_data_unavailable jobs=1 observations=0 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=check_failed jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=check_observed jobs=1 observations=3 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=checks_passed jobs=1 observations=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=conflict jobs=1 observations=2 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=required_check_failed jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'merge_signal=retried jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Signal lines precede the wall_times block and the per-job
    // outcome rows; the wall_times cells may render between them
    // and the rows.
    const afterSignals = lines.slice(lines.indexOf(blockLines[blockLines.length - 1]!) + 1);
    expect(afterSignals.some((l) => l.includes('merged='))).toBe(true);
  });

  it('surfaces missing check evidence in JSON and text when no recorded queue signal exists', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { merge_queue: null }), outcome('B', { merge_queue: mq({ events: 3 }) })],
    }), 100);
    expect(report.merge_signals).toMatchObject([{ signal: 'check_data_unavailable', jobs: 2, observations: 0 }]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('merge_signal=check_data_unavailable jobs=2 observations=0'))).toBe(true);
  });

  it('populates the block end-to-end from real jobs and merge-events ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-merge-signals-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 merged after a friction history: a recorded block, a
      // conflict, a required check failure and a retry.
      '{"job":"J1","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","pr_url":"https://github.com/ashlrai/phantom/pull/100","cost_usd":1.5,"wall_s":600,"ci_first_pass":true}',
      // J2 closed unmerged; its PR recorded the green boundary and an
      // auto-merge toggle pair whose last word was disabled.
      '{"job":"J2","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T03:00:00Z","pr_url":"https://github.com/ashlrai/phantom/pull/101"}',
      // J3 merged; its PR's queue record holds only untallied row kinds.
      '{"job":"J3","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"J3","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:10:00Z","mergedAt":"2026-11-01T02:10:00Z","pr_url":"https://github.com/ashlrai/phantom/pull/102"}',
      // J4 merged with no PR claim — merge_queue stays null.
      '{"job":"J4","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'merge-events.jsonl'), [
      '{"repo":"ashlrai/phantom","pr":100,"type":"opened","at":"2026-11-01T00:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"blocked","reason":"required_checks","at":"2026-11-01T00:31:00Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"conflict","at":"2026-11-01T00:32:00Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"check_observed","conclusion":"failure","required":true,"at":"2026-11-01T00:33:00Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"check_observed","conclusion":"failure","required":false,"at":"2026-11-01T00:33:01Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"check_observed","conclusion":"failure","at":"2026-11-01T00:33:02Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"check_observed","conclusion":"pending","at":"2026-11-01T00:33:03Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"check_observed","conclusion":"pending","at":"2026-11-01T00:33:03Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"retry_requested","head_sha":"abc123","at":"2026-11-01T00:34:00Z"}',
      '{"repo":"ashlrai/phantom","pr":100,"type":"merged","at":"2026-11-01T02:00:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"checks_passed","at":"2026-11-01T01:00:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"auto_merge_enabled","at":"2026-11-01T01:05:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"auto_merge_disabled","at":"2026-11-01T01:06:00Z"}',
      '{"repo":"ashlrai/phantom","pr":102,"type":"opened","at":"2026-11-01T00:40:00Z"}',
      '{"repo":"ashlrai/phantom","pr":102,"type":"queued","at":"2026-11-01T00:41:00Z"}',
      // A PR no outcome claims joins nothing.
      '{"repo":"ashlrai/phantom","pr":999,"type":"blocked","reason":"conflict","at":"2026-11-01T00:50:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.merge_events_state).toBe('read');
    // J3's check-free record and J4's missing claim share the unavailable cohort.
    expect(report.merge_signals).toHaveLength(12);
    const bySignal = new Map(report.merge_signals.map((c) => [c.signal, c]));
    for (const signal of ['blocked', 'conflict', 'required_check_failed', 'optional_check_failed', 'unknown_requiredness_check_failed', 'check_pending', 'retried']) {
      expect(bySignal.get(signal)).toMatchObject({ jobs: 1, observations: 1, held: 1, merge_rate: 1 });
    }
    expect(bySignal.get('check_observed')).toMatchObject({ jobs: 1, observations: 4 });
    expect(bySignal.get('check_failed')).toMatchObject({ jobs: 1, observations: 3 });
    expect(bySignal.get('check_data_unavailable')).toMatchObject({ jobs: 2, observations: 0 });
    expect(report.outcomes.find(o => o.job_id === 'J1')?.merge_queue).toMatchObject({
      check_failures: 3, required_check_failures: 1, optional_check_failures: 1, pending_checks: 1,
    });
    expect(bySignal.get('checks_passed')).toMatchObject({ jobs: 1, observations: 1, held: 0, merge_rate: 0 });
    expect(bySignal.get('auto_merge_disabled')).toMatchObject({ jobs: 1, observations: 1, held: 0, merge_rate: 0 });
    expect(bySignal.has('auto_merge_enabled')).toBe(false);
    expect(bySignal.has('recut')).toBe(false);
    expect(bySignal.has('retry_failed')).toBe(false);
    // J2 recorded no jobs-row CI verdict; the uncut ledger's green
    // boundary with zero recorded failures infers first-pass true.
    expect(bySignal.get('checks_passed')).toMatchObject({ ci_first_pass_known: 1, ci_first_pass_rate: 1 });
  });
});
