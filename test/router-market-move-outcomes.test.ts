import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MARKET_MOVE_OUTCOMES_MAX_CELLS,
  foldMarketMoveOutcomes,
} from '../src/core/router/market-move-outcomes.js';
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

/** A recorded market decision: the pair plus whatever verdict fields the test needs. */
const decision = (preferred: string | null, lane: string | null, over: Partial<RouterOutcome> = {}): Partial<RouterOutcome> => ({
  market_preferred: preferred,
  market_lane: lane,
  market_reasons: lane === null ? ['no_runnable_lane'] : ['preferred_lane'],
  ...over,
});

describe('foldMarketMoveOutcomes', () => {
  it('returns no cells for an empty set or outcomes whose standing decision recorded nothing', () => {
    expect(foldMarketMoveOutcomes([])).toEqual([]);
    expect(foldMarketMoveOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
    // A route_decision row whose every verdict field stayed
    // unrecorded is indistinguishable from no decision — it joins
    // no cell rather than minting a guessed (null → null) pair.
    expect(foldMarketMoveOutcomes([
      outcome('C', {
        market_lane: null, market_preferred: null, market_override: null,
        market_reasons: null, market_rejected: null,
      }),
    ])).toEqual([]);
  });

  it('tallies jobs, the outcome block and the fidelity counts per recorded (preferred → lane) pair', () => {
    const cells = foldMarketMoveOutcomes([
      // claude → codex with an override reason; the job ran where the
      // market sent it and merged.
      outcome('A', {
        ...decision('claude', 'codex', { market_override: 'resource_fit' }),
        lane: 'codex', merged: true, reverted: null,
        ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      }),
      // Same pair, ran on the chosen lane, closed unmerged.
      outcome('B', {
        ...decision('claude', 'codex'),
        lane: 'codex', merged: false, reverted: null,
        ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      }),
      // Same pair but the claim ran on a different lane — diverged.
      outcome('C', {
        ...decision('claude', 'codex'),
        lane: 'alpha', merged: true, reverted: true,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // claude → null: the market routed the hinted job nowhere and
      // it still ran — ran_anyway.
      outcome('D', {
        ...decision('claude', null),
        lane: 'alpha', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // null → codex: open work the market placed; lane unrecorded —
      // no fidelity count.
      outcome('E', {
        ...decision(null, 'codex'),
        lane: null, merged: true, reverted: null,
      }),
      // null → null: a recorded decision that named neither half —
      // open work routed nowhere; the job ran anyway.
      outcome('F', {
        ...decision(null, null),
        lane: 'beta', merged: false, reverted: null,
      }),
      // No recorded decision joins no cell.
      outcome('G'),
    ]);
    expect(cells).toHaveLength(4);
    const move = cells.find((c) => c.market_preferred === 'claude' && c.market_lane === 'codex')!;
    expect(move).toMatchObject({
      market_preferred: 'claude', market_lane: 'codex',
      jobs: 3, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      overridden: 1, landed: 2, diverged: 1, ran_anyway: 0,
    });
    const unrouted = cells.find((c) => c.market_preferred === 'claude' && c.market_lane === null)!;
    expect(unrouted).toMatchObject({
      jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      overridden: 0, landed: 0, diverged: 0, ran_anyway: 1,
    });
    const open = cells.find((c) => c.market_preferred === null && c.market_lane === 'codex')!;
    expect(open).toMatchObject({ jobs: 1, landed: 0, diverged: 0, ran_anyway: 0 });
    const nowhere = cells.find((c) => c.market_preferred === null && c.market_lane === null)!;
    expect(nowhere).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      ran_anyway: 1,
    });
    // Largest cell first.
    expect(cells[0]).toBe(move);
  });

  it('keeps merge_rate and every mean null when nothing recorded them', () => {
    const cells = foldMarketMoveOutcomes([
      outcome('A', {
        ...decision('claude', 'codex'),
        lane: 'codex', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        ...decision('claude', 'codex'),
        lane: 'codex', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      landed: 2, diverged: 0, ran_anyway: 0,
    });
  });

  it('joins a recorded decision on any market verdict field, not only the lane pair', () => {
    // A decision whose chosen and preferred both stayed unrecorded
    // but whose reason_codes recorded still names a decision — the
    // (null → null) cell collects it.
    const cells = foldMarketMoveOutcomes([
      outcome('A', {
        market_lane: null, market_preferred: null, market_override: null,
        market_reasons: ['no_runnable_lane'], market_rejected: null,
        lane: null, merged: null,
      }),
      outcome('B', {
        market_lane: null, market_preferred: null, market_override: null,
        market_reasons: null, market_rejected: [{ lane: 'codex', reasons: ['saturated'] }],
        lane: 'alpha', merged: true,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      market_preferred: null, market_lane: null, jobs: 2,
      resolved: 1, held: 1, merge_rate: 1, ran_anyway: 1,
    });
  });

  it('keys cells on the recorded pair — the same chosen lane under different hints never blends', () => {
    const cells = foldMarketMoveOutcomes([
      outcome('A', { ...decision('claude', 'codex'), lane: 'codex' }),
      outcome('B', { ...decision('codex', 'codex'), lane: 'codex' }),
      outcome('C', { ...decision('claude', null), lane: 'claude' }),
      outcome('D', { ...decision('claude', 'codex'), lane: 'alpha' }),
    ]);
    expect(cells).toHaveLength(3);
    const byKey = new Map(cells.map((c) => [`${c.market_preferred}|${c.market_lane}`, c]));
    expect(byKey.get('claude|codex')).toMatchObject({ jobs: 2, landed: 1, diverged: 1 });
    expect(byKey.get('codex|codex')).toMatchObject({ jobs: 1, landed: 1 });
    expect(byKey.get('claude|null')).toMatchObject({ jobs: 1, ran_anyway: 1 });
  });

  it('orders cells by jobs descending then the recorded pair with null halves first', () => {
    const cells = foldMarketMoveOutcomes([
      outcome('A', { ...decision('claude', 'codex'), lane: 'codex' }),
      outcome('B', { ...decision(null, 'codex'), lane: 'codex' }),
      outcome('C', { ...decision('claude', null), lane: 'alpha' }),
      outcome('D', { ...decision(null, 'alpha'), lane: 'alpha' }),
      outcome('E', { ...decision(null, 'alpha'), lane: 'alpha' }),
    ]);
    // (null → alpha) leads on jobs; the three single-job cells break
    // on preferred ('' before 'claude') then lane ('' before names).
    expect(cells.map((c) => `${c.market_preferred}|${c.market_lane}`)).toEqual([
      'null|alpha', 'null|codex', 'claude|null', 'claude|codex',
    ]);
  });

  it('caps the cell list at MARKET_MOVE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: MARKET_MOVE_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { ...decision(`hint-${i}`, `lane-${i}`), lane: `lane-${i}` }));
    // One cell with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { ...decision('big', 'big'), lane: 'big' }));
    outcomes.push(outcome('JY', { ...decision('big', 'big'), lane: 'big' }));
    const cells = foldMarketMoveOutcomes(outcomes);
    expect(cells).toHaveLength(MARKET_MOVE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ market_preferred: 'big', market_lane: 'big', jobs: 2 });
  });
});

describe('router outcomes market_moves block', () => {
  it('reports move tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ...decision('claude', 'codex'), lane: 'codex', merged: true }),
        outcome('B', { ...decision('claude', 'codex'), lane: 'codex', merged: false }),
        outcome('C', { ...decision('claude', null), lane: 'alpha', merged: null }),
        outcome('D'),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.market_moves).toHaveLength(2);
    const move = report.market_moves.find((c) => c.market_lane === 'codex')!;
    expect(move).toMatchObject({
      market_preferred: 'claude', jobs: 2, resolved: 2, held: 1, merge_rate: 0.5,
      landed: 2, diverged: 0, ran_anyway: 0,
    });
    const unrouted = report.market_moves.find((c) => c.market_lane === null)!;
    expect(unrouted).toMatchObject({ jobs: 1, ran_anyway: 1 });
  });

  it('renders one text line per move cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          ...decision('claude', 'codex', { market_override: 'resource_fit' }),
          lane: 'codex', merged: true, reverted: false, ci_first_pass: true,
          cost_usd: 1.5, wall_s: 600, empty: true,
        }),
        outcome('B', {
          ...decision('claude', 'codex'),
          lane: 'alpha', merged: false, reverted: null, ci_first_pass: false,
          cost_usd: 3, wall_s: 900, empty: false,
        }),
        outcome('C', {
          ...decision('claude', null),
          lane: null, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
        }),
        outcome('D'),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('market_preferred='));
    expect(blockLines).toEqual([
      'market_preferred=claude market_lane=codex jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=2.25 wall_s_mean=750 empty=0.5 (2 known) overridden=1 landed=1 diverged=1 ran_anyway=0',
      'market_preferred=claude market_lane=unknown jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown overridden=0 landed=0 diverged=0 ran_anyway=0',
    ]);
    // Move lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterMoves = lines.slice(lines.indexOf(blockLines[1]!) + 1);
    expect(afterMoves.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded decision labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('market_lane=codex');
    expect(lines.find((l) => l.startsWith('A '))).toContain('market_preferred=claude');
  });

  it('stays empty when no retained outcome recorded a market decision', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B', { lane: 'beta' })],
    }), 100);
    expect(report.market_moves).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('market_preferred='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger and work-market ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-move-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // M1 hinted claude, market chose codex, job ran codex and merged.
      '{"job":"M1","event":"claim","lane":"codex","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"M1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // M2 hinted claude, market chose codex, job ran alpha instead and closed.
      '{"job":"M2","event":"claim","lane":"alpha","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"M2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // M3 hinted claude, market routed nowhere, job ran anyway and merged.
      '{"job":"M3","event":"claim","lane":"beta","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"M3","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // M4 open work, market chose codex, and no row recorded a lane —
      // lane stays null so no fidelity count joins.
      '{"job":"M4","phase":"CLOSED","ts":"2026-11-01T01:30:00Z"}',
      // M5 the market never decided — joins no cell.
      '{"job":"M5","event":"claim","lane":"alpha","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"M5","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:40:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M1', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'codex',
        override: { reason: 'resource_fit' }, reason_codes: ['preferred_lane'],
        rejected_lanes: [{ lane: 'claude', reason_codes: ['quota_exhausted'] }],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M2', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'codex',
        override: null, reason_codes: ['healthy_capacity'], rejected_lanes: [],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M3', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: null,
        override: null, reason_codes: ['no_runnable_lane'],
        rejected_lanes: [{ lane: 'claude', reason_codes: ['saturated'] }],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M4', ts: 1767225600,
        work_class: 'feature', preferred_lane: null, chosen_lane: 'codex',
        override: null, reason_codes: ['healthy_capacity'], rejected_lanes: [],
      }),
      // A newer decision supersedes the first for M1: the market later
      // released the job back to its hint.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M1', ts: 1767229200,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'claude',
        override: null, reason_codes: ['preferred_lane'], rejected_lanes: [],
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.market_state).toBe('read');
    // M1's standing decision is the newer claude → claude release;
    // the earlier codex pick never tallies.
    expect(report.market_moves).toHaveLength(4);
    const byKey = new Map(report.market_moves.map((c) => [`${c.market_preferred}|${c.market_lane}`, c]));
    expect(byKey.get('claude|claude')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      landed: 0, diverged: 1, ran_anyway: 0, overridden: 0,
    });
    expect(byKey.get('claude|codex')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      landed: 0, diverged: 1, ran_anyway: 0, overridden: 0,
    });
    expect(byKey.get('claude|null')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1,
      landed: 0, diverged: 0, ran_anyway: 1, overridden: 0,
    });
    expect(byKey.get('null|codex')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0,
      landed: 0, diverged: 0, ran_anyway: 0, overridden: 0,
    });
    // M5 (no decision row) joins no cell.
    expect(report.market_moves.reduce((n, c) => n + c.jobs, 0)).toBe(4);
  });
});
