import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  COST_OUTCOMES_MAX_CELLS,
  foldCostOutcomes,
} from '../src/core/router/cost-outcomes.js';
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
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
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
    red_master_state: 'missing', red_master_truncated: false,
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

/** The five recorded cost figures on one outcome; pass only the ones under test. */
function figures(over: {
  costUsd?: number | null; tokens?: number | null; acus?: number | null; poolPct?: number | null; modeled?: number | null;
}): Partial<RouterOutcome> {
  return {
    cost_usd: over.costUsd === undefined ? null : over.costUsd,
    tokens_total: over.tokens === undefined ? null : over.tokens,
    acus: over.acus === undefined ? null : over.acus,
    pool_pct_used: over.poolPct === undefined ? null : over.poolPct,
    modeled_cost_usd: over.modeled === undefined ? null : over.modeled,
  };
}

describe('foldCostOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded cost figure', () => {
    expect(foldCostOutcomes([])).toEqual([]);
    expect(foldCostOutcomes([
      outcome('A', figures({})),
      outcome('B', { cost_usd: null, tokens_total: null, acus: null, pool_pct_used: null, modeled_cost_usd: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs and the outcome block per recorded (signal, band)', () => {
    const cells = foldCostOutcomes([
      // Cheap across every unit: sub-dollar, 100k tokens, 1 ACU, half a pool point, sub-dollar modeled — merged clean.
      outcome('A', {
        ...figures({ costUsd: 0.5, tokens: 100_000, acus: 1, poolPct: 0.5, modeled: 0.4 }),
        merged: true, ci_first_pass: true, wall_s: 300, empty: false,
      }),
      // Mid-priced, merged then reverted, CI failed, finished empty.
      outcome('B', {
        ...figures({ costUsd: 20, tokens: 2_000_000, acus: 20, poolPct: 10, modeled: 30 }),
        merged: true, reverted: true, ci_first_pass: false, wall_s: 1200, empty: true,
      }),
      // Steep across every unit, closed unmerged with no CI/wall/empty verdicts.
      outcome('C', {
        ...figures({ costUsd: 100, tokens: 20_000_000, acus: 200, poolPct: 80, modeled: 100 }),
        merged: false, ci_first_pass: null, wall_s: null, empty: null,
      }),
      // Only a dollar figure recorded — joins the one cost_usd cell its band earns.
      outcome('D', { ...figures({ costUsd: 30 }), merged: null, ci_first_pass: null, wall_s: null, empty: null }),
      // No recorded figure joins no cell.
      outcome('E', figures({})),
    ]);
    // One outcome feeds up to five cells — one per recorded unit.
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'cost_usd:usd_0_1',
      'cost_usd:usd_16_64',
      'cost_usd:usd_64_plus',
      'tokens_total:tok_0_250k',
      'tokens_total:tok_1m_4m',
      'tokens_total:tok_16m_plus',
      'acus:acu_0_2',
      'acus:acu_8_32',
      'acus:acu_128_plus',
      'pool_pct_used:pct_0_1',
      'pool_pct_used:pct_4_16',
      'pool_pct_used:pct_64_plus',
      'modeled_cost_usd:mod_0_1',
      'modeled_cost_usd:mod_16_64',
      'modeled_cost_usd:mod_64_plus',
    ]);
    const cheapUsd = cells.find((c) => c.signal === 'cost_usd' && c.band === 'usd_0_1')!;
    expect(cheapUsd).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 0.5,
      wall_known: 1, wall_s_mean: 300,
      empty_known: 1, empty: 0, empty_rate: 0,
      figure_known: 1, figure_mean: 0.5,
    });
    // B (20) and D (30) share usd_16_64; D's unrecorded merge verdict keeps resolved at 1.
    const midUsd = cells.find((c) => c.signal === 'cost_usd' && c.band === 'usd_16_64')!;
    expect(midUsd).toMatchObject({
      jobs: 2, resolved: 1, held: 0, reverted: 1, merge_rate: 0,
      ci_first_pass_known: 1, ci_first_pass_rate: 0,
      cost_known: 2, cost_usd_mean: 25,
      wall_known: 1, wall_s_mean: 1200,
      empty_known: 1, empty: 1, empty_rate: 1,
      figure_known: 2, figure_mean: 25,
    });
    // The same outcome's token figure bands separately and reports its own unit's mean.
    const steepTok = cells.find((c) => c.signal === 'tokens_total' && c.band === 'tok_16m_plus')!;
    expect(steepTok).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      cost_known: 1, cost_usd_mean: 100,
      figure_known: 1, figure_mean: 20_000_000,
    });
    const steepPct = cells.find((c) => c.signal === 'pool_pct_used' && c.band === 'pct_64_plus')!;
    expect(steepPct).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, figure_mean: 80 });
    // The modeled figure bands under its own mod_* ladder and reports modeled dollars.
    const steepMod = cells.find((c) => c.signal === 'modeled_cost_usd' && c.band === 'mod_64_plus')!;
    expect(steepMod).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      figure_known: 1, figure_mean: 100,
    });
  });

  it('bands modeled_cost_usd under mod_* edges and never mixes it with billed cost_usd', () => {
    const cells = foldCostOutcomes([
      // Subscription-lane shape: modeled estimate only, no billed spend recorded.
      outcome('A', { ...figures({ modeled: 8 }), merged: true, lane: 'sub' }),
      outcome('B', { ...figures({ modeled: 8, costUsd: 8 }), merged: true, lane: 'sub' }),
      outcome('C', { ...figures({ modeled: 0.2 }), merged: false, lane: 'metered' }),
    ]);
    // A and B share mod_4_16 (8 modeled); C lands mod_0_1. cost_usd cells exist
    // only for B's billed 8 — the modeled figure never joins a usd_* band.
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'cost_usd:usd_4_16',
      'modeled_cost_usd:mod_0_1',
      'modeled_cost_usd:mod_4_16',
    ]);
    const mod = cells.find((c) => c.signal === 'modeled_cost_usd' && c.band === 'mod_4_16')!;
    expect(mod).toMatchObject({ jobs: 2, resolved: 2, held: 2, merge_rate: 1, figure_mean: 8 });
    const usd = cells.find((c) => c.signal === 'cost_usd')!;
    expect(usd).toMatchObject({ jobs: 1, figure_mean: 8 });
  });

  it('keeps merge_rate, ci_first_pass_rate, every mean and empty_rate null when the cohort recorded none', () => {
    const cells = foldCostOutcomes([
      outcome('A', { ...figures({ tokens: 300_000, acus: 3 }), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { ...figures({ tokens: 500_000, acus: 5 }), merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    // Both land in tok_250k_1m for tokens_total; acus splits 3→acu_2_8 and 5→acu_2_8? No —
    // 3 and 5 both band acu_2_8, so acus gets one two-job cell as well.
    const tok = cells.find((c) => c.signal === 'tokens_total')!;
    expect(tok).toMatchObject({
      band: 'tok_250k_1m', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      figure_known: 2, figure_mean: 400_000,
    });
    const acu = cells.find((c) => c.signal === 'acus')!;
    expect(acu).toMatchObject({ band: 'acu_2_8', jobs: 2, figure_mean: 4 });
  });

  it('treats a merge recorded as reverted as resolved but never held', () => {
    const cells = foldCostOutcomes([
      outcome('A', { ...figures({ costUsd: 2 }), merged: true, reverted: true }),
      outcome('B', { ...figures({ costUsd: 2 }), merged: true, reverted: null }),
      outcome('C', { ...figures({ costUsd: 2 }), merged: false }),
      outcome('D', { ...figures({ costUsd: 2 }), merged: null }),
    ]);
    const usd = cells.find((c) => c.signal === 'cost_usd')!;
    expect(usd).toMatchObject({
      band: 'usd_1_4', jobs: 4, resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('presents cells signal by signal, each ladder cheap to steep', () => {
    const cells = foldCostOutcomes([
      // One outcome per ladder rung across all five signals.
      outcome('A', figures({ costUsd: 0.5, tokens: 50_000, acus: 1, poolPct: 0.5, modeled: 0.5 })),
      outcome('B', figures({ costUsd: 2, tokens: 300_000, acus: 3, poolPct: 2, modeled: 2 })),
      outcome('C', figures({ costUsd: 8, tokens: 2_000_000, acus: 10, poolPct: 8, modeled: 8 })),
      outcome('D', figures({ costUsd: 30, tokens: 8_000_000, acus: 50, poolPct: 30, modeled: 30 })),
      outcome('E', figures({ costUsd: 100, tokens: 20_000_000, acus: 200, poolPct: 80, modeled: 100 })),
    ]);
    expect(cells.map((c) => `${c.signal}:${c.band}`)).toEqual([
      'cost_usd:usd_0_1',
      'cost_usd:usd_1_4',
      'cost_usd:usd_4_16',
      'cost_usd:usd_16_64',
      'cost_usd:usd_64_plus',
      'tokens_total:tok_0_250k',
      'tokens_total:tok_250k_1m',
      'tokens_total:tok_1m_4m',
      'tokens_total:tok_4m_16m',
      'tokens_total:tok_16m_plus',
      'acus:acu_0_2',
      'acus:acu_2_8',
      'acus:acu_8_32',
      'acus:acu_32_128',
      'acus:acu_128_plus',
      'pool_pct_used:pct_0_1',
      'pool_pct_used:pct_1_4',
      'pool_pct_used:pct_4_16',
      'pool_pct_used:pct_16_64',
      'pool_pct_used:pct_64_plus',
      'modeled_cost_usd:mod_0_1',
      'modeled_cost_usd:mod_1_4',
      'modeled_cost_usd:mod_4_16',
      'modeled_cost_usd:mod_16_64',
      'modeled_cost_usd:mod_64_plus',
    ]);
    // The vocabulary is closed at five signals on five-band ladders —
    // every honest fold stays under the cap.
    expect(cells).toHaveLength(25);
    expect(cells.length).toBeLessThanOrEqual(COST_OUTCOMES_MAX_CELLS);
  });
});

describe('router outcomes costs block', () => {
  it('reports costs folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { ...figures({ costUsd: 0.5, tokens: 100_000, modeled: 0.4 }), merged: true }),
        outcome('B', { ...figures({ costUsd: 100, tokens: 20_000_000 }), merged: false }),
        outcome('C', figures({})),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    // A joins three cells (cost_usd + tokens_total + modeled_cost_usd); B joins two; C joins none.
    expect(report.costs).toHaveLength(5);
    const steep = report.costs.find((c) => c.signal === 'cost_usd' && c.band === 'usd_64_plus')!;
    expect(steep).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, figure_mean: 100 });
    const cheap = report.costs.find((c) => c.signal === 'tokens_total' && c.band === 'tok_0_250k')!;
    expect(cheap).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, figure_mean: 100_000 });
    const modeled = report.costs.find((c) => c.signal === 'modeled_cost_usd')!;
    expect(modeled).toMatchObject({ band: 'mod_0_1', jobs: 1, held: 1, merge_rate: 1, figure_mean: 0.4 });
  });

  it('renders one text line per (signal, band) before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', {
          ...figures({ costUsd: 2 }),
          merged: true, ci_first_pass: false, wall_s: 300, empty: false,
        }),
        outcome('B', {
          ...figures({ tokens: 500_000 }),
          merged: null, ci_first_pass: true, wall_s: 600, empty: null,
        }),
        outcome('C', figures({})),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const costLines = lines.filter((l) => l.startsWith('cost_signal='));
    expect(costLines).toEqual([
      'cost_signal=cost_usd cost_band=usd_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) figure_mean=2',
      'cost_signal=tokens_total cost_band=tok_250k_1m jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=600 empty=unknown figure_mean=500000',
    ]);
    // Cost lines precede the per-job outcome rows; the other tally
    // blocks may render between them and the rows.
    const afterCosts = lines.slice(lines.indexOf(costLines[costLines.length - 1]!) + 1);
    expect(afterCosts.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line still carries the recorded cost labels.
    expect(lines.find((l) => l.startsWith('A '))).toContain('cost_usd=2');
    expect(lines.find((l) => l.startsWith('C '))).toContain('cost_usd=unknown');
  });

  it('stays empty when no retained outcome carried a recorded cost figure', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', figures({})), outcome('B', { cost_usd: null, tokens_total: null, acus: null, pool_pct_used: null, modeled_cost_usd: null })],
    }), 100);
    expect(report.costs).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('cost_signal='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-costs-'));
    roots.push(root);
    const runs = join(root, 'runs');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      // J1 cheap across the metered figures and merged.
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:00:00Z","mergedAt":"2026-11-01T01:00:00Z","cost_usd":0.5,"tokens_total":100000,"acus":1,"wall_s":300,"ci_first_pass":true}',
      // J2 steep across the metered figures, closed unmerged.
      '{"job":"J2","lane":"alpha","phase":"CLOSED","ts":"2026-11-01T00:10:00Z","cost_usd":20,"tokens_total":2000000,"acus":20,"wall_s":1200,"ci_first_pass":false}',
      // J3 recorded no cost figures at all.
      '{"job":"J3","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:20:00Z","mergedAt":"2026-11-01T01:20:00Z"}',
    ].join('\n'));
    // The job-cost-model ledger prices J1 and J2's finishes; J3 stays unpriced.
    writeFileSync(join(runs, 'metrics', 'job-cost-model.jsonl'), [
      '{"schema":"ashlr.job-cost-model/v1","job":"J1","lane":"alpha","ts":"2026-11-01T01:00:00Z","realSpendUsd":null,"modeledValueUsd":0.4,"method":"tokens-x-list-price","inputs":{},"source":null,"confidence":"medium","reason":null}',
      '{"schema":"ashlr.job-cost-model/v1","job":"J2","lane":"alpha","ts":"2026-11-01T00:10:00Z","realSpendUsd":null,"modeledValueUsd":30,"method":"window-share-x-plan-price","inputs":{},"source":null,"confidence":"medium","reason":null}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: runs, ashlarDir: join(root, 'ashlar'), authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    const byJob = new Map(result.outcomes.map((o) => [o.job_id, o]));
    expect(byJob.get('J1')).toMatchObject({ cost_usd: 0.5, tokens_total: 100000, acus: 1, modeled_cost_usd: 0.4 });
    expect(byJob.get('J2')).toMatchObject({ cost_usd: 20, tokens_total: 2000000, acus: 20, modeled_cost_usd: 30 });
    expect(byJob.get('J3')).toMatchObject({ cost_usd: null, tokens_total: null, acus: null, modeled_cost_usd: null });

    // J1 joins four cheap cells; J2 joins four steep cells; J3 joins none.
    expect(report.costs).toHaveLength(8);
    const byCell = new Map(report.costs.map((c) => [`${c.signal}:${c.band}`, c]));
    expect(byCell.get('cost_usd:usd_0_1')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 0.5, wall_known: 1, wall_s_mean: 300,
      figure_known: 1, figure_mean: 0.5,
    });
    expect(byCell.get('cost_usd:usd_16_64')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
      figure_mean: 20,
    });
    expect(byCell.get('tokens_total:tok_1m_4m')).toMatchObject({
      jobs: 1, held: 0, figure_mean: 2_000_000,
    });
    expect(byCell.get('acus:acu_8_32')).toMatchObject({
      jobs: 1, held: 0, figure_mean: 20,
    });
    expect(byCell.get('modeled_cost_usd:mod_0_1')).toMatchObject({
      jobs: 1, resolved: 1, held: 1, merge_rate: 1, figure_mean: 0.4,
    });
    expect(byCell.get('modeled_cost_usd:mod_16_64')).toMatchObject({
      jobs: 1, resolved: 1, held: 0, merge_rate: 0, figure_mean: 30,
    });
    // J3's unrecorded figures contribute to no cell.
    expect(report.costs.reduce((n, c) => n + c.jobs, 0)).toBe(8);
  });
});
