import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  HINT_BLOCK_OUTCOMES_MAX_CELLS,
  foldHintBlockOutcomes,
} from '../src/core/router/hint-block-outcomes.js';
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

describe('foldHintBlockOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded blocking code', () => {
    expect(foldHintBlockOutcomes([])).toEqual([]);
    expect(foldHintBlockOutcomes([
      outcome('A', { lane_hint_blocked_by: null }),
      // A recorded empty list is the market's own "nothing blocked
      // it" verdict — the preferred lane was unknown to the market or
      // merely outranked — so it joins no cell either.
      outcome('B', { lane_hint_blocked_by: [] }),
      outcome('C', { lane_hint_blocked_by: null, lane_hint: 'alpha', lane_override: 'resource_fit' }),
    ])).toEqual([]);
  });

  it('tallies jobs, the hinted count and the outcome block per recorded code', () => {
    const cells = foldHintBlockOutcomes([
      outcome('A', { lane_hint: 'claude', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted', 'saturated'], merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { lane_hint: 'claude', lane_override: 'preferred_lane_fallback', lane_hint_blocked_by: ['quota_exhausted'], merged: false, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { lane_hint: 'claude', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted'], merged: true, reverted: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('D', { lane_hint_blocked_by: ['saturated'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // No recorded blocking code joins no cell.
      outcome('E', { lane_hint_blocked_by: null }),
      outcome('F', { lane_hint_blocked_by: [] }),
    ]);
    expect(cells).toHaveLength(2);
    const quota = cells.find((c) => c.code === 'quota_exhausted')!;
    expect(quota).toMatchObject({
      code: 'quota_exhausted', jobs: 3, hinted: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
    const sat = cells.find((c) => c.code === 'saturated')!;
    expect(sat).toMatchObject({
      code: 'saturated', jobs: 2, hinted: 1,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 1, empty: 0, empty_rate: 0,
    });
    // Largest cell first.
    expect(cells[0]!.code).toBe('quota_exhausted');
  });

  it('joins an outcome once per distinct code however often the claim repeated it', () => {
    const cells = foldHintBlockOutcomes([
      outcome('A', { lane_hint_blocked_by: ['held', 'held', 'saturated', 'held'] }),
    ]);
    expect(cells.map((c) => [c.code, c.jobs])).toEqual([
      ['held', 1], ['saturated', 1],
    ]);
  });

  it('keeps merge_rate, empty_rate and every mean null when nothing recorded them', () => {
    const cells = foldHintBlockOutcomes([
      outcome('A', { lane_hint_blocked_by: ['hysteresis_lane'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { lane_hint_blocked_by: ['hysteresis_lane'], merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      code: 'hysteresis_lane', jobs: 2, hinted: 0,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('orders cells by jobs then code deterministically', () => {
    const cells = foldHintBlockOutcomes([
      outcome('A', { lane_hint_blocked_by: ['saturated'] }),
      outcome('B', { lane_hint_blocked_by: ['quota_exhausted'] }),
      outcome('C', { lane_hint_blocked_by: ['saturated'] }),
      outcome('D', { lane_hint_blocked_by: ['held'] }),
      outcome('E', { lane_hint_blocked_by: ['held'] }),
      outcome('F', { lane_hint_blocked_by: ['held'] }),
    ]);
    expect(cells.map((c) => c.code)).toEqual([
      'held', 'saturated', 'quota_exhausted',
    ]);
  });

  it('caps the cell list at HINT_BLOCK_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: HINT_BLOCK_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { lane_hint_blocked_by: [`c-${i}`] }));
    outcomes.push(outcome('JX', { lane_hint_blocked_by: ['c-big'] }));
    outcomes.push(outcome('JY', { lane_hint_blocked_by: ['c-big'] }));
    const cells = foldHintBlockOutcomes(outcomes);
    expect(cells).toHaveLength(HINT_BLOCK_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ code: 'c-big', jobs: 2 });
  });
});

describe('router outcomes hint_blocks block', () => {
  it('reports blocking codes folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane_hint: 'claude', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted', 'saturated'], merged: true }),
        outcome('B', { lane_hint: 'claude', lane_override: 'preferred_lane_fallback', lane_hint_blocked_by: ['quota_exhausted'], merged: false }),
        outcome('C', { lane_hint_blocked_by: [] }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.hint_blocks).toHaveLength(2);
    const quota = report.hint_blocks.find((c) => c.code === 'quota_exhausted')!;
    expect(quota).toMatchObject({ jobs: 2, hinted: 2, resolved: 2, held: 1, merge_rate: 0.5 });
    const sat = report.hint_blocks.find((c) => c.code === 'saturated')!;
    expect(sat).toMatchObject({ jobs: 1, hinted: 1 });
  });

  it('renders one text line per code before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { lane_hint: 'claude', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted'], merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { lane_hint_blocked_by: ['saturated', 'held'], merged: null, empty: null }),
        outcome('C', { lane_hint_blocked_by: [] }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const blockLines = lines.filter((l) => l.startsWith('blocked_by='));
    expect(blockLines).toEqual([
      'blocked_by=held jobs=1 hinted=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'blocked_by=quota_exhausted jobs=1 hinted=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'blocked_by=saturated jobs=1 hinted=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    // Blocking-code lines precede the per-job outcome rows; the
    // merge_signals and wall_times blocks may render
    // between them and the rows.
    const afterBlocks = lines.slice(lines.indexOf(blockLines[2]!) + 1);
    expect(afterBlocks.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded blocking-code label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('lane_hint_blocked_by=[quota_exhausted]');
    expect(lines.find((l) => l.startsWith('C '))).toContain('lane_hint_blocked_by=[]');
  });

  it('stays empty when no retained outcome recorded a blocking code', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { lane_hint_blocked_by: null }), outcome('B', { lane_hint_blocked_by: [] })],
    }), 100);
    expect(report.hint_blocks).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('blocked_by='))).toBe(false);
  });

  it('populates the block end-to-end from a real jobs ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-hint-blocks-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      // J1 left its hinted lane on a recorded market fallback blocked by
      // quota and saturation, then merged.
      '{"job":"J1","event":"claim","lane":"codex","repo":"phantom","lane_hint":"claude","lane_override":"preferred_lane_fallback","lane_hint_blocked_by":["quota_exhausted","saturated"],"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J1","lane":"codex","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","cost_usd":1.25,"wall_s":900,"ci_first_pass":true}',
      // J2 blocked only by quota, then closed unmerged.
      '{"job":"J2","event":"claim","lane":"codex","repo":"phantom","lane_hint":"claude","lane_override":"resource_fit","lane_hint_blocked_by":["quota_exhausted"],"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"codex","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // J3 ran on its hint — no override record, no blocking codes.
      '{"job":"J3","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T00:20:00Z"}',
      // J4 overrode its hint but the market recorded nothing blocked it.
      '{"job":"J4","event":"claim","lane":"codex","repo":"phantom","lane_hint":"claude","lane_override":"resource_fit","lane_hint_blocked_by":[],"ts":"2026-11-01T00:30:00Z"}',
      // J5's claim predates the blocking record — unrecorded stays null.
      '{"job":"J5","event":"claim","lane":"codex","repo":"phantom","lane_hint":"claude","lane_override":"resource_fit","ts":"2026-11-01T00:40:00Z"}',
      // J6's first claim was blocked, but a later on-hint claim cleared it.
      '{"job":"J6","event":"claim","lane":"codex","repo":"phantom","lane_hint":"claude","lane_override":"resource_fit","lane_hint_blocked_by":["held"],"ts":"2026-11-01T00:50:00Z"}',
      '{"job":"J6","event":"claim","lane":"claude","repo":"phantom","ts":"2026-11-01T01:10:00Z"}',
      // J7's batch claim never carries the field.
      '{"job":"J7","event":"batch_claim","lane":"codex","repo":"phantom","batch":"RQ-BATCH-1","lane_hint":"claude","lane_override":"batch_session","ts":"2026-11-01T01:20:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.hint_blocks).toHaveLength(2);
    const byCode = new Map(report.hint_blocks.map((c) => [c.code, c]));
    expect(byCode.get('quota_exhausted')).toMatchObject({
      jobs: 2, hinted: 2, resolved: 2, held: 1, merge_rate: 0.5,
    });
    expect(byCode.get('saturated')).toMatchObject({
      jobs: 1, hinted: 1, resolved: 1, held: 1, merge_rate: 1,
    });
    // J3 on-hint, J4's recorded empty list, J5's unrecorded field, J6's
    // cleared claim and J7's batch claim join no cell — 'held' never
    // tallies.
    expect(byCode.has('held')).toBe(false);
  });
});
