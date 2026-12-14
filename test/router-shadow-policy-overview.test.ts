import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { explainRoutes } from '../src/core/queue/route-explain.js';
import {
  buildShadowPolicyReport, CI_FIRST_PASS_SHADOW_POLICY, DEFAULT_SHADOW_POLICY, evaluateShadowPolicy,
  recordShadowPolicyDecision, TUNE_WEIGHTS_SHADOW_POLICY,
  SHADOW_POLICY_LEDGER_RELATIVE,
  type ShadowPolicyName,
} from '../src/core/router/shadow-policy.js';
import { buildShadowPolicyOverview, SHADOW_POLICY_OVERVIEW_SCHEMA } from '../src/core/router/shadow-policy-overview.js';
import { decideRoute } from '../src/core/routing/decision.js';
import type { RouteSources } from '../src/core/routing/decision-candidates.js';
import type { RouteRequest } from '../src/core/routing/decision-schema.js';

let root: string;
let runs: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'shadow-policy-overview-'));
  runs = join(root, 'runs');
  mkdirSync(join(runs, 'queue'), { recursive: true });
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
  vi.stubEnv('ASHLR_RUNS_DIR', runs);
  vi.stubEnv('PHANTOM_ROUTE_DISABLE_MODELS', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const mkRequest = (over: Partial<RouteRequest> = {}): RouteRequest => ({
  job: 'RQ-SHADOW-1', task_class: 'bug-fix', repo: 'phantom', tier_hint: 'work',
  lane_candidates: ['alpha', 'beta'],
  quota_state: { alpha: 'available', beta: 'available' },
  machine_state: { admit: true, running_by_lane: { alpha: 0, beta: 0 } },
  ...over,
});

const mkSources = (): RouteSources => ({
  models: { alpha: 'gpt-6.1-sol', beta: 'gpt-6.1-sol' },
  slots: { alpha: { target: 2, hard_cap: 2 }, beta: { target: 2, hard_cap: 2 } },
  admission: { admit: true },
});

/** A contract-valid route.shadow.v1 record for `policy`, fields overridden per case. */
async function record(policy: ShadowPolicyName, over: Record<string, unknown> = {}): Promise<void> {
  const req = mkRequest({ job: 'RQ-BASE' });
  const live = await decideRoute(req, mkSources(), { backends: [], nowMs: 1_700_000_000_000 });
  const base = evaluateShadowPolicy(req, mkSources(), live as { lane: string | null }, [], { nowMs: 1_700_000_000_000 });
  await recordShadowPolicyDecision(runs, {
    ...base, policy, repo: 'phantom', task_class: 'bug-fix', work_class: 'standard',
    live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported', job: null,
    ...over,
  });
}

describe('buildShadowPolicyOverview', () => {
  it('reports missing and unreadable journals with an empty policies list', async () => {
    const missing = await buildShadowPolicyOverview({ runsDir: runs });
    expect(missing).toMatchObject({ schema: SHADOW_POLICY_OVERVIEW_SCHEMA, state: 'missing', policies: [] });

    const target = join(root, 'outside.jsonl');
    writeFileSync(target, '{}\n');
    symlinkSync(target, join(runs, SHADOW_POLICY_LEDGER_RELATIVE));
    expect(await buildShadowPolicyOverview({ runsDir: runs })).toMatchObject({ state: 'unreadable', policies: [] });
  });

  it('folds every policy\'s records into per-policy tallies that match the per-policy report', async () => {
    // class-failure-avoidance: the same five records the report test uses,
    // so the overview row must equal buildShadowPolicyReport's numbers.
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-2', live_lane: 'beta', shadow_lane: 'beta', disagreed: false, support_status: 'supported' });
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-3', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-UNK', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support' });
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-XREPO', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'supported' });

    // tune-weights: two resolved records of its own.
    await record(TUNE_WEIGHTS_SHADOW_POLICY, { job: 'RQ-T1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    await record(TUNE_WEIGHTS_SHADOW_POLICY, { job: 'RQ-T2', live_lane: 'beta', shadow_lane: 'beta', disagreed: false, support_status: 'supported' });

    // ci-first-pass: one unresolved record — unknown stays unknown.
    await record(CI_FIRST_PASS_SHADOW_POLICY, { job: 'RQ-C1', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support' });

    writeFileSync(join(runs, 'metrics/jobs.jsonl'), [
      { event: 'claim', ts: 100, job: 'RQ-1', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 101, job: 'RQ-1', lane: 'alpha', repo: 'phantom', phase: 'CLOSED', work_class: 'standard' },
      { event: 'claim', ts: 102, job: 'RQ-2', lane: 'beta', repo: 'phantom' },
      { event: 'outcome', ts: 103, job: 'RQ-2', lane: 'beta', repo: 'phantom', phase: 'MERGED', work_class: 'standard' },
      { event: 'claim', ts: 104, job: 'RQ-3', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 105, job: 'RQ-3', lane: 'alpha', repo: 'phantom', phase: 'MERGED', work_class: 'standard' },
      { event: 'claim', ts: 106, job: 'RQ-UNK', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 109, job: 'RQ-XREPO', lane: 'alpha', repo: 'other-repo', phase: 'MERGED' },
      { event: 'claim', ts: 110, job: 'RQ-T1', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 111, job: 'RQ-T1', lane: 'alpha', repo: 'phantom', phase: 'MERGED', work_class: 'standard' },
      { event: 'claim', ts: 112, job: 'RQ-T2', lane: 'beta', repo: 'phantom' },
      { event: 'outcome', ts: 113, job: 'RQ-T2', lane: 'beta', repo: 'phantom', phase: 'CLOSED', work_class: 'standard' },
      { event: 'claim', ts: 114, job: 'RQ-C1', lane: 'alpha', repo: 'phantom' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const overview = await buildShadowPolicyOverview({ runsDir: runs });
    expect(overview).toMatchObject({ schema: SHADOW_POLICY_OVERVIEW_SCHEMA, state: 'read', advisory: true, dispatched: false, invalid_rows: 0 });
    expect(overview.policies.map(p => p.policy)).toEqual([
      CI_FIRST_PASS_SHADOW_POLICY, DEFAULT_SHADOW_POLICY, TUNE_WEIGHTS_SHADOW_POLICY,
    ]);
    expect(overview.policies).toEqual([
      {
        policy: CI_FIRST_PASS_SHADOW_POLICY, total_decisions: 1, agreed: 1, disagreed: 0,
        insufficient_support: 1, no_candidates: 0,
        outcomes: { resolved: 0, unknown: 1, live_good_rate: null, agreed_good_rate: null, disagreed_live_good_rate: null, disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0, disagreed_shadow_cohort_good_rate: null },
      },
      {
        policy: DEFAULT_SHADOW_POLICY, total_decisions: 5, agreed: 3, disagreed: 2,
        insufficient_support: 1, no_candidates: 0,
        // beta's (phantom, standard) cohort resolves 2 of 4 — the two
        // supported disagreements' shadow picks share that one cell.
        outcomes: { resolved: 3, unknown: 2, live_good_rate: 0.6667, agreed_good_rate: 1, disagreed_live_good_rate: 0.5, disagreed_shadow_cohort_known: 2, disagreed_shadow_cohort_resolved: 4, disagreed_shadow_cohort_good_rate: 0.5 },
      },
      {
        policy: TUNE_WEIGHTS_SHADOW_POLICY, total_decisions: 2, agreed: 1, disagreed: 1,
        insufficient_support: 0, no_candidates: 0,
        outcomes: { resolved: 2, unknown: 0, live_good_rate: 0.5, agreed_good_rate: 0, disagreed_live_good_rate: 1, disagreed_shadow_cohort_known: 1, disagreed_shadow_cohort_resolved: 2, disagreed_shadow_cohort_good_rate: 0.5 },
      },
    ]);

    // The default-policy row is exactly the per-policy report's headline
    // tallies — the overview never blends policies the way a bare
    // `route shadow report` does.
    const report = await buildShadowPolicyReport({ runsDir: runs, policy: DEFAULT_SHADOW_POLICY });
    const row = overview.policies.find(p => p.policy === DEFAULT_SHADOW_POLICY)!;
    expect(row.total_decisions).toBe(report.total_decisions);
    expect(row.agreed).toBe(report.agreed);
    expect(row.disagreed).toBe(report.disagreed);
    expect(row.insufficient_support).toBe(report.insufficient_support);
    expect(row.outcomes).toEqual(report.outcomes);
  });

  it('recomputes disagreement from the lanes and counts only contract-valid rows', async () => {
    // Stored disagreed:false with live!=shadow must still count disagreed —
    // the stored flag is never trusted, same as the report's parser.
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-D1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: false, support_status: 'supported' });
    // A job-less record resolves nothing and never joins.
    await record(TUNE_WEIGHTS_SHADOW_POLICY, { job: null, live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'no_candidates' });
    // Malformed rows: missing eligible_lanes, unregistered policy, a
    // non-string lane, and a non-JSON line — all counted, none guessed.
    appendFileSync(join(runs, SHADOW_POLICY_LEDGER_RELATIVE), [
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: false, policy: 'class-failure-avoidance', repo: 'phantom', task_class: 'bug-fix', support_status: 'supported', live_lane: 'alpha', shadow_lane: 'beta', job: null }),
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: false, policy: 'not-a-policy', repo: 'phantom', task_class: 'bug-fix', eligible_lanes: ['alpha'], support_status: 'supported', live_lane: 'alpha', shadow_lane: 'beta', job: null }),
      JSON.stringify({ schema: 'route.shadow.v1', advisory: true, dispatched: false, policy: 'tune-weights', repo: 'phantom', task_class: 'bug-fix', eligible_lanes: ['alpha'], support_status: 'supported', live_lane: 7, shadow_lane: 'beta', job: null }),
      'not json',
    ].join('\n') + '\n');

    const overview = await buildShadowPolicyOverview({ runsDir: runs });
    expect(overview.invalid_rows).toBe(4);
    expect(overview.policies).toEqual([
      {
        policy: DEFAULT_SHADOW_POLICY, total_decisions: 1, agreed: 0, disagreed: 1,
        insufficient_support: 0, no_candidates: 0,
        outcomes: { resolved: 0, unknown: 1, live_good_rate: null, agreed_good_rate: null, disagreed_live_good_rate: null, disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0, disagreed_shadow_cohort_good_rate: null },
      },
      {
        policy: TUNE_WEIGHTS_SHADOW_POLICY, total_decisions: 1, agreed: 1, disagreed: 0,
        insufficient_support: 0, no_candidates: 1,
        outcomes: { resolved: 0, unknown: 1, live_good_rate: null, agreed_good_rate: null, disagreed_live_good_rate: null, disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0, disagreed_shadow_cohort_good_rate: null },
      },
    ]);
  });

  it('counts a no_candidates row with a recorded live pick as coverage, not disagreement', async () => {
    // live_lane recorded, shadow_lane null: the policy formed no pick —
    // absent evidence, matching the writer's disagreed:false and the
    // per-policy report's both-lanes rule. Before the fix the null pick
    // read as live !== shadow and inflated the disagreed tallies.
    await record(DEFAULT_SHADOW_POLICY, { job: 'RQ-N1', live_lane: 'alpha', shadow_lane: null, disagreed: false, support_status: 'no_candidates', reason_codes: ['no_candidates'] });
    const overview = await buildShadowPolicyOverview({ runsDir: runs });
    expect(overview.policies).toEqual([
      {
        policy: DEFAULT_SHADOW_POLICY, total_decisions: 1, agreed: 1, disagreed: 0,
        insufficient_support: 0, no_candidates: 1,
        outcomes: { resolved: 0, unknown: 1, live_good_rate: null, agreed_good_rate: null, disagreed_live_good_rate: null, disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0, disagreed_shadow_cohort_good_rate: null },
      },
    ]);
    // The per-policy report agrees — the overview never diverges from it.
    const report = await buildShadowPolicyReport({ runsDir: runs, policy: DEFAULT_SHADOW_POLICY });
    expect(report).toMatchObject({ total_decisions: 1, agreed: 1, disagreed: 0, no_candidates: 1 });
  });

  it('surfaces shadow_policies inside phm route explain', async () => {
    await record(CI_FIRST_PASS_SHADOW_POLICY, { job: 'RQ-E1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    const explained = await explainRoutes(runs);
    expect(explained.shadow_policies).toMatchObject({
      schema: SHADOW_POLICY_OVERVIEW_SCHEMA, state: 'read',
      policies: [{ policy: CI_FIRST_PASS_SHADOW_POLICY, total_decisions: 1, disagreed: 1 }],
    });
    // shadow_comparison still reports only the default policy — empty here.
    expect(explained.shadow_comparison).toMatchObject({ schema: 'route.shadow-report.v1', total_decisions: 0 });
  });
});
