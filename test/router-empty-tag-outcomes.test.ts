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
  EMPTY_TAG_OUTCOMES_MAX_CELLS,
  foldEmptyTagOutcomes,
} from '../src/core/router/empty-tag-outcomes.js';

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

describe('foldEmptyTagOutcomes', () => {
  it('returns no cells for an empty set or outcomes without a recorded empty tag', () => {
    expect(foldEmptyTagOutcomes([])).toEqual([]);
    expect(foldEmptyTagOutcomes([
      outcome('A', { empty_tag: null }),
      outcome('B', { empty_tag: null, lane: 'beta' }),
    ])).toEqual([]);
  });

  it('tallies jobs, resolved, held, reverted and the held-merge rate per tag', () => {
    const cells = foldEmptyTagOutcomes([
      outcome('A', { empty_tag: 'already_done', merged: true, reverted: null }),
      outcome('B', { empty_tag: 'already_done', merged: true, reverted: true }),
      outcome('C', { empty_tag: 'already_done', merged: false, reverted: null }),
      outcome('D', { empty_tag: 'already_done', merged: null, reverted: null }),
      outcome('E', { empty_tag: 'blocked', merged: false, reverted: null }),
    ]);
    expect(cells).toHaveLength(2);
    const done = cells.find((c) => c.tag === 'already_done')!;
    expect(done).toMatchObject({
      tag: 'already_done', jobs: 4, resolved: 3, held: 1, reverted: 1,
      merge_rate: 0.333333, ci_first_pass_known: 4, ci_first_pass_rate: 1,
      cost_known: 4, cost_usd_mean: 1.5, wall_known: 4, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
    const blocked = cells.find((c) => c.tag === 'blocked')!;
    expect(blocked).toMatchObject({ jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0 });
    // Largest cell first.
    expect(cells[0]!.tag).toBe('already_done');
  });

  it('keeps merge_rate and empty_rate null when no verdict was recorded', () => {
    const cells = foldEmptyTagOutcomes([
      outcome('A', { empty_tag: 'pool_cap', merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { empty_tag: 'pool_cap', merged: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 2, resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 1.5,
      wall_known: 1, wall_s_mean: 600,
      empty_known: 0, empty: 0, empty_rate: null,
    });
  });

  it('treats a recorded unknown tag as its own cell, distinct from missing evidence', () => {
    const cells = foldEmptyTagOutcomes([
      outcome('A', { empty_tag: 'unknown', merged: true, empty: true }),
      outcome('B', { empty_tag: 'unknown', merged: null, empty: true }),
      outcome('C', { empty_tag: 'no_change_needed', merged: false, empty: false }),
      outcome('D', { empty_tag: null }),
    ]);
    expect(cells.map((c) => c.tag)).toEqual(['unknown', 'no_change_needed']);
    const unknown = cells[0]!;
    expect(unknown).toMatchObject({
      jobs: 2, resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      empty_known: 2, empty: 2, empty_rate: 1,
    });
  });

  it('carries the standing empty verdict beside the merge figures — a tagged job that recovered still tallies', () => {
    const cells = foldEmptyTagOutcomes([
      // Tagged pool_cap on an earlier empty finish; the standing finish
      // now records a diff and the job merged — the episode is evidence,
      // the standing verdicts are what they are.
      outcome('A', { empty_tag: 'pool_cap', merged: true, empty: false }),
      outcome('B', { empty_tag: 'pool_cap', merged: null, empty: true }),
      outcome('C', { empty_tag: 'pool_cap', merged: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      jobs: 3, resolved: 1, held: 1, merge_rate: 1,
      empty_known: 2, empty: 1, empty_rate: 0.5,
    });
  });

  it('orders cells by jobs then tag deterministically', () => {
    const cells = foldEmptyTagOutcomes([
      outcome('A', { empty_tag: 'unknown' }),
      outcome('B', { empty_tag: 'blocked' }),
      outcome('C', { empty_tag: 'already_done' }),
      outcome('D', { empty_tag: 'blocked' }),
      outcome('E', { empty_tag: 'pool_cap' }),
    ]);
    expect(cells.map((c) => c.tag)).toEqual(['blocked', 'already_done', 'pool_cap', 'unknown']);
  });

  it('caps the cell list at EMPTY_TAG_OUTCOMES_MAX_CELLS keeping the largest', () => {
    const outcomes = Array.from({ length: EMPTY_TAG_OUTCOMES_MAX_CELLS + 5 }, (_, i) =>
      outcome(`J${i}`, { empty_tag: `t-${i}` }));
    outcomes.push(outcome('JX', { empty_tag: 't-big' }));
    outcomes.push(outcome('JY', { empty_tag: 't-big' }));
    const cells = foldEmptyTagOutcomes(outcomes);
    expect(cells).toHaveLength(EMPTY_TAG_OUTCOMES_MAX_CELLS);
    expect(cells[0]).toMatchObject({ tag: 't-big', jobs: 2 });
  });
});

describe('router outcomes empty_tags block', () => {
  it('reports empty tags folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty_tag: 'already_done', merged: true }),
        outcome('B', { empty_tag: 'blocked', merged: false }),
        outcome('C', { empty_tag: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.empty_tags).toHaveLength(2);
    const done = report.empty_tags.find((c) => c.tag === 'already_done')!;
    expect(done).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    const blocked = report.empty_tags.find((c) => c.tag === 'blocked')!;
    expect(blocked).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });

  it('renders one text line per tag before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { empty_tag: 'already_done', merged: true, ci_first_pass: false, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { empty_tag: 'unknown', merged: null, empty: true }),
        outcome('C', { empty_tag: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const tagLines = lines.filter((l) => l.startsWith('empty_tag='));
    expect(tagLines).toEqual([
      'empty_tag=already_done jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=0 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known)',
      'empty_tag=unknown jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)',
    ]);
    // Tag lines precede the per-job outcome rows; the merge_signals and wall_times
    // blocks may render between them and the rows.
    const afterTags = lines.slice(lines.indexOf(tagLines[1]!) + 1);
    expect(afterTags.some((l) => l.includes('merged='))).toBe(true);
    // The per-job line carries the folded tag label.
    expect(lines.find((l) => l.startsWith('A '))).toContain('empty_tag=already_done');
    expect(lines.find((l) => l.startsWith('B '))).toContain('empty_tag=unknown');
    expect(lines.find((l) => l.startsWith('C '))).toContain('empty_tag=unknown');
  });

  it('stays empty when no retained outcome carried a recorded empty tag', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { empty_tag: null }), outcome('B', { empty_tag: null })],
    }), 100);
    expect(report.empty_tags).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('empty_tag='))).toBe(false);
  });

  it('populates the block end-to-end from real jobs and empty-tags ledgers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-empty-tags-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","lane":"alpha","phase":"MERGED","empty":false,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"alpha","phase":"CLOSED","empty":true,"exit_code":0,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"beta","phase":"CLOSED","empty":true,"exit_code":1,"ts":"2026-11-01T00:00:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'empty-tags.jsonl'), [
      '{"schema":"job.empty-tag.v1","job":"J1","lane":"alpha","tag":"already_done","ts":"2026-11-01T01:00:00Z"}',
      '{"schema":"job.empty-tag.v1","job":"J2","lane":"alpha","tag":"blocked","ts":"2026-11-01T01:00:00Z"}',
      '{"schema":"job.empty-tag.v1","job":"J3","lane":"beta","tag":"pool_cap","ts":"2026-11-01T01:00:00Z"}',
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    const report = buildRouterOutcomesReport(result, 100);
    expect(report.empty_tag_state).toBe('read');
    expect(report.empty_tags).toHaveLength(3);
    const byTag = new Map(report.empty_tags.map((c) => [c.tag, c]));
    // J1 merged after its recorded empty episode — the tag still tallies
    // and merge_rate carries the realized outcome.
    expect(byTag.get('already_done')).toMatchObject({ jobs: 1, resolved: 1, held: 1, merge_rate: 1 });
    expect(byTag.get('blocked')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
    expect(byTag.get('pool_cap')).toMatchObject({ jobs: 1, resolved: 1, held: 0, merge_rate: 0 });
  });
});
