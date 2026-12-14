import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MARKET_VIEW_OUTCOMES_MAX_CELLS,
  foldMarketViewOutcomes,
} from '../src/core/router/market-view-outcomes.js';
import {
  readRouterOutcomes,
  type MarketViewEvidence,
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

/** A recorded market view of the lane that ran the job — every signal null unless overridden. */
const view = (lane: string, over: Partial<MarketViewEvidence> = {}): MarketViewEvidence => ({
  lane,
  empty_rate: null, yield_rate: null, latency_s: null,
  cost_class: null, posture: null, utilization: null,
  advisory_utilization: null, deadline_lead_s: null,
  spend_down_projected_unused_pct: null,
  ...over,
});

describe('foldMarketViewOutcomes', () => {
  it('returns no cells for an empty set or outcomes whose market_view stayed unrecorded', () => {
    expect(foldMarketViewOutcomes([])).toEqual([]);
    expect(foldMarketViewOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
    // A recorded view whose every field stayed unrecorded names the
    // lane but no signal — it joins no cell rather than minting a
    // guessed reading.
    expect(foldMarketViewOutcomes([
      outcome('C', { market_view: view('alpha') }),
    ])).toEqual([]);
  });

  it('bands each recorded numeric signal on its own ladder and keeps labels verbatim', () => {
    const cells = foldMarketViewOutcomes([
      outcome('A', {
        market_view: view('alpha', {
          yield_rate: 0.9, empty_rate: 0.1, latency_s: 120,
          utilization: 1.4, cost_class: 'metered', posture: 'burn',
        }),
      }),
      outcome('B', {
        market_view: view('beta', {
          yield_rate: 0.2, empty_rate: 0.8, latency_s: 4000,
          utilization: 0.3, cost_class: 'local', posture: 'preserve',
        }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    const byKey = new Map(cells.map((c) => [`${c.signal}|${c.band}`, c]));
    expect(byKey.get('yield_rate|frac_075_1')).toMatchObject({ jobs: 1, resolved: 1, held: 1 });
    expect(byKey.get('yield_rate|frac_0_025')).toMatchObject({ jobs: 1, resolved: 0, held: 0, merge_rate: null });
    expect(byKey.get('empty_rate|frac_0_025')).toMatchObject({ jobs: 1 });
    expect(byKey.get('empty_rate|frac_075_1')).toMatchObject({ jobs: 1 });
    expect(byKey.get('latency_s|secs_60_299')).toMatchObject({ jobs: 1 });
    expect(byKey.get('latency_s|secs_3600_7199')).toMatchObject({ jobs: 1 });
    expect(byKey.get('utilization|util_100_plus')).toMatchObject({ jobs: 1 });
    expect(byKey.get('utilization|util_0_50')).toMatchObject({ jobs: 1 });
    expect(byKey.get('cost_class|metered')).toMatchObject({ jobs: 1 });
    expect(byKey.get('cost_class|local')).toMatchObject({ jobs: 1 });
    expect(byKey.get('posture|burn')).toMatchObject({ jobs: 1 });
    expect(byKey.get('posture|preserve')).toMatchObject({ jobs: 1 });
    // One outcome feeds one cell per recorded signal — six each here.
    expect(cells).toHaveLength(12);
  });

  it('bands the quota-window signals on their own ladders and keeps unrecorded ones untallied', () => {
    const cells = foldMarketViewOutcomes([
      outcome('A', {
        market_view: view('alpha', {
          advisory_utilization: 0.4, deadline_lead_s: 4000,
          spend_down_projected_unused_pct: 60,
        }),
      }),
      outcome('B', {
        market_view: view('beta', {
          // Above the advisory ceiling reads the utilization ladder's
          // top band; a multi-day lead the deadline ladder's top band.
          advisory_utilization: 1.2, deadline_lead_s: 200000,
          spend_down_projected_unused_pct: 10,
        }),
        lane: 'beta',
      }),
      outcome('C', {
        // A window end preceding the row's timestamp derives a
        // slightly negative lead — the tightest band, never clamped.
        market_view: view('gamma', { deadline_lead_s: -30 }),
        lane: 'gamma',
      }),
      // D's lane recorded no quota-window state at all — the
      // no-pressure/no-projection cohort joins no cell for the three
      // signals rather than banding as zero.
      outcome('D', { market_view: view('delta'), lane: 'delta' }),
    ]);
    const byKey = new Map(cells.map((c) => [`${c.signal}|${c.band}`, c]));
    expect(byKey.get('advisory_utilization|util_0_50')).toMatchObject({ jobs: 1, figure_mean: 0.4 });
    expect(byKey.get('advisory_utilization|util_100_plus')).toMatchObject({ jobs: 1, figure_mean: 1.2 });
    expect(byKey.get('deadline_lead_s|dl_3600_21599')).toMatchObject({ jobs: 1, figure_mean: 4000 });
    expect(byKey.get('deadline_lead_s|dl_86400_259199')).toMatchObject({ jobs: 1, figure_mean: 200000 });
    expect(byKey.get('deadline_lead_s|dl_0_3599')).toMatchObject({ jobs: 1, figure_mean: -30 });
    expect(byKey.get('spend_down_projected_unused_pct|sdu_50_75')).toMatchObject({ jobs: 1, figure_mean: 60 });
    expect(byKey.get('spend_down_projected_unused_pct|sdu_0_25')).toMatchObject({ jobs: 1, figure_mean: 10 });
    // Seven cells: two per signal per banded outcome plus C's lone
    // deadline cell; D's all-null view and every unrecorded signal
    // stay untallied.
    expect(cells).toHaveLength(7);
  });

  it('tallies the outcome block per cell with every rate over its own denominator', () => {
    const cells = foldMarketViewOutcomes([
      // yield_rate 0.8 -> frac_075_1; merged held, CI pass, cost 2, wall 400, empty false.
      outcome('A', {
        market_view: view('alpha', { yield_rate: 0.8 }),
        merged: true, reverted: null, ci_first_pass: true,
        cost_usd: 2, wall_s: 400, empty: false,
      }),
      // yield_rate 0.9 -> same band; merged then reverted, CI fail, cost 4, wall 800, empty true.
      outcome('B', {
        market_view: view('beta', { yield_rate: 0.9 }),
        merged: true, reverted: true, ci_first_pass: false,
        cost_usd: 4, wall_s: 800, empty: true,
      }),
      // yield_rate 0.75 -> same band; closed unmerged, nothing else recorded.
      outcome('C', {
        market_view: view('gamma', { yield_rate: 0.75 }),
        lane: 'gamma', merged: false, reverted: null,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // yield_rate 0.85 -> same band but every verdict unrecorded.
      outcome('D', {
        market_view: view('delta', { yield_rate: 0.85 }),
        lane: 'delta', merged: null, reverted: null,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      signal: 'yield_rate', band: 'frac_075_1',
      jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 3,
      wall_known: 2, wall_s_mean: 600,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      figure_known: 4, figure_mean: 0.825,
    });
  });

  it('keeps merge_rate, every mean and figure_mean null when nothing recorded them', () => {
    const cells = foldMarketViewOutcomes([
      outcome('A', {
        market_view: view('alpha', { yield_rate: 0.9, cost_class: 'metered' }),
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        market_view: view('beta', { yield_rate: 0.9, cost_class: 'metered' }),
        lane: 'beta', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    const yieldCell = cells.find((c) => c.signal === 'yield_rate')!;
    const costCell = cells.find((c) => c.signal === 'cost_class')!;
    for (const cell of [yieldCell, costCell]) {
      expect(cell).toMatchObject({
        jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 0, ci_first_pass_rate: null,
        cost_known: 0, cost_usd_mean: null,
        wall_known: 0, wall_s_mean: null,
        empty_known: 0, empty: 0, empty_rate: null,
      });
    }
    expect(yieldCell).toMatchObject({ figure_known: 2, figure_mean: 0.9 });
    // Label cells carry no numeric figure: coverage honestly zero.
    expect(costCell).toMatchObject({ figure_known: 0, figure_mean: null });
  });

  it('orders cells signal by signal, numeric ladders low to steep and labels alphabetically', () => {
    const cells = foldMarketViewOutcomes([
      outcome('A', {
        market_view: view('alpha', {
          yield_rate: 0.9, latency_s: 30, utilization: 1.2,
          cost_class: 'metered', posture: 'burn',
        }),
      }),
      outcome('B', {
        market_view: view('beta', {
          yield_rate: 0.1, latency_s: 8000, utilization: 0.2,
          cost_class: 'local', posture: 'preserve',
        }),
        lane: 'beta',
      }),
    ]);
    expect(cells.map((c) => `${c.signal}|${c.band}`)).toEqual([
      'yield_rate|frac_0_025', 'yield_rate|frac_075_1',
      'latency_s|secs_0_59', 'latency_s|secs_7200_plus',
      'utilization|util_0_50', 'utilization|util_100_plus',
      'cost_class|local', 'cost_class|metered',
      'posture|burn', 'posture|preserve',
    ]);
  });

  it('caps the cell list at MARKET_VIEW_OUTCOMES_MAX_CELLS', () => {
    // Every numeric ladder plus both label vocabularies stays far
    // under the cap; the cap only bounds a pathological ledger, so
    // feed it distinct label bands past the bound.
    const outcomes = Array.from({ length: MARKET_VIEW_OUTCOMES_MAX_CELLS + 10 }, (_, i) =>
      outcome(`J${i}`, {
        market_view: view(`lane-${i}`, { cost_class: `cc-${String(i).padStart(3, '0')}` }),
      }));
    const cells = foldMarketViewOutcomes(outcomes);
    expect(cells).toHaveLength(MARKET_VIEW_OUTCOMES_MAX_CELLS);
    expect(cells.every((c) => c.signal === 'cost_class')).toBe(true);
  });
});

describe('router outcomes market_views block', () => {
  it('reports view tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          market_view: view('alpha', { yield_rate: 0.9, cost_class: 'metered' }),
          merged: true,
        }),
        outcome('B', {
          market_view: view('beta', { yield_rate: 0.9, cost_class: 'metered' }),
          lane: 'beta', merged: false,
        }),
        outcome('C', { market_view: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    const yieldCell = report.market_views.find((c) => c.signal === 'yield_rate')!;
    expect(yieldCell).toMatchObject({ band: 'frac_075_1', jobs: 2, resolved: 2, held: 1, merge_rate: 0.5 });
    const costCell = report.market_views.find((c) => c.signal === 'cost_class')!;
    expect(costCell).toMatchObject({ band: 'metered', jobs: 2 });
  });

  it('renders one text line per (signal, band) cell before the outcome rows and labels each job', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          market_view: view('alpha', {
            yield_rate: 0.9, empty_rate: 0.1, latency_s: 120,
            utilization: 1.4, advisory_utilization: 0.6,
            deadline_lead_s: 4000, spend_down_projected_unused_pct: 60,
            cost_class: 'metered', posture: 'burn',
          }),
          lane: 'alpha', merged: true, reverted: false, ci_first_pass: true,
          cost_usd: 1.5, wall_s: 600, empty: true,
        }),
        outcome('B', { market_view: null, lane: 'beta' }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('market_view_signal='));
    // A recorded all nine signals, so cells present in the fold's
    // signal declaration order: yield_rate, empty_rate, latency_s,
    // utilization, advisory_utilization, deadline_lead_s,
    // spend_down_projected_unused_pct, cost_class, posture.
    expect(blockLines.map((l) => l.split(' ')[0])).toEqual([
      'market_view_signal=yield_rate', 'market_view_signal=empty_rate',
      'market_view_signal=latency_s', 'market_view_signal=utilization',
      'market_view_signal=advisory_utilization', 'market_view_signal=deadline_lead_s',
      'market_view_signal=spend_down_projected_unused_pct',
      'market_view_signal=cost_class', 'market_view_signal=posture',
    ]);
    expect(blockLines[0]).toBe(
      'market_view_signal=yield_rate market_view_band=frac_075_1 jobs=1 resolved=1 held=1 reverted=0 ' +
      'merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) figure=0.9 (1 known)');
    // The per-job line carries the recorded view label; B's stayed
    // unrecorded.
    expect(lines.find((l) => l.startsWith('A '))).toContain(
      'market_view=alpha@yield_rate=0.9,empty_rate=0.1,latency_s=120,utilization=1.4,' +
      'advisory_utilization=0.6,deadline_lead_s=4000,spend_down_projected_unused_pct=60,' +
      'cost_class=metered,posture=burn');
    expect(lines.find((l) => l.startsWith('B '))).toContain('market_view=unknown');
  });

  it('stays empty when no retained outcome recorded a market view', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A'), outcome('B', { market_view: view('alpha') })],
    }), 100);
    expect(report.market_views).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('market_view_signal='))).toBe(false);
  });

  it('populates market_view and the block end-to-end from real jobs and work-market ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-market-view-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // V1 ran codex and merged; the market's view of codex read high yield.
      '{"job":"V1","event":"claim","lane":"codex","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"V1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // V2 ran claude and closed unmerged; claude's view read low yield, saturated.
      '{"job":"V2","event":"claim","lane":"claude","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"V2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // V3 ran beta but the decision's ranking_inputs never named beta —
      // market_view stays null even though the decision resolved.
      '{"job":"V3","event":"claim","lane":"beta","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"V3","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // V4 the market never decided — joins no cell.
      '{"job":"V4","event":"claim","lane":"alpha","ts":"2026-11-01T00:40:00Z"}',
      // V5's decision predates ranking_inputs — views stay unrecorded.
      '{"job":"V5","event":"claim","lane":"codex","ts":"2026-11-01T00:50:00Z"}',
      '{"job":"V5","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:50:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'V1', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
        ranking_inputs: {
          codex: { running: 1, target: 4, quota: 80, empty_rate: 0.1, yield_rate: 0.9, cost_class: 'included', latency_s: 95, latency_source: 'model_phase', posture: 'burn',
            advisory_target: 2, deadline_priority: 1767229600,
            spend_down: { posture: 'burn', reason: 'spend_down_projected_unused', projected_unused_pct: 60, hours_to_reset: 80 } },
          claude: { running: 3, target: 3, quota: 20, empty_rate: 0.7, yield_rate: 0.2, cost_class: 'metered', latency_s: 4000, latency_source: 'model_phase', posture: 'preserve' },
        },
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'V2', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'claude', chosen_lane: 'claude',
        override: null, reason_codes: ['preferred_lane'],
        ranking_inputs: {
          codex: { running: 1, target: 4, empty_rate: 0.1, yield_rate: 0.9, cost_class: 'included', latency_s: 95, posture: 'burn' },
          claude: { running: 3, target: 3, empty_rate: 0.7, yield_rate: 0.2, cost_class: 'metered', latency_s: 4000, posture: 'preserve' },
        },
      }),
      // V3's decision resolved but ranking_inputs named only codex —
      // beta's entry is absent so market_view stays null.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'V3', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'beta', chosen_lane: 'beta',
        override: null, reason_codes: ['preferred_lane'],
        ranking_inputs: {
          codex: { running: 0, target: 4, empty_rate: 0.2, yield_rate: 0.8, cost_class: 'included', latency_s: 60, posture: 'balanced' },
        },
      }),
      // V5's row carries no ranking_inputs at all — views stay unrecorded.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'V5', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
      }),
      // A decision naming a job outside the jobs window joins nothing.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'GHOST', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
        ranking_inputs: { codex: { running: 1, target: 4, yield_rate: 0.9 } },
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.market_state).toBe('read');
    const byId = new Map(result.outcomes.map((o) => [o.job_id, o]));
    // V1: codex's recorded view joined — utilization 1/4 = 0.25,
    // advisory utilization 1/2 = 0.5 against the plan ceiling, the
    // deadline lead 1767229600 - 1767225600 = 4000s and the recorded
    // spend-down projected-unused 60.
    expect(byId.get('V1')?.market_view).toMatchObject({
      lane: 'codex', yield_rate: 0.9, empty_rate: 0.1, latency_s: 95,
      utilization: 0.25, cost_class: 'included', posture: 'burn',
      advisory_utilization: 0.5, deadline_lead_s: 4000,
      spend_down_projected_unused_pct: 60,
    });
    // V2: claude's view — utilization 3/3 = 1 (the market's saturated verdict).
    expect(byId.get('V2')?.market_view).toMatchObject({
      lane: 'claude', yield_rate: 0.2, empty_rate: 0.7, latency_s: 4000,
      utilization: 1, cost_class: 'metered', posture: 'preserve',
    });
    // V3's lane never appeared in ranking_inputs; V4 undecided; V5 no views.
    expect(byId.get('V3')?.market_view).toBeNull();
    expect(byId.get('V4')?.market_view).toBeNull();
    expect(byId.get('V5')?.market_view).toBeNull();
    // yield_rate|frac_075_1: V1 only (V2's 0.2 bands low).
    const byKey = new Map(report.market_views.map((c) => [`${c.signal}|${c.band}`, c]));
    expect(byKey.get('yield_rate|frac_075_1')).toMatchObject({ jobs: 1 });
    expect(byKey.get('yield_rate|frac_0_025')).toMatchObject({ jobs: 1 });
    expect(byKey.get('utilization|util_100_plus')).toMatchObject({ jobs: 1 });
    expect(byKey.get('utilization|util_0_50')).toMatchObject({ jobs: 1 });
    expect(byKey.get('posture|burn')).toMatchObject({ jobs: 1 });
    expect(byKey.get('posture|preserve')).toMatchObject({ jobs: 1 });
    // V1's quota-window signals band on their own ladders; V2's lane
    // recorded none, so each new cell tallies V1 alone.
    expect(byKey.get('advisory_utilization|util_50_90')).toMatchObject({ jobs: 1 });
    expect(byKey.get('deadline_lead_s|dl_3600_21599')).toMatchObject({ jobs: 1 });
    expect(byKey.get('spend_down_projected_unused_pct|sdu_50_75')).toMatchObject({ jobs: 1 });
    // V3/V4/V5 recorded no view — they join no cell anywhere.
    const totalViewJobs = report.market_views.reduce((n, c) => n + c.jobs, 0);
    expect(totalViewJobs).toBe(15); // V1's nine signals + V2's six signals.
  });
});
