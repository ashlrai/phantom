import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildRouterOutcomesReport, routerOutcomeLines } from '../src/cli/router-outcomes.js';
import {
  buildRouterWeightProposalReport,
} from '../src/core/router/weight-proposals.js';
import {
  foldDupcheckEvents,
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
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: 'code', repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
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
    dupcheck_state: 'missing', dupcheck_truncated: false,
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

const event = (job: string, action: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ schema: 'queue.dupcheck-event.v1', at: '2026-11-01T00:00:00Z', job, action, ...extra });

describe('foldDupcheckEvents', () => {
  it('joins the standing decision with its confidence and the outcome tag independently', () => {
    const map = foldDupcheckEvents([
      event('J1', 'warn', { confidence: 'medium' }),
      event('J1', 'outcome', { tag: 'already_done' }),
      event('J2', 'launch', { confidence: 'none' }),
      event('J3', 'skip', { confidence: 'high' }),
    ].join('\n'));
    expect(map.get('J1')).toEqual({ action: 'warn', confidence: 'medium', tag: 'already_done' });
    expect(map.get('J2')).toEqual({ action: 'launch', confidence: 'none', tag: null });
    expect(map.get('J3')).toEqual({ action: 'skip', confidence: 'high', tag: null });
    expect(map.has('J4')).toBe(false);
  });

  it('keeps the newest recognized decision — a skip superseded by a warn reads as warn', () => {
    const map = foldDupcheckEvents([
      event('J1', 'skip', { confidence: 'high', at: '2026-11-01T00:00:00Z' }),
      event('J1', 'warn', { confidence: 'medium', at: '2026-11-01T01:00:00Z' }),
      // An older decision never displaces the newer standing verdict.
      event('J1', 'launch', { confidence: 'none', at: '2026-11-01T00:30:00Z' }),
    ].join('\n'));
    expect(map.get('J1')).toEqual({ action: 'warn', confidence: 'medium', tag: null });
  });

  it('skips malformed rows, other schemas, out-of-vocabulary actions and oversized job ids', () => {
    const map = foldDupcheckEvents([
      'not json',
      JSON.stringify({ schema: 'other.v1', job: 'J1', action: 'warn' }),
      event('J1', 'explode', { confidence: 'high' }),
      event('', 'warn', { confidence: 'high' }),
      event('J'.repeat(201), 'warn', { confidence: 'high' }),
      // Outcome rows need a bounded tag word.
      event('J2', 'outcome', { tag: 'Already Done!' }),
      event('J2', 'outcome', { tag: 'x'.repeat(65) }),
      event('J2', 'outcome'),
      event('J2', 'warn', { confidence: 'high' }),
    ].join('\n'));
    expect(map.get('J1')).toBeUndefined();
    expect(map.get('J2')).toEqual({ action: 'warn', confidence: 'high', tag: null });
  });

  it('leaves confidence null on an out-of-vocabulary value while the action stands', () => {
    const map = foldDupcheckEvents(event('J1', 'warn', { confidence: 'certain' }));
    expect(map.get('J1')).toEqual({ action: 'warn', confidence: null, tag: null });
    const absent = foldDupcheckEvents(event('J2', 'launch'));
    expect(absent.get('J2')).toEqual({ action: 'launch', confidence: null, tag: null });
  });

  it('excludes rows stamped after the cutoff and keeps undated rows behind dated evidence', () => {
    const through = Date.parse('2026-11-01T12:00:00Z');
    const map = foldDupcheckEvents([
      event('J1', 'skip', { confidence: 'high', at: '2026-11-02T00:00:00Z' }),
      event('J1', 'warn', { confidence: 'medium', at: '2026-11-01T01:00:00Z' }),
      // Undated rows sort oldest: a dated decision always stands over them.
      JSON.stringify({ schema: 'queue.dupcheck-event.v1', job: 'J2', action: 'skip', confidence: 'high' }),
      event('J2', 'launch', { confidence: 'none', at: '2026-11-01T01:00:00Z' }),
    ].join('\n'), through);
    expect(map.get('J1')).toEqual({ action: 'warn', confidence: 'medium', tag: null });
    expect(map.get('J2')).toEqual({ action: 'launch', confidence: 'none', tag: null });
  });
});

describe('router outcomes dupcheck join', () => {
  it('populates dupcheck_* fields end-to-end and reports the ledger state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-dupcheck-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), [
      '{"job":"J1","lane":"alpha","work_class":"code","phase":"MERGED","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J2","lane":"alpha","work_class":"code","phase":"CLOSED","empty":true,"exit_code":0,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"J3","lane":"alpha","work_class":"code","phase":"CLOSED","ts":"2026-11-01T00:00:00Z"}',
    ].join('\n'));
    writeFileSync(join(root, 'metrics', 'dupcheck.jsonl'), [
      event('J1', 'warn', { confidence: 'medium', at: '2026-11-01T00:30:00Z' }),
      event('J1', 'outcome', { tag: 'already_done', at: '2026-11-01T02:00:00Z' }),
      event('J2', 'skip', { confidence: 'high', at: '2026-11-01T00:30:00Z' }),
      // Rows naming jobs outside the jobs window join nothing.
      event('JX', 'warn', { confidence: 'medium' }),
    ].join('\n'));
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(result.dupcheck_state).toBe('read');
    expect(result.dupcheck_truncated).toBe(false);
    const byId = new Map(result.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('J1')).toMatchObject({ dupcheck_action: 'warn', dupcheck_confidence: 'medium', dupcheck_tag: 'already_done' });
    expect(byId.get('J2')).toMatchObject({ dupcheck_action: 'skip', dupcheck_confidence: 'high', dupcheck_tag: null });
    expect(byId.get('J3')).toMatchObject({ dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null });
    const lines = routerOutcomeLines(buildRouterOutcomesReport(result, 100));
    expect(lines[0]).toContain('dupcheck=read');
    expect(lines.find((l) => l.startsWith('J1 '))).toContain('dupcheck_action=warn');
    expect(lines.find((l) => l.startsWith('J1 '))).toContain('dupcheck_tag=already_done');
  });

  it('leaves every dupcheck_* field null and reports missing when the ledger is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-dupcheck-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'),
      '{"job":"J1","lane":"alpha","phase":"MERGED","ts":"2026-11-01T00:00:00Z"}');
    const result = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(result.dupcheck_state).toBe('missing');
    expect(result.outcomes[0]).toMatchObject({ dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null });
  });
});

describe('weight proposals dupcheck evidence', () => {
  it('tallies standing decisions and outcome tags per group and in the unknown cohort', () => {
    const report = buildRouterWeightProposalReport(read({
      outcomes: [
        outcome('K1', { merged: true, dupcheck_action: 'warn', dupcheck_confidence: 'medium' }),
        outcome('K2', { merged: false, dupcheck_action: 'launch', dupcheck_confidence: 'none', dupcheck_tag: 'already_done' }),
        outcome('K3', { merged: true }),
        outcome('U1', { merged: null, empty: true, dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
        outcome('U2', { merged: null, empty: true, dupcheck_tag: 'already_done' }),
      ],
      dupcheck_state: 'read',
    }), '2026-11-02T00:00:00Z', { minSamples: 1 });
    const group = report.proposals.find((p) => p.work_class === 'code' && p.lane === 'alpha')!;
    expect(group.evidence.dupcheck_known).toBe(2);
    expect(group.evidence.dupcheck_actions).toEqual(expect.arrayContaining([
      { action: 'launch', jobs: 1 }, { action: 'warn', jobs: 1 },
    ]));
    expect(group.evidence.dupcheck_actions).toHaveLength(2);
    expect(group.evidence.dupcheck_tags).toEqual([{ tag: 'already_done', jobs: 1 }]);
    expect(report.dupcheck_state).toBe('read');
    expect(report.unknown_dupcheck_actions).toEqual([{ action: 'skip', jobs: 1 }]);
    expect(report.unknown_dupcheck_tags).toEqual([{ tag: 'already_done', jobs: 1 }]);
  });

  it('reports the dupcheck tallies null when the gate ledger was not read', () => {
    const report = buildRouterWeightProposalReport(read({
      outcomes: [
        outcome('K1', { merged: true }),
        outcome('U1', { merged: null, dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      ],
      dupcheck_state: 'missing',
    }), '2026-11-02T00:00:00Z', { minSamples: 1 });
    expect(report.dupcheck_state).toBe('missing');
    expect(report.unknown_dupcheck_actions).toBeNull();
    expect(report.unknown_dupcheck_tags).toBeNull();
    const group = report.proposals.find((p) => p.work_class === 'code')!;
    expect(group.evidence.dupcheck_known).toBe(0);
    expect(group.evidence.dupcheck_actions).toBeNull();
    expect(group.evidence.dupcheck_tags).toBeNull();
  });
});
