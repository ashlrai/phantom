import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MARKET_REASON_OUTCOMES_MAX_CELLS,
  foldMarketReasonOutcomes,
} from '../src/core/router/market-reason-outcomes.js';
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

describe('foldMarketReasonOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded reason code', () => {
    expect(foldMarketReasonOutcomes([])).toEqual([]);
    expect(foldMarketReasonOutcomes([
      outcome('A', { market_reasons: null }),
      // A recorded empty list carries no reason — the decision row's
      // own "no codes recorded" state joins no cell either.
      outcome('B', { market_reasons: [] }),
      outcome('C', { market_reasons: null, market_lane: 'alpha' }),
    ])).toEqual([]);
  });

  it('tallies jobs, the chosen count and the outcome block per recorded code', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_lane: 'alpha', market_reasons: ['preferred_lane', 'healthy_capacity'], merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { market_lane: 'beta', market_reasons: ['preferred_lane'], merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { market_lane: 'beta', market_reasons: ['preferred_lane'], merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { market_lane: null, market_reasons: ['no_runnable_lane', 'global_admission'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded reason list joins no cell.
      outcome('E', { market_reasons: null }),
      outcome('F', { market_reasons: [] }),
    ]);
    expect(cells).toHaveLength(4);
    const pref = cells.find((c) => c.code === 'preferred_lane')!;
    expect(pref).toMatchObject({
      code: 'preferred_lane', jobs: 3, chosen: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const healthy = cells.find((c) => c.code === 'healthy_capacity')!;
    expect(healthy).toMatchObject({
      code: 'healthy_capacity', jobs: 1, chosen: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
    });
    const norun = cells.find((c) => c.code === 'no_runnable_lane')!;
    expect(norun).toMatchObject({
      code: 'no_runnable_lane', jobs: 1, chosen: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    // Largest cell first.
    expect(cells[0]!.code).toBe('preferred_lane');
  });

  it('joins an outcome once per distinct code however often the decision repeated it', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['hysteresis_move_cap', 'hysteresis_move_cap', 'resource_fit', 'hysteresis_move_cap'] }),
    ]);
    expect(cells.map((c) => [c.code, c.jobs])).toEqual([
      ['hysteresis_move_cap', 1], ['resource_fit', 1],
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['hysteresis_minimum_residency'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { market_reasons: ['hysteresis_minimum_residency'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      code: 'hysteresis_minimum_residency', jobs: 2, chosen: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then code deterministically', () => {
    const cells = foldMarketReasonOutcomes([
      outcome('A', { market_reasons: ['resource_fit'] }),
      outcome('B', { market_reasons: ['preferred_lane'] }),
      outcome('C', { market_reasons: ['resource_fit'] }),
      outcome('D', { market_reasons: ['healthy_capacity'] }),
      outcome('E', { market_reasons: ['healthy_capacity'] }),
      outcome('F', { market_reasons: ['healthy_capacity'] }),
    ]);
    expect(cells.map((c) => c.code)).toEqual([
      'healthy_capacity', 'resource_fit', 'preferred_lane',
    ]);
  });

  it('caps the cell list at MARKET_REASON_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: MARKET_REASON_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { market_reasons: [`c-${i}`] }));
    outcomes.push(outcome('JX', { market_reasons: ['c-big'] }));
    outcomes.push(outcome('JY', { market_reasons: ['c-big'] }));
    const cells = foldMarketReasonOutcomes(outcomes);
    expect(cells).toHaveLength(MARKET_REASON_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ code: 'c-big', jobs: 2 });
  });
});

describe('router outcomes market_reasons block', () => {
  it('reports reason codes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { market_lane: 'alpha', market_reasons: ['preferred_lane', 'healthy_capacity'], merged: true }),
        outcome('B', { market_lane: 'beta', market_reasons: ['preferred_lane'], merged: false }),
        outcome('C', { market_reasons: [] }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.market_reasons).toHaveLength(2);
    const pref = report.market_reasons.find((c) => c.code === 'preferred_lane')!;
    expect(pref).toMatchObject({ jobs: 2, chosen: 2, resolved: 2, held: 1, merge_rate: 0.5 });
    const healthy = report.market_reasons.find((c) => c.code === 'healthy_capacity')!;
    expect(healthy).toMatchObject({ jobs: 1, chosen: 1 });
  });

  it('renders one text line per code before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { market_lane: 'alpha', market_reasons: ['preferred_lane'], merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { market_lane: null, market_reasons: ['no_runnable_lane', 'global_admission'], merged: null, empty: null }),
        outcome('C', { market_reasons: [] }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('market_reason='));
    // Tied cells order by code; B's unrecorded merge verdict and empty
    // flag render unknown while its recorded ci_first_pass, cost and
    // wall still tally.
    expect(blockLines).toEqual([
      'market_reason=global_admission jobs=1 chosen=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'market_reason=no_runnable_lane jobs=1 chosen=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'market_reason=preferred_lane jobs=1 chosen=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Reason-code lines precede the per-job outcome rows; the
    // market_moves, merge_signals and wall_times blocks may render
    // between them and the rows.
    const afterReasons = lines.slice(lines.indexOf(blockLines[2]!) + 1);
    expect(afterReasons.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome recorded a reason code', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { market_reasons: null }), outcome('B', { market_reasons: [] })],
    }), 100);
    expect(report.market_reasons).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('market_reason='))).toBe(false);
  });

  it('populates the block end-to-end from real jobs and work-market ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-market-reasons-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // M1 the market honored its hint, then merged.
      '{"job":"M1","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"M1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // M2 the market picked on capacity over the hint, then closed unmerged.
      '{"job":"M2","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"M2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // M3 hysteresis held the prior pool, then merged.
      '{"job":"M3","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"M3","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // M4 the market routed nowhere — no chosen lane, unresolved.
      '{"job":"M4","event":"claim","lane":"codex","repo":"phantom","ts":"2026-11-01T00:30:00Z"}',
      // M5 recorded no decision row at all — joins no cell.
      '{"job":"M5","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:40:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'work-market.jsonl'), [
      '{"schema":"work-market.v1","event":"route_decision","job":"M1","chosen_lane":"codex","preferred_lane":"codex","work_class":"code","override":null,"rejected_lanes":[],"reason_codes":["preferred_lane"],"ts":1762000000}',
      '{"schema":"work-market.v1","event":"route_decision","job":"M2","chosen_lane":"claude","preferred_lane":"codex","work_class":"code","override":{"from":"codex","to":"claude","reason":"resource_fit"},"rejected_lanes":[],"reason_codes":["healthy_capacity","resource_fit"],"ts":1762000001}',
      '{"schema":"work-market.v1","event":"route_decision","job":"M3","chosen_lane":"codex","preferred_lane":"codex","work_class":"code","override":null,"rejected_lanes":[],"reason_codes":["hysteresis_minimum_residency","preferred_lane"],"ts":1762000002}',
      '{"schema":"work-market.v1","event":"route_decision","job":"M4","chosen_lane":null,"preferred_lane":"codex","work_class":"code","override":null,"rejected_lanes":[{"lane":"codex","reason_codes":["quota_exhausted"]}],"reason_codes":["no_runnable_lane"],"ts":1762000003}',
      // A newer decision supersedes the older verdict for the same job.
      '{"schema":"work-market.v1","event":"route_decision","job":"M1","chosen_lane":"claude","preferred_lane":"claude","work_class":"code","override":null,"rejected_lanes":[],"reason_codes":["preferred_lane"],"ts":1762000004}',
      // A decision naming a job outside the jobs window joins nothing.
      '{"schema":"work-market.v1","event":"route_decision","job":"GHOST","chosen_lane":"codex","preferred_lane":"codex","work_class":"code","override":null,"rejected_lanes":[],"reason_codes":["preferred_lane"],"ts":1762000005}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.market_state).toBe('read');
    const byCode = new Map(report.market_reasons.map((c) => [c.code, c]));
    // preferred_lane: M1 (newest decision chose claude) + M3 — both merged.
    expect(byCode.get('preferred_lane')).toMatchObject({
      jobs: 2, chosen: 2, resolved: 2, held: 2, reverted: 0, merge_rate: 1,
    });
    // healthy_capacity and resource_fit: M2 only, closed unmerged.
    expect(byCode.get('healthy_capacity')).toMatchObject({ jobs: 1, chosen: 1, resolved: 1, held: 0, merge_rate: 0 });
    expect(byCode.get('resource_fit')).toMatchObject({ jobs: 1, chosen: 1, resolved: 1, held: 0, merge_rate: 0 });
    // hysteresis_minimum_residency: M3, merged.
    expect(byCode.get('hysteresis_minimum_residency')).toMatchObject({ jobs: 1, chosen: 1, resolved: 1, held: 1, merge_rate: 1 });
    // no_runnable_lane: M4, never resolved, no chosen lane recorded.
    expect(byCode.get('no_runnable_lane')).toMatchObject({ jobs: 1, chosen: 0, resolved: 0, merge_rate: null });
    // M5 recorded no decision and GHOST's decision names no outcome —
    // neither joins a cell.
    expect(report.market_reasons.reduce((n, c) => n + c.jobs, 0)).toBe(6);
  });
});
