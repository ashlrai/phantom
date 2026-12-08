import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  MARKET_REJECT_OUTCOMES_MAX_CELLS,
  foldMarketRejectedOutcomes,
} from '../src/core/router/market-reject-outcomes.js';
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

/** A recorded per-lane refusal: the lane id plus its bounded reason codes. */
const refused = (lane: string, reasons: string[] | null): { lane: string; reasons: string[] | null } => ({ lane, reasons });

describe('foldMarketRejectedOutcomes', () => {
  it('returns no cells for an empty set or outcomes whose rejection record carried no usable pair', () => {
    expect(foldMarketRejectedOutcomes([])).toEqual([]);
    expect(foldMarketRejectedOutcomes([
      outcome('A'),
      outcome('B', { lane: 'beta' }),
    ])).toEqual([]);
    // A recorded empty rejection list and a decision row whose every
    // verdict field stayed unrecorded join no cell.
    expect(foldMarketRejectedOutcomes([
      outcome('C', { market_rejected: [] }),
      outcome('D', {
        market_lane: null, market_preferred: null, market_override: null,
        market_reasons: null, market_rejected: [],
      }),
    ])).toEqual([]);
    // A refused lane whose reason list stayed unrecorded (`null`) or
    // recorded empty (`[]`) names no cause — it joins no cell rather
    // than minting a guessed code.
    expect(foldMarketRejectedOutcomes([
      outcome('E', { market_rejected: [refused('codex', null)] }),
      outcome('F', { market_rejected: [refused('codex', [])] }),
      outcome('G', { market_rejected: [refused('codex', null), refused('beta', ['saturated'])] }),
    ])).toEqual([
      expect.objectContaining({ lane: 'beta', code: 'saturated', jobs: 1 }),
    ]);
  });

  it('tallies jobs, the chosen count and the outcome block per recorded (lane, code) pair', () => {
    const cells = foldMarketRejectedOutcomes([
      // Refused from claude on quota_exhausted and saturated; the
      // market still chose codex and the job merged.
      outcome('A', {
        market_lane: 'codex',
        market_rejected: [refused('claude', ['quota_exhausted', 'saturated'])],
        lane: 'codex', merged: true, reverted: null,
        ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false,
      }),
      // Same lane refused on quota_exhausted alone; the market routed
      // nowhere and the job closed unmerged.
      outcome('B', {
        market_lane: null,
        market_rejected: [refused('claude', ['quota_exhausted'])],
        lane: 'alpha', merged: false, reverted: null,
        ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true,
      }),
      // Same lane refused on quota_exhausted again; merged then
      // recorded reverted.
      outcome('C', {
        market_lane: 'codex',
        market_rejected: [refused('claude', ['quota_exhausted'])],
        lane: 'codex', merged: true, reverted: true,
        ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      // A different refused lane on the same cause is a different cell.
      outcome('D', {
        market_lane: 'codex',
        market_rejected: [refused('beta', ['quota_exhausted'])],
        lane: 'codex', merged: true, reverted: null,
        ci_first_pass: true, cost_usd: 2, wall_s: 300, empty: false,
      }),
      // No recorded rejection joins no cell.
      outcome('E', { market_rejected: null }),
      outcome('F', { market_rejected: [] }),
    ]);
    expect(cells).toHaveLength(3);
    const claudeQuota = cells.find((c) => c.lane === 'claude' && c.code === 'quota_exhausted')!;
    expect(claudeQuota).toMatchObject({
      lane: 'claude', code: 'quota_exhausted',
      jobs: 3, chosen: 2,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const claudeSat = cells.find((c) => c.lane === 'claude' && c.code === 'saturated')!;
    expect(claudeSat).toMatchObject({
      lane: 'claude', code: 'saturated',
      jobs: 1, chosen: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    const betaQuota = cells.find((c) => c.lane === 'beta' && c.code === 'quota_exhausted')!;
    expect(betaQuota).toMatchObject({
      lane: 'beta', code: 'quota_exhausted',
      jobs: 1, chosen: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
    });
    // Largest cell first.
    expect(cells[0]).toBe(claudeQuota);
  });

  it('joins an outcome once per distinct (lane, code) pair however the record repeats it', () => {
    const cells = foldMarketRejectedOutcomes([
      // The same lane refused twice in one decision's list, a code
      // repeated inside one entry, and the same pair across two
      // entries all collapse to one join per pair.
      outcome('A', {
        market_rejected: [
          refused('codex', ['saturated', 'saturated', 'quota_exhausted']),
          refused('codex', ['saturated']),
          refused('beta', ['saturated']),
        ],
      }),
    ]);
    expect(cells.map((c) => [c.lane, c.code, c.jobs])).toEqual([
      ['beta', 'saturated', 1], ['codex', 'quota_exhausted', 1], ['codex', 'saturated', 1],
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldMarketRejectedOutcomes([
      outcome('A', {
        market_lane: null,
        market_rejected: [refused('codex', ['provider_backoff'])],
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
      outcome('B', {
        market_lane: null,
        market_rejected: [refused('codex', ['provider_backoff'])],
        merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null,
      }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      lane: 'codex', code: 'provider_backoff',
      jobs: 2, chosen: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs descending then lane then code deterministically', () => {
    const cells = foldMarketRejectedOutcomes([
      outcome('A', { market_rejected: [refused('beta', ['lower_rank'])] }),
      outcome('B', { market_rejected: [refused('alpha', ['saturated'])] }),
      outcome('C', { market_rejected: [refused('alpha', ['saturated'])] }),
      outcome('D', { market_rejected: [refused('alpha', ['quota_exhausted'])] }),
      outcome('E', { market_rejected: [refused('alpha', ['saturated'])] }),
    ]);
    expect(cells.map((c) => `${c.lane}|${c.code}`)).toEqual([
      'alpha|saturated', 'alpha|quota_exhausted', 'beta|lower_rank',
    ]);
  });

  it('caps the cell list at MARKET_REJECT_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: MARKET_REJECT_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { market_rejected: [refused(`lane-${i}`, [`c-${i}`])] }));
    // One pair with two jobs outranks every single-job cell.
    outcomes.push(outcome('JX', { market_rejected: [refused('big', ['big'])] }));
    outcomes.push(outcome('JY', { market_rejected: [refused('big', ['big'])] }));
    const cells = foldMarketRejectedOutcomes(outcomes);
    expect(cells).toHaveLength(MARKET_REJECT_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ lane: 'big', code: 'big', jobs: 2 });
  });
});

describe('router outcomes market_rejected block', () => {
  it('reports rejection tallies folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          market_lane: 'codex',
          market_rejected: [refused('claude', ['quota_exhausted', 'saturated'])],
          merged: true,
        }),
        outcome('B', {
          market_lane: null,
          market_rejected: [refused('claude', ['quota_exhausted'])],
          merged: false,
        }),
        outcome('C', { market_rejected: [refused('claude', null)] }),
        outcome('D', { market_rejected: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.market_rejected).toHaveLength(2);
    const quota = report.market_rejected.find((c) => c.code === 'quota_exhausted')!;
    expect(quota).toMatchObject({
      lane: 'claude', jobs: 2, chosen: 1, resolved: 2, held: 1, merge_rate: 0.5,
    });
    const sat = report.market_rejected.find((c) => c.code === 'saturated')!;
    expect(sat).toMatchObject({ lane: 'claude', jobs: 1, chosen: 1 });
  });

  it('renders one text line per (lane, code) cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          market_lane: 'codex',
          market_rejected: [refused('claude', ['quota_exhausted', 'saturated'])],
          lane: 'codex', merged: true, reverted: false, ci_first_pass: true,
          cost_usd: 1.5, wall_s: 600, empty: true,
        }),
        outcome('B', {
          market_lane: null,
          market_rejected: [refused('claude', ['quota_exhausted']), refused('beta', ['lower_rank'])],
          lane: 'alpha', merged: false, reverted: null, ci_first_pass: false,
          cost_usd: 3, wall_s: 900, empty: false,
        }),
        outcome('C', { market_rejected: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('rejected_lane='));
    // Tied single-job cells order by lane then code: beta|lower_rank
    // precedes claude|saturated; the two-job claude|quota_exhausted
    // leads.
    expect(blockLines).toEqual([
      'rejected_lane=claude rejected_reason=quota_exhausted jobs=2 chosen=1 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=0.5 (2 known) cost_usd_mean=2.25 wall_s_mean=750 empty=0.5 (2 known)',
      'rejected_lane=beta rejected_reason=lower_rank jobs=1 chosen=0 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=0 (1 known) cost_usd_mean=3 wall_s_mean=900 empty=0 (1 known)',
      'rejected_lane=claude rejected_reason=saturated jobs=1 chosen=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
    ]);
    // Rejection lines precede the per-job outcome rows; the
    // merge_signals and wall_times blocks may render between them
    // and the rows.
    const afterRejected = lines.slice(lines.indexOf(blockLines[2]!) + 1);
    expect(afterRejected.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the folded rejection label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('market_rejected=[claude:quota_exhausted+saturated]');
  });

  it('stays empty when no retained outcome recorded a lane refusal with a usable code', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { market_rejected: null }),
        outcome('B', { market_rejected: [] }),
        outcome('C', { market_rejected: [refused('codex', null), refused('beta', [])] }),
      ],
    }), 100);
    expect(report.market_rejected).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('rejected_lane='))).toBe(false);
  });

  it('populates the block end-to-end from real jobs and work-market ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-market-reject-'));
    roots.push(root);
    const runs = join(root, 'runs');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // M1 ran codex, merged; the market had refused claude and beta.
      '{"job":"M1","event":"claim","lane":"codex","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"M1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // M2 ran alpha, closed unmerged; the market routed nowhere after
      // refusing claude and codex — gamma's codes were unrecognizable.
      '{"job":"M2","event":"claim","lane":"alpha","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"M2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T01:10:00Z"}',
      // M3 ran beta and merged; its newest decision refused nothing.
      '{"job":"M3","event":"claim","lane":"beta","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"M3","lane":"beta","phase":"MERGED","ts":"2026-11-01T01:20:00Z","mergedAt":"2026-11-01T02:20:00Z"}',
      // M4 the market never decided — joins no cell.
      '{"job":"M4","event":"claim","lane":"alpha","ts":"2026-11-01T00:40:00Z"}',
      // M5's refusal recorded only unrecognizable codes — reasons
      // stay unrecorded and the lane joins no cell.
      '{"job":"M5","event":"claim","lane":"codex","ts":"2026-11-01T00:50:00Z"}',
      '{"job":"M5","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:50:00Z"}',
    ].join('\n'));
    writeFileSync(join(runs, 'metrics', 'work-market.jsonl'), [
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M1', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
        rejected_lanes: [
          { lane: 'claude', reason_codes: ['quota_exhausted', 'saturated'] },
          { lane: 'beta', reason_codes: ['lower_rank'] },
        ],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M2', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: null,
        override: null, reason_codes: ['no_runnable_lane'],
        rejected_lanes: [
          { lane: 'claude', reason_codes: ['quota_exhausted'] },
          { lane: 'codex', reason_codes: ['saturated'] },
          { lane: 'gamma', reason_codes: ['NOT A CODE!!'] },
        ],
      }),
      // M3's earlier decision refused beta on saturated; the newer
      // decision chose beta and recorded no rejections — the refusal
      // never tallies.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M3', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'beta', chosen_lane: 'alpha',
        override: null, reason_codes: ['resource_fit'],
        rejected_lanes: [{ lane: 'beta', reason_codes: ['saturated'] }],
      }),
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M3', ts: 1767229200,
        work_class: 'repair', preferred_lane: 'beta', chosen_lane: 'beta',
        override: null, reason_codes: ['preferred_lane'], rejected_lanes: [],
      }),
      // M5's only refusal entry recorded codes outside the bounded
      // shape — the lane's reasons read unrecorded and join no cell.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'M5', ts: 1767225600,
        work_class: 'feature', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
        rejected_lanes: [{ lane: 'claude', reason_codes: ['UPPER CASE', 'has space'] }],
      }),
      // A decision naming a job outside the jobs window joins nothing.
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: 'GHOST', ts: 1767225600,
        work_class: 'repair', preferred_lane: 'codex', chosen_lane: 'codex',
        override: null, reason_codes: ['preferred_lane'],
        rejected_lanes: [{ lane: 'claude', reason_codes: ['quota_exhausted'] }],
      }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: ashlar, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.market_state).toBe('read');
    const byKey = new Map(report.market_rejected.map((c) => [`${c.lane}|${c.code}`, c]));
    // claude|quota_exhausted: M1 (merged, chose codex) + M2 (closed
    // unmerged, routed nowhere).
    expect(byKey.get('claude|quota_exhausted')).toMatchObject({
      jobs: 2, chosen: 1, resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
    });
    // claude|saturated: M1 only.
    expect(byKey.get('claude|saturated')).toMatchObject({
      jobs: 1, chosen: 1, resolved: 1, held: 1, merge_rate: 1,
    });
    // beta|lower_rank: M1 only.
    expect(byKey.get('beta|lower_rank')).toMatchObject({
      jobs: 1, chosen: 1, resolved: 1, held: 1, merge_rate: 1,
    });
    // codex|saturated: M2 only — the route-nowhere decision recorded
    // no chosen lane, so chosen stays 0; gamma's all-unrecognizable
    // codes read unrecorded and join no cell.
    expect(byKey.get('codex|saturated')).toMatchObject({
      jobs: 1, chosen: 0, resolved: 1, held: 0, merge_rate: 0,
    });
    // M3's superseded refusal, M4's missing decision, M5's
    // unrecorded reasons and GHOST's out-of-window decision join no
    // cell: four cells covering M1's three pairs plus M2's two usable
    // pairs (gamma's all-unrecognizable codes read unrecorded).
    expect(report.market_rejected).toHaveLength(4);
    expect(report.market_rejected.reduce((n, c) => n + c.jobs, 0)).toBe(5);
  });
});
