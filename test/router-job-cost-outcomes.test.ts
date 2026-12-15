import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';
import {
  JOB_COST_OUTCOMES_MAX_CELLS,
  foldJobCostOutcomes,
} from '../src/core/router/job-cost-outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: null, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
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
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: 1.25,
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
    dupcheck_state: 'missing', dupcheck_truncated: false,
    merge_events_state: 'missing', merge_events_truncated: false,
    revert_ledger_state: 'missing',
    authority_state: 'missing',
    reward_state: 'missing', reward_truncated: false,
    launch_cost_state: 'missing', launch_cost_truncated: false,
    cross_review_state: 'missing', cross_review_truncated: false,
    review_signal_state: 'missing', review_signal_truncated: false,
    job_cost_state: 'missing', job_cost_truncated: false,
    red_master_state: 'missing', red_master_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  };
}

describe('foldJobCostOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded modeled cost', () => {
    expect(foldJobCostOutcomes([])).toEqual([]);
    expect(foldJobCostOutcomes([
      outcome('A', { modeled_cost_usd: null }),
      outcome('B', { modeled_cost_usd: null, lane: 'beta' }),
      // A modeled figure with no recorded lane cannot join a lane cell.
      outcome('C', { lane: null }),
    ])).toEqual([]);
  });

  it('tallies jobs, modeled spend, resolved, held, reverted and modeled dollars per held merge per lane', () => {
    const cells = foldJobCostOutcomes([
      // alpha: two held merges + one reverted + one closed, modeled 1.0 each.
      outcome('A', { lane: 'alpha', modeled_cost_usd: 1.0, merged: true, reverted: null }),
      outcome('B', { lane: 'alpha', modeled_cost_usd: 1.0, merged: true, reverted: true }),
      outcome('C', { lane: 'alpha', modeled_cost_usd: 1.0, merged: true, reverted: null }),
      outcome('D', { lane: 'alpha', modeled_cost_usd: 1.0, merged: false, reverted: null }),
      outcome('E', { lane: 'alpha', modeled_cost_usd: 1.0, merged: null, reverted: null }),
      // beta: one held merge, modeled 4.0.
      outcome('F', { lane: 'beta', modeled_cost_usd: 4.0, merged: true, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    // Highest summed modeled spend first: alpha 5.0, beta 4.0.
    expect(cells.map((c) => c.lane)).toEqual(['alpha', 'beta']);
    const alpha = cells[0]!;
    expect(alpha).toMatchObject({
      lane: 'alpha', jobs: 5, modeled_usd_mean: 1,
      resolved: 4, held: 2, reverted: 1, merge_rate: 0.5,
      // 5.0 modeled spend / 2 held merges = 2.5 modeled dollars per merge.
      modeled_per_merge_usd: 2.5,
    });
    const beta = cells[1]!;
    expect(beta).toMatchObject({
      lane: 'beta', jobs: 1, modeled_usd_mean: 4,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      modeled_per_merge_usd: 4,
    });
  });

  it('keeps modeled_per_merge_usd and merge_rate null when no merge verdict was recorded', () => {
    const cells = foldJobCostOutcomes([
      outcome('A', { lane: 'alpha', modeled_cost_usd: 2.0, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { lane: 'alpha', modeled_cost_usd: 2.0, merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, modeled_usd_mean: 2, resolved: 0, held: 0, reverted: 0,
      merge_rate: null, modeled_per_merge_usd: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('reports the billed cost_usd mean beside modeled spend for contrast', () => {
    const cells = foldJobCostOutcomes([
      outcome('A', { lane: 'alpha', modeled_cost_usd: 1.0, cost_usd: 0.5, merged: true }),
      outcome('B', { lane: 'alpha', modeled_cost_usd: 1.0, cost_usd: null, merged: true }),
      outcome('C', { lane: 'beta', modeled_cost_usd: 2.0, cost_usd: 3.0, merged: false }),
    ]);
    const alpha = cells.find((c) => c.lane === 'alpha')!;
    expect(alpha).toMatchObject({ cost_known: 1, cost_usd_mean: 0.5 });
    const beta = cells.find((c) => c.lane === 'beta')!;
    expect(beta).toMatchObject({ cost_known: 1, cost_usd_mean: 3 });
  });

  it('treats each recorded lane as its own cell, verbatim', () => {
    const cells = foldJobCostOutcomes([
      outcome('A', { lane: 'alpha', modeled_cost_usd: 1 }),
      outcome('B', { lane: 'Beta Lane', modeled_cost_usd: 1 }),
      outcome('C', { lane: 'beta', modeled_cost_usd: 1 }),
    ]);
    // Cells sort by summed spend then lane — all spend equal here, so lane asc.
    expect(cells.map((c) => c.lane).sort()).toEqual(['Beta Lane', 'alpha', 'beta']);
  });

  it('orders cells by summed modeled spend then lane deterministically', () => {
    const cells = foldJobCostOutcomes([
      outcome('A', { lane: 'alpha', modeled_cost_usd: 1 }),
      outcome('B', { lane: 'beta', modeled_cost_usd: 9 }),
      outcome('C', { lane: 'gamma', modeled_cost_usd: 3 }),
      outcome('D', { lane: 'beta', modeled_cost_usd: 1 }),
    ]);
    // beta 10.0, gamma 3.0, alpha 1.0.
    expect(cells.map((c) => c.lane)).toEqual(['beta', 'gamma', 'alpha']);
    expect(cells[0]).toMatchObject({ lane: 'beta', jobs: 2, modeled_usd_mean: 5 });
  });

  it('caps the cell list at JOB_COST_OUTCOMES_MAX_CELLS keeping the highest modeled spend', () => {
    const outcomes = Array.from({ length: JOB_COST_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { lane: `lane-${i}`, modeled_cost_usd: 1 }));
    outcomes.push(outcome('JX', { lane: 'lane-big', modeled_cost_usd: 100 }));
    const cells = foldJobCostOutcomes(outcomes);
    expect(cells).toHaveLength(JOB_COST_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ lane: 'lane-big', jobs: 1 });
  });
});

describe('router outcomes job_costs block', () => {
  it('reports modeled spend folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', modeled_cost_usd: 2.0, merged: true }),
        outcome('B', { lane: 'beta', modeled_cost_usd: 4.0, merged: false }),
        outcome('C', { lane: 'alpha', modeled_cost_usd: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.job_costs).toHaveLength(2);
    const alpha = report.job_costs.find((c) => c.lane === 'alpha')!;
    expect(alpha).toMatchObject({ jobs: 1, modeled_usd_mean: 2, resolved: 1, held: 1, merge_rate: 1, modeled_per_merge_usd: 2 });
    const beta = report.job_costs.find((c) => c.lane === 'beta')!;
    expect(beta).toMatchObject({ jobs: 1, modeled_usd_mean: 4, resolved: 1, held: 0, merge_rate: 0, modeled_per_merge_usd: null });
  });

  it('renders one text line per lane before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane: 'alpha', modeled_cost_usd: 2.0, merged: true, ci_first_pass: false, cost_usd: 0.5, wall_s: 300, empty: false }),
        outcome('B', { lane: 'beta', modeled_cost_usd: 4.0, merged: null, empty: true }),
        outcome('C', { lane: 'alpha', modeled_cost_usd: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const costLines = lines.filter((l) => l.startsWith('job_cost_lane='));
    expect(costLines).toEqual([
      'job_cost_lane=beta jobs=1 modeled_usd_mean=4 modeled_per_merge=unknown resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=600 empty=1 (1 known)',
      'job_cost_lane=alpha jobs=1 modeled_usd_mean=2 modeled_per_merge=2 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=0.5 wall_s_mean=300 empty=0 (1 known)',
    ]);
    // Job-cost lines precede the per-job outcome rows.
    expect(lines.findIndex((l) => l.includes('merged='))).toBeGreaterThan(lines.indexOf(costLines[1]!));
  });

  it('stays empty when no retained outcome carried a recorded modeled cost beside a lane', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { modeled_cost_usd: null }), outcome('B', { lane: null })],
    }), 100);
    expect(report.job_costs).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('job_cost_lane='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger modeled-cost join', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-job-costs-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","lane":"alpha","event":"finish","phase":"DONE","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"J2","lane":"beta","event":"finish","phase":"DONE","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"beta","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'job-cost-model.jsonl'), [
      '{"schema":"ashlr.job-cost-model/v1","job":"J1","modeledValueUsd":1.5}',
      '{"schema":"ashlr.job-cost-model/v1","job":"J2","modeledValueUsd":3.0}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.job_costs).toHaveLength(2);
    const byLane = new Map(report.job_costs.map((c) => [c.lane, c]));
    expect(byLane.get('alpha')).toMatchObject({
      jobs: 1, modeled_usd_mean: 1.5, resolved: 1, held: 1, merge_rate: 1, modeled_per_merge_usd: 1.5,
    });
    expect(byLane.get('beta')).toMatchObject({
      jobs: 1, modeled_usd_mean: 3, resolved: 1, held: 0, merge_rate: 0, modeled_per_merge_usd: null,
    });
  });
});
