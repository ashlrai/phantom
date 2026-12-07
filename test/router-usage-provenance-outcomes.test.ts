import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  USAGE_PROVENANCE_OUTCOMES_MAX_CELLS,
  foldUsageProvenanceOutcomes,
} from '../src/core/router/usage-provenance-outcomes.js';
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

describe('foldUsageProvenanceOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded provenance label', () => {
    expect(foldUsageProvenanceOutcomes([])).toEqual([]);
    expect(foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: null, usage_missing: null }),
      outcome('B', { usage_source: null, usage_missing: null, tokens_total: 5000 }),
    ])).toEqual([]);
  });

  it('tallies jobs, tokens_known and the outcome block per recorded (kind, label)', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'tokens-line', tokens_total: 9000, merged: true }),
      outcome('B', { usage_source: 'tokens-line', tokens_total: 3000, merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { usage_source: 'tokens-line', merged: true, reverted: true }),
      outcome('D', { usage_missing: 'claude-result-not-in-log', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { usage_missing: 'claude-result-not-in-log', merged: true, empty: false }),
      // A job with no provenance label joins no cell.
      outcome('F', { usage_source: null, usage_missing: null }),
    ]);
    expect(cells).toHaveLength(2);
    const source = cells.find((c) => c.kind === 'source')!;
    expect(source).toMatchObject({
      kind: 'source', label: 'tokens-line', jobs: 3,
      tokens_known: 2,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 3, ci_first_pass_rate: 0.666667,
      cost_known: 3, cost_usd_mean: 2,
      wall_known: 3, wall_s_mean: 700,
      empty_known: 1, empty: 1, empty_rate: 1,
    });
    const missing = cells.find((c) => c.kind === 'missing')!;
    expect(missing).toMatchObject({
      kind: 'missing', label: 'claude-result-not-in-log', jobs: 2,
      tokens_known: 0,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // Largest cell first; missing sorts before source on a tie.
    expect(cells[0]!.kind).toBe('source');
  });

  it('joins an outcome carrying both labels to one cell of each kind', () => {
    // The Devin lane's real shape: sessions.db answered with billed ACUs
    // but a response lacked token metrics — source and missing coexist.
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', {
        usage_source: 'devin-sessions-db', usage_missing: 'devin-usage-incomplete',
        tokens_total: null, acus: 1.25, merged: true,
      }),
      outcome('B', { usage_source: 'devin-sessions-db', tokens_total: 4000, merged: false }),
    ]);
    expect(cells).toHaveLength(2);
    const source = cells.find((c) => c.kind === 'source' && c.label === 'devin-sessions-db')!;
    expect(source).toMatchObject({ jobs: 2, tokens_known: 1, resolved: 2, held: 1, merge_rate: 0.5 });
    const missing = cells.find((c) => c.kind === 'missing' && c.label === 'devin-usage-incomplete')!;
    expect(missing).toMatchObject({ jobs: 1, tokens_known: 0, resolved: 1, held: 1, merge_rate: 1 });
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_missing: 'tokens-line-not-in-log', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, tokens_total: null }),
      outcome('B', { usage_missing: 'tokens-line-not-in-log', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, tokens_total: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'missing', label: 'tokens-line-not-in-log', jobs: 2, tokens_known: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('counts a merge recorded as reverted in resolved, never in held', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'claude-result-json', merged: true, reverted: true }),
      outcome('B', { usage_source: 'claude-result-json', merged: true }),
      outcome('C', { usage_source: 'claude-result-json', merged: false }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'source', label: 'claude-result-json', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
    });
  });

  it('orders cells by jobs descending, then kind (missing before source), then label', () => {
    const cells = foldUsageProvenanceOutcomes([
      outcome('A', { usage_source: 'tokens-line' }),
      outcome('B', { usage_missing: 'devin-usage-incomplete' }),
      outcome('C', { usage_missing: 'claude-result-not-in-log' }),
      outcome('D', { usage_missing: 'claude-result-not-in-log' }),
      outcome('E', { usage_source: 'tokens-line' }),
      outcome('F', { usage_source: 'devin-sessions-db' }),
    ]);
    expect(cells.map((c) => `${c.kind}:${c.label}`)).toEqual([
      'missing:claude-result-not-in-log',
      'source:tokens-line',
      'missing:devin-usage-incomplete',
      'source:devin-sessions-db',
    ]);
  });

  it('caps the cell list at USAGE_PROVENANCE_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: USAGE_PROVENANCE_OUTCOMES_MAX_CELLS + 4 }, (_, i) =>
      outcome(`J${i}`, { usage_missing: `gap-${i}` }));
    outcomes.push(outcome('JX', { usage_missing: 'gap-big' }));
    outcomes.push(outcome('JY', { usage_missing: 'gap-big' }));
    const cells = foldUsageProvenanceOutcomes(outcomes);
    expect(cells).toHaveLength(USAGE_PROVENANCE_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ kind: 'missing', label: 'gap-big', jobs: 2 });
  });
});

describe('router outcomes usage_provenance block', () => {
  it('reports usage_provenance folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_source: 'tokens-line', merged: true }),
        outcome('B', { usage_missing: 'claude-result-not-in-log', merged: false }),
        outcome('C', { usage_source: null, usage_missing: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.usage_provenance).toHaveLength(2);
    const source = report.usage_provenance.find((c) => c.kind === 'source')!;
    expect(source).toMatchObject({ label: 'tokens-line', jobs: 1, held: 1, merge_rate: 1 });
    const missing = report.usage_provenance.find((c) => c.kind === 'missing')!;
    expect(missing).toMatchObject({ label: 'claude-result-not-in-log', jobs: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per cell before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { usage_source: 'tokens-line', tokens_total: 9000, merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: true }),
        outcome('B', { usage_missing: 'devin-usage-incomplete', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null, tokens_total: null }),
        outcome('C', { usage_source: null, usage_missing: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const provLines = lines.filter((l) => l.startsWith('kind='));
    expect(provLines).toEqual([
      'kind=missing label=devin-usage-incomplete jobs=1 tokens_known=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown',
      'kind=source label=tokens-line jobs=1 tokens_known=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=1 (1 known)',
    ]);
    // Provenance lines precede the per-job outcome rows; sibling blocks may
    // render between them and the rows.
    const afterProvenance = lines.slice(lines.indexOf(provLines[1]!) + 1);
    expect(afterProvenance.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome carried a recorded provenance label', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { usage_source: null, usage_missing: null }), outcome('B', { usage_source: null, usage_missing: null })],
    }), 100);
    expect(report.usage_provenance).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('kind='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-usage-provenance-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // tokens-line measured the total and the job merged.
      '{"job":"J1","lane":"alpha","event":"finish","empty":false,"exit_code":0,"usage_source":"tokens-line","tokens_total":42000,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":0.5,"wall_s":120,"ci_first_pass":true}',
      // claude lane: result JSON absent from the tail — a capture gap.
      '{"job":"J2","lane":"claude","event":"finish","empty":false,"exit_code":0,"usage_missing":"claude-result-not-in-log","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"claude","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
      // devin lane: sessions.db answered with ACUs but no token metrics —
      // source and missing coexist on the same finish row.
      '{"job":"J3","lane":"devin","event":"finish","empty":false,"exit_code":0,"usage_source":"devin-sessions-db","usage_missing":"devin-usage-incomplete","acus":1.5,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"devin","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:30:00Z","cost_usd":2,"wall_s":900}',
      // A later finish row without provenance labels leaves the standing
      // record untouched — J4 still tallies under its earlier source.
      '{"job":"J4","lane":"beta","event":"finish","empty":false,"exit_code":0,"usage_source":"tokens-line","tokens_total":8000,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J4","lane":"beta","event":"finish","empty":false,"exit_code":0,"ts":"2026-11-01T00:30:00Z"}',
      '{"job":"J4","lane":"beta","phase":"CLOSED","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    const byCell = new Map(report.usage_provenance.map((c) => [`${c.kind}:${c.label}`, c]));
    expect(byCell.get('source:tokens-line')).toMatchObject({
      jobs: 2, tokens_known: 2, resolved: 2, held: 1, merge_rate: 0.5,
    });
    expect(byCell.get('missing:claude-result-not-in-log')).toMatchObject({
      jobs: 1, tokens_known: 0, resolved: 1, held: 0, merge_rate: 0,
    });
    expect(byCell.get('source:devin-sessions-db')).toMatchObject({
      jobs: 1, tokens_known: 0, resolved: 1, held: 1, merge_rate: 1,
    });
    expect(byCell.get('missing:devin-usage-incomplete')).toMatchObject({
      jobs: 1, tokens_known: 0, resolved: 1, held: 1, merge_rate: 1,
    });
    expect(report.usage_provenance).toHaveLength(4);
  });
});
