import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  SESSION_POOL_OUTCOMES_MAX_CELLS,
  foldSessionPoolOutcomes,
} from '../src/core/router/session-pool-outcomes.js';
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

describe('foldSessionPoolOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded pool verdict', () => {
    expect(foldSessionPoolOutcomes([])).toEqual([]);
    expect(foldSessionPoolOutcomes([
      outcome('A', { session_pool_outcome: null, session_pool_id: null }),
      // A recorded verdict joins its cell even when the job recorded no
      // other outcome evidence.
      outcome('B', { session_pool_outcome: 'completed', session_pool_id: 'sess-a', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ])).toHaveLength(1);
    // Hand-built records predating the field leave it undefined — the
    // fold reads that the same as the recorded-null it emits.
    const stale = outcome('C');
    delete (stale as { session_pool_outcome?: string | null }).session_pool_outcome;
    delete (stale as { session_pool_id?: string | null }).session_pool_id;
    expect(foldSessionPoolOutcomes([
      outcome('A', { session_pool_outcome: null }),
      outcome('B', { session_pool_outcome: null, session_pool_id: 'sess-a' }),
      stale,
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded verdict', () => {
    const cells = foldSessionPoolOutcomes([
      outcome('A', { session_pool_outcome: 'completed', session_pool_id: 'sess-a', merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { session_pool_outcome: 'lease-expiry', session_pool_id: 'sess-a', merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { session_pool_outcome: 'completed', session_pool_id: 'sess-b', merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { session_pool_outcome: 'lease-expiry', session_pool_id: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded verdict joins no cell.
      outcome('E', { session_pool_outcome: null, session_pool_id: 'sess-a' }),
    ]);
    expect(cells).toHaveLength(2);
    const completed = cells.find((c) => c.session_pool_outcome === 'completed')!;
    expect(completed).toMatchObject({
      session_pool_outcome: 'completed', jobs: 2,
      resolved: 2, held: 1, reverted: 1, merge_rate: 0.5,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
      session_known: 2,
    });
    const expired = cells.find((c) => c.session_pool_outcome === 'lease-expiry')!;
    expect(expired).toMatchObject({
      session_pool_outcome: 'lease-expiry', jobs: 2,
      resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 1, cost_usd_mean: 3,
      wall_known: 1, wall_s_mean: 900,
      empty_known: 1, empty: 1, empty_rate: 1,
      session_known: 1,
    });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldSessionPoolOutcomes([
      outcome('A', { session_pool_outcome: 'lease-expiry', session_pool_id: 'sess-a', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { session_pool_outcome: 'lease-expiry', session_pool_id: 'sess-a', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      session_pool_outcome: 'lease-expiry', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      session_known: 2,
    });
  });

  it('orders cells by jobs descending then verdict', () => {
    const cells = foldSessionPoolOutcomes([
      outcome('A', { session_pool_outcome: 'lease-expiry' }),
      outcome('B', { session_pool_outcome: 'completed' }),
      outcome('C', { session_pool_outcome: 'completed' }),
      outcome('D', { session_pool_outcome: 'completed' }),
    ]);
    expect(cells.map((c) => [c.session_pool_outcome, c.jobs])).toEqual([
      ['completed', 3], ['lease-expiry', 1],
    ]);
  });

  it('caps the cell list at SESSION_POOL_OUTCOMES_MAX_CELLS keeping the largest', () => {
    // The producer vocabulary is closed at two verdicts; the cap only
    // bounds a pathological ledger — hand-built cells past it keep the
    // largest by jobs then verdict order.
    const outcomes = Array.from({ length: SESSION_POOL_OUTCOMES_MAX_CELLS + 3 }, (_, i) =>
      outcome(`J${i}`, { session_pool_outcome: `verdict-${i}` }));
    outcomes.push(outcome('JX', { session_pool_outcome: 'completed' }));
    outcomes.push(outcome('JY', { session_pool_outcome: 'completed' }));
    const cells = foldSessionPoolOutcomes(outcomes);
    expect(cells).toHaveLength(SESSION_POOL_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ session_pool_outcome: 'completed', jobs: 2 });
  });
});

describe('router outcomes session_pools block', () => {
  it('reports pool tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { session_pool_outcome: 'completed', session_pool_id: 'sess-a', merged: true, reverted: false, empty: true }),
        outcome('B', { session_pool_outcome: 'lease-expiry', session_pool_id: 'sess-a', merged: false }),
        outcome('C', { session_pool_outcome: 'lease-expiry', session_pool_id: null, merged: null, empty: null }),
        outcome('D', { session_pool_outcome: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.session_pools).toHaveLength(2);
    const completed = report.session_pools.find((c) => c.session_pool_outcome === 'completed')!;
    expect(completed).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1, session_known: 1 });
    const expired = report.session_pools.find((c) => c.session_pool_outcome === 'lease-expiry')!;
    expect(expired).toMatchObject({ jobs: 2, resolved: 1, held: 0, merge_rate: 0, session_known: 1 });
  });

  it('renders one text line per verdict before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { session_pool_outcome: 'completed', session_pool_id: 'sess-a', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { session_pool_outcome: 'lease-expiry', session_pool_id: null, merged: null, empty: null }),
        outcome('C', { session_pool_outcome: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('session_pool_outcome='));
    expect(blockLines).toEqual([
      'session_pool_outcome=completed jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) session_known=1',
      'session_pool_outcome=lease-expiry jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown session_known=0',
    ]);
    // Session-pool lines follow the node lines and precede the outcome rows.
    const afterPools = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterPools.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded pool labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('session_pool_outcome=completed');
    expect(lines.find((l) => l.startsWith('A '))).toContain('session_pool_id=sess-a');
    expect(lines.find((l) => l.startsWith('B '))).toContain('session_pool_id=unknown');
  });

  it('stays empty when no retained outcome recorded a pool verdict', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { session_pool_outcome: null }), outcome('B', { session_pool_outcome: null, session_pool_id: 'sess-a' })],
    }), 100);
    expect(report.session_pools).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('session_pool_outcome='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-session-pools-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // P1 completed on sess-a, then its queue job merged through another path.
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:00:00Z","sessionId":"sess-a","event":"session_start","context":0}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:00:01Z","sessionId":"sess-a","event":"launch","context":0,"job":"sess-a:1","jobId":"ready:RQ-P-1:1"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:05:00Z","sessionId":"sess-a","event":"finish","context":0,"job":"sess-a:1","jobId":"ready:RQ-P-1:1","outcome":"completed"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:05:01Z","sessionId":"sess-a","event":"session_stop","context":0}',
      '{"job":"ready:RQ-P-1:1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // P2 lease-expired on sess-a — the pool stopped mid-task — and a later
      // sess-b retry completed; the standing verdict is the newest finish.
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:10:00Z","sessionId":"sess-a","event":"launch","context":0,"job":"sess-a:2","jobId":"ready:RQ-P-2:1"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:15:00Z","sessionId":"sess-a","event":"finish","context":0,"job":"sess-a:2","jobId":"ready:RQ-P-2:1","outcome":"lease-expiry"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T01:00:00Z","sessionId":"sess-b","event":"launch","context":0,"job":"sess-b:1","jobId":"ready:RQ-P-2:1"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T01:04:00Z","sessionId":"sess-b","event":"finish","context":0,"job":"sess-b:1","jobId":"ready:RQ-P-2:1","outcome":"completed"}',
      // P3 lease-expired and never resolved.
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:20:00Z","sessionId":"sess-b","event":"launch","context":1,"job":"sess-b:2","jobId":"ready:RQ-P-3:1"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:25:00Z","sessionId":"sess-b","event":"finish","context":1,"job":"sess-b:2","jobId":"ready:RQ-P-3:1","outcome":"lease-expiry"}',
      // P4's newest finish row carried an out-of-vocabulary word — the fold
      // skips it, so the standing completed verdict from the earlier row
      // remains and P4 joins the completed cell.
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:30:00Z","sessionId":"sess-b","event":"finish","context":1,"job":"sess-b:3","jobId":"ready:RQ-P-4:1","outcome":"completed"}',
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:35:00Z","sessionId":"sess-b","event":"finish","context":1,"job":"sess-b:4","jobId":"ready:RQ-P-4:1","outcome":"Succeeded"}',
      // P5 never touched the pool — no finish row, joins no cell.
      '{"job":"RQ-D-1","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.session_pools).toHaveLength(2);
    const byVerdict = new Map(report.session_pools.map((c) => [c.session_pool_outcome, c]));
    expect(byVerdict.get('completed')).toMatchObject({
      jobs: 3, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.25,
      wall_known: 1, wall_s_mean: 900,
      session_known: 3,
    });
    expect(byVerdict.get('lease-expiry')).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      session_known: 1,
    });
    // P5 (no pool finish) joins no cell.
    expect(report.session_pools.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
