import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdRouter } from '../src/cli/router.js';
import { ROUTER_TUNE_USAGE } from '../src/cli/router-tune.js';
import { readControllerQuality } from '../src/core/router/controller-quality.js';
import { readOutsidePrCommunitySeats } from '../src/core/router/community-seats.js';
import {
  OUTSIDE_PR_OUTCOME_JOURNAL_NAME,
  OUTSIDE_PR_OUTCOME_SCHEMA,
  OUTSIDE_PR_SCAN_SCHEMA,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';
import { tuneRouterWeights } from '../src/core/router/tune.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function runsDir(jobs?: string, market?: string, shadow?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
  roots.push(root);
  mkdirSync(join(root, 'metrics'), { recursive: true });
  if (jobs !== undefined) writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
  if (market !== undefined) writeFileSync(join(root, 'metrics', 'work-market.jsonl'), market);
  if (shadow !== undefined) writeFileSync(join(root, 'metrics', 'route.shadow.jsonl'), shadow);
  return root;
}

const NOW = new Date('2026-11-18T12:00:00.000Z');

function job(id: string, lane: string | null, merged: boolean | null, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    job: id, ...(lane === null ? {} : { lane }),
    phase: merged === null ? 'RUNNING' : merged ? 'MERGED' : 'CLOSED',
    ts: '2026-11-17T00:00:00Z', ...extra,
  });
}

function decision(jobId: string, workClass: string, chosenLane: string | null): string {
  return JSON.stringify({
    schema: 'work-market.v1', event: 'route_decision', job: jobId,
    chosen_lane: chosenLane, work_class: workClass,
    ts: '2026-11-16T00:00:00Z',
  });
}

/** A route.shadow.v1 advisory evaluation in the shape shadow-policy.ts appends. */
function shadowEval(jobId: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'route.shadow.v1', advisory: true, dispatched: false,
    at: '2026-11-16T12:00:00Z', policy: 'class-failure-avoidance',
    job: jobId, repo: 'phantom', task_class: 'code', work_class: 'standard',
    tier_hint: 'work', eligible_lanes: ['lane-a', 'lane-b'],
    live_lane: 'lane-a', shadow_lane: 'lane-a', disagreed: false,
    support_status: 'supported', reason_codes: ['within_deadband'], lane_stats: [],
    ...over,
  });
}

/** n jobs on one lane, `merged` of them merged. */
function cohortJobs(prefix: string, lane: string, n: number, merged: number): string[] {
  return Array.from({ length: n }, (_, i) => job(`${prefix}${i}`, lane, i < merged));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgoIso = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

/** A fleet.outside-pr-outcome.v1 row in the shape outside-outcome-sync.ts appends. */
function outsideOutcome(
  repo: string,
  number: number,
  verdict: 'yes' | 'no' | 'unknown',
  agent: string | null,
  mergedDaysAgo: number,
  over: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: new Date().toISOString(),
    repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent, model: null,
    mergedAt: daysAgoIso(mergedDaysAgo), reverted: verdict, ...over,
  });
}

/** A fleet.outside-pr-scan.v1 coverage receipt in the shape the sync appends. */
function outsideScan(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1, kind: OUTSIDE_PR_SCAN_SCHEMA, at: new Date().toISOString(),
    sourceState: 'healthy', windowDays: 30, since: daysAgoIso(30), revertLedger: 'read',
    repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 5, hitLimit: false, prs: 5 }],
    ...over,
  });
}

/** Write the outside-PR journal fixture under a runsDir helper's metrics/. */
function writeOutsideJournal(root: string, lines: string[]): void {
  writeFileSync(join(root, 'metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME), `${lines.join('\n')}\n`);
}

/** Write the fleet-controller state fixture under a runsDir helper's queue/. */
function writeControllerState(root: string, doc: unknown): void {
  mkdirSync(join(root, 'queue'), { recursive: true });
  writeFileSync(join(root, 'queue', 'fleet-controller.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
}

/** A route.quality.v1 receipt in the dispatcher's own shape. */
function qualityReceipt(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'route.quality.v1',
    lane: 'lane-a',
    ts: 1_700_000_000,
    decided_at: 1_700_000_000,
    report_at: '2026-01-01T00:00:00.000Z',
    resolved: 31,
    score: 0.42,
    ci_adverse_delta: -0.1,
    from: 1,
    to: 0.75,
    reason: 'quality_adjustment',
    mode: 'enforce',
    target_from: 3,
    target_to: 2,
    ...over,
  };
}

describe('tuneRouterWeights', () => {
  it('proposes bounded weights from per-(work_class, lane) merge rates', async () => {
    // bulk: lane-a 8/10, lane-b 7/10, lane-c 6/10 -> pool 21/30 = 0.7
    const ids = [
      ...Array.from({ length: 10 }, (_, i) => `a${i}`),
      ...Array.from({ length: 10 }, (_, i) => `b${i}`),
      ...Array.from({ length: 10 }, (_, i) => `c${i}`),
    ];
    const jobs = [
      ...cohortJobs('a', 'lane-a', 10, 8),
      ...cohortJobs('b', 'lane-b', 10, 7),
      ...cohortJobs('c', 'lane-c', 10, 6),
    ].join('\n');
    const market = ids.map((j) => decision(j, 'bulk', null)).join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, maxShift: 0.5, now: NOW });
    expect(report.schema).toBe('router.tune.report.v1');
    expect(report.advisory).toBe(true);
    expect(report.inputs.outcomes.state).toBe('read');
    expect(report.inputs.work_market.state).toBe('read');
    expect(report.inputs.work_market.route_decision_rows).toBe(30);
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({ work_class: 'bulk', attempts: 10, resolved: 10, merged: 8, merge_rate: 0.8, pool_merge_rate: 0.7, status: 'proposed' });
    expect(byLane['lane-a']!.weight).toBeCloseTo(0.8 / 0.7, 5);
    expect(byLane['lane-b']!.weight).toBeCloseTo(1, 5);
    expect(byLane['lane-c']!.weight).toBeCloseTo(0.6 / 0.7, 5);
    expect(report.weights).toHaveLength(3);
    expect(report.weights.every((w) => w.schema === 'router.weights.v1' && w.evidence_n === 10 && w.updated_at === NOW.toISOString())).toBe(true);
    expect(report.applied).toBeNull();
  });

  it('enriches work_class and lane from route_decision rows only as fallback', async () => {
    const jobs = [
      job('J1', null, true), job('J2', 'recorded-lane', false),
    ].join('\n');
    const market = [
      decision('J1', 'judgment', 'market-lane'),
      decision('J2', 'bulk', 'other-lane'),
      // A later decision without chosen_lane keeps the earlier non-null value.
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'J1', chosen_lane: null, work_class: 'standard' }),
    ].join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const j1 = report.cohorts.find((c) => c.lane === 'market-lane');
    const j2 = report.cohorts.find((c) => c.lane === 'recorded-lane');
    expect(j1).toMatchObject({ work_class: 'standard', merged: 1, resolved: 1 });
    expect(j2).toMatchObject({ work_class: 'bulk', merged: 0, resolved: 1 });
  });

  it('refuses cohorts below the minimum resolved sample and never emits a weight', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 6, 6), job('s', 'lane-s', false)].join('\n');
    const market = ['a0','a1','a2','a3','a4','a5','s'].map((j) => decision(j, 'bulk', null)).join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    const small = report.cohorts.find((c) => c.lane === 'lane-s');
    expect(small).toMatchObject({ status: 'insufficient-evidence', weight: null, resolved: 1 });
    expect(report.weights.map((w) => w.lane)).toEqual(['lane-a']);
    // lane-a merged 6/6 vs pool 6/7 (lane-s resolved but failed): raw > 1, clamped.
    expect(report.weights[0]!.weight).toBe(1.1);
  });

  it('clamps extreme ratios to the max-shift bound', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, maxShift: 0.1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']!.weight).toBe(1.1);
    expect(byLane['lane-b']!.weight).toBe(0.9);
    expect(report.cohorts.every((c) => c.work_class === null)).toBe(true);
  });

  it('refuses weight proposals when the pool merge rate is zero', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 0), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    expect(report.cohorts.every((c) => c.status === 'zero-pool-merge-rate' && c.weight === null)).toBe(true);
    expect(report.weights).toHaveLength(0);
  });

  it('counts recorded reverts as resolved but never as held merges', async () => {
    // lane-a: 5 held merges + 2 reverted merges + 3 closed = 10 resolved, 5 held.
    // lane-b: 10 held merges. Pool: 15 held / 20 resolved = 0.75.
    const jobs = [
      ...Array.from({ length: 5 }, (_, i) => job(`h${i}`, 'lane-a', true, { cost_usd: 1 })),
      job('r1', 'lane-a', true, { reverted: true, cost_usd: 50 }),
      job('r2', 'lane-a', true, { reverted: true, cost_usd: 50 }),
      job('f1', 'lane-a', false), job('f2', 'lane-a', false), job('f3', 'lane-a', false),
      ...cohortJobs('b', 'lane-b', 10, 10),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 10, resolved: 10, merged: 5, reverted: 2, pending: 0,
      merge_rate: 0.5, pool_merge_rate: 0.75, cost_per_merged_usd: 1,
    });
    expect(byLane['lane-a']!.weight).toBeCloseTo(0.5 / 0.75, 5);
    expect(byLane['lane-b']).toMatchObject({ merged: 10, reverted: 0, merge_rate: 1 });
    expect(byLane['lane-b']!.weight).toBeCloseTo(1 / 0.75, 5);
  });

  it('reads work-market decisions from a bounded tail instead of refusing an oversized ledger', async () => {
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), job('J1', null, true));
    // Pad past the 16 MiB retained bound, then record J1's decision last so
    // it sits inside the newest-bytes window the sibling outcome fold reads.
    const filler = `${JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'pad', work_class: 'bulk', chosen_lane: 'pad-lane', pad: 'x'.repeat(400) })}\n`;
    const market = filler.repeat(40_000) + decision('J1', 'bulk', 'market-lane') + '\n';
    writeFileSync(join(root, 'metrics', 'work-market.jsonl'), market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.work_market.state).toBe('read');
    expect(report.inputs.work_market.truncated).toBe(true);
    expect(report.inputs.work_market.route_decision_rows).toBeGreaterThan(0);
    // The outcome fold's own market-ledger join reads the same oversized
    // file: inputs.evidence.market reports that read's cut-tail health.
    expect(report.inputs.evidence.market).toEqual({ state: 'read', truncated: true });
    expect(report.cohorts).toHaveLength(1);
    expect(report.cohorts[0]).toMatchObject({ lane: 'market-lane', work_class: 'bulk', merged: 1, resolved: 1 });
    expect(report.unattributed_outcomes).toBe(0);
  });

  it('keeps pending outcomes out of the merge-rate evidence', async () => {
    const jobs = [
      ...cohortJobs('a', 'lane-a', 5, 3),
      job('p1', 'lane-a', null), job('p2', 'lane-a', null),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 3, now: NOW });
    const c = report.cohorts[0]!;
    expect(c).toMatchObject({ attempts: 7, resolved: 5, merged: 3, pending: 2, merge_rate: 0.6 });
    // Single lane: cohort IS the pool -> merge_rate == pool_merge_rate -> weight 1.0.
    expect(c.weight).toBe(1);
    expect(c.status).toBe('proposed');
  });

  it('counts outcomes with no attributable lane as unattributed, not zero', async () => {
    const jobs = [job('J1', null, true), job('J2', 'lane-a', true)].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.unattributed_outcomes).toBe(1);
    expect(report.cohorts).toHaveLength(1);
    expect(report.cohorts[0]!.lane).toBe('lane-a');
  });

  it('reports degraded ledgers as unknown states with empty cohorts', async () => {
    const root = runsDir();
    const report = await tuneRouterWeights({ runsDir: root, now: NOW });
    expect(report.inputs.outcomes.state).toBe('missing');
    expect(report.inputs.work_market.state).toBe('missing');
    expect(report.cohorts).toHaveLength(0);
    expect(report.weights).toHaveLength(0);
    expect(report.unattributed_outcomes).toBe(0);
  });

  it('reports joined-ledger health in inputs.evidence so absent coverage reads honestly', async () => {
    // jobs.jsonl plus two side ledgers the outcome fold joins; every other
    // side ledger stays absent under the isolated ASHLR_HOME. The block is
    // what lets a cohort tally reading 0 be told apart from a ledger that
    // was missing — the same per-source states the sibling
    // router.weight-proposals, weight-replay and eval-dataset reports carry.
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    writeFileSync(join(root, 'metrics', 'merge-events.jsonl'), '');
    writeFileSync(join(root, 'metrics', 'red-master.jsonl'), '');
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    expect(report.inputs.evidence).toEqual({
      eval: 'missing',
      spend: { state: 'missing', truncated: false },
      market: { state: 'missing', truncated: false },
      empty_tags: { state: 'missing', truncated: false },
      dupcheck: { state: 'missing', truncated: false },
      merge_events: { state: 'read', truncated: false },
      red_master: { state: 'read', truncated: false },
      revert_ledger: 'missing',
      authority: 'missing',
      reward: { state: 'missing', truncated: false },
      launch_cost: { state: 'missing', truncated: false },
      cross_review: { state: 'missing', truncated: false },
      review_signal: { state: 'missing', truncated: false },
      job_cost: { state: 'missing', truncated: false },
    });
  });

  it('passes through fold diagnostics from the jobs ledger', async () => {
    const root = runsDir('not json\n' + job('J1', 'lane-a', true), undefined);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.outcomes).toMatchObject({ state: 'read', malformed_rows: 1, outcomes: 1 });
  });

  it('apply appends deduplicated router.weights.v1 rows and reruns append nothing', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = runsDir(jobs);
    const first = await tuneRouterWeights({ runsDir: root, minSample: 5, apply: true, now: NOW });
    expect(first.applied).toMatchObject({ appended: 2, deduplicated: 0, prior_state: 'missing' });
    const path = join(root, 'metrics', 'router-weights.jsonl');
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const rows = lines.map((l) => JSON.parse(l));
    expect(rows.map((r) => r.schema)).toEqual(['router.weights.v1', 'router.weights.v1']);
    expect(rows.find((r) => r.lane === 'lane-a')).toMatchObject({ weight: 1.1, evidence_n: 5, work_class: null });

    const second = await tuneRouterWeights({ runsDir: root, minSample: 5, apply: true, now: new Date('2026-11-19T00:00:00Z') });
    expect(second.applied).toMatchObject({ appended: 0, deduplicated: 2, prior_state: 'read' });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('apply writes a fresh row when evidence grows', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = runsDir(jobs);
    await tuneRouterWeights({ runsDir: root, minSample: 5, apply: true, now: NOW });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs + '\n' + job('a5', 'lane-a', false));
    const second = await tuneRouterWeights({ runsDir: root, minSample: 5, apply: true, now: NOW });
    // lane-a still clamps to 1.1 but evidence_n grows 5 -> 6, a new row; lane-b is an exact duplicate.
    expect(second.applied).toMatchObject({ appended: 1, deduplicated: 1, prior_state: 'read' });
    expect(readFileSync(join(root, 'metrics', 'router-weights.jsonl'), 'utf8').trim().split('\n')).toHaveLength(3);
  });

  it('tallies hinted, overridden and diverged decision evidence per cohort', async () => {
    // The outcome fold's market join keys on a numeric epoch ts, so these
    // route_decision rows carry one — the string-ts helper above only feeds
    // the report's own work_class/chosen_lane fallback fold.
    const ts = Math.floor(Date.parse('2026-11-16T00:00:00Z') / 1000);
    const mkt = (jobId: string, fields: Record<string, unknown>): string =>
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: jobId, ts, ...fields });
    const jobs = [
      job('j1', 'lane-a', true),
      job('j2', 'lane-a', true),
      job('j3', 'lane-a', false),
      job('j4', 'lane-b', true),
    ].join('\n');
    const market = [
      // hinted and landed: declared hint, market agreed, lane-a ran.
      mkt('j1', { chosen_lane: 'lane-a', preferred_lane: 'lane-a', work_class: 'bulk' }),
      // hinted and overridden: declared a different hint, market moved off it.
      mkt('j2', { chosen_lane: 'lane-a', preferred_lane: 'lane-x', override: { reason: 'resource_fit' }, work_class: 'bulk' }),
      // diverged: market chose lane-b but the job ran on lane-a.
      mkt('j3', { chosen_lane: 'lane-b', work_class: 'bulk' }),
      // landed with no hint or override.
      mkt('j4', { chosen_lane: 'lane-b', work_class: 'bulk' }),
    ].join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({ attempts: 3, hinted: 2, overridden: 1, diverged: 1 });
    expect(byLane['lane-b']).toMatchObject({ attempts: 1, hinted: 0, overridden: 0, diverged: 0 });
  });

  it('tallies the market\'s recorded decision detail per cohort without feeding the weight', async () => {
    // The outcome fold joins market_lane/market_preferred/market_override/
    // market_reasons/market_rejected from each job's newest route_decision
    // row — numeric epoch ts required, the same rows the hinted/
    // overridden/diverged counts read. The market_decisions block reports
    // the sibling router.weight-proposals' per-group decision evidence:
    // the chosen-lane split, preferred/override/reason/rejected tallies.
    const ts = Math.floor(Date.parse('2026-11-16T00:00:00Z') / 1000);
    const mkt = (jobId: string, fields: Record<string, unknown>): string =>
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: jobId, ts, ...fields });
    const jobs = [
      job('j1', 'lane-a', true),
      job('j2', 'lane-a', true),
      job('j3', 'lane-a', false),
      job('j4', 'lane-b', true),
      job('j5', 'lane-b', true),
      job('j6', null, true),
      job('j7', 'lane-d', true),
    ].join('\n');
    const market = [
      // agreed and hinted: chose and preferred lane-a, healthy capacity.
      mkt('j1', { chosen_lane: 'lane-a', preferred_lane: 'lane-a', reason_codes: ['healthy_capacity'], work_class: 'bulk' }),
      // hinted and overridden: preferred lane-x, market moved off it for
      // resource_fit; two lanes rejected for overlapping codes — each
      // distinct code tallies once for the job.
      mkt('j2', { chosen_lane: 'lane-a', preferred_lane: 'lane-x',
        override: { reason: 'resource_fit' },
        reason_codes: ['preferred_lane_fallback'],
        rejected_lanes: [
          { lane: 'lane-x', reason_codes: ['saturated', 'held'] },
          { lane: 'lane-y', reason_codes: ['saturated'] },
        ], work_class: 'bulk' }),
      // diverged: chose lane-b but lane-a ran; lane-a itself was rejected.
      mkt('j3', { chosen_lane: 'lane-b', reason_codes: ['no_runnable_lane'],
        rejected_lanes: [{ lane: 'lane-a', reason_codes: ['quota_exhausted', 'saturated'] }], work_class: 'bulk' }),
      // no lane chosen: preferred lane-b, empty reason list, one rejection.
      mkt('j4', { chosen_lane: null, preferred_lane: 'lane-b', reason_codes: [],
        rejected_lanes: [{ lane: 'lane-c', reason_codes: ['cost_class_metered'] }], work_class: 'bulk' }),
      // j5's decision names only its work_class — no verdict fields, so
      // it joins the (bulk, lane-b) cohort without decision evidence.
      // j6's decision chose lane-c but the job recorded no running lane —
      // fallback attributes it to lane-c with lane_known coverage and
      // no agree/diverge verdict.
      mkt('j5', { work_class: 'bulk' }),
      mkt('j6', { chosen_lane: 'lane-c', work_class: 'bulk' }),
      // j7 has no decision row — its cohort's block stays null.
    ].join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 3, hinted: 2, overridden: 1, diverged: 1,
      market_decisions_known: 3,
    });
    expect(byLane['lane-a']!.market_decisions).toEqual({
      lane_known: 3, lane_agree: 2, lane_diverge: 1, lane_none: 0,
      lanes: [
        { lane: 'lane-a', jobs: 2 },
        { lane: 'lane-b', jobs: 1 },
      ],
      preferred_lanes: [
        { lane: 'lane-a', jobs: 1 },
        { lane: 'lane-x', jobs: 1 },
      ],
      override_reasons: [{ reason: 'resource_fit', jobs: 1 }],
      reasons_known: 3,
      reasons: [
        { reason: 'healthy_capacity', jobs: 1 },
        { reason: 'no_runnable_lane', jobs: 1 },
        { reason: 'preferred_lane_fallback', jobs: 1 },
      ],
      rejected_known: 2,
      rejected_reasons: [
        { reason: 'saturated', jobs: 2 },
        { reason: 'held', jobs: 1 },
        { reason: 'quota_exhausted', jobs: 1 },
      ],
    });
    expect(byLane['lane-b']).toMatchObject({
      attempts: 2, hinted: 1, overridden: 0, diverged: 0,
      market_decisions_known: 1,
    });
    expect(byLane['lane-b']!.market_decisions).toEqual({
      lane_known: 0, lane_agree: 0, lane_diverge: 0, lane_none: 1,
      lanes: null,
      preferred_lanes: [{ lane: 'lane-b', jobs: 1 }],
      override_reasons: null,
      reasons_known: 0,
      reasons: null,
      rejected_known: 1,
      rejected_reasons: [{ reason: 'cost_class_metered', jobs: 1 }],
    });
    // Fallback-attributed member: the decision's chosen lane became the
    // cohort key, but no running lane was recorded — lane_known coverage
    // without an agree/diverge verdict.
    expect(byLane['lane-c']).toMatchObject({
      attempts: 1, market_decisions_known: 1,
    });
    expect(byLane['lane-c']!.market_decisions).toEqual({
      lane_known: 1, lane_agree: 0, lane_diverge: 0, lane_none: 0,
      lanes: [{ lane: 'lane-c', jobs: 1 }],
      preferred_lanes: null,
      override_reasons: null,
      reasons_known: 0,
      reasons: null,
      rejected_known: 0,
      rejected_reasons: null,
    });
    // No decision evidence at all: honest zero coverage, null block.
    expect(byLane['lane-d']).toMatchObject({
      attempts: 1, market_decisions_known: 0, market_decisions: null,
    });
  });

  it('tallies the market\'s recorded lane view per cohort without feeding the weight', async () => {
    // The outcome fold joins market_view from each job's newest
    // route_decision row's ranking_inputs entry for the lane that ran —
    // the lane_view() snapshot choose() sorted on at decision time. The
    // join requires the outcome's standing lane, so every view in a
    // cohort describes that cohort's own lane.
    const ts = Math.floor(Date.parse('2026-11-16T00:00:00Z') / 1000);
    const view = (running: number, target: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      running, target, empty_rate: 0.2, yield_rate: 0.7, latency_s: 300,
      cost_class: 'included', posture: 'balanced', ...extra,
    });
    const mkt = (jobId: string, lane: string, rankingInputs?: Record<string, unknown>): string =>
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job: jobId, ts,
        chosen_lane: lane, work_class: 'bulk',
        ...(rankingInputs === undefined ? {} : { ranking_inputs: rankingInputs }),
      });
    const jobs = [
      // lane-a: five held merges — two half-utilized included views, two
      // saturated metered views and one entry that parsed with only
      // empty_rate (known coverage, no other signal cell).
      job('a1', 'lane-a', true), job('a2', 'lane-a', true),
      job('a3', 'lane-a', true), job('a4', 'lane-a', true),
      job('a5', 'lane-a', true),
      // lane-b: two held merges whose decisions recorded no
      // ranking_inputs at all — market_view stays null.
      job('b1', 'lane-b', true), job('b2', 'lane-b', true),
      // lane-c: one held merge whose decision's ranking_inputs named
      // only lane-a — the cohort's own lane was never viewed.
      job('c1', 'lane-c', true),
    ].join('\n');
    const saturated = { empty_rate: 0.4, yield_rate: 0.3, latency_s: 600, cost_class: 'metered', posture: 'preserve' };
    const market = [
      mkt('a1', 'lane-a', { 'lane-a': view(2, 4) }),
      mkt('a2', 'lane-a', { 'lane-a': view(2, 4) }),
      mkt('a3', 'lane-a', { 'lane-a': view(4, 4, saturated) }),
      mkt('a4', 'lane-a', { 'lane-a': view(4, 4, saturated) }),
      mkt('a5', 'lane-a', { 'lane-a': { empty_rate: 0.5 } }),
      mkt('b1', 'lane-b'),
      mkt('b2', 'lane-b'),
      mkt('c1', 'lane-c', { 'lane-a': view(4, 4) }),
    ].join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']!.market_view_known).toBe(5);
    // utilization derives running/max(1,target): two at 0.5, two at 1;
    // a5's lone recorded figure joins empty_rate only.
    expect(byLane['lane-a']!.market_view).toEqual({
      utilization_known: 4, utilization_mean: 0.75,
      empty_rate_known: 5, empty_rate_mean: 0.34,
      yield_rate_known: 4, yield_rate_mean: 0.5,
      latency_known: 4, latency_s_mean: 450,
      postures: [
        { posture: 'balanced', jobs: 2 },
        { posture: 'preserve', jobs: 2 },
      ],
      cost_classes: [
        { cost_class: 'included', jobs: 2 },
        { cost_class: 'metered', jobs: 2 },
      ],
    });
    // No ranking_inputs and a view naming another lane: honest
    // zero-known, null block — never zero-filled.
    expect(byLane['lane-b']).toMatchObject({ market_view_known: 0, market_view: null });
    expect(byLane['lane-c']).toMatchObject({ market_view_known: 0, market_view: null });
    // Advisory only: every member held, so each weight stays the pool rate.
    expect(report.cohorts.every((c) => c.weight === 1 && c.status === 'proposed')).toBe(true);
  });

  it('tallies joined cross-review verdicts and review-load observations per cohort without feeding the weight', async () => {
    // The outcome fold joins cross_review/review_load from the ASHLR-home
    // side ledgers (fleet/cross-review.jsonl, devin/review-signals.jsonl);
    // tuneRouterWeights resolves that root through ashlrHome(), so the
    // test points ASHLR_HOME at a scratch install carrying both journals.
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(root, 'metrics'), { recursive: true });
    mkdirSync(join(ashlar, 'fleet'), { recursive: true });
    mkdirSync(join(ashlar, 'devin'), { recursive: true });
    const pr = (n: number) => `https://github.com/ashlrai/phantom/pull/${n}`;
    const jobs = [
      // lane-a: approve + triggered(2 findings), reject + refused, no review rows.
      JSON.stringify({ job: 'j1', event: 'claim', lane: 'lane-a', pr_url: pr(101), ts: '2026-11-17T00:00:00Z' }),
      JSON.stringify({ job: 'j1', lane: 'lane-a', phase: 'MERGED', pr_url: pr(101), ts: '2026-11-17T01:00:00Z', mergedAt: '2026-11-17T02:00:00Z' }),
      JSON.stringify({ job: 'j2', event: 'claim', lane: 'lane-a', pr_url: pr(102), ts: '2026-11-17T00:10:00Z' }),
      JSON.stringify({ job: 'j2', lane: 'lane-a', phase: 'MERGED', pr_url: pr(102), ts: '2026-11-17T01:10:00Z', mergedAt: '2026-11-17T02:10:00Z' }),
      JSON.stringify({ job: 'j3', event: 'claim', lane: 'lane-a', pr_url: pr(103), ts: '2026-11-17T00:20:00Z' }),
      JSON.stringify({ job: 'j3', lane: 'lane-a', phase: 'MERGED', pr_url: pr(103), ts: '2026-11-17T01:20:00Z', mergedAt: '2026-11-17T02:20:00Z' }),
      // lane-b: failed verdict + triggered observation whose findings fetch failed.
      JSON.stringify({ job: 'j4', event: 'claim', lane: 'lane-b', pr_url: pr(104), ts: '2026-11-17T00:30:00Z' }),
      JSON.stringify({ job: 'j4', lane: 'lane-b', phase: 'MERGED', pr_url: pr(104), ts: '2026-11-17T01:30:00Z', mergedAt: '2026-11-17T02:30:00Z' }),
      // lane-c: merged with no PR claim — joins no review evidence at all.
      job('j5', 'lane-c', true),
    ].join('\n');
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    const review = (n: number, outcome: string, at: string) => JSON.stringify({
      schemaVersion: 1, kind: 'review', at,
      repo: 'ashlrai/phantom', pr: n, prUrl: pr(n),
      reviewedHeadSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64),
      producerPool: 'mac-a', producerFamily: 'openai',
      reviewerPool: 'mac-b', reviewerFamily: 'claude',
      outcome, reasons: [], failure: null, skippedFor: [],
    });
    writeFileSync(join(ashlar, 'fleet', 'cross-review.jsonl'), [
      review(101, 'approve', '2026-11-17T00:40:00Z'),
      review(102, 'reject', '2026-11-17T00:50:00Z'),
      review(104, 'failed', '2026-11-17T01:00:00Z'),
    ].join('\n'));
    const head = 'a'.repeat(40);
    const signal = (n: number, state: 'triggered' | 'refused', findingsCount: number | null, findingsSampled: number, at: string, reason?: string) => JSON.stringify({
      v: 1, at, repo: 'ashlrai/phantom', number: n, headSha: head,
      key: `ashlrai/phantom#${n}@${head}`,
      state, ...(reason !== undefined ? { reason } : {}),
      findingsCount, findingsSampled,
      engine: 'devin', model: 'devin-review', family: 'cognition', seatId: 'seat-1',
    });
    writeFileSync(join(ashlar, 'devin', 'review-signals.jsonl'), [
      signal(101, 'triggered', 2, 2, '2026-11-17T00:45:00Z'),
      signal(102, 'refused', null, 0, '2026-11-17T00:55:00Z', 'head-moved'),
      signal(104, 'triggered', null, 0, '2026-11-17T01:05:00Z'),
    ].join('\n'));
    const priorAshlrHome = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = ashlar;
    try {
      const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
      const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
      expect(byLane['lane-a']).toMatchObject({
        attempts: 3, resolved: 3, merged: 3,
        cross_review_known: 2,
        cross_review: { approve: 1, reject: 1, failed: 0, skipped: 0 },
        review_load_known: 2,
        review_load: { triggered: 1, refused: 1, findings_mean: 2 },
      });
      expect(byLane['lane-b']).toMatchObject({
        cross_review_known: 1,
        cross_review: { approve: 0, reject: 0, failed: 1, skipped: 0 },
        review_load_known: 1,
        // The failed findings fetch is unknown, never a zero mean.
        review_load: { triggered: 1, refused: 0, findings_mean: null },
      });
      // No PR claim and no review rows: honest zero-known, null tallies.
      expect(byLane['lane-c']).toMatchObject({
        cross_review_known: 0, cross_review: null,
        review_load_known: 0, review_load: null,
      });
      // Advisory context never feeds the weight: every cohort merged 100%
      // of the pool's held merges, so each weight stays the pool rate.
      expect(report.cohorts.every((c) => c.weight === 1 && c.status === 'proposed')).toBe(true);
    } finally {
      if (priorAshlrHome === undefined) delete process.env['ASHLR_HOME'];
      else process.env['ASHLR_HOME'] = priorAshlrHome;
    }
  });

  it('tallies the recorded verdicts on non-held outcomes without feeding the weight', async () => {
    // lane-a: two held merges plus a spread of non-held outcomes — closed
    // finishes with failure/empty classes, a reverted merge, a batch member
    // end word, a publish-station refusal, provider-wall receipts and three
    // launch-decision declines that never ran. H1 carries a publish 'pr'
    // verdict to prove held outcomes never enter the block.
    const jobs = [
      // Held merges — the only members excluded from non_held.
      '{"job":"H1","lane":"lane-a","event":"publish","class":"pr","url":"https://github.com/o/r/pull/1","ts":"2026-11-01T00:50:00Z"}',
      '{"job":"H1","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}',
      '{"job":"H2","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T01:10:00Z","mergedAt":"2026-11-01T02:10:00Z"}',
      // F1 closed on a classified failure with an empty diff and nonzero exit.
      '{"job":"F1","lane":"lane-a","event":"finish","empty":true,"exit_code":1,"failure_class":"quota","empty_class":"error","ts":"2026-11-01T01:20:00Z"}',
      '{"job":"F1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // F2 closed on a clean-exit empty run.
      '{"job":"F2","lane":"lane-a","event":"finish","empty":true,"exit_code":0,"empty_class":"no_diff","ts":"2026-11-01T01:25:00Z"}',
      '{"job":"F2","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:10:00Z"}',
      // B1 a batch member whose session recorded the failed end word.
      '{"job":"B1","event":"task_outcome","batch":"RQ-BATCH-t1","lane":"lane-a","outcome":"failed","ts":"2026-11-01T01:30:00Z"}',
      '{"job":"B1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:20:00Z"}',
      // P1 reached the publish station and was denied.
      '{"job":"P1","event":"publish","lane":"lane-a","class":"denied","ts":"2026-11-01T01:35:00Z"}',
      '{"job":"P1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:30:00Z"}',
      // W1 carried a confirmed autobackoff provider-wall hold.
      '{"job":"W1","event":"autobackoff_hold","lane":"lane-a","pattern":"claude_usage_limit","ts":"2026-11-01T01:40:00Z"}',
      '{"job":"W1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:40:00Z"}',
      // A1 recorded a session-handoff rate-limit advisory.
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"A1","lane":"lane-a","trigger":"rate-limit","target":null,"ts":"2026-11-01T01:45:00Z"}',
      '{"job":"A1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:50:00Z"}',
      // T1 recorded a slot-throttle pool receipt.
      '{"job":"T1","event":"pool","lane":"lane-a","kind":"rate_limit","ts":"2026-11-01T01:50:00Z"}',
      '{"job":"T1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T04:00:00Z"}',
      // R1 merged then reverted — resolved, never held, so non-held.
      '{"job":"R1","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T01:55:00Z","mergedAt":"2026-11-01T02:55:00Z","reverted":true}',
      // Launch-decision declines with no phase row: pending, never ran.
      '{"job":"S1","event":"skipped_empty","lane":"lane-a","reason":"task_empty_repeat_24h","ts":"2026-11-01T02:00:00Z"}',
      '{"job":"D1","event":"dispatch_deferred","lane":"lane-a","reason":"duplicate-request","repeatOf":"H1","ts":"2026-11-01T02:05:00Z"}',
      '{"job":"N1","event":"outcome","state":"DONE-NOOP","launched":false,"reason":"already-merged","lane":"lane-a","repo":"phantom","ts":"2026-11-01T02:10:00Z"}',
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    expect(report.cohorts).toHaveLength(1);
    const c = report.cohorts[0]!;
    // 13 attempts: 10 resolved (2 held + 7 closed + 1 reverted merge), 3 pending declines.
    expect(c).toMatchObject({ attempts: 13, resolved: 10, merged: 2, reverted: 1, pending: 3 });
    const nh = c.non_held;
    // Every member except the two held merges: 13 - 2.
    expect(nh.outcomes).toBe(11);
    expect(nh).toMatchObject({ empty: 2, nonzero_exit: 1, skipped: 1, deferred: 1, noop: 1, provider_walls: 1 });
    expect(nh.failure_classes).toEqual([{ failure_class: 'quota', jobs: 1 }]);
    // Count tie breaks on the label: 'error' sorts before 'no_diff'.
    expect(nh.empty_classes).toEqual([
      { empty_class: 'error', jobs: 1 },
      { empty_class: 'no_diff', jobs: 1 },
    ]);
    expect(nh.task_outcomes).toEqual([{ task_outcome: 'failed', jobs: 1 }]);
    expect(nh.publish_classes).toEqual([{ publish_class: 'denied', jobs: 1 }]);
    expect(nh.handoff_triggers).toEqual([{ trigger: 'rate-limit', jobs: 1 }]);
    expect(nh.provider_wall_triggers).toEqual([{ trigger: 'usage-limit', jobs: 1 }]);
    expect(nh.pool_kinds).toEqual([{ kind: 'rate_limit', jobs: 1 }]);
    // The launch-decision declines carry their recorded reasons beside
    // the counts — the same keys the sibling unknown_*_reasons tallies.
    expect(nh.skip_reasons).toEqual([{ reason: 'task_empty_repeat_24h', jobs: 1 }]);
    expect(nh.defer_reasons).toEqual([{ reason: 'duplicate-request', jobs: 1 }]);
    expect(nh.noop_reasons).toEqual([{ reason: 'already-merged', jobs: 1 }]);
    // The verdict-detail evidence the sibling's unknown cohort carries:
    // D1's keep-queued defer cited H1 as the covering attempt (defer_covered),
    // no member recorded an inferred publish verdict or a no-op cover cite,
    // and A1's rate-limit advisory tallies its lane with no recorded target.
    expect(nh.defer_covered).toBe(1);
    expect(nh.noop_covered).toBe(0);
    expect(nh.publish_inferred).toBe(0);
    expect(nh.handoff_lanes).toEqual([{ lane: 'lane-a', jobs: 1 }]);
    expect(nh.handoff_targets).toBeNull();
    // Advisory only: the weight still rests on held-merge rate alone.
    expect(c.weight).toBe(1);
    expect(c.status).toBe('proposed');
  });

  it('tallies publish provenance, cover cites and handoff lane/target on non-held outcomes', async () => {
    // The verdict-detail evidence the sibling's unknown cohort carries:
    // an inferred-empty publish verdict, no-op and defer cover cites (with
    // self-cites excluded), and a quota-exhausted advisory's lane+target.
    const jobs = [
      // Held merge — the control member excluded from non_held.
      job('h1', 'lane-a', true),
      // i1's standing publish verdict was a reaper-inferred empty.
      '{"job":"i1","event":"publish","lane":"lane-a","class":"empty","inferred":true,"ts":"2026-11-01T01:00:00Z"}',
      '{"job":"i1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:00:00Z"}',
      // No-op verdicts: n1 cites h1 as cover, n2 cites itself (excluded),
      // n3 cites nothing.
      '{"job":"n1","event":"outcome","state":"DONE-NOOP","launched":false,"reason":"already-merged","repeatOf":"h1","lane":"lane-a","ts":"2026-11-01T01:10:00Z"}',
      '{"job":"n2","event":"outcome","state":"DONE-NOOP","launched":false,"reason":"already-merged","repeatOf":"n2","lane":"lane-a","ts":"2026-11-01T01:11:00Z"}',
      '{"job":"n3","event":"outcome","state":"DONE-NOOP","launched":false,"reason":"already-merged","lane":"lane-a","ts":"2026-11-01T01:12:00Z"}',
      // Defers: d1 cites itself (excluded), d2 cites h1 as cover.
      '{"job":"d1","event":"dispatch_deferred","lane":"lane-a","reason":"duplicate-request","repeatOf":"d1","ts":"2026-11-01T01:13:00Z"}',
      '{"job":"d2","event":"dispatch_deferred","lane":"lane-a","reason":"duplicate-request","repeatOf":"h1","ts":"2026-11-01T01:14:00Z"}',
      // g1 recorded a quota-exhausted advisory naming a target lane.
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"g1","lane":"lane-a","trigger":"quota-exhausted","target":"lane-b","ts":"2026-11-01T01:15:00Z"}',
      '{"job":"g1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T03:15:00Z"}',
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.cohorts).toHaveLength(1);
    const nh = report.cohorts[0]!.non_held;
    // 8 attempts, 1 held merge -> 7 non-held members.
    expect(nh).toMatchObject({
      outcomes: 7, publish_inferred: 1, noop: 3, noop_covered: 1, deferred: 2, defer_covered: 1,
    });
    expect(nh.publish_classes).toEqual([{ publish_class: 'empty', jobs: 1 }]);
    expect(nh.handoff_triggers).toEqual([{ trigger: 'quota-exhausted', jobs: 1 }]);
    expect(nh.handoff_lanes).toEqual([{ lane: 'lane-a', jobs: 1 }]);
    expect(nh.handoff_targets).toEqual([{ target: 'lane-b', jobs: 1 }]);
  });

  it('tallies launch-decision reason fallbacks and keeps absent verdicts null', async () => {
    // The reason tallies reconcile with the verdict counts: a recorded
    // reason tallies under its label, a gate-code-only decline tallies
    // `code:<n>`, and a verdict row with no bounded reason tallies
    // 'unlabeled' — the same keys the sibling unknown_*_reasons tallies.
    const jobs = [
      // One held merge — the control member excluded from non_held.
      job('h1', 'lane-a', true),
      // Skips: labeled reason, integer gate code only, no recorded reason.
      '{"job":"s1","event":"skipped_empty","lane":"lane-a","reason":"task_empty_repeat_24h","ts":"2026-11-01T00:00:00Z"}',
      '{"job":"s2","event":"precheck_skip","lane":"lane-a","code":14,"ts":"2026-11-01T00:01:00Z"}',
      '{"job":"s3","event":"skipped_empty","lane":"lane-a","ts":"2026-11-01T00:02:00Z"}',
      // Defers: labeled reason and none recorded.
      '{"job":"d1","event":"dispatch_deferred","lane":"lane-a","reason":"duplicate-request","repeatOf":"h1","ts":"2026-11-01T00:03:00Z"}',
      '{"job":"d2","event":"dispatch_deferred","lane":"lane-a","ts":"2026-11-01T00:04:00Z"}',
      // No-ops: labeled reason and none recorded.
      '{"job":"n1","event":"outcome","state":"DONE-NOOP","launched":false,"reason":"already-merged","lane":"lane-a","ts":"2026-11-01T00:05:00Z"}',
      '{"job":"n2","event":"outcome","state":"DONE-NOOP","launched":false,"lane":"lane-a","ts":"2026-11-01T00:06:00Z"}',
      // lane-b closed unmerged with no launch-decision verdicts at all.
      job('c1', 'lane-b', false),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const nh = byLane['lane-a']!.non_held;
    // 8 attempts: 1 held merge, 7 non-held members — every one a pending
    // launch-decision decline (3 skips + 2 defers + 2 no-ops).
    expect(nh).toMatchObject({ outcomes: 7, skipped: 3, deferred: 2, noop: 2 });
    // Count ties order on the label: 'code:14' < 'task_empty_repeat_24h' < 'unlabeled'.
    expect(nh.skip_reasons).toEqual([
      { reason: 'code:14', jobs: 1 },
      { reason: 'task_empty_repeat_24h', jobs: 1 },
      { reason: 'unlabeled', jobs: 1 },
    ]);
    expect(nh.defer_reasons).toEqual([
      { reason: 'duplicate-request', jobs: 1 },
      { reason: 'unlabeled', jobs: 1 },
    ]);
    expect(nh.noop_reasons).toEqual([
      { reason: 'already-merged', jobs: 1 },
      { reason: 'unlabeled', jobs: 1 },
    ]);
    // No recorded launch-decision verdict: honest null tallies, and the
    // closed member still counts in the block's outcomes.
    expect(byLane['lane-b']!.non_held).toMatchObject({
      outcomes: 1, skipped: 0, deferred: 0, noop: 0,
      skip_reasons: null, defer_reasons: null, noop_reasons: null,
    });
  });

  it('tallies the fleet\'s recorded empty-job tags on non-held outcomes without feeding the weight', async () => {
    // metrics/empty-tags.jsonl carries the job.empty-tag.v1 rows
    // `phm jobs empty --record` and the daemon's empty-tag-sync append —
    // the fleet's post-hoc triage of each empty finish. The outcome fold
    // joins the tag by job id, and the non_held block tallies it beside
    // the finish row's own empty_class: an empty finish reads with its
    // recorded cause (already_done, pool_cap, blocked, no_change_needed
    // or the fleet's own unknown) — the same unknown_empty_tags tally
    // router.weight-proposals carries.
    const finish = (id: string, lane: string, cls: string, exitCode: number): string[] => [
      JSON.stringify({ job: id, lane, event: 'finish', empty: true, exit_code: exitCode, empty_class: cls, ts: '2026-11-01T01:00:00Z' }),
      JSON.stringify({ job: id, lane, phase: 'CLOSED', ts: '2026-11-01T02:00:00Z' }),
    ];
    const jobs = [
      // Six non-held members, each with a recorded tag — pool_cap twice.
      ...finish('e1', 'lane-a', 'error', 1),
      ...finish('e2', 'lane-a', 'error', 1),
      ...finish('e3', 'lane-a', 'no_diff', 0),
      ...finish('e4', 'lane-a', 'unknown', 1),
      ...finish('e5', 'lane-a', 'error', 1),
      ...finish('e6', 'lane-a', 'no_diff', 0),
      // A held merge carrying a tag row: the tag joins the outcome but a
      // held merge never enters non_held, so it must not tally.
      job('h1', 'lane-a', true),
      // One untagged non-held member — outcomes counts it, empty_tags does not.
      job('u1', 'lane-a', false),
      // lane-b: one held merge and one closed member with no tag rows.
      job('b1', 'lane-b', true),
      job('b2', 'lane-b', false),
    ].join('\n');
    const tags = [
      { job: 'e1', tag: 'pool_cap' },
      { job: 'e2', tag: 'pool_cap' },
      { job: 'e3', tag: 'already_done' },
      { job: 'e4', tag: 'blocked' },
      { job: 'e5', tag: 'no_change_needed' },
      { job: 'e6', tag: 'unknown' },
      { job: 'h1', tag: 'already_done' },
      // An out-of-vocabulary tag is skipped by the receipt parser, never guessed.
      { job: 'u1', tag: 'made_up_tag' },
    ].map((r) => JSON.stringify({ schema: 'job.empty-tag.v1', ts: '2026-11-01T03:00:00Z', ...r }));
    const root = runsDir(jobs);
    writeFileSync(join(root, 'metrics', 'empty-tags.jsonl'), `${tags.join('\n')}\n`);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.evidence.empty_tags).toEqual({ state: 'read', truncated: false });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const nh = byLane['lane-a']!.non_held;
    // 8 attempts: 7 non-held members (6 tagged + 1 untagged), 1 held merge.
    expect(nh).toMatchObject({ outcomes: 7, empty: 6 });
    // The held merge's tag never tallies; count ties order on the label:
    // 'already_done' < 'blocked' < 'no_change_needed' < 'unknown'.
    expect(nh.empty_tags).toEqual([
      { tag: 'pool_cap', jobs: 2 },
      { tag: 'already_done', jobs: 1 },
      { tag: 'blocked', jobs: 1 },
      { tag: 'no_change_needed', jobs: 1 },
      { tag: 'unknown', jobs: 1 },
    ]);
    // The finish row's own classification still tallies beside the tag.
    expect(nh.empty_classes).toEqual([
      { empty_class: 'error', jobs: 3 },
      { empty_class: 'no_diff', jobs: 2 },
      { empty_class: 'unknown', jobs: 1 },
    ]);
    // No recorded tag on lane-b's non-held member: honest null, never [].
    expect(byLane['lane-b']!.non_held).toMatchObject({ outcomes: 1, empty_tags: null });
    // Advisory only: lane-a holds 1 of 8 resolved vs pool 2/10 -> 0.625,
    // clamped to the 0.9 floor — the tag tally never feeds the weight.
    expect(byLane['lane-a']!.weight).toBe(0.9);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies provider-wall pattern and lane detail on non-held outcomes', async () => {
    // The outcome fold joins the autobackoff_hold triple — the derived
    // trigger family, the bounded pattern signature and the held lane.
    // non_held tallies all three: the pattern names which provider wall
    // fired (finer than the family — an out-of-table pattern still
    // tallies with no trigger cell) and the lane names the recorded hold
    // lane, which can differ from the job's own lane. A held merge never
    // enters the block.
    const jobs = [
      // h1 merged after an earlier wall receipt — held, so its wall
      // evidence must not tally.
      '{"job":"h1","event":"autobackoff_hold","lane":"lane-a","pattern":"claude_usage_limit","ts":"2026-11-01T00:30:00Z"}',
      job('h1', 'lane-a', true),
      // w1: a usage-limit wall on the job's own lane.
      '{"job":"w1","event":"autobackoff_hold","lane":"lane-a","pattern":"claude_usage_limit","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"w1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T02:40:00Z"}',
      // w2: same trigger family, a different pattern — and the hold
      // named lane-b while the job's standing lane stayed lane-a.
      '{"job":"w2","event":"autobackoff_hold","lane":"lane-b","pattern":"devin_weekly_quota","ts":"2026-11-01T00:45:00Z"}',
      '{"job":"w2","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T02:45:00Z"}',
      // w3: a second claude_usage_limit hold recording no lane — the
      // pattern count reaches 2 and no lane cell joins.
      '{"job":"w3","event":"autobackoff_hold","pattern":"claude_usage_limit","ts":"2026-11-01T00:50:00Z"}',
      '{"job":"w3","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T02:50:00Z"}',
      // w4: a producer-side pattern outside the mirrored trigger tables
      // — the hold still records and the pattern still tallies, but no
      // trigger family derives.
      '{"job":"w4","event":"autobackoff_hold","lane":"lane-a","pattern":"custom_provider_wall","ts":"2026-11-01T00:55:00Z"}',
      '{"job":"w4","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T02:55:00Z"}',
      // lane-b: one closed member with no wall evidence — honest nulls.
      job('b1', 'lane-b', false),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const nh = byLane['lane-a']!.non_held;
    // 5 attempts on lane-a: 1 held merge + 4 non-held wall carriers.
    expect(nh).toMatchObject({ outcomes: 4, provider_walls: 4 });
    // Every recorded pattern tallies, largest first then label order:
    // 'claude_usage_limit' < 'custom_provider_wall' < 'devin_weekly_quota'.
    expect(nh.provider_wall_patterns).toEqual([
      { pattern: 'claude_usage_limit', jobs: 2 },
      { pattern: 'custom_provider_wall', jobs: 1 },
      { pattern: 'devin_weekly_quota', jobs: 1 },
    ]);
    // The held lane tallies independently of the job's lane: w2's hold
    // named lane-b, w3 recorded none, w1/w4 named lane-a.
    expect(nh.provider_wall_lanes).toEqual([
      { lane: 'lane-a', jobs: 2 },
      { lane: 'lane-b', jobs: 1 },
    ]);
    // The derived family still tallies only inside its vocabulary: the
    // out-of-table pattern contributes a pattern cell but no trigger.
    expect(nh.provider_wall_triggers).toEqual([{ trigger: 'usage-limit', jobs: 3 }]);
    // lane-b's non-held member recorded no wall: honest null tallies.
    expect(byLane['lane-b']!.non_held).toMatchObject({
      outcomes: 1, provider_walls: 0,
      provider_wall_patterns: null, provider_wall_lanes: null,
      provider_wall_triggers: null,
    });
    // Advisory only: the tallies never feed the weight.
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies joined merge-queue evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins merge_queue from <runs>/metrics/merge-events.jsonl
    // through each job's standing PR claim — the same join
    // router.weight-proposals tallies per group. lane-a's three members all
    // recorded queue evidence; lane-b's j5 recorded one blocked reason while
    // j4's PR saw no events at all; lane-c's jobs carry no PR claim.
    const pr = (n: number) => `https://github.com/ashlrai/phantom/pull/${n}`;
    const jobs = [
      // j1 merged after real queue friction: two blockers, a conflict, a
      // required check failure, a retry and a recut.
      JSON.stringify({ job: 'j1', event: 'claim', lane: 'lane-a', pr_url: pr(101), ts: '2026-11-01T00:00:00Z' }),
      JSON.stringify({ job: 'j1', lane: 'lane-a', phase: 'MERGED', pr_url: pr(101), ts: '2026-11-01T02:00:00Z', mergedAt: '2026-11-01T03:00:00Z' }),
      // j2 merged clean through the queue's checks-passed boundary.
      JSON.stringify({ job: 'j2', event: 'claim', lane: 'lane-a', pr_url: pr(102), ts: '2026-11-01T00:10:00Z' }),
      JSON.stringify({ job: 'j2', lane: 'lane-a', phase: 'MERGED', pr_url: pr(102), ts: '2026-11-01T02:10:00Z', mergedAt: '2026-11-01T03:10:00Z' }),
      // j3 closed unmerged after a queue block and an unrelated check failure.
      JSON.stringify({ job: 'j3', event: 'claim', lane: 'lane-a', pr_url: pr(103), ts: '2026-11-01T00:20:00Z' }),
      JSON.stringify({ job: 'j3', lane: 'lane-a', phase: 'CLOSED', pr_url: pr(103), ts: '2026-11-01T04:00:00Z' }),
      // lane-b: j4 merged with no merge-events rows for its PR; j5 blocked on 'other'.
      JSON.stringify({ job: 'j4', event: 'claim', lane: 'lane-b', pr_url: pr(104), ts: '2026-11-01T00:30:00Z' }),
      JSON.stringify({ job: 'j4', lane: 'lane-b', phase: 'MERGED', pr_url: pr(104), ts: '2026-11-01T02:30:00Z', mergedAt: '2026-11-01T03:30:00Z' }),
      JSON.stringify({ job: 'j5', event: 'claim', lane: 'lane-b', pr_url: pr(105), ts: '2026-11-01T00:40:00Z' }),
      JSON.stringify({ job: 'j5', lane: 'lane-b', phase: 'MERGED', pr_url: pr(105), ts: '2026-11-01T02:40:00Z', mergedAt: '2026-11-01T03:40:00Z' }),
      // lane-c: merged jobs with no PR claim join no queue evidence.
      job('c1', 'lane-c', true), job('c2', 'lane-c', true),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    writeFileSync(join(root, 'metrics', 'merge-events.jsonl'), [
      '{"repo":"ashlrai/phantom","pr":101,"type":"blocked","reason":"required_checks","at":"2026-11-01T00:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"blocked","reason":"review","at":"2026-11-01T00:40:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"conflict","at":"2026-11-01T00:45:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"check_observed","conclusion":"failure","required":true,"at":"2026-11-01T00:50:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"retry_requested","head_sha":"abc123","at":"2026-11-01T01:00:00Z"}',
      '{"repo":"ashlrai/phantom","pr":101,"type":"recut_requested","at":"2026-11-01T01:10:00Z"}',
      '{"repo":"ashlrai/phantom","pr":102,"type":"checks_passed","at":"2026-11-01T01:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":103,"type":"blocked","reason":"queue","at":"2026-11-01T03:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":103,"type":"check_observed","conclusion":"failure","required":false,"at":"2026-11-01T03:40:00Z"}',
      '{"repo":"ashlrai/phantom","pr":105,"type":"blocked","reason":"other","at":"2026-11-01T01:50:00Z"}',
      // A blocked row for a PR no job claims joins nothing.
      '{"repo":"ashlrai/phantom","pr":999,"type":"blocked","reason":"conflict","at":"2026-11-01T05:00:00Z"}',
    ].join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 3, resolved: 3, merged: 2,
      merge_queue_known: 3,
      merge_queue: {
        blocked: 2,
        // Count ties order on the label: queue < required_checks < review.
        blocked_reasons: [
          { reason: 'queue', jobs: 1 },
          { reason: 'required_checks', jobs: 1 },
          { reason: 'review', jobs: 1 },
        ],
        check_failures: 2,
        required_check_failures: 1,
        checks_passed: 1,
        conflicts: 1,
        retries: 1,
        recuts: 1,
      },
    });
    expect(byLane['lane-b']).toMatchObject({
      merge_queue_known: 1,
      merge_queue: {
        blocked: 1,
        blocked_reasons: [{ reason: 'other', jobs: 1 }],
        check_failures: 0, required_check_failures: 0, checks_passed: 0,
        conflicts: 0, retries: 0, recuts: 0,
      },
    });
    // No PR claim and no merge-events rows: honest zero-known, null block.
    expect(byLane['lane-c']).toMatchObject({ merge_queue_known: 0, merge_queue: null });
    // Advisory only: weights still rest on held-merge rate alone —
    // lane-a 2/3 held vs pool 6/7 -> (2/3)/(6/7) = 7/9.
    expect(byLane['lane-a']!.weight).toBeCloseTo(7 / 9, 5);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies merge-queue evidence on non-held outcomes only', async () => {
    // non_held.merge_queue is the sibling router.weight-proposals'
    // unknown_merge_queue_* cluster scoped to members that produced no
    // held merge: the standing PR's recorded merge-events observations —
    // blocked reasons, check failures, the checks-passed boundary
    // verdict, conflicts, retries and recuts. Held merges keep their
    // merge_queue evidence in the cohort-level block but never enter
    // non_held.merge_queue — the same partition held_environment keeps.
    const pr = (n: number) => `https://github.com/ashlrai/phantom/pull/${n}`;
    const claim = (id: string, lane: string, n: number): string =>
      JSON.stringify({ job: id, event: 'claim', lane, pr_url: pr(n), ts: '2026-11-01T00:00:00Z' });
    const phase = (id: string, lane: string, n: number, word: string, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({ job: id, lane, phase: word, pr_url: pr(n), ts: '2026-11-01T02:00:00Z', ...extra });
    const jobs = [
      // H1 held merge carrying queue evidence — excluded from
      // non_held.merge_queue, still in the cohort-level block.
      claim('H1', 'lane-a', 301),
      phase('H1', 'lane-a', 301, 'MERGED', { mergedAt: '2026-11-01T03:00:00Z' }),
      // F1 closed unmerged: two blockers, a required check failure, a
      // conflict, a retry and a recut — every signal tallies.
      claim('F1', 'lane-a', 302),
      phase('F1', 'lane-a', 302, 'CLOSED'),
      // F2 still running: the queue's checks-passed boundary verdict
      // only — evidence coverage without a friction cell.
      claim('F2', 'lane-a', 303),
      phase('F2', 'lane-a', 303, 'RUNNING'),
      // F3 closed unmerged whose PR recorded no merge-events rows —
      // non-held but no merge_queue cell.
      claim('F3', 'lane-a', 304),
      phase('F3', 'lane-a', 304, 'CLOSED'),
      // lane-b: one held merge carrying queue evidence — its
      // non_held.merge_queue stays null (the null-block control).
      claim('B1', 'lane-b', 305),
      phase('B1', 'lane-b', 305, 'MERGED', { mergedAt: '2026-11-01T03:30:00Z' }),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    writeFileSync(join(root, 'metrics', 'merge-events.jsonl'), [
      '{"repo":"ashlrai/phantom","pr":301,"type":"blocked","reason":"review","at":"2026-11-01T00:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"blocked","reason":"required_checks","at":"2026-11-01T01:00:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"blocked","reason":"queue","at":"2026-11-01T01:05:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"check_observed","conclusion":"failure","required":true,"at":"2026-11-01T01:10:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"conflict","at":"2026-11-01T01:15:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"retry_requested","head_sha":"def456","at":"2026-11-01T01:20:00Z"}',
      '{"repo":"ashlrai/phantom","pr":302,"type":"recut_requested","at":"2026-11-01T01:25:00Z"}',
      '{"repo":"ashlrai/phantom","pr":303,"type":"checks_passed","at":"2026-11-01T01:30:00Z"}',
      '{"repo":"ashlrai/phantom","pr":305,"type":"blocked","reason":"other","at":"2026-11-01T01:40:00Z"}',
    ].join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const c = byLane['lane-a']!;
    expect(c).toMatchObject({ attempts: 4, resolved: 3, merged: 1, pending: 1 });
    const nh = c.non_held;
    // H1, F1, F2, F3 — the held merge H1 is the only member excluded.
    expect(nh.outcomes).toBe(3);
    expect(nh.merge_queue).toEqual({
      // F1 and F2 recorded merge-queue evidence; F3's PR saw no events
      // and H1 is held.
      known: 2,
      // F1 alone recorded blocked reasons.
      blocked: 1,
      blocked_reasons: [
        { reason: 'queue', jobs: 1 },
        { reason: 'required_checks', jobs: 1 },
      ],
      check_failures: 1,
      required_check_failures: 1,
      checks_passed: 1,
      conflicts: 1,
      retries: 1,
      recuts: 1,
    });
    // The held merge's queue evidence stays in the cohort-level block —
    // the partition keeps it out of non_held.merge_queue. H1's 'review'
    // blocker and F1's 'queue'/'required_checks' all tally there; F3's
    // PR recorded no events so it holds no cell in either block.
    expect(c.merge_queue_known).toBe(3);
    expect(c.merge_queue).toEqual({
      blocked: 2,
      blocked_reasons: [
        { reason: 'queue', jobs: 1 },
        { reason: 'required_checks', jobs: 1 },
        { reason: 'review', jobs: 1 },
      ],
      check_failures: 1,
      required_check_failures: 1,
      checks_passed: 1,
      conflicts: 1,
      retries: 1,
      recuts: 1,
    });
    // lane-b's only member held — non_held.merge_queue is null, never
    // zero-filled, while its merge_queue block still reports.
    const b = byLane['lane-b']!;
    expect(b.non_held.outcomes).toBe(0);
    expect(b.non_held.merge_queue).toBeNull();
    expect(b.merge_queue_known).toBe(1);
    // Advisory only: the weight still rests on held-merge rate alone.
    expect(c.weight).not.toBeNull();
  });

  it('tallies joined red-master incident evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins red_master from <runs>/metrics/red-master.jsonl
    // through each job's standing PR claim — the same join
    // router.weight-proposals tallies per group. lane-a's three members all
    // recorded incidents (two resolved, one still unfixed); lane-b's j4
    // recorded an unresolved incident while j5's PR saw none; lane-c's jobs
    // carry no PR claim and join nothing.
    const pr = (n: number) => `https://github.com/ashlrai/phantom/pull/${n}`;
    const jobs = [
      // j1 merged, then recorded as a red-master culprit — fixed in 45 minutes.
      JSON.stringify({ job: 'j1', event: 'claim', lane: 'lane-a', pr_url: pr(201), ts: '2026-11-01T00:00:00Z' }),
      JSON.stringify({ job: 'j1', lane: 'lane-a', phase: 'MERGED', pr_url: pr(201), ts: '2026-11-01T02:00:00Z', mergedAt: '2026-11-01T03:00:00Z' }),
      // j2 merged, culprit of an incident still unfixed at report time.
      JSON.stringify({ job: 'j2', event: 'claim', lane: 'lane-a', pr_url: pr(202), ts: '2026-11-01T00:10:00Z' }),
      JSON.stringify({ job: 'j2', lane: 'lane-a', phase: 'MERGED', pr_url: pr(202), ts: '2026-11-01T02:10:00Z', mergedAt: '2026-11-01T03:10:00Z' }),
      // j3 merged, culprit fixed in 15 minutes — mean over resolved is 30.
      JSON.stringify({ job: 'j3', event: 'claim', lane: 'lane-a', pr_url: pr(203), ts: '2026-11-01T00:20:00Z' }),
      JSON.stringify({ job: 'j3', lane: 'lane-a', phase: 'MERGED', pr_url: pr(203), ts: '2026-11-01T02:20:00Z', mergedAt: '2026-11-01T03:20:00Z' }),
      // lane-b: j4 merged with an unresolved incident; j5 merged clean.
      JSON.stringify({ job: 'j4', event: 'claim', lane: 'lane-b', pr_url: pr(204), ts: '2026-11-01T00:30:00Z' }),
      JSON.stringify({ job: 'j4', lane: 'lane-b', phase: 'MERGED', pr_url: pr(204), ts: '2026-11-01T02:30:00Z', mergedAt: '2026-11-01T03:30:00Z' }),
      JSON.stringify({ job: 'j5', event: 'claim', lane: 'lane-b', pr_url: pr(205), ts: '2026-11-01T00:40:00Z' }),
      JSON.stringify({ job: 'j5', lane: 'lane-b', phase: 'MERGED', pr_url: pr(205), ts: '2026-11-01T02:40:00Z', mergedAt: '2026-11-01T03:40:00Z' }),
      // lane-c: merged jobs with no PR claim join no red-master evidence.
      job('c1', 'lane-c', true), job('c2', 'lane-c', true),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    // Contract-valid red-master rows: fixed_et and minutes_to_fix are null
    // together on an unresolved incident, set together on a resolved one.
    writeFileSync(join(root, 'metrics', 'red-master.jsonl'), [
      '{"detected_et":"2026-11-01 04:30:00 EST","culprit_sha":"abc1234","culprit_pr":201,"fix_pr":210,"fixed_et":"2026-11-01 05:15:00 EST","minutes_to_fix":45}',
      '{"detected_et":"2026-11-01 04:40:00 EST","culprit_sha":"def5678","culprit_pr":202,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}',
      '{"detected_et":"2026-11-01 04:50:00 EST","culprit_sha":"aaa9999","culprit_pr":203,"fix_pr":211,"fixed_et":"2026-11-01 05:05:00 EST","minutes_to_fix":15}',
      '{"detected_et":"2026-11-01 05:00:00 EST","culprit_sha":"bbb1111","culprit_pr":204,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}',
      // An incident for a PR no job claims joins nothing.
      '{"detected_et":"2026-11-01 05:10:00 EST","culprit_sha":"ccc2222","culprit_pr":999,"fix_pr":null,"fixed_et":null,"minutes_to_fix":null}',
    ].join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 3, resolved: 3, merged: 3,
      red_master_known: 3,
      // One unresolved incident; the resolved spans average (45 + 15) / 2.
      red_master: { unresolved: 1, minutes_to_fix_mean: 30 },
    });
    expect(byLane['lane-b']).toMatchObject({
      red_master_known: 1,
      // No resolved incident: the mean is unknown, never a zeroed figure.
      red_master: { unresolved: 1, minutes_to_fix_mean: null },
    });
    // No PR claim and no incident rows: honest zero-known, null block.
    expect(byLane['lane-c']).toMatchObject({ red_master_known: 0, red_master: null });
    // Advisory only: every cohort held every resolved merge, so each
    // weight stays the pool rate — breakage evidence never feeds it.
    expect(report.cohorts.every((c) => c.weight === 1 && c.status === 'proposed')).toBe(true);
  });

  it('tallies joined launch-failure receipts per cohort without feeding the weight', async () => {
    // The outcome fold joins launch_fail_* from each job's newest recognized
    // launch_failed receipt — dispatchd's classified launch-death rows. A
    // later successful launch does not supersede the receipt, so resolved
    // members still carry the recorded churn of an earlier attempt.
    // lane-a's five members all recorded receipts except j4; lane-b's j6
    // merged after a give_up and j7 gave up with no later verdict; lane-c's
    // jobs never recorded one.
    const jobs = [
      // j1: retryable timeout, retried under backoff, then merged.
      '{"job":"j1","event":"launch_failed","lane":"lane-a","reason":"launch_timeout","class":"retryable","action":"retry","attempt":1,"ts":"2026-11-01T00:00:00Z"}',
      '{"job":"j1","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T02:00:00Z","mergedAt":"2026-11-01T03:00:00Z"}',
      // j2: permanent provider death, give_up, yet a merge verdict still landed.
      '{"job":"j2","event":"launch_failed","lane":"lane-a","reason":"provider_unavailable","class":"permanent","action":"give_up","attempt":3,"ts":"2026-11-01T00:10:00Z"}',
      '{"job":"j2","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T02:10:00Z","mergedAt":"2026-11-01T03:10:00Z"}',
      // j3: retryable resource exhaustion, retried, closed unmerged.
      '{"job":"j3","event":"launch_failed","lane":"lane-a","reason":"resource_exhausted","class":"retryable","action":"retry","attempt":2,"ts":"2026-11-01T00:20:00Z"}',
      '{"job":"j3","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T04:00:00Z"}',
      // j4: merged clean — no launch_failed receipt.
      '{"job":"j4","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T02:30:00Z","mergedAt":"2026-11-01T03:30:00Z"}',
      // j5: a receipt missing class/action/attempt — the reason alone tallies.
      '{"job":"j5","event":"launch_failed","lane":"lane-a","reason":"authentication","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"j5","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T02:40:00Z","mergedAt":"2026-11-01T03:40:00Z"}',
      // lane-b: j6 gave up then merged anyway; j7 gave up with no later verdict — pending.
      '{"job":"j6","event":"launch_failed","lane":"lane-b","reason":"local_backend_unavailable","class":"permanent","action":"give_up","attempt":2,"ts":"2026-11-01T00:50:00Z"}',
      '{"job":"j6","lane":"lane-b","phase":"MERGED","ts":"2026-11-01T02:50:00Z","mergedAt":"2026-11-01T03:50:00Z"}',
      '{"job":"j7","event":"launch_failed","lane":"lane-b","reason":"launch_script_error","class":"permanent","action":"give_up","attempt":4,"ts":"2026-11-01T01:00:00Z"}',
      // lane-c: clean merges, no launch evidence at all.
      job('c1', 'lane-c', true), job('c2', 'lane-c', true),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 5, merged: 4,
      launch_failures_known: 4,
      launch_failures: {
        // Count ties order on the label.
        reasons: [
          { reason: 'authentication', jobs: 1 },
          { reason: 'launch_timeout', jobs: 1 },
          { reason: 'provider_unavailable', jobs: 1 },
          { reason: 'resource_exhausted', jobs: 1 },
        ],
        classes: [
          { class: 'retryable', jobs: 2 },
          { class: 'permanent', jobs: 1 },
        ],
        actions: [
          { action: 'retry', jobs: 2 },
          { action: 'give_up', jobs: 1 },
        ],
        // j5's receipt recorded no attempt: coverage 3, mean (1+3+2)/3.
        attempt_known: 3,
        attempt_mean: 2,
      },
    });
    expect(byLane['lane-b']).toMatchObject({
      attempts: 2, resolved: 1, merged: 1, pending: 1,
      launch_failures_known: 2,
      launch_failures: {
        reasons: [
          { reason: 'launch_script_error', jobs: 1 },
          { reason: 'local_backend_unavailable', jobs: 1 },
        ],
        classes: [{ class: 'permanent', jobs: 2 }],
        actions: [{ action: 'give_up', jobs: 2 }],
        attempt_known: 2,
        attempt_mean: 3,
      },
    });
    // No launch_failed receipt: honest zero-known, null block.
    expect(byLane['lane-c']).toMatchObject({ launch_failures_known: 0, launch_failures: null });
    // Advisory only: lane-a's weight still rests on held-merge rate alone —
    // 4/5 held vs pool 7/8 -> (4/5)/(7/8) = 32/35.
    expect(byLane['lane-a']!.weight).toBeCloseTo(32 / 35, 5);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies joined dupcheck-gate evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins dupcheck_action/confidence/tag from each job's
    // standing queue.dupcheck-event.v1 rows in metrics/dupcheck.jsonl — the
    // pre-launch duplicate screen's skip/warn/launch decision (newest
    // recognized decision stands) beside the post-hoc outcome tag (newest
    // recognized tag stands, folding independently of the decision). The
    // cohort block reports the same per-group figures
    // router.weight-proposals carries — dupcheck_known plus top-eight
    // action/tag tallies — over every member outcome, held merges
    // included.
    const gate = (jobId: string, fields: Record<string, unknown>): string =>
      JSON.stringify({ schema: 'queue.dupcheck-event.v1', job: jobId, at: '2026-11-10T00:00:00Z', ...fields });
    const jobs = [
      job('j1', 'lane-a', true), job('j2', 'lane-a', false), job('j3', 'lane-a', true),
      job('j4', 'lane-a', null), job('j5', 'lane-a', true),
      job('q1', 'lane-b', true), job('q2', 'lane-b', false),
      job('c1', 'lane-c', true), job('c2', 'lane-c', true),
    ].join('\n');
    const dupcheck = [
      // j1: an older launch decision superseded by a newer warn — the
      // standing decision is warn, and its post-hoc tag confirms it.
      gate('j1', { action: 'launch', confidence: 'high', at: '2026-11-09T00:00:00Z' }),
      gate('j1', { action: 'warn', confidence: 'medium' }),
      gate('j1', { action: 'outcome', tag: 'already_done' }),
      // j2: warn decision, no outcome row — decision and tag fold apart.
      gate('j2', { action: 'warn', confidence: 'low' }),
      // j3: clean launch pass.
      gate('j3', { action: 'launch', confidence: 'none' }),
      // j4: a skip decision that never produced an outcome tag; pending.
      gate('j4', { action: 'skip', confidence: 'high' }),
      // Rows that must not join: wrong schema, out-of-vocabulary action,
      // unbounded tag, and a job the window never folded.
      JSON.stringify({ schema: 'other.v9', job: 'j5', action: 'warn', at: '2026-11-10T00:00:00Z' }),
      gate('j5', { action: 'sideways' }),
      gate('j5', { action: 'outcome', tag: 'Not A Tag!' }),
      gate('ghost', { action: 'warn', confidence: 'high' }),
      // lane-b: q1 a clean pass; q2 carries only the post-hoc tag — the
      // tag folds independently of any decision.
      gate('q1', { action: 'launch', confidence: 'high' }),
      gate('q2', { action: 'outcome', tag: 'already_done' }),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    writeFileSync(join(root, 'metrics', 'dupcheck.jsonl'), dupcheck);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(report.inputs.evidence.dupcheck).toEqual({ state: 'read', truncated: false });
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 4, merged: 3, pending: 1,
      // j1 (warn+tag), j2 (warn), j3 (launch), j4 (skip) — j5 recorded
      // only malformed/foreign rows and stays uncounted.
      dupcheck_known: 4,
      dupcheck: {
        // j1's standing decision is the newer warn, not the older launch.
        actions: [
          { action: 'warn', jobs: 2 },
          { action: 'launch', jobs: 1 },
          { action: 'skip', jobs: 1 },
        ],
        tags: [{ tag: 'already_done', jobs: 1 }],
      },
    });
    // q2's tag-only evidence counts toward known with no action cell.
    expect(byLane['lane-b']).toMatchObject({
      attempts: 2, resolved: 2, merged: 1,
      dupcheck_known: 2,
      dupcheck: {
        actions: [{ action: 'launch', jobs: 1 }],
        tags: [{ tag: 'already_done', jobs: 1 }],
      },
    });
    // No dupcheck rows named lane-c's jobs: honest zero-known, null block.
    expect(byLane['lane-c']).toMatchObject({ dupcheck_known: 0, dupcheck: null });
    // Advisory only: lane-a's weight still rests on held-merge rate alone —
    // 3/4 held vs pool 6/8 -> (3/4)/(6/8) = 1.0.
    expect(byLane['lane-a']!.weight).toBe(1);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies joined launch-probe and host-vitals evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins three recorded host-environment families the
    // sibling router.weight-proposals report carries per group: the
    // launch-cost.jsonl fleet.launch-cost.v1 first-minute probe
    // (launch_cost_status plus its figure triple), dispatchd's `launch`
    // receipts' mem_free_pct/swap_gb (the newest launch stands; a later
    // unmeasured launch clears earlier figures) and the slot-throttle
    // detector's `pool` receipts' host readings at detection time (the
    // newest recognized pool row stands). Each vitals block keeps
    // per-signal coverage and means plus a `pressured` count under the
    // fleet's MEMORY_GUARD severe legs — free under 25 or swap over 48.
    const launchCost = (launchId: string, status: 'measured' | 'partial' | 'unknown', lane: string, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({
        schema: 'fleet.launch-cost.v1', lane, launchId, startedAt: '2026-11-01T00:00:00Z',
        windowSeconds: 60, sampledSeconds: status === 'measured' ? 60 : 30, samples: status === 'measured' ? 60 : 6,
        peakProcesses: status === 'unknown' ? null : 4,
        meanCpuPercentOneCore: status === 'unknown' ? null : 12.5,
        peakCpuPercentOneCore: status === 'unknown' ? null : 40,
        status, ...extra,
      });
    const launch = (jobId: string, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({ job: jobId, lane: 'lane-a', event: 'launch', ...extra });
    const pool = (jobId: string, kind: string, extra: Record<string, unknown> = {}): string =>
      JSON.stringify({ job: jobId, lane: 'lane-a', event: 'pool', kind, ...extra });
    const jobs = [
      job('p1', 'lane-a', true), job('p2', 'lane-a', true), job('p3', 'lane-a', true),
      job('p4', 'lane-a', true), job('p5', 'lane-a', true),
      // lane-b: two clean merges; q1 carries a probe row naming lane-a —
      // the join's lane gate keeps it out of lane-b's cohort.
      job('q1', 'lane-b', true), job('q2', 'lane-b', true),
      // lane-a launch receipts: two headroom pairs, one severe pair
      // (free 20 < 25 and swap 60 > 48), one free-only reading, and p5's
      // swap-only severe figure cleared by a later unmeasured launch.
      launch('p1', { mem_free_pct: 50, swap_gb: 2 }),
      launch('p2', { mem_free_pct: 55, swap_gb: 3 }),
      launch('p3', { mem_free_pct: 20, swap_gb: 60 }),
      launch('p4', { mem_free_pct: 80 }),
      launch('p5', { swap_gb: 49 }),
      launch('p5'),
      // lane-a pool receipts: two headroom pairs, one severe pair, one
      // kind-only receipt whose vitals join null, one free-only severe.
      pool('p1', 'rate_limit', { mem_free_pct: 40, swap_gb: 2 }),
      pool('p2', 'credits_exhausted', { mem_free_pct: 45, swap_gb: 4 }),
      pool('p3', 'usage_limit', { mem_free_pct: 12, swap_gb: 60 }),
      pool('p4', 'rate_limit', { mem_free_pct: null, swap_gb: null }),
      pool('p5', 'model_capacity', { mem_free_pct: 20, swap_gb: null }),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    writeFileSync(join(root, 'metrics', 'launch-cost.jsonl'), [
      // The producer keys measured/partial rows <job>-<12hex claim hash>;
      // unknown probes key the bare job id and record no figures.
      launchCost('p1-aaaabbbbcccc', 'measured', 'lane-a', { peakProcesses: 4, meanCpuPercentOneCore: 12.5, peakCpuPercentOneCore: 40 }),
      launchCost('p2-aaaabbbbcccd', 'measured', 'lane-a', { peakProcesses: 6, meanCpuPercentOneCore: 20, peakCpuPercentOneCore: 50 }),
      launchCost('p3-aaaabbbbccce', 'partial', 'lane-a', { peakProcesses: 8, meanCpuPercentOneCore: 30, peakCpuPercentOneCore: 60 }),
      launchCost('p4', 'unknown', 'lane-a'),
      // A probe row for a job the window never folded joins nothing.
      launchCost('ghost-aaaabbbbcccf', 'measured', 'lane-a'),
      // q1's probe row names lane-a while the job ran on lane-b — the
      // join's lane gate refuses it.
      launchCost('q1-0123456789ab', 'measured', 'lane-a'),
    ].join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 5, merged: 5,
      launch_probe_known: 4,
      launch_probe: {
        measured: 2,
        // The unknown probe contributes its status, never a figure.
        peak_processes_known: 3, peak_processes_mean: 6,      // (4 + 6 + 8) / 3
        mean_cpu_pct_known: 3, mean_cpu_pct_mean: 20.833333,  // (12.5 + 20 + 30) / 3
        peak_cpu_pct_known: 3, peak_cpu_pct_mean: 50,         // (40 + 50 + 60) / 3
      },
      // p5's cleared pair drops out of every launch-vitals cell.
      launch_vitals_known: 4,
      launch_vitals: {
        mem_free_known: 4, mem_free_pct_mean: 51.25,          // (50 + 55 + 20 + 80) / 4
        swap_known: 3, swap_gb_mean: 21.666667,               // (2 + 3 + 60) / 3
        pressured: 1,                                         // p3 crossed both legs once
      },
      // p4's kind-only receipt tallies pool_kind evidence but no vitals.
      pool_vitals_known: 4,
      pool_vitals: {
        mem_free_known: 4, mem_free_pct_mean: 29.25,          // (40 + 45 + 12 + 20) / 4
        swap_known: 3, swap_gb_mean: 22,                      // (2 + 4 + 60) / 3
        pressured: 2,                                         // p3 both legs + p5 free-only
      },
    });
    // No recorded vitals and a lane-gated probe: honest zero-known, null blocks.
    expect(byLane['lane-b']).toMatchObject({
      launch_probe_known: 0, launch_probe: null,
      launch_vitals_known: 0, launch_vitals: null,
      pool_vitals_known: 0, pool_vitals: null,
    });
    // Advisory only: every member held, so each weight stays the pool rate.
    expect(report.cohorts.every((c) => c.weight === 1 && c.status === 'proposed')).toBe(true);
  });

  it('tallies cohort composition evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins the bounded repo label, executor model,
    // queue tier, broker-share sublane, batch-session receipts with
    // their source-area labels, and the dispatch-stamped (ab, arm)
    // experiment pair — the same per-group composition tallies
    // router.weight-proposals carries. lane-a's five members all carry
    // some of it (j4's overlong model must skip the 128-char bound,
    // j5 pending still tallies); lane-b's clean merges record none.
    const claim = (jobId: string, batch: string, area: string): string =>
      JSON.stringify({ job: jobId, event: 'batch_claim', lane: 'lane-a', batch, area, ts: '2026-11-01T00:00:00Z' });
    const jobs = [
      claim('j1', 'RQ-BATCH-aaa', 'src/core'),
      job('j1', 'lane-a', true, { repo: 'acme/widgets', model: 'gpt-5', tier: 'frontier', sublane: 'fable', ab: 'TERRA-AB-1', arm: 'control' }),
      claim('j2', 'RQ-BATCH-aaa', 'src/core'),
      job('j2', 'lane-a', true, { repo: 'acme/widgets', model: 'gpt-5', tier: 'frontier', ab: 'TERRA-AB-1', arm: 'control' }),
      claim('j3', 'RQ-BATCH-bbb', 'test/core'),
      job('j3', 'lane-a', true, { repo: 'phantom', model: 'gpt-5-mini', tier: 'work', ab: 'TERRA-AB-1', arm: 'treatment' }),
      // A resolved non-merge whose model label exceeds the executor bound.
      job('j4', 'lane-a', false, { repo: 'acme/widgets', model: 'x'.repeat(129), tier: 'frontier' }),
      // Pending work still tallies its recorded composition.
      job('j5', 'lane-a', null, { repo: 'lexicon', model: 'gpt-5', tier: 'frontier', sublane: 'fable' }),
      // lane-b: clean merges carrying no composition evidence at all.
      job('k1', 'lane-b', true), job('k2', 'lane-b', true),
      // The batch wrappers' own session rows supply the recorded sizes.
      '{"job":"RQ-BATCH-aaa","batch_size":4,"ts":"2026-11-01T00:30:00Z"}',
      '{"job":"RQ-BATCH-bbb","batch_size":2,"ts":"2026-11-01T00:30:00Z"}',
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 4, merged: 3, pending: 1,
      repos_known: 5,
      repos: [
        { repo: 'acme/widgets', jobs: 3 },
        { repo: 'lexicon', jobs: 1 },
        { repo: 'phantom', jobs: 1 },
      ],
      // j4's 129-char model is skipped, never truncated into a cell.
      models_known: 4,
      models: [
        { model: 'gpt-5', jobs: 3 },
        { model: 'gpt-5-mini', jobs: 1 },
      ],
      tiers_known: 5,
      tiers: [
        { tier: 'frontier', jobs: 4 },
        { tier: 'work', jobs: 1 },
      ],
      sublanes_known: 2,
      sublanes: [{ sublane: 'fable', jobs: 2 }],
      batch_members_known: 3,
      // Session sizes 4, 4 and 2 over the three members whose receipts stood.
      batch_size_known: 3,
      batch_size_mean: 3.333333,
      areas_known: 3,
      areas: [
        { area: 'src/core', jobs: 2 },
        { area: 'test/core', jobs: 1 },
      ],
      experiment_arms_known: 3,
      experiment_arms: [
        { ab: 'TERRA-AB-1', arm: 'control', jobs: 2 },
        { ab: 'TERRA-AB-1', arm: 'treatment', jobs: 1 },
      ],
    });
    // No recorded composition evidence: honest zero-known, null tallies.
    expect(byLane['lane-b']).toMatchObject({
      repos_known: 0, repos: null,
      models_known: 0, models: null,
      tiers_known: 0, tiers: null,
      sublanes_known: 0, sublanes: null,
      batch_members_known: 0, batch_size_known: 0, batch_size_mean: null,
      areas_known: 0, areas: null,
      experiment_arms_known: 0, experiment_arms: null,
    });
    // Advisory only: lane-a 3/4 held vs pool 5/6 -> (3/4)/(5/6) = 0.9.
    expect(byLane['lane-a']!.weight).toBeCloseTo(0.9, 5);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies execution-provenance evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins the node runner's phm-node-runner.v1 finish
    // verdicts (succeeded/fenced/failed), the session pool's
    // fleet.session-pool.v1 finish verdicts (completed/lease-expiry) and
    // the claude_recovery respawn links (recovery_parent/reason on the
    // spawned child, spawned_recovery on the parent) — the same
    // per-group provenance tallies router.weight-proposals carries.
    // lane-a's members carry all three families: n5's runner row uses an
    // out-of-vocabulary verdict that must never tally, and c2's recovery
    // link recorded no usable cause so it counts as a child but no
    // reason cell; lane-b's clean merges record none.
    const jobs = [
      job('n1', 'lane-a', true),
      '{"schema":"phm-node-runner.v1","event":"finish","job":"n1:tok-1","jobId":"n1","node":"node-a","pack":"pack-1","outcome":"succeeded","ts":"2026-11-01T00:05:00Z"}',
      job('n2', 'lane-a', true),
      '{"schema":"phm-node-runner.v1","event":"finish","job":"n2:tok-2","jobId":"n2","node":"node-b","pack":"pack-2","outcome":"fenced","ts":"2026-11-01T00:15:00Z"}',
      job('n3', 'lane-a', true),
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:20:00Z","sessionId":"sess-a","event":"finish","job":"sess-a:1","jobId":"n3","outcome":"completed"}',
      // A resolved non-merge still tallies its recorded pool verdict.
      job('n4', 'lane-a', false),
      '{"schema":"fleet.session-pool.v1","ts":"2026-11-01T00:30:00Z","sessionId":"sess-a","event":"finish","job":"sess-a:2","jobId":"n4","outcome":"lease-expiry"}',
      // The respawn pair: p1's child c1 merged under a recorded cause.
      job('p1', 'lane-a', true),
      job('p1-CR1', 'lane-a', true),
      '{"event":"claude_recovery","job":"p1-CR1","parent_job":"p1","reason":"claude_exit_1_empty_repeated","ts":"2026-11-01T01:00:00Z"}',
      // p2's child closed and its link recorded an unusable cause label.
      job('p2', 'lane-a', true),
      job('p2-CR1', 'lane-a', false),
      '{"event":"claude_recovery","job":"p2-CR1","parent_job":"p2","reason":"Not A Label","ts":"2026-11-01T01:10:00Z"}',
      // Pending work carrying an out-of-vocabulary runner verdict: the
      // fold skips the row entirely, so it joins no tally.
      job('n5', 'lane-a', null),
      '{"schema":"phm-node-runner.v1","event":"finish","job":"n5:tok-5","jobId":"n5","node":"node-a","pack":"pack-1","outcome":"completed","ts":"2026-11-01T01:20:00Z"}',
      // lane-b: clean merges carrying no execution provenance at all.
      job('k1', 'lane-b', true), job('k2', 'lane-b', true),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 9, resolved: 8, merged: 6, pending: 1,
      node_outcomes_known: 2,
      // Tied verdict counts rank by label: fenced before succeeded.
      node_verdicts: [
        { verdict: 'fenced', jobs: 1 },
        { verdict: 'succeeded', jobs: 1 },
      ],
      session_pool_outcomes_known: 2,
      // completed sorts before lease-expiry on the tied count.
      session_pool_verdicts: [
        { verdict: 'completed', jobs: 1 },
        { verdict: 'lease-expiry', jobs: 1 },
      ],
      recovery_children_known: 2,
      // c2's malformed cause joins no reason cell; only c1's stands.
      recovery_reasons: [{ reason: 'claude_exit_1_empty_repeated', jobs: 1 }],
      spawned_recovery_known: 2,
    });
    // No recorded execution provenance: honest zero-known, null tallies.
    expect(byLane['lane-b']).toMatchObject({
      node_outcomes_known: 0, node_verdicts: null,
      session_pool_outcomes_known: 0, session_pool_verdicts: null,
      recovery_children_known: 0, recovery_reasons: null,
      spawned_recovery_known: 0,
    });
    // Advisory only: lane-a 6/8 held vs pool 8/10 -> (6/8)/(8/10) = 0.9375.
    expect(byLane['lane-a']!.weight).toBeCloseTo(0.9375, 5);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies attempt-identity evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins the launch_precheck digests dispatchd's
    // claim_identity spreads onto claim and skipped_empty rows —
    // task_hash (normalized task text), prompt_hash (whole prompt
    // file), rebase_hash (rebase-request digest) as 64-hex sha256s and
    // base_sha (upstream base object id) as 40-64 hex — the same
    // per-group attempt-identity tallies router.weight-proposals
    // carries. lane-a's five members carry them (j5's malformed digest
    // must fail the fold's shape gate; j4's closed verdict and j5's
    // pending state still tally like every other member outcome);
    // lane-b's clean merges record none.
    const H = (c: string) => c.repeat(64);
    const B = (c: string) => c.repeat(40);
    const jobs = [
      // j1+j2 share task_hash T1 and base B1: both count as repeat jobs.
      job('j1', 'lane-a', true, { task_hash: H('a'), prompt_hash: H('1'), base_sha: B('f'), rebase_hash: H('9') }),
      job('j2', 'lane-a', true, { task_hash: H('a'), prompt_hash: H('2'), base_sha: B('f') }),
      // j1+j3 share prompt_hash P1 and rebase_hash R1.
      job('j3', 'lane-a', true, { task_hash: H('b'), prompt_hash: H('1'), base_sha: B('e'), rebase_hash: H('9') }),
      // A resolved non-merge still tallies its recorded identity.
      job('j4', 'lane-a', false, { task_hash: H('c'), base_sha: B('f') }),
      // Pending work tallies too; the malformed digest never joins.
      job('j5', 'lane-a', null, { task_hash: 'not-a-digest' }),
      // lane-b: clean merges carrying no attempt identity at all.
      job('k1', 'lane-b', true), job('k2', 'lane-b', true),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 4, merged: 3, pending: 1,
      // task_hash: j1-j4 recorded (j5's malformed value skipped); the
      // T1 pair makes both carriers repeat jobs.
      task_hash_known: 4, task_hash_repeat_jobs: 2,
      // prompt_hash: j1-j3 recorded; the P1 pair repeats.
      prompt_hash_known: 3, prompt_hash_repeat_jobs: 2,
      // rebase_hash: j1+j3 share R1 — every carrier is a repeat job.
      rebase_hash_known: 2, rebase_hash_repeat_jobs: 2,
      // base_sha tallies coverage only — a qualifier, never an identity.
      base_sha_known: 4,
    });
    // No recorded attempt identity: honest zero-known everywhere.
    expect(byLane['lane-b']).toMatchObject({
      task_hash_known: 0, task_hash_repeat_jobs: 0,
      prompt_hash_known: 0, prompt_hash_repeat_jobs: 0,
      rebase_hash_known: 0, rebase_hash_repeat_jobs: 0,
      base_sha_known: 0,
    });
    // Advisory only: lane-a 3/4 held vs pool 5/6 -> (3/4)/(5/6) = 0.9.
    expect(byLane['lane-a']!.weight).toBeCloseTo(0.9, 5);
    expect(byLane['lane-a']!.status).toBe('proposed');
  });

  it('tallies claim-side lane-move evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins the dispatch claim's own routing record —
    // claimed (any claim/batch_claim receipt, on-hint included), the
    // newest claim's lane_override/lane_hint pair when the launch left
    // its hinted lane, and the refused preferred lane's recorded
    // lane_hint_blocked_by codes — the launch-side sibling of the
    // market_decisions block, the same per-group figures
    // router.weight-proposals carries. lane-a's members exercise every
    // gate: recorded overrides with and without a left-lane, a recorded
    // empty blocked-by list (the market's "nothing blocked it" verdict),
    // an on-hint claim, a claim cleared by a later on-hint claim, a
    // pending member and a member with no claim row at all; lane-b's
    // clean rows record none of it.
    const claim = (id: string, lane: string, over: Record<string, unknown> = {}): string =>
      JSON.stringify({ job: id, event: 'claim', lane, ts: '2026-11-17T00:00:00Z', ...over });
    const verdict = (id: string, lane: string, phase: string): string =>
      JSON.stringify({ job: id, lane, phase, ts: '2026-11-17T01:00:00Z' });
    const jobs = [
      // Two resource_fit overrides off 'codex', each with non-empty
      // blocking codes — quota_exhausted on both, saturated on a1.
      claim('a1', 'lane-a', { lane_hint: 'codex', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted', 'saturated'] }),
      verdict('a1', 'lane-a', 'MERGED'),
      claim('a2', 'lane-a', { lane_hint: 'codex', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted'] }),
      verdict('a2', 'lane-a', 'MERGED'),
      // A preferred_lane_fallback override off 'devin' whose claim
      // recorded the explicit empty blocked-by list: the override
      // tallies, the block does not.
      claim('a3', 'lane-a', { lane_hint: 'devin', lane_override: 'preferred_lane_fallback', lane_hint_blocked_by: [] }),
      verdict('a3', 'lane-a', 'CLOSED'),
      // A batch_session override with no recorded left-lane: joins
      // lane_overrides but not lane_hints, and a batch_claim row never
      // carries the blocking list.
      JSON.stringify({ job: 'a4', event: 'batch_claim', batch: 'RQ-BATCH-t1', lane: 'lane-a', lane_override: 'batch_session', ts: '2026-11-17T00:00:00Z' }),
      verdict('a4', 'lane-a', 'MERGED'),
      // An on-hint claim: claimed, no override pair, no block.
      claim('a5', 'lane-a'),
      verdict('a5', 'lane-a', 'MERGED'),
      // No claim row at all: claimed stays false.
      verdict('a6', 'lane-a', 'MERGED'),
      // Newest claim stands: the override claim is cleared by the
      // later on-hint claim, which still claims the job.
      claim('a7', 'lane-a', { lane_hint: 'codex', lane_override: 'resource_fit', lane_hint_blocked_by: ['held'] }),
      claim('a7', 'lane-a'),
      verdict('a7', 'lane-a', 'MERGED'),
      // Pending work tallies its recorded claim evidence like every
      // other member outcome.
      claim('a8', 'lane-a', { lane_hint: 'codex', lane_override: 'resource_fit', lane_hint_blocked_by: ['saturated'] }),
      verdict('a8', 'lane-a', 'RUNNING'),
      // lane-b: clean verdicts carrying no claim evidence.
      verdict('b1', 'lane-b', 'MERGED'),
      verdict('b2', 'lane-b', 'CLOSED'),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 8, resolved: 7, merged: 6, pending: 1,
      // claimed: a1-a5, a7, a8 — every member but a6.
      claimed_known: 7,
      // overrides: a1-a4 and a8 (a7's later on-hint claim cleared its
      // earlier override); a5's on-hint claim records none.
      lane_overrides_known: 5,
      lane_override_reasons: [
        { reason: 'resource_fit', jobs: 3 },
        { reason: 'batch_session', jobs: 1 },
        { reason: 'preferred_lane_fallback', jobs: 1 },
      ],
      // lane_hints: a1+a2+a8 left 'codex', a3 left 'devin'; a4's
      // override recorded no left-lane.
      lane_hints_known: 4,
      lane_hints: [
        { lane: 'codex', jobs: 3 },
        { lane: 'devin', jobs: 1 },
      ],
      // lane_blocked: a1, a2 and a8 recorded non-empty lists; a3's
      // recorded [] is the "nothing blocked it" verdict and a7's was
      // cleared — neither counts.
      lane_blocked_known: 3,
      lane_blocked_reasons: [
        { reason: 'quota_exhausted', jobs: 2 },
        { reason: 'saturated', jobs: 2 },
      ],
    });
    // No recorded claim evidence: honest zero-known, null tallies.
    expect(byLane['lane-b']).toMatchObject({
      claimed_known: 0, lane_overrides_known: 0, lane_override_reasons: null,
      lane_hints_known: 0, lane_hints: null,
      lane_blocked_known: 0, lane_blocked_reasons: null,
    });
    // Advisory only: the weight math never reads the claim record.
    expect(byLane['lane-a']!.weight).not.toBeNull();
  });

  it('tallies lifecycle phase-time evidence per cohort without feeding the weight', async () => {
    // The outcome fold derives three boundary-pair durations plus the
    // merge verdict's own ttm_s — queue_wait_s (arrival → first
    // dispatch), publish_wait_s (finish → publish), ci_wall_s (the
    // exactly-one ci_start/ci_complete pair) and ttm_s (recorded
    // opened-to-merged seconds, kept only on a merge verdict). The
    // cohort keeps each signal's own coverage and mean — the same
    // per-group figures router.weight-proposals carries — over every
    // member outcome. lane-a exercises every gate: a member carrying
    // all four figures, members carrying subsets, a merged member
    // with no ttm figure, a closed member (no ttm by contract) and a
    // pending member whose queue wait still counts; lane-b records
    // none of it.
    const row = (id: string, lane: string, event: string, ts: string): string =>
      JSON.stringify({ job: id, event, lane, ts });
    const jobs = [
      // a1: every phase figure — 30s queue wait, 10s publish wait,
      // 300s CI wall, 600s opened-to-merged.
      row('a1', 'lane-a', 'enqueue', '2026-11-17T00:00:00Z'),
      row('a1', 'lane-a', 'claim', '2026-11-17T00:00:30Z'),
      row('a1', 'lane-a', 'finish', '2026-11-17T01:00:00Z'),
      row('a1', 'lane-a', 'publish', '2026-11-17T01:00:10Z'),
      row('a1', 'lane-a', 'ci_start', '2026-11-17T02:00:00Z'),
      row('a1', 'lane-a', 'ci_complete', '2026-11-17T02:05:00Z'),
      job('a1', 'lane-a', true, { ttm_s: 600 }),
      // a2: queue wait + merge latency only.
      row('a2', 'lane-a', 'enqueue', '2026-11-17T00:00:00Z'),
      row('a2', 'lane-a', 'claim', '2026-11-17T00:01:00Z'),
      job('a2', 'lane-a', true, { ttm_s: 120 }),
      // a3: publish wait + CI wall on a closed verdict — no ttm,
      // the fold keeps it only on a merge.
      row('a3', 'lane-a', 'finish', '2026-11-17T01:00:00Z'),
      row('a3', 'lane-a', 'publish', '2026-11-17T01:00:20Z'),
      row('a3', 'lane-a', 'ci_start', '2026-11-17T02:00:00Z'),
      row('a3', 'lane-a', 'ci_complete', '2026-11-17T02:01:00Z'),
      job('a3', 'lane-a', false),
      // a4: a held merge with no phase evidence at all.
      job('a4', 'lane-a', true),
      // a5: pending work still tallies its recorded queue wait.
      row('a5', 'lane-a', 'enqueue', '2026-11-17T00:00:00Z'),
      row('a5', 'lane-a', 'claim', '2026-11-17T00:00:05Z'),
      job('a5', 'lane-a', null),
      // lane-b: clean verdicts carrying no phase evidence.
      job('b1', 'lane-b', true),
      job('b2', 'lane-b', false),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 4, merged: 3, pending: 1,
      // a1, a2, a3 and a5 each carry at least one phase figure; a4 none.
      phase_times_known: 4,
      phase_times: {
        // a1 30s + a2 60s + a5 5s.
        queue_wait_known: 3, queue_wait_s_mean: 31.666667,
        // a1 10s + a3 20s.
        publish_wait_known: 2, publish_wait_s_mean: 15,
        // a1 300s + a3 60s.
        ci_wall_known: 2, ci_wall_s_mean: 180,
        // a1 600s + a2 120s — a3 closed and a4/a5 recorded no ttm.
        ttm_known: 2, ttm_s_mean: 360,
      },
    });
    // No recorded phase evidence: honest zero-known, null block.
    expect(byLane['lane-b']).toMatchObject({ phase_times_known: 0, phase_times: null });
    // Advisory only: the weight math never reads the phase record.
    expect(byLane['lane-a']!.weight).not.toBeNull();
  });

  it('tallies recorded usage and diff-size evidence per cohort without feeding the weight', async () => {
    // The outcome fold joins the finish row's usage block (tokens_total
    // plus the in/out/cache_read/cache_write breakdown, acus and the
    // usage_missing capture-gap label), the cost-projection joins
    // (pool_pct_used from reward-signals.jsonl, modeled_cost_usd from
    // job-cost-model.jsonl) and the finish row's diff_files/diff_lines.
    // The cohort keeps each signal's own coverage and mean in its own
    // unit — the same per-group figures router.weight-proposals
    // carries — over every member outcome. lane-a exercises every
    // gate: valid and invalid token mixes, a totals-only member, an
    // acus/diff-only member and a usage_missing-only member; lane-b
    // records none of it.
    const jobs = [
      // u1: complete valid mix — cache_read+cache_write (400) <=
      // tokens_in (800); fresh input share (800-400)/1000 = 0.4.
      job('u1', 'lane-a', true, {
        tokens_total: 1000, tokens_in: 800, tokens_out: 200,
        tokens_cache_read: 300, tokens_cache_write: 100,
        acus: 2.5, diff_files: 3, diff_lines: 120,
      }),
      // u2: second valid mix — (1000-300)/2000 = 0.35 fresh share.
      job('u2', 'lane-a', true, {
        tokens_total: 2000, tokens_in: 1000, tokens_out: 500,
        tokens_cache_read: 200, tokens_cache_write: 100,
        acus: 1.5, diff_files: 5, diff_lines: 300,
      }),
      // u3: tokens_total only — coverage without mix evidence — plus
      // a recorded capture-gap label and a small diff.
      job('u3', 'lane-a', false, {
        tokens_total: 500, usage_missing: 'tokens_line_gap',
        diff_files: 1, diff_lines: 10,
      }),
      // u4: no tokens at all — acus and diff size only.
      job('u4', 'lane-a', true, { acus: 4, diff_files: 7, diff_lines: 50 }),
      // u5: usage_missing alone still counts toward usage_known.
      job('u5', 'lane-a', null, { usage_missing: 'devin_sessions_gap' }),
      // lane-b: clean verdicts carrying no consumption evidence.
      job('v1', 'lane-b', true), job('v2', 'lane-b', true),
    ].join('\n');
    const root = mkdtempSync(join(tmpdir(), 'router-tune-'));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs);
    // The cost-projection side ledgers: modeled_cost_usd sums
    // modeledValueUsd per job under runs/metrics; pool_pct_used joins
    // cost.pctUsedDelta from <ashlr>/metrics/reward-signals.jsonl.
    writeFileSync(join(root, 'metrics', 'job-cost-model.jsonl'), [
      JSON.stringify({ schema: 'ashlr.job-cost-model/v1', job: 'u1', modeledValueUsd: 0.5 }),
      JSON.stringify({ schema: 'ashlr.job-cost-model/v1', job: 'u2', modeledValueUsd: 0.25 }),
      // A null modeled value contributes nothing — unknown stays unknown.
      JSON.stringify({ schema: 'ashlr.job-cost-model/v1', job: 'u3', modeledValueUsd: null }),
      JSON.stringify({ schema: 'other.v9', job: 'u1', modeledValueUsd: 9 }),
    ].join('\n') + '\n');
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(ashlar, 'metrics'), { recursive: true });
    vi.stubEnv('ASHLR_HOME', ashlar);
    writeFileSync(join(ashlar, 'metrics', 'reward-signals.jsonl'), [
      JSON.stringify({
        v: 1, jobId: 'u1', pool: 'claude-cmp', repo: 'ashlrai/phantom', merged: true,
        dispatchedAt: '2026-11-17T00:00:00.000Z', mergedAt: '2026-11-17T01:00:00.000Z',
        timeToMergeMs: 3_600_000, ciWallMs: 600_000,
        cost: { pool: 'claude-cmp', pctUsedStart: 10, pctUsedEnd: 20, pctUsedDelta: 10, costUsd: null },
        recordedAt: '2026-11-17T02:00:00.000Z',
      }),
      JSON.stringify({
        v: 1, jobId: 'u2', pool: 'claude-cmp', repo: 'ashlrai/phantom', merged: true,
        dispatchedAt: '2026-11-17T00:00:00.000Z', mergedAt: '2026-11-17T01:00:00.000Z',
        timeToMergeMs: 3_600_000, ciWallMs: 600_000,
        cost: { pool: 'claude-cmp', pctUsedStart: 30, pctUsedEnd: 50, pctUsedDelta: 20, costUsd: null },
        recordedAt: '2026-11-17T02:00:00.000Z',
      }),
    ].join('\n') + '\n');
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(report.inputs.evidence.job_cost).toEqual({ state: 'read', truncated: false });
    expect(report.inputs.evidence.reward).toEqual({ state: 'read', truncated: false });
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5, resolved: 4, merged: 3, pending: 1,
      // Every member carries at least one consumption signal — u5's
      // usage_missing label alone counts.
      usage_known: 5,
      usage: {
        // u1+u2+u3 recorded totals; u4/u5 none.
        tokens_known: 3, tokens_total_mean: 1166.666667,       // (1000+2000+500)/3
        // Only u1/u2 recorded a complete valid breakdown.
        token_mix_known: 2,
        token_fresh_input_share_mean: 0.375,                    // (0.4+0.35)/2
        token_cache_read_share_mean: 0.2,                       // (0.3+0.1)/2
        token_cache_write_share_mean: 0.075,                    // (0.1+0.05)/2
        token_output_share_mean: 0.225,                         // (0.2+0.25)/2
        // u1+u2+u4 recorded acus.
        acus_known: 3, acus_mean: 2.666667,                     // (2.5+1.5+4)/3
        // u1+u2 reward rows recorded pool percentage points.
        pool_pct_used_known: 2, pool_pct_used_mean: 15,         // (10+20)/2
        // u1+u2 job-cost rows summed modeled spend; u3's null and the
        // foreign-schema row join nothing.
        modeled_cost_known: 2, modeled_cost_usd_mean: 0.375,    // (0.5+0.25)/2
        // u3+u5 recorded capture-gap labels.
        usage_missing_known: 2,
        // u1+u2+u3+u4 recorded diff sizes; u5 none.
        diff_files_known: 4, diff_files_mean: 4,                // (3+5+1+7)/4
        diff_lines_known: 4, diff_lines_mean: 120,              // (120+300+10+50)/4
      },
    });
    // No recorded consumption evidence: honest zero-known, null block.
    expect(byLane['lane-b']).toMatchObject({ usage_known: 0, usage: null });
    // Advisory only: the weight math never reads the consumption record —
    // lane-a 3/4 held vs lane-b 2/2 over pool 5/6 -> 0.9 and 1.2.
    expect(byLane['lane-a']!.weight).toBe(0.9);
    expect(byLane['lane-b']!.weight).toBe(1.2);
    expect(report.cohorts.every((c) => c.status === 'proposed')).toBe(true);
  });

  it('tallies the recorded usage_source measurement paths per cohort without feeding the weight', async () => {
    // The outcome fold joins o.usage_source — the finish row's usage
    // measurement-path label (devin-sessions-db, claude-result-json,
    // tokens-line) — and the cohort tallies it beside the consumption
    // figures, the same per-group top-labels router.weight-proposals
    // carries as usage_sources. The label is attempt evidence folded
    // over every member outcome, resolved or not; lane-b records none.
    const jobs = [
      job('s1', 'lane-a', true, { usage_source: 'devin-sessions-db' }),
      job('s2', 'lane-a', true, { usage_source: 'claude-result-json' }),
      // A non-held close still tallies — the fold is over every member.
      job('s3', 'lane-a', false, { usage_source: 'tokens-line' }),
      job('s4', 'lane-a', true, { usage_source: 'claude-result-json' }),
      // s5 carries no recorded path — it counts toward attempts but no
      // source cell, and no other consumption signal keeps it out of
      // usage_known.
      job('s5', 'lane-a', true),
      job('t1', 'lane-b', true), job('t2', 'lane-b', true),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 5,
      // The four source-carrying members count toward usage_known; s5
      // recorded no consumption signal at all.
      usage_known: 4,
      usage_sources_known: 4,
      usage_sources: [
        { usage_source: 'claude-result-json', jobs: 2 },
        { usage_source: 'devin-sessions-db', jobs: 1 },
        { usage_source: 'tokens-line', jobs: 1 },
      ],
    });
    // No recorded path: honest zero-known, null tally — never zero-filled.
    expect(byLane['lane-b']).toMatchObject({ usage_sources_known: 0, usage_sources: null });
    // Advisory only: the weight math never reads the provenance label.
    expect(report.cohorts.every((c) => c.status === 'proposed')).toBe(true);
  });

  it('tallies the eval lane-scores pass^k standing scores per cohort without feeding the weight', async () => {
    // The outcome fold joins o.passk from the ASHLR-home eval/passk/
    // lane-scores.json projection (eval.lane-scores.v1) through
    // laneScoreLookup: only members recording both lane and model under
    // a healthy projection with an unambiguous (lane, model) pair carry
    // a score — tuneRouterWeights resolves that root through
    // ashlrHome(), so the test points ASHLR_HOME at a scratch install
    // carrying the projection.
    const jobs = [
      // lane-a: three scored members (one still pending) plus one
      // model-less member — passk_known 3, mean (0.8+0.4+0.8)/3.
      job('p1', 'lane-a', true, { model: 'm1' }),
      job('p2', 'lane-a', true, { model: 'm2' }),
      job('p3', 'lane-a', null, { model: 'm1' }),
      job('p4', 'lane-a', true),
      // lane-b: the recorded model is not in the projection — no score.
      job('p5', 'lane-b', true, { model: 'm-unlisted' }),
      // lane-c: the pair exists for another lane only.
      job('p6', 'lane-c', true, { model: 'm1' }),
      // lane-d: the (lane, model) pair is duplicated in the projection —
      // ambiguous, resolves null like an unlisted pair.
      job('p7', 'lane-d', true, { model: 'm1' }),
    ].join('\n');
    const root = runsDir(jobs);
    const ashlar = join(root, 'ashlr');
    mkdirSync(join(ashlar, 'eval', 'passk'), { recursive: true });
    const row = (lane: string, model: string, passPowK: number | null) => ({
      lane, model, tasks: 4, trials: 12, passes: 8, pass1: 0.5,
      ci95: null, passAtK: null, passPowK,
    });
    writeFileSync(join(ashlar, 'eval', 'passk', 'lane-scores.json'), JSON.stringify({
      schema: 'eval.lane-scores.v1', generatedAt: '2026-11-17T00:00:00Z',
      reportId: 'passk-test', k: 3, trials: 24,
      lanes: [
        row('lane-a', 'm1', 0.8),
        row('lane-a', 'm2', 0.4),
        row('lane-b', 'm9', 0.2),
        // The duplicated lane-d/m1 pair makes that key ambiguous.
        row('lane-d', 'm1', 0.9),
        row('lane-d', 'm1', 0.1),
      ],
    }));
    vi.stubEnv('ASHLR_HOME', ashlar);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.evidence.eval).toBe('healthy');
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 4, resolved: 3, merged: 3, pending: 1,
      // The pending member's standing pair score counts too — the fold
      // is over every member outcome, resolved or not.
      passk_known: 3, passk_mean: 0.666667,               // (0.8+0.4+0.8)/3
    });
    // An unlisted pair and a pair recorded for another lane join nothing.
    expect(byLane['lane-b']).toMatchObject({ passk_known: 0, passk_mean: null });
    expect(byLane['lane-c']).toMatchObject({ passk_known: 0, passk_mean: null });
    // An ambiguous (duplicated) pair resolves null, never a guessed score.
    expect(byLane['lane-d']).toMatchObject({ passk_known: 0, passk_mean: null });
    // Advisory only: every cohort merged at the pool rate, weights stay 1.
    expect(report.cohorts.every((c) => c.weight === 1 && c.status === 'proposed')).toBe(true);
  });

  it('reports passk coverage as honest zero/unknown when the lane-scores projection is absent', async () => {
    // Under the isolated ASHLR_HOME no eval/passk/lane-scores.json
    // exists, so eval_state reads 'missing' and every passk stays null —
    // the cohort's coverage count is a real zero and the mean unknown,
    // never a fabricated score.
    const jobs = [
      job('m1', 'lane-a', true, { model: 'm1' }),
      job('m2', 'lane-a', true, { model: 'm1' }),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.evidence.eval).toBe('missing');
    const cohort = report.cohorts.find((c) => c.lane === 'lane-a');
    expect(cohort).toMatchObject({ passk_known: 0, passk_mean: null });
  });

  it('reports an all-zero non_held block with null tallies when every outcome held', async () => {
    const root = runsDir(cohortJobs('a', 'lane-a', 6, 6).join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    const c = report.cohorts[0]!;
    expect(c.non_held).toEqual({
      outcomes: 0, empty: 0, nonzero_exit: 0, skipped: 0, deferred: 0, noop: 0, provider_walls: 0,
      publish_inferred: 0, defer_covered: 0, noop_covered: 0,
      failure_classes: null, empty_classes: null, empty_tags: null, task_outcomes: null, publish_classes: null,
      handoff_triggers: null, handoff_lanes: null, handoff_targets: null,
      provider_wall_triggers: null, provider_wall_patterns: null, provider_wall_lanes: null,
      pool_kinds: null,
      skip_reasons: null, defer_reasons: null, noop_reasons: null,
      market: null,
      merge_queue: null,
    });
    // No held member recorded provider-environment evidence either.
    expect(c.held_environment).toBeNull();
  });

  it('tallies provider-environment evidence on held merges without overlapping non_held', async () => {
    // The three families non_held tallies — session-handoff advisory,
    // autobackoff provider-wall hold, slot-throttle pool detection —
    // are attempt evidence a later merge verdict never clears, so a
    // held merge can carry a recorded wall the non_held gate excludes.
    // held_environment is the held-side complement: same per-family
    // gates and label tallies, partitioned so no member counts twice.
    const jobs = [
      // lane-a held merges: H1 carries all three families, H3 an
      // out-of-table wall pattern (counts, no trigger cell) plus a
      // second pool kind, H4 a second handoff trigger.
      '{"job":"H1","event":"autobackoff_hold","lane":"lane-a","pattern":"claude_usage_limit","ts":"2026-11-01T00:10:00Z"}',
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"H1","lane":"lane-a","trigger":"rate-limit","target":"lane-b","ts":"2026-11-01T00:11:00Z"}',
      '{"job":"H1","event":"pool","lane":"lane-a","kind":"rate_limit","ts":"2026-11-01T00:12:00Z"}',
      job('H1', 'lane-a', true),
      job('H2', 'lane-a', true),
      '{"job":"H3","event":"autobackoff_hold","lane":"lane-b","pattern":"custom_provider_wall","ts":"2026-11-01T00:20:00Z"}',
      '{"job":"H3","event":"pool","lane":"lane-a","kind":"usage_limit","ts":"2026-11-01T00:21:00Z"}',
      job('H3', 'lane-a', true),
      '{"schema":"session-failover.v1","event":"session_handoff_advisory","job":"H4","lane":"lane-a","trigger":"quota-exhausted","target":null,"ts":"2026-11-01T00:30:00Z"}',
      job('H4', 'lane-a', true),
      // R1 merged then reverted — non-held, so its wall tallies only
      // under non_held. F1 closed — likewise non-held.
      '{"job":"R1","event":"autobackoff_hold","lane":"lane-a","pattern":"devin_weekly_quota","ts":"2026-11-01T00:40:00Z"}',
      '{"job":"R1","lane":"lane-a","phase":"MERGED","ts":"2026-11-01T00:50:00Z","mergedAt":"2026-11-01T01:50:00Z","reverted":true}',
      '{"job":"F1","event":"autobackoff_hold","lane":"lane-a","pattern":"claude_usage_limit","ts":"2026-11-01T01:00:00Z"}',
      '{"job":"F1","event":"pool","lane":"lane-a","kind":"model_capacity","ts":"2026-11-01T01:01:00Z"}',
      '{"job":"F1","lane":"lane-a","phase":"CLOSED","ts":"2026-11-01T02:00:00Z"}',
      // lane-b clean held merges — the null-block control.
      job('B1', 'lane-b', true),
      job('B2', 'lane-b', true),
    ].join('\n');
    const root = runsDir(jobs);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const c = byLane['lane-a']!;
    expect(c).toMatchObject({ attempts: 6, resolved: 6, merged: 4, reverted: 1, pending: 0 });
    const he = c.held_environment!;
    expect(he).toMatchObject({
      handoffs_known: 2, provider_walls_known: 2, pool_throttles_known: 2,
    });
    // H1 rate-limit + H4 quota-exhausted; count ties break on the label.
    expect(he.handoff_triggers).toEqual([
      { trigger: 'quota-exhausted', jobs: 1 },
      { trigger: 'rate-limit', jobs: 1 },
    ]);
    expect(he.handoff_lanes).toEqual([{ lane: 'lane-a', jobs: 2 }]);
    expect(he.handoff_targets).toEqual([{ target: 'lane-b', jobs: 1 }]);
    // H3's out-of-table pattern counts toward provider_walls_known but
    // contributes no trigger cell — the same gate non_held applies.
    expect(he.provider_wall_triggers).toEqual([{ trigger: 'usage-limit', jobs: 1 }]);
    expect(he.provider_wall_patterns).toEqual([
      { pattern: 'claude_usage_limit', jobs: 1 },
      { pattern: 'custom_provider_wall', jobs: 1 },
    ]);
    expect(he.provider_wall_lanes).toEqual([
      { lane: 'lane-a', jobs: 1 },
      { lane: 'lane-b', jobs: 1 },
    ]);
    expect(he.pool_kinds).toEqual([
      { kind: 'rate_limit', jobs: 1 },
      { kind: 'usage_limit', jobs: 1 },
    ]);
    // The partition holds: non_held sees only R1 and F1 — the reverted
    // merge and the closed run — never the four held merges.
    expect(c.non_held).toMatchObject({ outcomes: 2, provider_walls: 2 });
    expect(c.non_held.provider_wall_patterns).toEqual([
      { pattern: 'claude_usage_limit', jobs: 1 },
      { pattern: 'devin_weekly_quota', jobs: 1 },
    ]);
    expect(c.non_held.provider_wall_triggers).toEqual([{ trigger: 'usage-limit', jobs: 2 }]);
    expect(c.non_held.pool_kinds).toEqual([{ kind: 'model_capacity', jobs: 1 }]);
    expect(c.non_held.handoff_triggers).toBeNull();
    // Advisory only: the weight still rests on held-merge rate alone.
    expect(c.status).toBe('proposed');
    // lane-b's clean held merges recorded no provider-environment
    // evidence — the block is null, never zero-filled.
    expect(byLane['lane-b']!.held_environment).toBeNull();
    expect(byLane['lane-b']!.non_held.outcomes).toBe(0);
  });

  it('tallies the market\'s recorded routing verdict on non-held outcomes only', async () => {
    // non_held.market is the sibling router.weight-proposals'
    // unknown_market_* cluster scoped to members that produced no held
    // merge: the newest route_decision's chosen/preferred lanes, override,
    // reason_codes and per-lane rejections the outcome fold already joined.
    // Held merges keep their market_decisions evidence but never enter
    // the block — the same partition held_environment keeps.
    const ts = Math.floor(Date.parse('2026-11-16T00:00:00Z') / 1000);
    const mkt = (jobId: string, fields: Record<string, unknown>): string =>
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: jobId, ts, ...fields });
    const jobs = [
      // H1 held merge — excluded from non_held.market, still in
      // market_decisions.
      job('H1', 'lane-a', true),
      // F1 closed: the market chose lane-b but lane-a ran (diverge),
      // preferred lane-x overridden for resource_fit, one reason code,
      // two rejecting lanes sharing 'saturated' — each distinct code
      // tallies once for the member.
      job('F1', 'lane-a', false),
      // F2 closed: the market chose lane-a and lane-a ran (agree),
      // preferred lane-a, no_runnable_lane, one rejection.
      job('F2', 'lane-a', false),
      // F3 still running (pending): chose lane-d with a recorded empty
      // reason_codes list — decision coverage without a reasons cell.
      job('F3', 'lane-a', null),
      // F4 closed: a decision row carrying only work_class — cohorted
      // into bulk but no market_* field, so no market cell.
      job('F4', 'lane-a', false),
      // lane-b: one held merge carrying a decision — its non_held.market
      // stays null (the null-block control).
      job('B1', 'lane-b', true),
    ].join('\n');
    const market = [
      mkt('H1', { chosen_lane: 'lane-a', preferred_lane: 'lane-a',
        reason_codes: ['healthy_capacity'], work_class: 'bulk' }),
      mkt('F1', { chosen_lane: 'lane-b', preferred_lane: 'lane-x',
        override: { reason: 'resource_fit' }, reason_codes: ['preferred_lane_fallback'],
        rejected_lanes: [
          { lane: 'lane-x', reason_codes: ['saturated', 'held'] },
          { lane: 'lane-y', reason_codes: ['saturated'] },
        ], work_class: 'bulk' }),
      mkt('F2', { chosen_lane: 'lane-a', preferred_lane: 'lane-a',
        reason_codes: ['no_runnable_lane'],
        rejected_lanes: [{ lane: 'lane-c', reason_codes: ['quota_exhausted'] }], work_class: 'bulk' }),
      mkt('F3', { chosen_lane: 'lane-d', reason_codes: [], work_class: 'bulk' }),
      decision('F4', 'bulk', null),
      mkt('B1', { chosen_lane: 'lane-b', preferred_lane: 'lane-b',
        reason_codes: ['healthy_capacity'], work_class: 'bulk' }),
    ].join('\n');
    const root = runsDir(jobs, market);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    const c = byLane['lane-a']!;
    expect(c).toMatchObject({ attempts: 5, resolved: 4, merged: 1, pending: 1 });
    const nh = c.non_held;
    // F1, F2, F3, F4 — the held merge H1 is the only member excluded.
    expect(nh.outcomes).toBe(4);
    expect(nh.market).toEqual({
      // F1, F2, F3 recorded a market verdict; F4's row named no market
      // field and H1 is held.
      decisions_known: 3,
      // F1 and F2 recorded non-empty reason_codes; F3's recorded [] stays out.
      reasons_known: 2,
      reasons: [
        { reason: 'no_runnable_lane', jobs: 1 },
        { reason: 'preferred_lane_fallback', jobs: 1 },
      ],
      // F1 and F2 recorded per-lane rejections; 'saturated' dedupes
      // across F1's two rejecting lanes.
      rejected: 2,
      rejected_reasons: [
        { reason: 'held', jobs: 1 },
        { reason: 'quota_exhausted', jobs: 1 },
        { reason: 'saturated', jobs: 1 },
      ],
      lanes_known: 3,
      lanes: [
        { lane: 'lane-a', jobs: 1 },
        { lane: 'lane-b', jobs: 1 },
        { lane: 'lane-d', jobs: 1 },
      ],
      // Only F2's recorded running lane equals the chosen lane; F1 and
      // F3 diverged — the same recorded-lane gate market_decisions keeps.
      lane_agree: 1,
      lane_diverge: 2,
      preferred_known: 2,
      preferred: [
        { lane: 'lane-a', jobs: 1 },
        { lane: 'lane-x', jobs: 1 },
      ],
      overrides: 1,
      override_reasons: [{ reason: 'resource_fit', jobs: 1 }],
    });
    // The held merge's decision evidence stays in market_decisions —
    // the partition keeps it out of non_held.market.
    expect(c.market_decisions_known).toBe(4);
    expect(c.market_decisions!.lane_known).toBe(4);
    // lane-b's only member held — non_held.market is null, never
    // zero-filled, while its market_decisions block still reports.
    const b = byLane['lane-b']!;
    expect(b.non_held.outcomes).toBe(0);
    expect(b.non_held.market).toBeNull();
    expect(b.market_decisions_known).toBe(1);
    // Advisory only: the weight still rests on held-merge rate alone.
    expect(c.weight).not.toBeNull();
  });

  it('rejects invalid parameters and relative roots', async () => {
    const root = runsDir();
    await expect(tuneRouterWeights({ runsDir: root, minSample: 0 })).rejects.toThrow(RangeError);
    await expect(tuneRouterWeights({ runsDir: root, maxShift: 0 })).rejects.toThrow(RangeError);
    await expect(tuneRouterWeights({ runsDir: root, maxShift: 1.5 })).rejects.toThrow(RangeError);
    await expect(tuneRouterWeights({ runsDir: 'relative/dir' })).rejects.toThrow(RangeError);
  });

  it('reports community-seat tallies as advisory context that never feeds the weight', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n');
    const root = runsDir(jobs);
    // devin's two merges (one kept, one reverted) plus one unattributed
    // unknown-verdict merge carrying no area labels; the scan receipt
    // supplies the coverage context.
    writeOutsideJournal(root, [
      outsideOutcome('acme/widgets', 11, 'no', 'devin', 2, { areas: ['src/core'] }),
      outsideOutcome('acme/widgets', 12, 'yes', 'devin', 4, { areas: ['src/core'] }),
      outsideOutcome('acme/widgets', 13, 'unknown', null, 6),
      outsideScan(),
    ]);
    const communitySeats = await readOutsidePrCommunitySeats({ runsDir: root });
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, communitySeats });
    expect(report.community_seats_state).toBe('read');
    expect(report.community_seats_window_days).toBe(30);
    expect(report.community_seats_truncated).toBe(false);
    expect(report.community_seats_ignored).toBe(0);
    expect(report.community_seats_coverage).toMatchObject({ source_state: 'healthy', revert_ledger: 'read' });
    expect(report.community_seats).toHaveLength(2);
    const devin = report.community_seats!.find((s) => s.agent === 'devin')!;
    expect(devin).toMatchObject({ agent: 'devin', repos: 1, prs: 2, kept: 1, reverted: 1, unknown: 0 });
    const unattributed = report.community_seats!.find((s) => s.agent === null)!;
    expect(unattributed).toMatchObject({ agent: null, prs: 1, kept: 0, reverted: 0, unknown: 1 });
    // The two labeled devin merges fold into one src/core cell; the
    // unlabeled unattributed merge lands in the unknown bucket.
    expect(report.community_seats_areas).toMatchObject({
      cells: [{ area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 1, unknown: 0, closed: 0 }],
      unknown: 1,
      empty: 0,
    });
    // Advisory only: cohorts and weights are identical to a run that
    // never saw the community read — outside PRs carry no lane/work_class.
    const bare = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    expect(bare.community_seats_state).toBe('unreported');
    expect(bare.community_seats).toBeNull();
    expect(bare.community_seats_areas).toBeNull();
    expect(bare.community_seats_coverage).toBeNull();
    expect(bare.community_seats_truncated).toBe(false);
    expect(bare.community_seats_ignored).toBeNull();
    expect(bare.community_seats_window_days).toBeNull();
    expect(report.cohorts).toEqual(bare.cohorts);
    expect(report.weights).toEqual(bare.weights);
  });

  it('still reports community seats when the jobs ledger itself is unavailable', async () => {
    const root = runsDir();
    writeOutsideJournal(root, [
      outsideOutcome('acme/widgets', 11, 'no', 'devin', 2),
      outsideScan(),
    ]);
    const communitySeats = await readOutsidePrCommunitySeats({ runsDir: root });
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, communitySeats });
    expect(report.inputs.outcomes.state).not.toBe('read');
    expect(report.cohorts).toHaveLength(0);
    expect(report.community_seats_state).toBe('read');
    expect(report.community_seats).toHaveLength(1);
  });

  it('marks a missing community journal by state, never as zero seats', async () => {
    const root = runsDir(cohortJobs('a', 'lane-a', 5, 5).join('\n'));
    const communitySeats = await readOutsidePrCommunitySeats({ runsDir: root });
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, communitySeats });
    expect(report.community_seats_state).toBe('missing');
    expect(report.community_seats).toBeNull();
    expect(report.community_seats_areas).toBeNull();
    expect(report.community_seats_coverage).toBeNull();
    expect(report.community_seats_ignored).toBeNull();
    expect(report.community_seats_window_days).toBeNull();
    expect(report.community_seats_truncated).toBe(false);
  });

  it('joins the controller\'s lane-quality verdicts onto cohorts as advisory context', async () => {
    const jobs = [...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0), ...cohortJobs('c', 'lane-c', 5, 3)].join('\n');
    const root = runsDir(jobs);
    // lane-a carries a quality_adjustment verdict; lane-b a same_quality
    // one; lane-c recorded none. An invalid row and an older duplicate
    // for lane-a exercise the reader's newest-wins and invalid counts.
    writeControllerState(root, {
      quality_receipts: [
        qualityReceipt({ lane: 'lane-a', ts: 1_700_000_000, score: 0.42, reason: 'quality_adjustment', from: 1, to: 0.75 }),
        qualityReceipt({ lane: 'lane-a', ts: 1_600_000_000, score: 0.9, reason: 'same_quality', from: 1, to: 1 }),
        qualityReceipt({ lane: 'lane-b', ts: 1_700_000_001, score: 0.8, reason: 'same_quality', mode: 'shadow', from: 1, to: 1, target_from: null, target_to: null }),
        { schema: 'route.quality.v1', lane: 'not a lane!', ts: 1 },
      ],
    });
    const controllerQuality = await readControllerQuality({ runsDir: root });
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, controllerQuality });
    expect(report.controller_quality_state).toBe('read');
    expect(report.controller_quality_invalid_rows).toBe(1);
    // Newest per lane, sorted by lane: the stale lane-a row lost.
    expect(report.controller_quality).toHaveLength(2);
    expect(report.controller_quality!.map((r) => r.lane)).toEqual(['lane-a', 'lane-b']);
    expect(report.controller_quality!.find((r) => r.lane === 'lane-a')).toMatchObject({
      score: 0.42, reason: 'quality_adjustment', from: 1, to: 0.75, mode: 'enforce',
    });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    // Each cohort joins its own lane's standing verdict verbatim.
    expect(byLane['lane-a']!.controller_quality).toMatchObject({ lane: 'lane-a', score: 0.42, reason: 'quality_adjustment' });
    expect(byLane['lane-b']!.controller_quality).toMatchObject({ lane: 'lane-b', score: 0.8, reason: 'same_quality', mode: 'shadow' });
    // A lane with no recorded verdict reads null — never a guessed score.
    expect(byLane['lane-c']!.controller_quality).toBeNull();
    // Advisory only: the verdicts never feed the weight — identical
    // weights to a run that never saw the controller read.
    const bare = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW });
    expect(bare.controller_quality_state).toBe('unreported');
    expect(bare.controller_quality).toBeNull();
    expect(bare.controller_quality_invalid_rows).toBeNull();
    expect(bare.cohorts.every((c) => c.controller_quality === null)).toBe(true);
    expect(report.weights).toEqual(bare.weights);
  });

  it('reports degraded controller-quality states without failing the report', async () => {
    const root = runsDir(cohortJobs('a', 'lane-a', 5, 5).join('\n'));
    const missing = await readControllerQuality({ runsDir: root });
    const missingReport = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, controllerQuality: missing });
    expect(missingReport.controller_quality_state).toBe('missing');
    expect(missingReport.controller_quality).toBeNull();
    expect(missingReport.controller_quality_invalid_rows).toBeNull();
    expect(missingReport.cohorts[0]!.controller_quality).toBeNull();

    writeControllerState(root, '{not json');
    const invalid = await readControllerQuality({ runsDir: root });
    const invalidReport = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, controllerQuality: invalid });
    expect(invalidReport.controller_quality_state).toBe('invalid');
    expect(invalidReport.controller_quality).toBeNull();
    expect(invalidReport.cohorts[0]!.controller_quality).toBeNull();
    // The weight path is unaffected by the degraded read.
    expect(invalidReport.weights).toHaveLength(1);
  });

  it('still reports controller-quality verdicts when the jobs ledger is unavailable', async () => {
    const root = runsDir();
    writeControllerState(root, { quality_receipts: [qualityReceipt({ lane: 'lane-a' })] });
    const controllerQuality = await readControllerQuality({ runsDir: root });
    const report = await tuneRouterWeights({ runsDir: root, minSample: 5, now: NOW, controllerQuality });
    expect(report.inputs.outcomes.state).not.toBe('read');
    expect(report.cohorts).toHaveLength(0);
    expect(report.controller_quality_state).toBe('read');
    expect(report.controller_quality).toHaveLength(1);
  });
});

describe('phm router tune', () => {
  it('prints the JSON report and exits 0', async () => {
    const root = runsDir([...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n'));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdRouter(['tune', '--root', root, '--min-sample', '5', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(out.schema).toBe('router.tune.report.v1');
    expect(out.weights).toHaveLength(2);
    // No outside-PR journal under this runs dir: a real 'missing' read,
    // distinct from 'unreported' (the caller never supplied one).
    expect(out.community_seats_state).toBe('missing');
    expect(out.community_seats).toBeNull();
  });

  it('reads the outside-PR journal into the report and renders community seats', async () => {
    const root = runsDir([...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n'));
    writeOutsideJournal(root, [
      outsideOutcome('acme/widgets', 11, 'no', 'devin', 2, { areas: ['src/core'] }),
      outsideOutcome('acme/widgets', 12, 'yes', 'devin', 4, { areas: ['src/core'] }),
      outsideOutcome('acme/widgets', 13, 'unknown', null, 6),
      outsideScan(),
    ]);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdRouter(['tune', '--root', root, '--min-sample', '5', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(out.community_seats_state).toBe('read');
    expect(out.community_seats_window_days).toBe(30);
    expect(out.community_seats_coverage).toMatchObject({ source_state: 'healthy', revert_ledger: 'read' });
    expect(out.community_seats).toHaveLength(2);
    expect(out.community_seats.find((s: { agent: string | null }) => s.agent === 'devin'))
      .toMatchObject({ agent: 'devin', prs: 2, kept: 1, reverted: 1, unknown: 0 });
    expect(out.community_seats_areas.cells).toEqual([
      { area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 1, unknown: 0, closed: 0 },
    ]);
    expect(out.community_seats_areas.unknown).toBe(1);
    // Seats never enter the proposals: the same two cohorts and weights
    // a run without the journal produces.
    expect(out.cohorts).toHaveLength(2);
    expect(out.weights).toHaveLength(2);

    spy.mockClear();
    const textCode = await cmdRouter(['tune', '--root', root, '--min-sample', '5']);
    expect(textCode).toBe(0);
    const text = spy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('community seats (outside-pr-outcomes.jsonl, 30d window');
    expect(text).toContain('devin: prs=2 reverted=1 kept=1 unknown=0 durability=50.0% over 2 resolved');
    expect(text).toContain('unattributed: prs=1 reverted=0 kept=0 unknown=1 durability=unknown');
    expect(text).toContain('src/core: prs=2 kept=1 reverted=1 unknown=0 closed=0 agents=1');
    expect(text).toContain('area coverage: 1 submission(s) carried no area evidence, 0 recorded no directory surface');
  });

  it('joins controller-quality verdicts into the JSON report and renders them as text', async () => {
    const root = runsDir([...cohortJobs('a', 'lane-a', 5, 5), ...cohortJobs('b', 'lane-b', 5, 0)].join('\n'));
    writeControllerState(root, {
      quality_receipts: [
        qualityReceipt({ lane: 'lane-a', score: 0.42, reason: 'quality_adjustment', from: 1, to: 0.75 }),
        qualityReceipt({ lane: 'lane-b', score: 0.8, reason: 'same_quality', mode: 'shadow', from: 1, to: 1, ci_adverse_delta: null, target_from: null, target_to: null }),
      ],
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdRouter(['tune', '--root', root, '--min-sample', '5', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(out.controller_quality_state).toBe('read');
    expect(out.controller_quality).toHaveLength(2);
    const byLane = Object.fromEntries(out.cohorts.map((c: { lane: string }) => [c.lane, c]));
    expect(byLane['lane-a'].controller_quality).toMatchObject({ lane: 'lane-a', score: 0.42, reason: 'quality_adjustment' });
    expect(byLane['lane-b'].controller_quality).toMatchObject({ lane: 'lane-b', score: 0.8, reason: 'same_quality' });

    spy.mockClear();
    const textCode = await cmdRouter(['tune', '--root', root, '--min-sample', '5']);
    expect(textCode).toBe(0);
    const text = spy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('controller quality verdicts (route.quality.v1, newest per lane');
    expect(text).toContain('lane-a: weight 1->0.75 score=0.42 resolved=31 ci_adverse=-0.1 reason=quality_adjustment mode=enforce');
    expect(text).toContain('lane-b: weight 1->1 score=0.8 resolved=31 reason=same_quality mode=shadow');
  });

  it('marks a missing controller state file by state in the JSON report', async () => {
    const root = runsDir([...cohortJobs('a', 'lane-a', 5, 5)].join('\n'));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdRouter(['tune', '--root', root, '--min-sample', '5', '--json']);
    expect(code).toBe(0);
    const out = JSON.parse(spy.mock.calls[0]![0] as string);
    expect(out.controller_quality_state).toBe('missing');
    expect(out.controller_quality).toBeNull();
    expect(out.controller_quality_invalid_rows).toBeNull();
    expect(out.cohorts[0].controller_quality).toBeNull();

    spy.mockClear();
    const textCode = await cmdRouter(['tune', '--root', root, '--min-sample', '5']);
    expect(textCode).toBe(0);
    const text = spy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('controller-quality coverage: fleet-controller.json missing; no lane-quality verdicts joined');
  });

  it('tallies joined route.shadow.v1 advisory evaluations per cohort without feeding the weight', async () => {
    // route.shadow.jsonl carries dispatchd's deferred replay of the
    // class-failure-avoidance policy on the same route request the live
    // lane answered — the same advisory evidence
    // buildShadowPolicyReport joins fleet-wide, folded here per
    // (work_class, lane) cohort. lane-a's members exercise every gate:
    // supported picks that agreed and disagreed with the live lane,
    // insufficient_support and no_candidates coverage, a repo mismatch
    // that never joins, a null-repo outcome that always joins, and a
    // newest-record-wins re-evaluation; lane-b records none of it.
    const jobs = [
      job('a1', 'lane-a', true),
      job('a2', 'lane-a', true),
      job('a3', 'lane-a', false),
      job('a4', 'lane-a', true, { repo: 'phantom' }),
      job('a5', 'lane-a', true),
      job('a6', 'lane-a', true, { repo: 'other' }),
      job('a7', 'lane-a', true),
      job('b1', 'lane-b', true),
      job('b2', 'lane-b', false),
    ].join('\n');
    const shadow = [
      // A supported pick that disagreed with the live lane.
      shadowEval('a1', { live_lane: 'lane-a', shadow_lane: 'lane-b', disagreed: true,
        reason_codes: ['work_class_failure_avoidance', 'no_escalation'] }),
      // Two evaluations for a2: the older disagreed, the newer agreed —
      // the newest record wins.
      shadowEval('a2', { live_lane: 'lane-a', shadow_lane: 'lane-c', disagreed: true }),
      shadowEval('a2'),
      // Insufficient support: the policy formed no pick.
      shadowEval('a3', { support_status: 'insufficient_support', reason_codes: ['insufficient_support'] }),
      // a4's outcome recorded repo 'phantom', matching the evaluation.
      shadowEval('a4', { live_lane: 'lane-a', shadow_lane: 'lane-c', disagreed: true }),
      // No candidates: live and shadow lanes both null — coverage, no pick.
      shadowEval('a5', { live_lane: null, shadow_lane: null, support_status: 'no_candidates',
        reason_codes: ['no_candidates'] }),
      // a6's outcome recorded repo 'other' while the evaluation names
      // 'phantom' — the sibling report's repo guard refuses the join.
      shadowEval('a6', { live_lane: 'lane-a', shadow_lane: 'lane-b', disagreed: true }),
      // a7 recorded no repo — the null-repo outcome always joins.
      shadowEval('a7', { live_lane: 'lane-a', shadow_lane: 'lane-b', disagreed: true }),
      // Rows outside the writer's contract never count toward coverage.
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: true,
        job: 'a1', repo: 'phantom', support_status: 'supported', live_lane: 'lane-a', shadow_lane: 'lane-a' }),
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: false,
        job: 'a1', repo: 'phantom', support_status: 'bogus', live_lane: 'lane-a', shadow_lane: 'lane-a' }),
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: false,
        job: 'bad job!', repo: 'phantom', support_status: 'supported', live_lane: 'lane-a', shadow_lane: 'lane-a' }),
      '{not json',
    ].join('\n');
    const root = runsDir(jobs, undefined, shadow);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    // Eight valid evaluations: the four contract violations and the
    // malformed line never count, while a6's valid-but-repo-mismatched
    // row still counts toward the ledger's own coverage.
    expect(report.inputs.route_shadow).toMatchObject({ state: 'read', shadow_rows: 8, truncated: false });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      attempts: 7, resolved: 7, merged: 6,
      // a1, a2, a3, a4, a5, a7 joined; a6's repo mismatch stayed out.
      shadow_known: 6,
      shadow: {
        // a1, a2, a4, a7 recorded support_status 'supported'.
        supported: 4,
        // a1, a4, a7's recorded pick differed from the live lane;
        // a2's newest record agreed.
        disagreed: 3,
        lanes: [
          { lane: 'lane-a', jobs: 2 },
          { lane: 'lane-b', jobs: 2 },
          { lane: 'lane-c', jobs: 1 },
        ],
        statuses: [
          { status: 'supported', jobs: 4 },
          { status: 'insufficient_support', jobs: 1 },
          { status: 'no_candidates', jobs: 1 },
        ],
      },
    });
    // No recorded evaluations: honest zero-known, null block.
    expect(byLane['lane-b']).toMatchObject({ shadow_known: 0, shadow: null });
    // Advisory only: the weight math never reads the shadow record.
    expect(byLane['lane-a']!.weight).not.toBeNull();
  });

  it('does not count a no_candidates shadow row with a recorded live pick as disagreed', async () => {
    // a2's evaluation carried the live pick but found no eligible lane at
    // evaluation time — shadow_lane null is absent evidence (the writer
    // stores disagreed:false), not "the replay would have rerouted this
    // work". The cohort tally applies the sibling report's both-lanes
    // disagreement rule.
    const jobs = [
      job('a1', 'lane-a', true),
      job('a2', 'lane-a', true),
    ].join('\n');
    const shadow = [
      shadowEval('a1', { live_lane: 'lane-a', shadow_lane: 'lane-b', disagreed: true }),
      shadowEval('a2', { live_lane: 'lane-a', shadow_lane: null, disagreed: false,
        support_status: 'no_candidates', reason_codes: ['no_candidates'] }),
    ].join('\n');
    const root = runsDir(jobs, undefined, shadow);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      shadow_known: 2,
      shadow: {
        supported: 1, disagreed: 1,
        lanes: [{ lane: 'lane-b', jobs: 1 }],
        statuses: [
          { status: 'no_candidates', jobs: 1 },
          { status: 'supported', jobs: 1 },
        ],
      },
    });
  });

  it('scopes route_shadow coverage and cohort tallies to the class-failure-avoidance policy', async () => {
    // The shadow journal now carries a second registered policy
    // (tune-weights) replaying router tune --apply proposals. Its records
    // must not inflate the cohort's shadow coverage or join its tallies —
    // the block names the policy it measured.
    const jobs = [
      job('a1', 'lane-a', true),
      job('a2', 'lane-a', true),
    ].join('\n');
    const shadow = [
      // Two tune-weights records on a1 — valid contract, wrong policy.
      shadowEval('a1', { policy: 'tune-weights', shadow_lane: 'lane-b', disagreed: true }),
      shadowEval('a1', { policy: 'tune-weights', shadow_lane: 'lane-b', disagreed: true }),
      // The one in-scope class-failure-avoidance record.
      shadowEval('a1'),
    ].join('\n');
    const root = runsDir(jobs, undefined, shadow);
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, maxShift: 0.5, now: NOW });
    // shadow_rows counts only in-scope policy records.
    expect(report.inputs.route_shadow).toMatchObject({ state: 'read', shadow_rows: 1, truncated: false });
    const byLane = Object.fromEntries(report.cohorts.map((c) => [c.lane, c]));
    expect(byLane['lane-a']).toMatchObject({
      shadow_known: 1,
      shadow: {
        supported: 1, disagreed: 0,
        lanes: [{ lane: 'lane-a', jobs: 1 }],
        statuses: [{ status: 'supported', jobs: 1 }],
      },
    });
  });

  it('reports route_shadow read state honestly when the journal is absent', async () => {
    const root = runsDir(cohortJobs('a', 'lane-a', 3, 2).join('\n'));
    const report = await tuneRouterWeights({ runsDir: root, minSample: 1, now: NOW });
    expect(report.inputs.route_shadow).toMatchObject({ state: 'missing', shadow_rows: 0, truncated: false });
    expect(report.cohorts[0]).toMatchObject({ shadow_known: 0, shadow: null });
  });

  it('exits 2 on bad flags and relative roots', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdRouter(['tune', '--bogus'])).toBe(2);
    expect(await cmdRouter(['tune', '--root', 'relative'])).toBe(2);
    expect(err).toHaveBeenCalled();
  });

  it('answers --json usage failures with the typed command envelope', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const envelope = JSON.stringify({
      schemaVersion: 1, command: 'router tune',
      error: { code: 'usage', message: ROUTER_TUNE_USAGE, fix: 'Run: phm router tune --help' },
    });
    // --json can sit after the flag that fails; tune can --apply, so the
    // envelope carries no readOnly marker.
    for (const args of [
      ['tune', '--bogus', '--json'],
      ['tune', '--root', 'relative', '--json'],
      ['tune', '--json', '--min-sample', 'x'],
    ]) {
      out.mockClear(); err.mockClear();
      expect(await cmdRouter(args), args.join(' ')).toBe(2);
      expect(out).toHaveBeenCalledTimes(1);
      expect(out.mock.calls[0]![0]).toBe(envelope);
      expect(err).toHaveBeenCalledWith(ROUTER_TUNE_USAGE);
    }
    // Without --json the refusal stays prose on stderr with empty stdout.
    out.mockClear(); err.mockClear();
    expect(await cmdRouter(['tune', '--bogus'])).toBe(2);
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(ROUTER_TUNE_USAGE);
  });

  it('help lists the tune usage under router --help', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdRouter(['--help'])).toBe(0);
    expect(spy.mock.calls[0]![0] as string).toContain('router tune');
  });
});
