import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  POOL_THROTTLE_OUTCOMES_MAX_CELLS,
  foldPoolThrottleOutcomes,
} from '../src/core/router/pool-throttle-outcomes.js';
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

describe('foldPoolThrottleOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded detection', () => {
    expect(foldPoolThrottleOutcomes([])).toEqual([]);
    expect(foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: null }),
      outcome('B', { pool_kind: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded kind', () => {
    const cells = foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: 'rate_limit', pool_mem_free_pct: 55, pool_swap_gb: 2 }),
      outcome('B', { pool_kind: 'rate_limit', pool_mem_free_pct: 45, pool_swap_gb: 4, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { pool_kind: 'rate_limit', pool_mem_free_pct: null, pool_swap_gb: null, merged: true, reverted: true }),
      outcome('D', { pool_kind: 'credits_exhausted', pool_mem_free_pct: 70, pool_swap_gb: 1, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { pool_kind: 'credits_exhausted', merged: false }),
      // No recorded detection joins no cell.
      outcome('F', { pool_kind: null }),
    ]);
    expect(cells).toHaveLength(2);
    const rate = cells.find((c) => c.kind === 'rate_limit')!;
    expect(rate).toMatchObject({
      kind: 'rate_limit', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
      mem_free_pct_known: 2, mem_free_pct_mean: 50,
      swap_gb_known: 2, swap_gb_mean: 3,
    });
    const credits = cells.find((c) => c.kind === 'credits_exhausted')!;
    expect(credits).toMatchObject({
      kind: 'credits_exhausted', jobs: 2,
      resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 1, mem_free_pct_mean: 70,
      swap_gb_known: 1, swap_gb_mean: 1,
    });
    // Largest cell first.
    expect(cells[0]!.kind).toBe('rate_limit');
  });

  it('keeps merge_rate, empty_rate and every mean null when the cohort recorded none', () => {
    const cells = foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: 'model_capacity', pool_mem_free_pct: null, pool_swap_gb: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { pool_kind: 'model_capacity', pool_mem_free_pct: null, pool_swap_gb: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'model_capacity', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 0, mem_free_pct_mean: null,
      swap_gb_known: 0, swap_gb_mean: null,
    });
  });

  it('keeps every rate and mean null when the whole cell recorded nothing measurable', () => {
    const cells = foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: 'usage_limit', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { pool_kind: 'usage_limit', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'usage_limit', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      mem_free_pct_known: 0, mem_free_pct_mean: null,
      swap_gb_known: 0, swap_gb_mean: null,
    });
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: 'rate_limit', merged: true, reverted: true }),
      outcome('B', { pool_kind: 'rate_limit', merged: true, reverted: null }),
      outcome('C', { pool_kind: 'rate_limit', merged: false }),
      outcome('D', { pool_kind: 'rate_limit', merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs then kind deterministically', () => {
    const cells = foldPoolThrottleOutcomes([
      outcome('A', { pool_kind: 'usage_limit' }),
      outcome('B', { pool_kind: 'credits_exhausted' }),
      outcome('C', { pool_kind: 'rate_limit' }),
      outcome('D', { pool_kind: 'rate_limit' }),
      outcome('E', { pool_kind: 'model_capacity' }),
    ]);
    expect(cells.map((c) => c.kind)).toEqual([
      'rate_limit', 'credits_exhausted', 'model_capacity', 'usage_limit',
    ]);
  });

  it('caps the cell list at POOL_THROTTLE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    // The producer vocabulary is closed at four kinds, so the cap only
    // guards a pathological ledger — exercise it with synthetic kinds
    // the fold itself does not police (it trusts the outcome record).
    const kinds = Array.from({ length: POOL_THROTTLE_OUTCOMES_MAX_CELLS + 3 }, (_, i) => `k-${i}`);
    const outcomes = kinds.map((kind, i) =>
      Array.from({ length: i + 1 }, (_, j) => outcome(`J${i}-${j}`, { pool_kind: kind })));
    const cells = foldPoolThrottleOutcomes(outcomes.flat());
    expect(cells).toHaveLength(POOL_THROTTLE_OUTCOMES_MAX_CELLS);
    expect(cells[0]!.jobs).toBe(kinds.length);
    expect(cells[0]!.kind).toBe(`k-${kinds.length - 1}`);
  });
});

describe('router outcomes pool_throttles block', () => {
  it('reports pool throttles folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { pool_kind: 'rate_limit', pool_mem_free_pct: 50, pool_swap_gb: 2, merged: true }),
        outcome('B', { pool_kind: 'credits_exhausted', merged: false }),
        outcome('C', { pool_kind: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.pool_throttles).toHaveLength(2);
    const rate = report.pool_throttles.find((c) => c.kind === 'rate_limit')!;
    expect(rate).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, mem_free_pct_mean: 50, swap_gb_mean: 2 });
    const credits = report.pool_throttles.find((c) => c.kind === 'credits_exhausted')!;
    expect(credits).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, mem_free_pct_mean: null, swap_gb_mean: null });
  });

  it('renders one text line per kind before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { pool_kind: 'rate_limit', pool_mem_free_pct: 50, pool_swap_gb: 2, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { pool_kind: 'model_capacity', merged: null, empty: null }),
        outcome('C', { pool_kind: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const throttleLines = lines.filter((l) => l.startsWith('pool_kind='));
    expect(throttleLines).toEqual([
      'pool_kind=model_capacity jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown mem_free_pct_mean=unknown swap_gb_mean=unknown',
      'pool_kind=rate_limit jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) mem_free_pct_mean=50 swap_gb_mean=2',
    ]);
    // Throttle lines precede the per-job outcome rows; the other tally
    // blocks may render between them and the rows.
    const afterThrottles = lines.slice(lines.indexOf(throttleLines[1]!) + 1);
    expect(afterThrottles.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded detection labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('pool_kind=rate_limit pool_mem_free_pct=50 pool_swap_gb=2');
    expect(lines.find((l) => l.startsWith('C '))).toContain('pool_kind=unknown pool_mem_free_pct=unknown pool_swap_gb=unknown');
  });

  it('stays empty when no retained outcome carried a recorded detection', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { pool_kind: null }), outcome('B', { pool_kind: null })],
    }), 100);
    expect(report.pool_throttles).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('pool_kind='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-pool-throttles-'));
    roots.push(root);
    const runs = join(root, 'runs');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // J1's log tail matched a rate limit and the job still merged —
      // the detected cohort's yield.
      '{"job":"J1","event":"pool","lane":"claude","kind":"rate_limit","mem_free_pct":48,"swap_gb":3.5,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J1","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // J2 hit credits exhaustion and closed unmerged.
      '{"job":"J2","event":"pool","lane":"codex","kind":"credits_exhausted","mem_free_pct":61,"swap_gb":0.5,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"codex","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      // J3's detection recorded no usable host readings — joins the
      // kind's jobs but not its posture means.
      '{"job":"J3","event":"pool","lane":"claude","kind":"rate_limit","mem_free_pct":null,"swap_gb":null,"ts":"2026-11-01T00:20:00Z"}',
      '{"job":"J3","lane":"claude","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // J4's pool row carried a kind outside the producer's CLS
      // vocabulary — the row never joins.
      '{"job":"J4","event":"pool","lane":"alpha","kind":"mystery_throttle","ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:30:00Z","mergedAt":"2026-11-01T02:30:00Z"}',
      // J5 recorded no detection at all.
      '{"job":"J5","lane":"beta","phase":"CLOSED","ts":"2026-11-01T01:40:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: join(root, 'ashlar'), authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.pool_throttles).toHaveLength(2);
    const byKind = new Map(report.pool_throttles.map((c) => [c.kind, c]));
    expect(byKind.get('rate_limit')).toMatchObject({
      jobs: 2, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
      mem_free_pct_known: 1, mem_free_pct_mean: 48,
      swap_gb_known: 1, swap_gb_mean: 3.5,
    });
    expect(byKind.get('credits_exhausted')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      mem_free_pct_known: 1, mem_free_pct_mean: 61,
      swap_gb_known: 1, swap_gb_mean: 0.5,
    });
    // J4's unrecognized kind and J5's clean window join no cell.
    expect(report.outcomes.find((o) => o.job_id === 'J4')?.pool_kind).toBeNull();
    expect(report.pool_throttles.reduce((n, c) => n + c.jobs, 0)).toBe(3);
  });
});
