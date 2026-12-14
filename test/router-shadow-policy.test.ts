import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateRoutingPolicy } from '../scripts/evaluators/routing-off-policy.mjs';
import { cmdRoute } from '../src/cli/route.js';
import { explainRoutes } from '../src/core/queue/route-explain.js';
import type { MergeQueueEvidence, RouterOutcome } from '../src/core/router/outcomes.js';
import {
  ACUS_PER_MERGE_SHADOW_POLICY, ALREADY_DONE_RATE_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, buildShadowPolicyReport, CACHE_WRITE_SHARE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY, DEFAULT_SHADOW_POLICY, DIFF_BREADTH_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, evaluateShadowPolicy, FAILURE_CLASS_COVERAGE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, MODELED_COST_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, MERGE_RECUT_RATE_SHADOW_POLICY, MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, PASSK_SHADOW_POLICY, PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY, recordShadowPolicyDecision, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY,
  REVIEW_ACCEPTANCE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, REVIEW_UNJUDGED_RATE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, SKIP_DECLINE_RATE_SHADOW_POLICY, shadowRequestWorkClass,
  tuneWeightEvidenceKey, TUNE_WEIGHTS_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY,
  SHADOW_POLICY_LEDGER_RELATIVE, SHADOW_POLICY_RECORD_SCHEMA, SHADOW_POLICY_REPORT_SCHEMA, SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT,
  type ShadowLaneStats,
} from '../src/core/router/shadow-policy.js';
import { decideRoute } from '../src/core/routing/decision.js';
import type { RouteSources } from '../src/core/routing/decision-candidates.js';
import type { RouteRequest } from '../src/core/routing/decision-schema.js';

let root: string;
let runs: string;
let logged: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'router-shadow-policy-'));
  runs = join(root, 'runs');
  mkdirSync(join(runs, 'queue'), { recursive: true });
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
  vi.stubEnv('ASHLR_RUNS_DIR', runs);
  vi.stubEnv('PHANTOM_ROUTE_DISABLE_MODELS', '1');
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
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

const mkSources = (models: Record<string, string> = { alpha: 'gpt-6.1-sol', beta: 'gpt-6.1-sol' }): RouteSources => ({
  models,
  slots: { alpha: { target: 2, hard_cap: 2 }, beta: { target: 2, hard_cap: 2 } },
  admission: { admit: true },
});

const mkOutcome = (job_id: string, lane: string, merged: boolean | null, over: Partial<RouterOutcome> = {}): RouterOutcome => ({
  job_id, lane, repo: 'phantom', work_class: 'standard', merged, reverted: false,
  tokens_total: null, task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
  ...over,
} as RouterOutcome);

describe('evaluateShadowPolicy', () => {
  it('derives the market work class from tier_hint with declared work_class winning', () => {
    // work_market.py work_class(spec, tier): declared wins; frontier is
    // judgment; fast/mid is bulk; work is standard.
    expect(shadowRequestWorkClass({ tier_hint: 'frontier' })).toBe('judgment');
    expect(shadowRequestWorkClass({ tier_hint: 'work' })).toBe('standard');
    expect(shadowRequestWorkClass({ tier_hint: 'mid' })).toBe('bulk');
    expect(shadowRequestWorkClass({ tier_hint: 'fast' })).toBe('bulk');
    expect(shadowRequestWorkClass({ tier_hint: 'work', work_class: 'judgment' })).toBe('judgment');
    expect(shadowRequestWorkClass({ tier_hint: 'frontier', work_class: 'bulk' })).toBe('bulk');
  });

  it('switches to a supported lower-failure-rate lane for the same repo and work_class without changing live routing', async () => {
    const req = mkRequest();
    const sources = mkSources();
    const live = await decideRoute(req, sources, { backends: [], nowMs: 1_700_000_000_000 });
    expect('lane' in live && live.lane).toBe('alpha');
    const outcomes = [
      mkOutcome('j1', 'alpha', false), mkOutcome('j2', 'alpha', false), mkOutcome('j3', 'alpha', true),
      mkOutcome('j4', 'beta', true), mkOutcome('j5', 'beta', true), mkOutcome('j6', 'beta', true),
      // Different repo, a different market work class, and a task_class-shaped
      // work_class must not leak: the join is on work_class, never task_class —
      // 'bug-fix' equals this request's task_class yet is not a market class.
      mkOutcome('j7', 'beta', false, { repo: 'other-repo' }),
      mkOutcome('j8', 'beta', false, { work_class: 'judgment' }),
      mkOutcome('j10', 'beta', false, { work_class: 'bug-fix' }),
      mkOutcome('j9', 'alpha', null),
    ];
    const shadow = evaluateShadowPolicy(req, sources, live as { lane: string | null }, outcomes, { nowMs: 1_700_000_000_000 });
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['work_class_failure_avoidance', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', resolved: 3, failures: 2, unknown: 1, failure_rate: 0.6667, supported: true }),
      expect.objectContaining({ lane: 'beta', resolved: 3, failures: 0, unknown: 0, failure_rate: 0, supported: true }),
    ]);
  });

  it('reports insufficient_support separately and refuses automatic provider/cost escalation', async () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Sparse outcomes -> insufficient_support, stays on live_lane.
    const sparse = evaluateShadowPolicy(req, mkSources(), live, [mkOutcome('j1', 'alpha', false), mkOutcome('j2', 'beta', true)]);
    expect(sparse).toMatchObject({ shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support' });
    // Unknown-only outcomes -> failure_rate stays null.
    const unknownOnly = evaluateShadowPolicy(req, mkSources(), live, [mkOutcome('j1', 'alpha', null), mkOutcome('j2', 'alpha', null), mkOutcome('j3', 'alpha', null)]);
    expect(unknownOnly.lane_stats[0]?.failure_rate).toBeNull();
    expect(unknownOnly.support_status).toBe('insufficient_support');
    // Higher-tier/cost alternative (premium vs workhorse) is excluded from automatic escalation.
    const escalatedSources = mkSources({ alpha: 'gpt-6.1-sol', beta: 'claude-opus-4-6' });
    const outcomes = [
      mkOutcome('j1', 'alpha', false), mkOutcome('j2', 'alpha', false), mkOutcome('j3', 'alpha', false),
      mkOutcome('j4', 'beta', true), mkOutcome('j5', 'beta', true), mkOutcome('j6', 'beta', true),
    ];
    const noEsc = evaluateShadowPolicy(req, escalatedSources, live, outcomes);
    expect(noEsc).toMatchObject({ shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_supported_alternative'] });
  });

  it('joins the declared request work_class cohort instead of the tier default', async () => {
    // tier_hint 'work' would derive 'standard'; the declared 'judgment'
    // selects the judgment cohort the market recorded for this job.
    const req = mkRequest({ work_class: 'judgment' });
    const live = { lane: 'alpha' };
    const outcomes = [
      mkOutcome('j1', 'alpha', false, { work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', false, { work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { work_class: 'judgment' }),
      mkOutcome('j4', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j5', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j6', 'beta', true, { work_class: 'judgment' }),
      // Standard-cohort outcomes must not leak into a judgment evaluation.
      mkOutcome('j7', 'beta', false),
      mkOutcome('j8', 'beta', false),
      mkOutcome('j9', 'beta', false),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), live, outcomes);
    expect(shadow).toMatchObject({
      work_class: 'judgment', live_lane: 'alpha', shadow_lane: 'beta',
      disagreed: true, support_status: 'supported',
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', resolved: 3, failures: 2 }),
      expect.objectContaining({ lane: 'beta', resolved: 3, failures: 0 }),
    ]);
  });
});

describe('evaluateShadowPolicy tune-weights', () => {
  // mkRequest derives work_class 'standard' (tier_hint 'work'); the weights
  // table keys are tuneWeightEvidenceKey(work_class, lane) like the journal reader emits.
  const weights = (entries: [string, string, number][]): Map<string, number> =>
    new Map(entries.map(([wc, lane, w]) => [tuneWeightEvidenceKey(wc, lane), w]));

  it('picks the highest recorded weight multiplier and disagrees when it is not the live lane', () => {
    const req = mkRequest();
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY, nowMs: 1_700_000_000_000,
      weights: weights([['standard', 'alpha', 0.9], ['standard', 'beta', 1.1]]),
    });
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'tune-weights', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['tune_weight_preference', 'no_escalation'],
    });
    // lane_stats still carries the outcome fold's per-lane stats, unchanged.
    expect(shadow.lane_stats.map(s => s.lane)).toEqual(['alpha', 'beta']);
  });

  it('keeps the live lane when it holds the top weight, ties included', () => {
    const req = mkRequest();
    // Live alpha strictly tops.
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['standard', 'alpha', 1.1], ['standard', 'beta', 0.9]]),
    });
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_weight_best'],
    });
    // Equal recorded weights tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['standard', 'alpha', 1.05], ['standard', 'beta', 1.05]]),
    });
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_weight_tie'],
    });
  });

  it('scores unproposed lanes at the 1.0 pool-rate prior, never auto-preferring or auto-penalizing', () => {
    const req = mkRequest();
    // beta carries a below-pool proposal (0.8); unproposed alpha scores the
    // neutral 1.0 prior and wins — the proposal is evidence beta underperforms.
    const below = evaluateShadowPolicy(req, mkSources(), { lane: 'beta' }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['standard', 'beta', 0.8]]),
    });
    expect(below).toMatchObject({ shadow_lane: 'alpha', disagreed: true, support_status: 'supported' });
    // alpha's above-pool proposal (1.2) beats unproposed beta's 1.0 prior.
    const above = evaluateShadowPolicy(req, mkSources(), { lane: 'beta' }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['standard', 'alpha', 1.2]]),
    });
    expect(above).toMatchObject({ shadow_lane: 'alpha', disagreed: true, support_status: 'supported' });
  });

  it('reports insufficient_support when no eligible lane carries a proposal for the request work class', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Proposals exist but only for a different work class — the request's
    // 'standard' cohort has no weight evidence.
    const otherClass = evaluateShadowPolicy(req, mkSources(), live, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['bulk', 'alpha', 1.2], ['bulk', 'beta', 1.2]]),
    });
    expect(otherClass).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_weight_evidence'],
    });
    // No weights opt at all — same honest absence, never a guessed pick.
    const none = evaluateShadowPolicy(req, mkSources(), live, [], { policy: TUNE_WEIGHTS_SHADOW_POLICY });
    expect(none).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_weight_evidence'],
    });
    // An empty table is the same absence.
    const empty = evaluateShadowPolicy(req, mkSources(), live, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY, weights: new Map(),
    });
    expect(empty.support_status).toBe('insufficient_support');
  });

  it('still honors the shared no_candidates gate before consulting weights', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [], {
      policy: TUNE_WEIGHTS_SHADOW_POLICY,
      weights: weights([['standard', 'alpha', 1.2]]),
    });
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy tokens-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the tokens-per-merge ranking over the same outcome fold.
  const POLICY = { policy: TOKENS_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the fewest tokens and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at 1000 tokens each.
      mkOutcome('a1', 'alpha', true, { tokens_total: 1000 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 1000 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 1000 }),
      // beta: three held merges at 400 tokens each — strictly cheaper.
      mkOutcome('b1', 'beta', true, { tokens_total: 400 }),
      mkOutcome('b2', 'beta', true, { tokens_total: 400 }),
      mkOutcome('b3', 'beta', true, { tokens_total: 400 }),
      // Failed and reverted work never enters the per-merge mean: alpha's
      // expensive failure and beta's token-free reverted merge stay out.
      mkOutcome('a4', 'alpha', false, { tokens_total: 999_999 }),
      mkOutcome('b4', 'beta', true, { tokens_total: 1, reverted: true }),
      // A held merge that recorded no tokens_total contributes coverage
      // honesty, not a zero: alpha's mean stays over its three recorded.
      mkOutcome('a5', 'alpha', true),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'tokens-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['tokens_per_merged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, token_known: 3, tokens_per_merged: 1000 }),
      expect.objectContaining({ lane: 'beta', good: 3, token_known: 3, tokens_per_merged: 400 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded merge cost, ties included', () => {
    const req = mkRequest();
    const cheap = [
      mkOutcome('a1', 'alpha', true, { tokens_total: 300 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 300 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 300 }),
      mkOutcome('b1', 'beta', true, { tokens_total: 900 }),
      mkOutcome('b2', 'beta', true, { tokens_total: 900 }),
      mkOutcome('b3', 'beta', true, { tokens_total: 900 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, cheap, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_token_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 500 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 500 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 500 }),
      mkOutcome('b1', 'beta', true, { tokens_total: 500 }),
      mkOutcome('b2', 'beta', true, { tokens_total: 500 }),
      mkOutcome('b3', 'beta', true, { tokens_total: 500 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_token_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the token-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no finish row recorded tokens_total — the
    // efficiency figure is unknown, never a guessed zero-cost pick.
    const noTokens = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noTokens).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_token_evidence'],
    });
    expect(noTokens.lane_stats[0]).toMatchObject({ token_known: 0, tokens_per_merged: null });
    // Thin coverage stays unranked: beta's two token-known merges are
    // under the support bar even though they are the cheapest recorded.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 800 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 800 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 800 }),
      mkOutcome('b1', 'beta', true, { tokens_total: 10 }),
      mkOutcome('b2', 'beta', true, { tokens_total: 10 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_token_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ token_known: 2, tokens_per_merged: 10 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { tokens_total: 700 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 700 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 700 }),
      // Cheap beta merges in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { tokens_total: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { tokens_total: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { tokens_total: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { tokens_total: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { tokens_total: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { tokens_total: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_token_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', token_known: 0, tokens_per_merged: null });
  });

  it('still honors the shared no_candidates gate before ranking tokens', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 100 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 100 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 100 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy ci-first-pass', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the ci-first-pass ranking over the same outcome fold.
  const POLICY = { policy: CI_FIRST_PASS_SHADOW_POLICY } as const;

  it('picks the eligible lane with the highest recorded CI first-pass rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three verdict-carrying cohort outcomes, one pass — 1/3.
      // a2 is a resolved failure yet still counts: the tune cohort's
      // ci_known rule tallies every member outcome carrying a verdict.
      mkOutcome('a1', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('a2', 'alpha', false, { ci_first_pass: true }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: false }),
      // beta: three verdict-carrying outcomes all first-pass — 3/3.
      mkOutcome('b1', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b2', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b3', 'beta', true, { ci_first_pass: true }),
      // Outcomes with no recorded verdict contribute nothing: alpha's
      // unresolved row and beta's verdict-free merge never pad the rate.
      mkOutcome('a4', 'alpha', null),
      mkOutcome('b4', 'beta', true),
      // Verdicts in another repo and another work class must not leak
      // into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { ci_first_pass: false, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ci_first_pass: false, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ci_first_pass: false, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ci_first_pass: false, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ci_first_pass: false, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ci_first_pass: false, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'ci-first-pass', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['ci_first_pass_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', ci_known: 3, ci_first_pass_rate: 0.3333 }),
      expect.objectContaining({ lane: 'beta', ci_known: 3, ci_first_pass_rate: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded first-pass rate, ties included', () => {
    const req = mkRequest();
    const clean = [
      mkOutcome('a1', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a2', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('b1', 'beta', true, { ci_first_pass: false }),
      mkOutcome('b2', 'beta', true, { ci_first_pass: false }),
      mkOutcome('b3', 'beta', true, { ci_first_pass: false }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, clean, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ci_best'],
    });
    // Equal recorded rates tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a2', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('b1', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b2', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b3', 'beta', true, { ci_first_pass: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_ci_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the CI-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Merges exist but no outcome recorded a ci_first_pass verdict — the
    // rate is unknown, never a guessed clean pick.
    const noVerdicts = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noVerdicts).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_ci_evidence'],
    });
    expect(noVerdicts.lane_stats[0]).toMatchObject({ ci_known: 0, ci_first_pass_rate: null });
    // Thin coverage stays unranked: beta's two verdict-carrying outcomes
    // are under the support bar even though both passed.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('a2', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('b1', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b2', 'beta', true, { ci_first_pass: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ci_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ ci_known: 2, ci_first_pass_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('a2', 'alpha', true, { ci_first_pass: false }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: false }),
      // Perfect-CI beta outcomes in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { ci_first_pass: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ci_first_pass: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ci_first_pass: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ci_first_pass: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ci_first_pass: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ci_first_pass: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_ci_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', ci_known: 0, ci_first_pass_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking CI rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a2', 'alpha', true, { ci_first_pass: true }),
      mkOutcome('a3', 'alpha', true, { ci_first_pass: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy wall-time-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the wall-time-per-merge ranking over the same outcome fold.
  const POLICY = { policy: WALL_TIME_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the lowest mean wall_s and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at 1200s wall each.
      mkOutcome('a1', 'alpha', true, { wall_s: 1200 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 1200 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 1200 }),
      // beta: three held merges at 300s wall each — strictly faster.
      mkOutcome('b1', 'beta', true, { wall_s: 300 }),
      mkOutcome('b2', 'beta', true, { wall_s: 300 }),
      mkOutcome('b3', 'beta', true, { wall_s: 300 }),
      // Failed and reverted work never enters the per-merge mean: alpha's
      // slow failure and beta's wall-free reverted merge stay out — a
      // lane that fails fast is not thereby "fast".
      mkOutcome('a4', 'alpha', false, { wall_s: 999_999 }),
      mkOutcome('b4', 'beta', true, { wall_s: 1, reverted: true }),
      // A held merge that recorded no wall_s contributes coverage
      // honesty, not a zero: alpha's mean stays over its three recorded.
      mkOutcome('a5', 'alpha', true),
      // Wall figures in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'wall-time-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['wall_time_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, wall_known: 3, wall_s_mean: 1200 }),
      expect.objectContaining({ lane: 'beta', good: 3, wall_known: 3, wall_s_mean: 300 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded merge wall, ties included', () => {
    const req = mkRequest();
    const fast = [
      mkOutcome('a1', 'alpha', true, { wall_s: 300 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 300 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 300 }),
      mkOutcome('b1', 'beta', true, { wall_s: 900 }),
      mkOutcome('b2', 'beta', true, { wall_s: 900 }),
      mkOutcome('b3', 'beta', true, { wall_s: 900 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, fast, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_wall_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { wall_s: 500 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 500 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 500 }),
      mkOutcome('b1', 'beta', true, { wall_s: 500 }),
      mkOutcome('b2', 'beta', true, { wall_s: 500 }),
      mkOutcome('b3', 'beta', true, { wall_s: 500 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_wall_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the wall-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no finish row recorded wall_s — the speed
    // figure is unknown, never a guessed zero-wall pick.
    const noWalls = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noWalls).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_wall_evidence'],
    });
    expect(noWalls.lane_stats[0]).toMatchObject({ wall_known: 0, wall_s_mean: null });
    // Thin coverage stays unranked: beta's two wall-known merges are
    // under the support bar even though they are the fastest recorded.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { wall_s: 800 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 800 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 800 }),
      mkOutcome('b1', 'beta', true, { wall_s: 10 }),
      mkOutcome('b2', 'beta', true, { wall_s: 10 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_wall_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ wall_known: 2, wall_s_mean: 10 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { wall_s: 700 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 700 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 700 }),
      // Instant beta merges in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { wall_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { wall_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_wall_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', wall_known: 0, wall_s_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking merge walls', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { wall_s: 100 }),
      mkOutcome('a2', 'alpha', true, { wall_s: 100 }),
      mkOutcome('a3', 'alpha', true, { wall_s: 100 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy review-acceptance', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the review-acceptance ranking over the same outcome fold.
  const POLICY = { policy: REVIEW_ACCEPTANCE_SHADOW_POLICY } as const;
  const review = (outcome: 'approve' | 'reject' | 'failed' | 'skipped') =>
    ({ outcome, at: '2024-01-01T00:00:00.000Z', reasons: [] });

  it('picks the eligible lane with the highest recorded review accept rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): two approves and one reject across three judged
      // outcomes — a resolved failure's verdict counts the same as a
      // held merge's.
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', false, { cross_review: review('reject') }),
      // failed/skipped are recorded non-verdicts — the reviewer could not
      // run or the change escalated before a model was asked — and never
      // enter the rate or the evidence count.
      mkOutcome('a4', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a5', 'alpha', true, { cross_review: review('skipped') }),
      // An outcome with no joined review contributes nothing either.
      mkOutcome('a6', 'alpha', true),
      // beta: three approves — strictly higher accept rate.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', false, { cross_review: review('approve') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve') }),
      // Review verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { cross_review: review('reject'), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('reject'), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('reject'), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('reject'), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('reject'), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('reject'), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'review-acceptance', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_acceptance_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_known: 3, review_accept_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', review_known: 3, review_accept_rate: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded accept rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject') }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_best'],
    });
    // Equal recorded rates tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve') }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_review_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the review-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none joined a review verdict — the accept rate
    // is unknown, never a guessed pick.
    const noReviews = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noReviews).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_evidence'],
    });
    expect(noReviews.lane_stats[0]).toMatchObject({ review_known: 0, review_accept_rate: null });
    // Non-verdict rows alone are the same absence: failed/skipped
    // reviews are recorded infrastructure outcomes, not judgments.
    const nonVerdicts = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('skipped') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('failed') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('skipped') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('failed') }),
    ], POLICY);
    expect(nonVerdicts).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_evidence'],
    });
    // Thin coverage stays unranked: beta's two judged outcomes are
    // under the support bar even though both approved.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ review_known: 2, review_accept_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { cross_review: review('reject') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject') }),
      // Perfect beta verdicts in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { cross_review: review('approve'), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('approve'), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('approve'), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('approve'), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('approve'), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('approve'), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_review_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', review_known: 0, review_accept_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking review verdicts', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-latency', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-latency ranking over the same outcome fold.
  const POLICY = { policy: MERGE_LATENCY_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the lowest mean ttm_s and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at 7200s opened-to-merged each.
      mkOutcome('a1', 'alpha', true, { ttm_s: 7200 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 7200 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 7200 }),
      // beta: three held merges at 1800s each — strictly faster landing.
      mkOutcome('b1', 'beta', true, { ttm_s: 1800 }),
      mkOutcome('b2', 'beta', true, { ttm_s: 1800 }),
      mkOutcome('b3', 'beta', true, { ttm_s: 1800 }),
      // Failed and reverted work never enters the per-merge mean: alpha's
      // slow failure and beta's ttm-bearing reverted merge stay out — a
      // merge that did not hold is not a delivered merge.
      mkOutcome('a4', 'alpha', false, { ttm_s: 999_999 }),
      mkOutcome('b4', 'beta', true, { ttm_s: 1, reverted: true }),
      // A held merge that recorded no ttm_s contributes coverage
      // honesty, not a zero: alpha's mean stays over its three recorded.
      mkOutcome('a5', 'alpha', true),
      // Latency figures in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-latency', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_latency_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, ttm_known: 3, ttm_s_mean: 7200 }),
      expect.objectContaining({ lane: 'beta', good: 3, ttm_known: 3, ttm_s_mean: 1800 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded merge latency, ties included', () => {
    const req = mkRequest();
    const fast = [
      mkOutcome('a1', 'alpha', true, { ttm_s: 1800 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 1800 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 1800 }),
      mkOutcome('b1', 'beta', true, { ttm_s: 5400 }),
      mkOutcome('b2', 'beta', true, { ttm_s: 5400 }),
      mkOutcome('b3', 'beta', true, { ttm_s: 5400 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, fast, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ttm_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ttm_s: 3600 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 3600 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 3600 }),
      mkOutcome('b1', 'beta', true, { ttm_s: 3600 }),
      mkOutcome('b2', 'beta', true, { ttm_s: 3600 }),
      mkOutcome('b3', 'beta', true, { ttm_s: 3600 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_ttm_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the ttm-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no merge verdict recorded ttm_s — the
    // latency figure is unknown, never a guessed zero-latency pick.
    const noTtm = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noTtm).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_ttm_evidence'],
    });
    expect(noTtm.lane_stats[0]).toMatchObject({ ttm_known: 0, ttm_s_mean: null });
    // Thin coverage stays unranked: beta's two ttm-known merges are
    // under the support bar even though they are the fastest recorded.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { ttm_s: 5000 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 5000 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 5000 }),
      mkOutcome('b1', 'beta', true, { ttm_s: 600 }),
      mkOutcome('b2', 'beta', true, { ttm_s: 600 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ttm_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ ttm_known: 2, ttm_s_mean: 600 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { ttm_s: 4000 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 4000 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 4000 }),
      // Instant beta merges in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ttm_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ttm_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_ttm_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', ttm_known: 0, ttm_s_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking merge latencies', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { ttm_s: 100 }),
      mkOutcome('a2', 'alpha', true, { ttm_s: 100 }),
      mkOutcome('a3', 'alpha', true, { ttm_s: 100 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy empty-finish-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the empty-finish-rate ranking over the same outcome fold.
  const POLICY = { policy: EMPTY_FINISH_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded empty-finish rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four recorded finish verdicts, one empty — the
      // tally counts every member outcome, so the resolved failure's
      // verdict and the in-flight claim's count the same as a held
      // merge's: an empty finish never reaches a merge verdict.
      mkOutcome('a1', 'alpha', true, { empty: false }),
      mkOutcome('a2', 'alpha', true, { empty: false }),
      mkOutcome('a3', 'alpha', false, { empty: true }),
      mkOutcome('a4', 'alpha', null, { empty: false }),
      // beta: three recorded non-empty finishes — strictly lower rate.
      mkOutcome('b1', 'beta', true, { empty: false }),
      mkOutcome('b2', 'beta', false, { empty: false }),
      mkOutcome('b3', 'beta', true, { empty: false }),
      // An outcome whose finish recorded no verdict contributes
      // nothing — unknown productivity is never scored.
      mkOutcome('a5', 'alpha', true),
      // Finish verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // empty finishes there stay out.
      mkOutcome('x1', 'beta', true, { empty: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { empty: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { empty: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { empty: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { empty: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { empty: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'empty-finish-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['empty_finish_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', empty_known: 4, empty_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', empty_known: 3, empty_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded empty-finish rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { empty: false }),
      mkOutcome('a2', 'alpha', true, { empty: false }),
      mkOutcome('a3', 'alpha', true, { empty: false }),
      mkOutcome('b1', 'beta', true, { empty: true }),
      mkOutcome('b2', 'beta', true, { empty: true }),
      mkOutcome('b3', 'beta', true, { empty: true }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { empty: false }),
      mkOutcome('a2', 'alpha', true, { empty: true }),
      mkOutcome('a3', 'alpha', true, { empty: false }),
      mkOutcome('b1', 'beta', true, { empty: false }),
      mkOutcome('b2', 'beta', true, { empty: true }),
      mkOutcome('b3', 'beta', true, { empty: false }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_empty_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the finish-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no finish row recorded the empty verdict —
    // productivity is unknown, never a guessed clean pick.
    const noVerdicts = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noVerdicts).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_empty_evidence'],
    });
    expect(noVerdicts.lane_stats[0]).toMatchObject({ empty_known: 0, empty_rate: null });
    // Thin coverage stays unranked: beta's two verdicts are under the
    // support bar even though both recorded non-empty.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { empty: true }),
      mkOutcome('a2', 'alpha', true, { empty: true }),
      mkOutcome('a3', 'alpha', true, { empty: true }),
      mkOutcome('b1', 'beta', true, { empty: false }),
      mkOutcome('b2', 'beta', true, { empty: false }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ empty_known: 2, empty_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { empty: true }),
      mkOutcome('a2', 'alpha', true, { empty: true }),
      mkOutcome('a3', 'alpha', true, { empty: true }),
      // Perfect beta verdicts in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { empty: false, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { empty: false, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { empty: false, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { empty: false, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { empty: false, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { empty: false, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_empty_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', empty_known: 0, empty_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking empty-finish rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { empty: false }),
      mkOutcome('a2', 'alpha', true, { empty: false }),
      mkOutcome('a3', 'alpha', true, { empty: false }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-queue-friction', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-queue-friction ranking over the same outcome fold.
  const POLICY = { policy: MERGE_QUEUE_FRICTION_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-queue friction rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes, two frictioned — the
      // tally counts every member outcome, so the in-flight claim's
      // clean queue record counts the same as a held merge's: queue
      // friction is recorded on the PR regardless of merge resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1, events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ blocked_reasons: ['required_checks'], check_failures: 2, required_check_failures: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower rate.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Queue records in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // frictioned records there stay out.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-queue-friction', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_queue_friction_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_queue_friction_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_queue_friction_rate: 0 }),
    ]);
  });

  it('counts every recorded friction receipt toward the rate while checks_passed and auto_merge alone never do', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes, one per friction receipt —
      // every recorded friction event marks its outcome.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a5', 'alpha', true, { merge_queue: mkQueue({ retry_failures: 1 }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      // beta: the all-green boundary and an auto-merge toggle alone are
      // not friction — a clean queue journey.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ checks_passed: 2, check_observations: 3, auto_merge: 'enabled' }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_queue_friction_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 1, merge_queue_friction_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-queue friction rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_friction_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_friction_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_queue_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_queue_friction_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_friction_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_queue_friction_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_friction_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_queue_friction_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-queue friction', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy review-load', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the review-load ranking over the same outcome fold.
  const POLICY = { policy: REVIEW_LOAD_SHADOW_POLICY } as const;

  const mkLoad = (findings: number | null, state: 'triggered' | 'refused' = 'triggered') =>
    ({ state, findings, sampled: findings ?? 0, at: '2024-01-01T00:00:00.000Z' });

  it('picks the eligible lane with the lowest recorded review findings mean and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four findings-known triggered observations, mean 6 —
      // the tally counts every member outcome, so the in-flight claim's
      // observation counts the same as a held merge's: review attention is
      // recorded on the PR regardless of merge resolution.
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(8) }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(4) }),
      mkOutcome('a3', 'alpha', false, { review_load: mkLoad(6) }),
      mkOutcome('a4', 'alpha', null, { review_load: mkLoad(6) }),
      // beta: three findings-known observations at mean 2 — strictly lower.
      mkOutcome('b1', 'beta', true, { review_load: mkLoad(2) }),
      mkOutcome('b2', 'beta', false, { review_load: mkLoad(2) }),
      mkOutcome('b3', 'beta', true, { review_load: mkLoad(2) }),
      // Non-measurements contribute nothing: a refused observation never
      // read findings, a triggered row whose fetch failed carries null,
      // and an outcome with no joined observation stays unknown.
      mkOutcome('a5', 'alpha', true, { review_load: mkLoad(null, 'refused') }),
      mkOutcome('a6', 'alpha', true, { review_load: mkLoad(null) }),
      mkOutcome('a7', 'alpha', true),
      // Observations in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // heavier records there stay out.
      mkOutcome('x1', 'beta', true, { review_load: mkLoad(9), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { review_load: mkLoad(9), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { review_load: mkLoad(9), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { review_load: mkLoad(9), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { review_load: mkLoad(9), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { review_load: mkLoad(9), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'review-load', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_load_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_load_known: 4, review_findings_mean: 6 }),
      expect.objectContaining({ lane: 'beta', review_load_known: 3, review_findings_mean: 2 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded findings mean, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(1) }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(1) }),
      mkOutcome('a3', 'alpha', true, { review_load: mkLoad(1) }),
      mkOutcome('b1', 'beta', true, { review_load: mkLoad(5) }),
      mkOutcome('b2', 'beta', true, { review_load: mkLoad(5) }),
      mkOutcome('b3', 'beta', true, { review_load: mkLoad(5) }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_load_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(3) }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(3) }),
      mkOutcome('a3', 'alpha', true, { review_load: mkLoad(3) }),
      mkOutcome('b1', 'beta', true, { review_load: mkLoad(3) }),
      mkOutcome('b2', 'beta', true, { review_load: mkLoad(3) }),
      mkOutcome('b3', 'beta', true, { review_load: mkLoad(3) }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_review_load_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the findings-known bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried a findings-known
    // triggered observation — refused rows, failed fetches and
    // unjoined outcomes are all non-measurements, never a guessed
    // clean pick.
    const noLoad = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(null, 'refused') }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(null) }),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true, { review_load: mkLoad(null, 'refused') }),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noLoad).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_load_evidence'],
    });
    expect(noLoad.lane_stats[0]).toMatchObject({ review_load_known: 0, review_findings_mean: null });
    // Thin coverage stays unranked: beta's two findings-known
    // observations are under the support bar even though both
    // recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(4) }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(4) }),
      mkOutcome('a3', 'alpha', true, { review_load: mkLoad(4) }),
      mkOutcome('b1', 'beta', true, { review_load: mkLoad(0) }),
      mkOutcome('b2', 'beta', true, { review_load: mkLoad(0) }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_load_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ review_load_known: 2, review_findings_mean: 0 });
  });

  it('still honors the shared no_candidates gate before ranking review load', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { review_load: mkLoad(1) }),
      mkOutcome('a2', 'alpha', true, { review_load: mkLoad(1) }),
      mkOutcome('a3', 'alpha', true, { review_load: mkLoad(1) }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy launch-failure-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the launch-failure-rate ranking over the same outcome fold.
  const POLICY = { policy: LAUNCH_FAILURE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded launch-failure rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four dispatched outcomes, two carrying a recorded
      // launch_failed receipt — the tally counts every member outcome,
      // so the in-flight claim's clean launch record counts the same as
      // a held merge's: launch churn is recorded on the job regardless
      // of merge resolution — a retried-then-merged job still burned
      // attempts the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('a4', 'alpha', null, { claimed: true }),
      // beta: four dispatched outcomes, one recorded launch failure —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // launch_failed-only row proves dispatch even without a surviving
      // claim receipt — post-claim execution evidence.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', false, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { launch_fail_reason: 'provider_unavailable' }),
      // An outcome whose retained window carries neither a claim nor a
      // launch_failed receipt never reached a recorded launch attempt —
      // it contributes nothing, never a guessed clean launch.
      mkOutcome('a5', 'alpha', true),
      // Dispatch evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's churned records there stay out.
      mkOutcome('x1', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'launch-failure-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_failure_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_known: 4, launch_fail_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', launch_known: 4, launch_fail_rate: 0.25 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded launch-failure rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b3', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_launch_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the dispatch-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row records a launch attempt —
    // no claim receipt and no launch_failed receipt means launch
    // behavior is unknown, never a guessed clean pick.
    const noLaunch = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noLaunch).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_launch_evidence'],
    });
    expect(noLaunch.lane_stats[0]).toMatchObject({ launch_known: 0, launch_fail_rate: null });
    // Thin coverage stays unranked: beta's two dispatched outcomes are
    // under the support bar even though both recorded clean launches.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_known: 2, launch_fail_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      // Perfect beta launch records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_launch_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', launch_known: 0, launch_fail_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking launch failures', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy provider-wall-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the provider-wall-rate ranking over the same outcome fold.
  const POLICY = { policy: PROVIDER_WALL_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded provider-wall rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four run-evidenced outcomes, two carrying a
      // recorded autobackoff_hold receipt — the tally counts every
      // member outcome, so the in-flight claim's clean run record
      // counts the same as a held merge's: a provider wall is recorded
      // on the job regardless of merge resolution — a walled run that
      // recovered and merged still burned the hold window the merge
      // verdict cannot see.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'codex_auth_failure' }),
      mkOutcome('a4', 'alpha', null, { claimed: true }),
      // beta: four run-evidenced outcomes, one recorded provider wall —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // wall-only row proves the run even without a surviving claim
      // receipt — post-claim execution evidence.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', false, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      // An outcome whose retained window carries neither a claim nor a
      // provider-wall receipt never reached a recorded run — it
      // contributes nothing, never a guessed clean or walled run.
      mkOutcome('a5', 'alpha', true),
      // Run evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // walled records there stay out.
      mkOutcome('x1', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'provider-wall-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['provider_wall_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', provider_wall_known: 4, provider_wall_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', provider_wall_known: 4, provider_wall_rate: 0.25 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded provider-wall rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('b2', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_provider_wall_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_provider_wall_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the run-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row records a run — no claim
    // receipt and no provider-wall receipt means wall behavior is
    // unknown, never a guessed clean pick.
    const noRun = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noRun).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_provider_wall_evidence'],
    });
    expect(noRun.lane_stats[0]).toMatchObject({ provider_wall_known: 0, provider_wall_rate: null });
    // Thin coverage stays unranked: beta's two run-evidenced outcomes
    // are under the support bar even though both recorded clean runs.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_provider_wall_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ provider_wall_known: 2, provider_wall_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit' }),
      // Perfect beta run records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_provider_wall_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', provider_wall_known: 0, provider_wall_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking provider walls', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy empty-error-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the empty-error-rate ranking over the same outcome fold.
  const POLICY = { policy: EMPTY_ERROR_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded empty-error rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four classification-evidenced outcomes, two
      // carrying an 'error'-class empty finish — the tally counts
      // every member outcome, so the in-flight claim's recorded
      // classification counts the same as a held merge's: an
      // infra-error empty is recorded on the job regardless of merge
      // resolution — a retried-then-merged job still burned the
      // error-class finish the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, empty_class: 'unknown' }),
      mkOutcome('a4', 'alpha', null, { claimed: true, empty_class: 'error' }),
      // beta: four classification-evidenced outcomes, one 'error' —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // no_diff and unknown labels stay in the denominator as
      // classified non-error evidence, the same split the producer's
      // own empty_error_rate rollup keeps.
      mkOutcome('b1', 'beta', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b2', 'beta', false, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b3', 'beta', true, { claimed: true, empty_class: 'unknown' }),
      mkOutcome('b4', 'beta', true, { claimed: true, empty_class: 'error' }),
      // An outcome whose retained window recorded no empty-diff
      // classification contributes nothing, never a guessed clean or
      // erroring finish.
      mkOutcome('a5', 'alpha', true, { claimed: true }),
      // Classification evidence in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort — beta's error records there stay out.
      mkOutcome('x1', 'beta', true, { claimed: true, empty_class: 'error', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, empty_class: 'error', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, empty_class: 'error', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, empty_class: 'error', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, empty_class: 'error', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, empty_class: 'error', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'empty-error-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['empty_error_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', empty_error_known: 4, empty_error_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', empty_error_known: 4, empty_error_rate: 0.25 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded empty-error rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b1', 'beta', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('b2', 'beta', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('b3', 'beta', true, { claimed: true, empty_class: 'error' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_error_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b1', 'beta', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b2', 'beta', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('b3', 'beta', true, { claimed: true, empty_class: 'no_diff' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_empty_error_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the classification-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row carries an empty-diff
    // classification — empty behavior is unknown, never a guessed
    // clean pick.
    const noClass = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noClass).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_empty_error_evidence'],
    });
    expect(noClass.lane_stats[0]).toMatchObject({ empty_error_known: 0, empty_error_rate: null });
    // Thin coverage stays unranked: beta's two classification-evidenced
    // outcomes are under the support bar even though both recorded
    // clean no_diff finishes.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('b1', 'beta', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b2', 'beta', true, { claimed: true, empty_class: 'no_diff' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_error_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ empty_error_known: 2, empty_error_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, empty_class: 'error' }),
      // Perfect beta classifications in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, empty_class: 'no_diff', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, empty_class: 'no_diff', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, empty_class: 'no_diff', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, empty_class: 'no_diff', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, empty_class: 'no_diff', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, empty_class: 'no_diff', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_empty_error_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', empty_error_known: 0, empty_error_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking empty errors', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, empty_class: 'error' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, empty_class: 'error' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy pool-throttle-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the pool-throttle-rate ranking over the same outcome fold.
  const POLICY = { policy: POOL_THROTTLE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded slot-throttle rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four run-evidenced outcomes, two carrying a
      // recorded pool receipt — the tally counts every member
      // outcome, so the in-flight claim's clean run record counts
      // the same as a held merge's: a provider throttle is recorded
      // on the job regardless of merge resolution — a throttled run
      // that recovered and merged still burned the limit window the
      // merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, pool_kind: 'rate_limit' }),
      mkOutcome('a4', 'alpha', null, { claimed: true }),
      // beta: four run-evidenced outcomes, one recorded pool
      // receipt — strictly lower rate (1 over 4 against alpha's 2
      // over 4). The pool-only row proves the run even without a
      // surviving claim receipt — detection-time execution evidence.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', false, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { pool_kind: 'model_capacity' }),
      // An outcome whose retained window carries neither a claim,
      // a provider-wall receipt nor a pool receipt never reached a
      // recorded run — it contributes nothing, never a guessed
      // clean or throttled run.
      mkOutcome('a5', 'alpha', true),
      // Run evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's throttled records there stay out.
      mkOutcome('x1', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'pool-throttle-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['pool_throttle_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', pool_throttle_known: 4, pool_throttle_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', pool_throttle_known: 4, pool_throttle_rate: 0.25 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded slot-throttle rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b2', 'beta', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true, pool_kind: 'usage_limit' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_pool_throttle_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_pool_throttle_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the run-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row records a run — no claim
    // receipt, no provider-wall receipt and no pool receipt means
    // throttle behavior is unknown, never a guessed clean pick.
    const noRun = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noRun).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_pool_throttle_evidence'],
    });
    expect(noRun.lane_stats[0]).toMatchObject({ pool_throttle_known: 0, pool_throttle_rate: null });
    // Thin coverage stays unranked: beta's two run-evidenced outcomes
    // are under the support bar even though both recorded clean runs.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_pool_throttle_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ pool_throttle_known: 2, pool_throttle_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      // Perfect beta run records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_pool_throttle_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', pool_throttle_known: 0, pool_throttle_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking slot throttles', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy quota-wall-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the quota-wall-rate ranking over the same outcome fold.
  const POLICY = { policy: QUOTA_WALL_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded quota-wall rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four run-evidenced outcomes, two carrying quota-class
      // pool receipts (usage_limit, credits_exhausted) — the tally counts
      // every member outcome, so the in-flight claim's clean run record
      // counts the same as a held merge's.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, pool_kind: 'credits_exhausted' }),
      mkOutcome('a4', 'alpha', null, { claimed: true }),
      // beta: four run-evidenced outcomes, one transient pool receipt —
      // rate_limit is provider congestion that clears on retry, never a
      // quota wall, so beta's quota-wall share is 0 over 4. The pool-only
      // row proves the run even without a surviving claim receipt.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', false, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { pool_kind: 'rate_limit' }),
      // An outcome whose retained window carries neither a claim, a
      // provider-wall receipt nor a pool receipt never reached a
      // recorded run — it contributes nothing, never a guessed clean
      // or walled run.
      mkOutcome('a5', 'alpha', true),
      // Run evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's quota-walled records there stay out.
      mkOutcome('x1', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, pool_kind: 'usage_limit', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, pool_kind: 'usage_limit', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'quota-wall-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['quota_wall_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', pool_throttle_known: 4, quota_wall_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', pool_throttle_known: 4, quota_wall_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded quota-wall rate — transient-only throttles score zero — ties included', () => {
    const req = mkRequest();
    // alpha's throttles are all transient capacity classes
    // (rate_limit, model_capacity): pool-throttle-rate would count
    // them, but the quota-wall share stays 0 — the split this policy
    // exists to make. beta's single usage_limit is a real quota wall.
    const transientOnly = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true, pool_kind: 'rate_limit' }),
      mkOutcome('a4', 'alpha', true, { claimed: true, pool_kind: 'model_capacity' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(transientOnly).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_quota_wall_best'],
    });
    expect(transientOnly.lane_stats[0]).toMatchObject({ lane: 'alpha', pool_throttle_known: 4, quota_wall_rate: 0 });
    expect(transientOnly.lane_stats[1]).toMatchObject({ lane: 'beta', pool_throttle_known: 4, quota_wall_rate: 0.25 });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true, pool_kind: 'credits_exhausted' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_quota_wall_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the run-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row records a run — no claim
    // receipt, no provider-wall receipt and no pool receipt means
    // quota-wall behavior is unknown, never a guessed clean pick.
    const noRun = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noRun).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_quota_wall_evidence'],
    });
    expect(noRun.lane_stats[0]).toMatchObject({ pool_throttle_known: 0, quota_wall_rate: null });
    // Thin coverage stays unranked: beta's two run-evidenced outcomes
    // are under the support bar even though both recorded clean runs.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_quota_wall_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ pool_throttle_known: 2, quota_wall_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, pool_kind: 'usage_limit' }),
      // Perfect beta run records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_quota_wall_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', pool_throttle_known: 0, quota_wall_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking quota walls', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy queue-wait', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the queue-wait ranking over the same outcome fold.
  const POLICY = { policy: QUEUE_WAIT_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded mean queue wait and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded queue waits —
      // the tally counts every member outcome, so the in-flight
      // claim's wait counts the same as a held merge's: the wait is
      // recorded on the job before its run resolves, and a
      // queued-then-failed job still burned the admission latency.
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 200 }),
      mkOutcome('a3', 'alpha', false, { queue_wait_s: 300 }),
      // beta: three recorded waits averaging far lower — strictly
      // undercutting alpha's 200s mean.
      mkOutcome('b1', 'beta', true, { queue_wait_s: 10 }),
      mkOutcome('b2', 'beta', true, { queue_wait_s: 20 }),
      mkOutcome('b3', 'beta', false, { queue_wait_s: 30 }),
      // An outcome whose retained window recorded no
      // arrival→first-dispatch pair contributes nothing, never a
      // guessed zero wait.
      mkOutcome('a4', 'alpha', true),
      // Queue-wait evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort — beta's fast records there stay out.
      mkOutcome('x1', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'queue-wait', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['queue_wait_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', queue_wait_known: 3, queue_wait_s_mean: 200 }),
      expect.objectContaining({ lane: 'beta', queue_wait_known: 3, queue_wait_s_mean: 20 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded mean queue wait, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { queue_wait_s: 30 }),
      mkOutcome('b1', 'beta', true, { queue_wait_s: 100 }),
      mkOutcome('b2', 'beta', true, { queue_wait_s: 200 }),
      mkOutcome('b3', 'beta', true, { queue_wait_s: 300 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_queue_wait_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { queue_wait_s: 30 }),
      mkOutcome('b1', 'beta', true, { queue_wait_s: 20 }),
      mkOutcome('b2', 'beta', true, { queue_wait_s: 20 }),
      mkOutcome('b3', 'beta', true, { queue_wait_s: 20 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_queue_wait_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-wait evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded an
    // arrival→first-dispatch pair — queue wait is unknown, never a
    // guessed zero.
    const noWait = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noWait).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_queue_wait_evidence'],
    });
    expect(noWait.lane_stats[0]).toMatchObject({ queue_wait_known: 0, queue_wait_s_mean: null });
    // Thin coverage stays unranked: beta's two recorded waits are
    // under the support bar even though both were fast.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 200 }),
      mkOutcome('a3', 'alpha', true, { queue_wait_s: 300 }),
      mkOutcome('b1', 'beta', true, { queue_wait_s: 5 }),
      mkOutcome('b2', 'beta', true, { queue_wait_s: 5 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_queue_wait_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ queue_wait_known: 2, queue_wait_s_mean: 5 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 200 }),
      mkOutcome('a3', 'alpha', true, { queue_wait_s: 300 }),
      // Perfect beta wait records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { queue_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { queue_wait_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_queue_wait_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', queue_wait_known: 0, queue_wait_s_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking queue waits', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { queue_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { queue_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { queue_wait_s: 30 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy nonzero-exit-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the nonzero-exit-rate ranking over the same outcome fold.
  const POLICY = { policy: NONZERO_EXIT_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded non-clean-exit rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded exit statuses —
      // the tally counts every member outcome, so the in-flight
      // claim's exit counts the same as a held merge's: the exit
      // verdict is recorded on the job before its merge resolves,
      // and a finished-then-failed job still burned the non-clean
      // exit. Two of three recorded non-zero (1, 124, -15).
      mkOutcome('a1', 'alpha', true, { exit_code: 1 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 124 }),
      mkOutcome('a3', 'alpha', false, { exit_code: -15 }),
      // beta: three recorded exits all clean — a strictly lower
      // non-clean rate than alpha's 1.0.
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', false, { exit_code: 0 }),
      // An outcome whose retained window recorded no exit status
      // contributes nothing, never a guessed clean or failed exit.
      mkOutcome('a4', 'alpha', true),
      // Exit evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's dirty records there stay out.
      mkOutcome('x1', 'beta', true, { exit_code: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { exit_code: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { exit_code: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { exit_code: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { exit_code: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { exit_code: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'nonzero-exit-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['nonzero_exit_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', exit_known: 3, nonzero_exit_rate: 1 }),
      expect.objectContaining({ lane: 'beta', exit_known: 3, nonzero_exit_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded non-clean-exit rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
      mkOutcome('b1', 'beta', true, { exit_code: 1 }),
      mkOutcome('b2', 'beta', true, { exit_code: 2 }),
      mkOutcome('b3', 'beta', true, { exit_code: 124 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_nonzero_exit_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 1 }),
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true, { exit_code: 1 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_nonzero_exit_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the exit-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded an exit status —
    // run health is unknown, never a guessed clean or failed exit.
    const noExit = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noExit).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_exit_evidence'],
    });
    expect(noExit.lane_stats[0]).toMatchObject({ exit_known: 0, nonzero_exit_rate: null });
    // Thin coverage stays unranked: beta's two recorded exits are
    // under the support bar even though both were clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { exit_code: 1 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 1 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 1 }),
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_nonzero_exit_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ exit_known: 2, nonzero_exit_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { exit_code: 1 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 1 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 1 }),
      // Perfect beta exit records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { exit_code: 0, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { exit_code: 0, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { exit_code: 0, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { exit_code: 0, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { exit_code: 0, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { exit_code: 0, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_nonzero_exit_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', exit_known: 0, nonzero_exit_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking exit rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy revert-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the revert-rate ranking over the same outcome fold. A
  // reverted merge is merged===true with reverted===true — the only state
  // that reached main and was then undone; a never-merged outcome
  // (merged===false) never enters the merged cohort the rate divides by.
  const POLICY = { policy: REVERT_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded merge-revert rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes that reached main, two of them
      // recorded as reverted — a 2/3 merge-revert rate. classifyOutcome
      // files the reverted rows under 'failure', but they still count
      // here because the merge reached main before it was undone.
      mkOutcome('a1', 'alpha', true, { reverted: true }),
      mkOutcome('a2', 'alpha', true, { reverted: true }),
      mkOutcome('a3', 'alpha', true),
      // beta: three outcomes that reached main and all held — a
      // strictly lower revert rate than alpha's 0.6667.
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true),
      // A never-merged outcome contributes nothing to the merged
      // cohort — it never reached main, so it can neither hold nor be
      // reverted. An in-flight (merged:null) row counts nothing either.
      mkOutcome('a4', 'alpha', false),
      mkOutcome('b4', 'beta', null),
      // Revert evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's reverted records there stay out.
      mkOutcome('x1', 'beta', true, { reverted: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { reverted: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { reverted: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { reverted: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { reverted: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { reverted: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'revert-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['revert_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', revert_known: 3, revert_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', revert_known: 3, revert_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded merge-revert rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true, { reverted: true }),
      mkOutcome('b2', 'beta', true, { reverted: true }),
      mkOutcome('b3', 'beta', true, { reverted: true }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_revert_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true, { reverted: true }),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true, { reverted: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_revert_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the merge-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none reached a merge verdict — merge
    // durability is unknown, never a guessed held or reverted merge.
    const noMerge = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', false), mkOutcome('a2', 'alpha', false), mkOutcome('a3', 'alpha', false),
      mkOutcome('b1', 'beta', false), mkOutcome('b2', 'beta', false), mkOutcome('b3', 'beta', false),
    ], POLICY);
    expect(noMerge).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_revert_evidence'],
    });
    expect(noMerge.lane_stats[0]).toMatchObject({ revert_known: 0, revert_rate: null });
    // Thin coverage stays unranked: beta's two merged outcomes are
    // under the support bar even though both held.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { reverted: true }),
      mkOutcome('a2', 'alpha', true, { reverted: true }),
      mkOutcome('a3', 'alpha', true, { reverted: true }),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', false),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_revert_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ revert_known: 2, revert_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { reverted: true }),
      mkOutcome('a2', 'alpha', true, { reverted: true }),
      mkOutcome('a3', 'alpha', true, { reverted: true }),
      // Perfect beta held-merge records in another repo and another
      // work class must not leak into this request's
      // 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_revert_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', revert_known: 0, revert_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking revert rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy publish-yield', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the publish-yield ranking over the same outcome fold.
  const POLICY = { policy: PUBLISH_YIELD_SHADOW_POLICY } as const;

  it('picks the eligible lane with the highest recorded publish yield and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded publish verdicts —
      // the tally counts every member outcome, so a refused publish on an
      // unresolved job counts the same as a pr verdict on a held merge:
      // the station's answer is recorded on the job before its merge
      // resolves, and a finish that produced a diff and still ended
      // denied at publish reads 'unknown' to every merge-conditioned
      // policy while this rate counts the disposition. One of three
      // opened a PR (denied, archived, pr).
      mkOutcome('a1', 'alpha', null, { publish_class: 'denied' }),
      mkOutcome('a2', 'alpha', null, { publish_class: 'archived' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'pr' }),
      // beta: three recorded verdicts all pr — a strictly higher yield
      // than alpha's 1/3.
      mkOutcome('b1', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b2', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b3', 'beta', false, { publish_class: 'pr' }),
      // An outcome whose retained window recorded no publish verdict
      // contributes nothing, never a guessed PR or refusal.
      mkOutcome('a4', 'alpha', true),
      // Publish evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's refused records there stay out.
      mkOutcome('x1', 'beta', true, { publish_class: 'denied', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { publish_class: 'denied', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { publish_class: 'denied', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { publish_class: 'denied', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { publish_class: 'denied', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { publish_class: 'denied', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'publish-yield', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['publish_yield_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', publish_known: 3, publish_yield: 0.3333 }),
      expect.objectContaining({ lane: 'beta', publish_known: 3, publish_yield: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded publish yield, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('a2', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('b1', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b2', 'beta', true, { publish_class: 'denied' }),
      mkOutcome('b3', 'beta', true, { publish_class: 'abort_secret_shape' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_publish_best'],
    });
    // Equal recorded yields tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('a2', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('b1', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b2', 'beta', true, { publish_class: 'denied' }),
      mkOutcome('b3', 'beta', true, { publish_class: 'pr' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_publish_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the publish-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded a publish verdict —
    // station yield is unknown, never a guessed PR or refusal.
    const noPublish = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noPublish).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_publish_evidence'],
    });
    expect(noPublish.lane_stats[0]).toMatchObject({ publish_known: 0, publish_yield: null });
    // Thin coverage stays unranked: beta's two recorded verdicts are
    // under the support bar even though both opened PRs.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('a2', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('b1', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b2', 'beta', true, { publish_class: 'pr' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_publish_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ publish_known: 2, publish_yield: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('a2', 'alpha', true, { publish_class: 'denied' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'denied' }),
      // Perfect beta publish records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { publish_class: 'pr', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { publish_class: 'pr', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { publish_class: 'pr', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { publish_class: 'pr', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { publish_class: 'pr', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { publish_class: 'pr', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_publish_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', publish_known: 0, publish_yield: null });
  });

  it('still honors the shared no_candidates gate before ranking publish yields', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('a2', 'alpha', true, { publish_class: 'pr' }),
      mkOutcome('a3', 'alpha', true, { publish_class: 'pr' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy empty-starvation-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the empty-starvation ranking over the same outcome fold.
  const POLICY = { policy: EMPTY_STARVATION_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded pool_cap share of tagged empties and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded empty-job WHY
      // tags — the tally counts every member outcome, so a tag on an
      // unresolved job counts the same as a tag on a held merge: the
      // tag is episode evidence recorded on the job before its merge
      // resolves, and a finish that ended pool_cap-empty and then
      // merged anyway still burned the starvation episode. One of
      // three tagged pool_cap (already_done, pool_cap, no_change_needed).
      mkOutcome('a1', 'alpha', null, { empty_tag: 'already_done' }),
      mkOutcome('a2', 'alpha', null, { empty_tag: 'pool_cap' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'no_change_needed' }),
      // beta: three recorded tags none pool_cap — a strictly lower
      // starvation share than alpha's 1/3, and its empties are the
      // benign no-op kind empty-finish-rate cannot tell apart.
      mkOutcome('b1', 'beta', true, { empty_tag: 'already_done' }),
      mkOutcome('b2', 'beta', false, { empty_tag: 'blocked' }),
      mkOutcome('b3', 'beta', true, { empty_tag: 'unknown' }),
      // An outcome whose retained window recorded no tag contributes
      // nothing, never a guessed cause.
      mkOutcome('a4', 'alpha', true),
      // Tag evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // pool_cap records there stay out.
      mkOutcome('x1', 'beta', true, { empty_tag: 'pool_cap', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { empty_tag: 'pool_cap', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { empty_tag: 'pool_cap', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { empty_tag: 'pool_cap', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { empty_tag: 'pool_cap', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { empty_tag: 'pool_cap', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'empty-starvation-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['empty_starvation_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', empty_starvation_known: 3, empty_starvation_rate: 0.3333 }),
      expect.objectContaining({ lane: 'beta', empty_starvation_known: 3, empty_starvation_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded starvation share, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { empty_tag: 'already_done' }),
      mkOutcome('a2', 'alpha', true, { empty_tag: 'already_done' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b1', 'beta', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b2', 'beta', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b3', 'beta', true, { empty_tag: 'pool_cap' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_starvation_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('a2', 'alpha', true, { empty_tag: 'already_done' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b1', 'beta', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b2', 'beta', true, { empty_tag: 'already_done' }),
      mkOutcome('b3', 'beta', true, { empty_tag: 'pool_cap' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_empty_starvation_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the empty-tag evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded an empty-job WHY
    // tag — the empty cause is unknown, never a guessed starved or
    // benign finish.
    const noTags = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noTags).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_empty_starvation_evidence'],
    });
    expect(noTags.lane_stats[0]).toMatchObject({ empty_starvation_known: 0, empty_starvation_rate: null });
    // Thin coverage stays unranked: beta's two recorded tags are under
    // the support bar even though neither is pool_cap.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('a2', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('b1', 'beta', true, { empty_tag: 'already_done' }),
      mkOutcome('b2', 'beta', true, { empty_tag: 'already_done' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_empty_starvation_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ empty_starvation_known: 2, empty_starvation_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('a2', 'alpha', true, { empty_tag: 'pool_cap' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'pool_cap' }),
      // Perfect beta tag records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { empty_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { empty_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { empty_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { empty_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { empty_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { empty_tag: 'already_done', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_empty_starvation_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', empty_starvation_known: 0, empty_starvation_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking starvation shares', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { empty_tag: 'already_done' }),
      mkOutcome('a2', 'alpha', true, { empty_tag: 'already_done' }),
      mkOutcome('a3', 'alpha', true, { empty_tag: 'already_done' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy pool-pct-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the pool-pct-per-merge ranking over the same outcome fold.
  const POLICY = { policy: POOL_PCT_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the lowest mean pool_pct_used and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at 12 pool percentage points each.
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 12 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 12 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 12 }),
      // beta: three held merges at 4 pool percentage points each —
      // strictly lower subscription-pool burn per delivered merge.
      mkOutcome('b1', 'beta', true, { pool_pct_used: 4 }),
      mkOutcome('b2', 'beta', true, { pool_pct_used: 4 }),
      mkOutcome('b3', 'beta', true, { pool_pct_used: 4 }),
      // Failed and reverted work never enters the per-merge mean:
      // alpha's expensive failure and beta's pool-pct-free reverted
      // merge stay out — a merge that did not hold is not a
      // delivered merge.
      mkOutcome('a4', 'alpha', false, { pool_pct_used: 99 }),
      mkOutcome('b4', 'beta', true, { pool_pct_used: 1, reverted: true }),
      // A held merge that recorded no pool_pct_used contributes
      // coverage honesty, not a zero: alpha's mean stays over its
      // three recorded figures.
      mkOutcome('a5', 'alpha', true),
      // An unresolved outcome's recorded figure stays out too — the
      // conditioning is held merges only.
      mkOutcome('b5', 'beta', null, { pool_pct_used: 0 }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'pool-pct-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['pool_pct_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, pool_pct_known: 3, pool_pct_per_merged: 12 }),
      expect.objectContaining({ lane: 'beta', good: 3, pool_pct_known: 3, pool_pct_per_merged: 4 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded pool burn per merge, ties included', () => {
    const req = mkRequest();
    const cheap = [
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 6 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 6 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 6 }),
      mkOutcome('b1', 'beta', true, { pool_pct_used: 20 }),
      mkOutcome('b2', 'beta', true, { pool_pct_used: 20 }),
      mkOutcome('b3', 'beta', true, { pool_pct_used: 20 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, cheap, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_pool_pct_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 8 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 8 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 8 }),
      mkOutcome('b1', 'beta', true, { pool_pct_used: 8 }),
      mkOutcome('b2', 'beta', true, { pool_pct_used: 8 }),
      mkOutcome('b3', 'beta', true, { pool_pct_used: 8 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_pool_pct_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the pool-pct evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no reward row recorded pool_pct_used —
    // the subscription burn is unknown, never a guessed zero-burn
    // pick.
    const noPct = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noPct).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_pool_pct_evidence'],
    });
    expect(noPct.lane_stats[0]).toMatchObject({ pool_pct_known: 0, pool_pct_per_merged: null });
    // Thin coverage stays unranked: beta's two pool-pct-known merges
    // are under the support bar even though they recorded the lowest
    // burn.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 30 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 30 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 30 }),
      mkOutcome('b1', 'beta', true, { pool_pct_used: 1 }),
      mkOutcome('b2', 'beta', true, { pool_pct_used: 1 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_pool_pct_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ pool_pct_known: 2, pool_pct_per_merged: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 25 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 25 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 25 }),
      // Low-burn beta merges in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { pool_pct_used: 0.5, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { pool_pct_used: 0.5, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { pool_pct_used: 0.5, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { pool_pct_used: 0.5, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { pool_pct_used: 0.5, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { pool_pct_used: 0.5, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_pool_pct_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', pool_pct_known: 0, pool_pct_per_merged: null });
  });

  it('still honors the shared no_candidates gate before ranking pool burn', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { pool_pct_used: 5 }),
      mkOutcome('a2', 'alpha', true, { pool_pct_used: 5 }),
      mkOutcome('a3', 'alpha', true, { pool_pct_used: 5 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy publish-wait', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the publish-wait ranking over the same outcome fold.
  const POLICY = { policy: PUBLISH_WAIT_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded mean publish wait and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded publish waits —
      // the tally counts every member outcome, so the in-flight
      // claim's wait counts the same as a held merge's: the wait is
      // recorded when finished work reaches the station, before its
      // merge resolution, and a finished-then-failed job still burned
      // the station latency.
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 200 }),
      mkOutcome('a3', 'alpha', false, { publish_wait_s: 300 }),
      // beta: three recorded waits averaging far lower — strictly
      // undercutting alpha's 200s mean.
      mkOutcome('b1', 'beta', true, { publish_wait_s: 10 }),
      mkOutcome('b2', 'beta', true, { publish_wait_s: 20 }),
      mkOutcome('b3', 'beta', false, { publish_wait_s: 30 }),
      // An outcome whose retained window recorded no finish→publish
      // pair contributes nothing, never a guessed zero wait.
      mkOutcome('a4', 'alpha', true),
      // Publish-wait evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort — beta's fast records there stay out.
      mkOutcome('x1', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'publish-wait', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['publish_wait_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', publish_wait_known: 3, publish_wait_s_mean: 200 }),
      expect.objectContaining({ lane: 'beta', publish_wait_known: 3, publish_wait_s_mean: 20 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded mean publish wait, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { publish_wait_s: 30 }),
      mkOutcome('b1', 'beta', true, { publish_wait_s: 100 }),
      mkOutcome('b2', 'beta', true, { publish_wait_s: 200 }),
      mkOutcome('b3', 'beta', true, { publish_wait_s: 300 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_publish_wait_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { publish_wait_s: 30 }),
      mkOutcome('b1', 'beta', true, { publish_wait_s: 20 }),
      mkOutcome('b2', 'beta', true, { publish_wait_s: 20 }),
      mkOutcome('b3', 'beta', true, { publish_wait_s: 20 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_publish_wait_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the publish-wait evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded a finish→publish
    // pair — publish wait is unknown, never a guessed zero.
    const noWait = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noWait).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_publish_wait_evidence'],
    });
    expect(noWait.lane_stats[0]).toMatchObject({ publish_wait_known: 0, publish_wait_s_mean: null });
    // Thin coverage stays unranked: beta's two recorded waits are
    // under the support bar even though both were fast.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 200 }),
      mkOutcome('a3', 'alpha', true, { publish_wait_s: 300 }),
      mkOutcome('b1', 'beta', true, { publish_wait_s: 5 }),
      mkOutcome('b2', 'beta', true, { publish_wait_s: 5 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_publish_wait_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ publish_wait_known: 2, publish_wait_s_mean: 5 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 100 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 200 }),
      mkOutcome('a3', 'alpha', true, { publish_wait_s: 300 }),
      // Perfect beta wait records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { publish_wait_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { publish_wait_s: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_publish_wait_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', publish_wait_known: 0, publish_wait_s_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking publish waits', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { publish_wait_s: 10 }),
      mkOutcome('a2', 'alpha', true, { publish_wait_s: 20 }),
      mkOutcome('a3', 'alpha', true, { publish_wait_s: 30 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy diff-size', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the diff-size ranking over the same outcome fold.
  const POLICY = { policy: DIFF_SIZE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded mean diff size and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes carrying recorded diff_lines —
      // the tally counts every member outcome, so the in-flight
      // claim's size counts the same as a held merge's: the size is
      // recorded when the job's last finish ran, before its merge
      // resolution, and a finished-then-failed job still burned the
      // recorded size.
      mkOutcome('a1', 'alpha', true, { diff_lines: 1000 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 2000 }),
      mkOutcome('a3', 'alpha', false, { diff_lines: 3000 }),
      // beta: three recorded sizes averaging far lower — strictly
      // undercutting alpha's 2000-line mean.
      mkOutcome('b1', 'beta', true, { diff_lines: 100 }),
      mkOutcome('b2', 'beta', true, { diff_lines: 200 }),
      mkOutcome('b3', 'beta', false, { diff_lines: 300 }),
      // An outcome whose retained window recorded no usable line
      // total contributes nothing, never a guessed size — including
      // the untracked-files case where diff_files stands but
      // diff_lines stayed unmeasurable.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('a5', 'alpha', true, { diff_files: 4, diff_lines: null }),
      // Diff-size evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort — beta's small records there stay out.
      mkOutcome('x1', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'diff-size', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['diff_size_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', diff_lines_known: 3, diff_lines_mean: 2000 }),
      expect.objectContaining({ lane: 'beta', diff_lines_known: 3, diff_lines_mean: 200 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded mean diff size, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_lines: 100 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 200 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 300 }),
      mkOutcome('b1', 'beta', true, { diff_lines: 1000 }),
      mkOutcome('b2', 'beta', true, { diff_lines: 2000 }),
      mkOutcome('b3', 'beta', true, { diff_lines: 3000 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_diff_size_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_lines: 100 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 200 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 300 }),
      mkOutcome('b1', 'beta', true, { diff_lines: 200 }),
      mkOutcome('b2', 'beta', true, { diff_lines: 200 }),
      mkOutcome('b3', 'beta', true, { diff_lines: 200 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_diff_size_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the diff-size evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded a diff_lines —
    // diff size is unknown, never a guessed size.
    const noSize = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noSize).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_diff_evidence'],
    });
    expect(noSize.lane_stats[0]).toMatchObject({ diff_lines_known: 0, diff_lines_mean: null });
    // Thin coverage stays unranked: beta's two recorded sizes are
    // under the support bar even though both were small.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { diff_lines: 1000 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 2000 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 3000 }),
      mkOutcome('b1', 'beta', true, { diff_lines: 50 }),
      mkOutcome('b2', 'beta', true, { diff_lines: 50 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_diff_size_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ diff_lines_known: 2, diff_lines_mean: 50 });
  });

  it('counts a recorded zero-line finish as real size evidence', () => {
    const req = mkRequest();
    // beta's cohort recorded two measured empty finishes (0 lines)
    // beside one real diff — the mean counts the zeros: an empty
    // finish's measured tree is recorded size evidence, and
    // empty-finish-rate carries the waste verdict separately.
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_lines: 900 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 900 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 900 }),
      mkOutcome('b1', 'beta', true, { diff_lines: 0, empty: true }),
      mkOutcome('b2', 'beta', true, { diff_lines: 0, empty: true }),
      mkOutcome('b3', 'beta', true, { diff_lines: 300 }),
    ], POLICY);
    expect(shadow).toMatchObject({
      shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['diff_size_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', diff_lines_known: 3, diff_lines_mean: 100 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { diff_lines: 1000 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 2000 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 3000 }),
      // Perfect beta size records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { diff_lines: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { diff_lines: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_diff_size_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', diff_lines_known: 0, diff_lines_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking diff sizes', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { diff_lines: 100 }),
      mkOutcome('a2', 'alpha', true, { diff_lines: 200 }),
      mkOutcome('a3', 'alpha', true, { diff_lines: 300 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy session-handoff-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the session-handoff-rate ranking over the same outcome fold.
  const POLICY = { policy: SESSION_HANDOFF_RATE_SHADOW_POLICY } as const;
  const marketView = (lane: string): RouterOutcome['market_view'] =>
    ({ lane, empty_rate: null, yield_rate: null, latency_s: null, cost_class: null, posture: null, utilization: null,
      advisory_utilization: null, deadline_lead_s: null, spend_down_projected_unused_pct: null });

  it('picks the eligible lane with the lowest recorded handoff rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three launched outcomes, two carrying the
      // recorded rate-limit advisory — the tally counts every member
      // outcome whose retained window proves a wall-check channel
      // was live, so the walled-then-merged job counts the same as a
      // clean held merge: a provider wall is recorded on the job
      // regardless of its merge resolution.
      mkOutcome('a1', 'alpha', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('a3', 'alpha', false, { claimed: true }),
      // beta: three launched outcomes, none walled — strictly
      // undercutting alpha's 2/3 recorded handoff rate.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', false, { claimed: true }),
      // An outcome whose retained window proves no wall-check
      // channel was live — never claimed, no advisory, no market
      // evaluation — contributes nothing, never a guessed clean or
      // walled job.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('b4', 'beta', true),
      // Handoff evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'session-handoff-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['session_handoff_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', handoff_known: 3, handoff_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', handoff_known: 3, handoff_rate: 0 }),
    ]);
  });

  it('counts the quota-exhausted pending-job verdict and the market-evaluated clean job', () => {
    const req = mkRequest();
    // beta never launched: its outcomes carry the market view the
    // route_decision's ranking_inputs joined (proof the job reached
    // work_market.choose while pending, so the per-tick zero-quota
    // check ran), and one carries the quota-exhausted advisory
    // itself — the advisory is its own evidence for a job that may
    // never claim.
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', null, { market_view: marketView('beta'), handoff_trigger: 'quota-exhausted', handoff_lane: 'beta', handoff_target: 'alpha' }),
      mkOutcome('b2', 'beta', null, { market_view: marketView('beta') }),
      mkOutcome('b3', 'beta', null, { market_view: marketView('beta') }),
    ], POLICY);
    expect(shadow).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_session_handoff_best'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', handoff_known: 3, handoff_rate: 0 }),
      expect.objectContaining({ lane: 'beta', handoff_known: 3, handoff_rate: 0.3333 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded handoff rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('b2', 'beta', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_session_handoff_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, handoff_trigger: 'quota-exhausted' }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_session_handoff_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the handoff evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row proves a wall-check channel
    // was live — handoff behavior is unknown, never a guessed clean
    // or walled job.
    const noChannel = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noChannel).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_handoff_evidence'],
    });
    expect(noChannel.lane_stats[0]).toMatchObject({ handoff_known: 0, handoff_rate: null });
    // Thin coverage stays unranked: beta's two walled outcomes are
    // under the support bar even though both recorded advisories.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('b2', 'beta', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_session_handoff_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ handoff_known: 2, handoff_rate: 1 });
  });

  it('still honors the shared no_candidates gate before ranking handoff rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, handoff_trigger: 'rate-limit' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy launch-give-up-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the launch-give-up-rate ranking over the same outcome fold.
  const POLICY = { policy: LAUNCH_GIVE_UP_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded give-up rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three severity-resolved launch attempts, two
      // ending in the recorded give_up verdict — a retryable death
      // that later gave up and a permanent precheck refusal alike —
      // while the third claimed clean. The tally counts every member
      // outcome whose standing receipt resolved a severity verdict,
      // so a give_up on a job that later merged still counts: the
      // abandoned attempt is recorded on the job regardless of its
      // merge resolution.
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_class: 'permanent', launch_fail_action: 'give_up', launch_fail_attempt: 1 }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'spawn', launch_fail_class: 'retryable', launch_fail_action: 'give_up', launch_fail_attempt: 3 }),
      mkOutcome('a3', 'alpha', false, { claimed: true }),
      // beta: three severity-resolved launch attempts — one retry
      // verdict and two failure-free claims — strictly undercutting
      // alpha's 2/3 recorded give-up share.
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'spawn', launch_fail_class: 'retryable', launch_fail_action: 'retry', launch_fail_attempt: 1 }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', false, { claimed: true }),
      // An outcome whose retained window records no launch attempt —
      // never claimed, no launch_failed receipt — contributes
      // nothing, never a guessed clean or abandoned launch.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('b4', 'beta', true),
      // Give-up evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'launch-give-up-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_giveup_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_giveup_known: 3, launch_giveup_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', launch_giveup_known: 3, launch_giveup_rate: 0 }),
    ]);
  });

  it('excludes severity-unknown launch receipts from both sides of the rate', () => {
    const req = mkRequest();
    // alpha: three launch-known outcomes whose standing receipts
    // recorded no action verdict — pre-field rows or a foreign
    // producer — contribute to launch_known but stay out of the
    // give-up rate entirely: unknown severity is never scored as
    // recovered or abandoned.
    const alphaUnknown = [
      mkOutcome('a1', 'alpha', true, { launch_fail_reason: 'precheck' }),
      mkOutcome('a2', 'alpha', true, { launch_fail_reason: 'spawn' }),
      mkOutcome('a3', 'alpha', true, { launch_fail_reason: 'quota' }),
    ];
    // beta: three severity-resolved attempts, one give_up — the only
    // evidenced lane, so the policy supports beta's pick even though
    // alpha's unknown-severity churn reads worse on launch-failure-rate.
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      ...alphaUnknown,
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', false, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_giveup_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_known: 3, launch_giveup_known: 0, launch_giveup_rate: null }),
      expect.objectContaining({ lane: 'beta', launch_giveup_known: 3, launch_giveup_rate: 0.3333 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded give-up rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_giveup_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'spawn', launch_fail_action: 'give_up' }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_launch_giveup_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the severity-resolved bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row resolves a launch severity —
    // never claimed, no launch_failed verdict, or receipts carrying
    // no action — give-up behavior is unknown, never a guessed clean
    // or abandoned launch.
    const noSeverity = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noSeverity).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_launch_giveup_evidence'],
    });
    expect(noSeverity.lane_stats[0]).toMatchObject({ launch_giveup_known: 0, launch_giveup_rate: null });
    // Thin coverage stays unranked: beta's two give_up outcomes are
    // under the support bar even though both recorded verdicts.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'spawn', launch_fail_action: 'give_up' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_giveup_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_giveup_known: 3, launch_giveup_rate: 0.6667 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      // Give-up evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta stays the clean pick only inside the joined cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_giveup_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_giveup_known: 3, launch_giveup_rate: 1 }),
      expect.objectContaining({ lane: 'beta', launch_giveup_known: 3, launch_giveup_rate: 0 }),
    ]);
  });

  it('still honors the shared no_candidates gate before ranking give-up rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'precheck', launch_fail_action: 'give_up' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy break-master-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the break-master-rate ranking over the same outcome fold.
  // A red_master-carrying outcome is merged===true with red_master!=null —
  // the merge reached main and the incident journal recorded the PR as a
  // culprit, the fix-forward breakage a revert verdict cannot see; a
  // never-merged outcome (merged===false) never enters the merged cohort
  // the rate divides by.
  const POLICY = { policy: BREAK_MASTER_RATE_SHADOW_POLICY } as const;
  const brk = () => ({ detected_at: '2024-01-01T00:00:00.000Z', culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null });

  it('picks the eligible lane with the lowest recorded break-master rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes that reached main, two of them
      // recorded as red-master culprits — a 2/3 breakage rate, including
      // one the revert verdict reads clean: the fix-forward breakage
      // revert-rate cannot see.
      mkOutcome('a1', 'alpha', true, { red_master: brk() }),
      mkOutcome('a2', 'alpha', true, { red_master: brk() }),
      mkOutcome('a3', 'alpha', true),
      // beta: three outcomes that reached main and none recorded as a
      // culprit — a strictly lower breakage rate than alpha's 0.6667.
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true),
      // A never-merged outcome contributes nothing to the merged
      // cohort — it never reached main, so it can neither hold nor
      // break it. An in-flight (merged:null) row counts nothing either.
      mkOutcome('a4', 'alpha', false),
      mkOutcome('b4', 'beta', null),
      // Breakage evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's culprit records there stay out.
      mkOutcome('x1', 'beta', true, { red_master: brk(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { red_master: brk(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { red_master: brk(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { red_master: brk(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { red_master: brk(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { red_master: brk(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'break-master-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['break_master_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', break_master_known: 3, break_master_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', break_master_known: 3, break_master_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded break-master rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true, { red_master: brk() }),
      mkOutcome('b2', 'beta', true, { red_master: brk() }),
      mkOutcome('b3', 'beta', true, { red_master: brk() }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_break_master_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true, { red_master: brk() }),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true, { red_master: brk() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_break_master_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the merge-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none reached a merge verdict — merge
    // durability is unknown, never a guessed held or broken merge.
    const noMerge = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', false), mkOutcome('a2', 'alpha', false), mkOutcome('a3', 'alpha', false),
      mkOutcome('b1', 'beta', false), mkOutcome('b2', 'beta', false), mkOutcome('b3', 'beta', false),
    ], POLICY);
    expect(noMerge).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_break_master_evidence'],
    });
    expect(noMerge.lane_stats[0]).toMatchObject({ break_master_known: 0, break_master_rate: null });
    // Thin coverage stays unranked: beta's two merged outcomes are
    // under the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { red_master: brk() }),
      mkOutcome('a2', 'alpha', true, { red_master: brk() }),
      mkOutcome('a3', 'alpha', true, { red_master: brk() }),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', false),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_break_master_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ break_master_known: 2, break_master_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { red_master: brk() }),
      mkOutcome('a2', 'alpha', true, { red_master: brk() }),
      mkOutcome('a3', 'alpha', true, { red_master: brk() }),
      // Clean beta held-merge records in another repo and another
      // work class must not leak into this request's
      // 'standard'/'phantom' cohort — beta stays the clean pick only
      // inside the joined cohort.
      mkOutcome('x1', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { work_class: 'judgment' }),
      // And beta's in-cohort merges are what clear the bar.
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['break_master_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', break_master_known: 3, break_master_rate: 1 }),
      expect.objectContaining({ lane: 'beta', break_master_known: 3, break_master_rate: 0 }),
    ]);
  });

  it('still honors the shared no_candidates gate before ranking breakage rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { red_master: brk() }),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy ci-wall', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the ci-wall ranking over the same outcome fold. A
  // ci_wall_s-carrying outcome is any member outcome whose retained
  // window resolved the jobs-ledger ci_start → ci_complete boundary
  // pair (or the reward row's ciWallMs fallback) — recorded on the
  // job's standing pull request regardless of merge resolution, so
  // held merges, resolved failures and in-flight claims all count —
  // and an outcome with no recorded boundary contributes nothing,
  // never a guessed zero wait.
  const POLICY = { policy: CI_WALL_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest mean ci_wall_s and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three outcomes whose checks burned a 600s mean
      // wall — including one that never merged: the CI wall is
      // recorded on the standing pull request before the merge
      // verdict resolves, so the failure still counts.
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a2', 'alpha', false, { ci_wall_s: 600 }),
      mkOutcome('a3', 'alpha', null, { ci_wall_s: 600 }),
      // beta: three outcomes whose checks resolved in a 120s mean —
      // strictly lower than alpha's 600, merge verdicts mixed the
      // same way.
      mkOutcome('b1', 'beta', true, { ci_wall_s: 60 }),
      mkOutcome('b2', 'beta', false, { ci_wall_s: 120 }),
      mkOutcome('b3', 'beta', null, { ci_wall_s: 180 }),
      // Outcomes whose retained window recorded no usable boundary
      // pair contribute nothing — never a guessed zero wait.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('b4', 'beta', true),
      // CI-wall evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's zero-wall records there stay out.
      mkOutcome('x1', 'beta', true, { ci_wall_s: 0, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ci_wall_s: 0, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ci_wall_s: 0, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ci_wall_s: 0, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ci_wall_s: 0, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ci_wall_s: 0, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'ci-wall', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['ci_wall_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', ci_wall_known: 3, ci_wall_s_mean: 600 }),
      expect.objectContaining({ lane: 'beta', ci_wall_known: 3, ci_wall_s_mean: 120 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest mean ci_wall_s, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 60 }),
      mkOutcome('a2', 'alpha', true, { ci_wall_s: 120 }),
      mkOutcome('a3', 'alpha', true, { ci_wall_s: 180 }),
      mkOutcome('b1', 'beta', true, { ci_wall_s: 600 }),
      mkOutcome('b2', 'beta', true, { ci_wall_s: 600 }),
      mkOutcome('b3', 'beta', true, { ci_wall_s: 600 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ci_wall_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 300 }),
      mkOutcome('a2', 'alpha', true, { ci_wall_s: 300 }),
      mkOutcome('a3', 'alpha', true, { ci_wall_s: 300 }),
      mkOutcome('b1', 'beta', true, { ci_wall_s: 300 }),
      mkOutcome('b2', 'beta', true, { ci_wall_s: 300 }),
      mkOutcome('b3', 'beta', true, { ci_wall_s: 300 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_ci_wall_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane carries recorded ci_wall_s', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a CI wall — check latency is
    // unknown, never a guessed fast lane.
    const noCi = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noCi).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_ci_wall_evidence'],
    });
    expect(noCi.lane_stats[0]).toMatchObject({ ci_wall_known: 0, ci_wall_s_mean: null });
    // Thin coverage stays unranked: beta's two recorded walls are
    // under the support bar even though both read fast.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a2', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a3', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('b1', 'beta', true, { ci_wall_s: 60 }),
      mkOutcome('b2', 'beta', true, { ci_wall_s: 60 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_ci_wall_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ ci_wall_known: 2, ci_wall_s_mean: 60 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a2', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a3', 'alpha', true, { ci_wall_s: 600 }),
      // Fast beta records in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort — beta stays the fast pick only inside the joined
      // cohort.
      mkOutcome('x1', 'beta', true, { ci_wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ci_wall_s: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ci_wall_s: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ci_wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ci_wall_s: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ci_wall_s: 1, work_class: 'judgment' }),
      // And beta's in-cohort walls are what clear the bar.
      mkOutcome('b1', 'beta', true, { ci_wall_s: 120 }),
      mkOutcome('b2', 'beta', true, { ci_wall_s: 120 }),
      mkOutcome('b3', 'beta', true, { ci_wall_s: 120 }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['ci_wall_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', ci_wall_known: 3, ci_wall_s_mean: 600 }),
      expect.objectContaining({ lane: 'beta', ci_wall_known: 3, ci_wall_s_mean: 120 }),
    ]);
  });

  it('still honors the shared no_candidates gate before ranking CI walls', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a2', 'alpha', true, { ci_wall_s: 600 }),
      mkOutcome('a3', 'alpha', true, { ci_wall_s: 600 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy batch-retry-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the batch-retry ranking over the same outcome fold. A
  // task_outcome-carrying outcome is any member outcome whose retained
  // window recorded the batch member's end-of-session word in dispatchd's
  // closed batcher.OUTCOMES vocabulary — held merges, resolved failures and
  // in-flight claims all count, because the word is the session's recorded
  // verdict regardless of the job's merge resolution — and an outcome with
  // no recorded word (a solo job, or evidence that aged out) contributes
  // nothing, never a guessed delivered or retried session.
  const POLICY = { policy: BATCH_RETRY_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest batch-member requeue share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three word-evidenced outcomes, all three batcher.RETRY
      // words — every recorded session ended in a requeue, merge verdicts
      // mixed the same way: a member whose session ended failed and whose
      // requeued work later merged still burned the requeue the merge
      // verdict cannot see.
      mkOutcome('a1', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', false, { task_outcome: 'deferred' }),
      mkOutcome('a3', 'alpha', null, { task_outcome: 'unreported' }),
      // beta: three word-evidenced outcomes, all publish-handoff words —
      // done and skipped both hand the member to its own publish, so the
      // recorded requeue share is strictly 0.
      mkOutcome('b1', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b2', 'beta', false, { task_outcome: 'skipped' }),
      mkOutcome('b3', 'beta', null, { task_outcome: 'done' }),
      // Outcomes whose retained window recorded no task_outcome word —
      // solo jobs and members whose session evidence aged out —
      // contribute nothing, never a guessed delivered or retried session.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('b4', 'beta', true),
      // Batch-retry evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — beta's
      // all-retry records there stay out.
      mkOutcome('x1', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'batch-retry-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['batch_retry_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', batch_retry_known: 3, batch_retry_rate: 1 }),
      expect.objectContaining({ lane: 'beta', batch_retry_known: 3, batch_retry_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest batch-retry rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { task_outcome: 'done' }),
      mkOutcome('a2', 'alpha', true, { task_outcome: 'done' }),
      mkOutcome('a3', 'alpha', true, { task_outcome: 'skipped' }),
      mkOutcome('b1', 'beta', true, { task_outcome: 'failed' }),
      mkOutcome('b2', 'beta', true, { task_outcome: 'deferred' }),
      mkOutcome('b3', 'beta', true, { task_outcome: 'unreported' }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_batch_retry_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { task_outcome: 'done' }),
      mkOutcome('a2', 'alpha', true, { task_outcome: 'done' }),
      mkOutcome('a3', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('b1', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b2', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b3', 'beta', true, { task_outcome: 'failed' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_batch_retry_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane carries a recorded task_outcome', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a batch-member session word —
    // solo jobs carry no task_outcome, so requeue share is unknown,
    // never a guessed clean lane.
    const noWord = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noWord).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_batch_retry_evidence'],
    });
    expect(noWord.lane_stats[0]).toMatchObject({ batch_retry_known: 0, batch_retry_rate: null });
    // Thin coverage stays unranked: beta's two recorded words are
    // under the support bar even though both read delivered.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a3', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('b1', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b2', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_batch_retry_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ batch_retry_known: 2, batch_retry_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a3', 'alpha', true, { task_outcome: 'failed' }),
      // All-retry beta records in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // beta stays the clean pick only inside the joined cohort.
      mkOutcome('x1', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { task_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { task_outcome: 'failed', work_class: 'judgment' }),
      // And beta's in-cohort words are what clear the bar.
      mkOutcome('b1', 'beta', true, { task_outcome: 'done' }),
      mkOutcome('b2', 'beta', true, { task_outcome: 'skipped' }),
      mkOutcome('b3', 'beta', true, { task_outcome: 'done' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['batch_retry_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', batch_retry_known: 3, batch_retry_rate: 1 }),
      expect.objectContaining({ lane: 'beta', batch_retry_known: 3, batch_retry_rate: 0 }),
    ]);
  });

  it('still honors the shared no_candidates gate before ranking batch-retry rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { task_outcome: 'failed' }),
      mkOutcome('a3', 'alpha', true, { task_outcome: 'failed' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy noop-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the no-op ranking over the same outcome fold. A
  // verdict-carrying outcome is any member outcome whose retained window
  // recorded a standing terminal no-op verdict — `noop` non-null, true or
  // false — held merges, resolved failures and in-flight claims all count,
  // because the verdict is recorded on the job regardless of its merge
  // resolution — and an outcome with no recorded verdict (a job still in
  // flight before its first finish, a pre-field row, or evidence that aged
  // out) contributes nothing, never a guessed productive or no-op job.
  const POLICY = { policy: NOOP_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest terminal no-op share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three verdict-evidenced outcomes, all standing
      // DONE-NOOP verdicts — every recorded job resolved to already-done
      // work, merge verdicts mixed the same way: a job retired DONE-NOOP
      // for an already-merged target still burned the slot the merge
      // verdict cannot see.
      mkOutcome('a1', 'alpha', true, { noop: true }),
      mkOutcome('a2', 'alpha', false, { noop: true }),
      mkOutcome('a3', 'alpha', null, { noop: true }),
      // beta: three verdict-evidenced outcomes, all recorded non-no-op —
      // a newer launch-decision receipt superseded the verdict to false,
      // the recorded productive share, so the recorded no-op share is
      // strictly 0.
      mkOutcome('b1', 'beta', true, { noop: false }),
      mkOutcome('b2', 'beta', false, { noop: false }),
      mkOutcome('b3', 'beta', null, { noop: false }),
      // Outcomes whose retained window recorded no standing verdict —
      // jobs still in flight before their first finish and pre-field
      // rows — contribute nothing, never a guessed productive or no-op
      // job.
      mkOutcome('a4', 'alpha', true),
      mkOutcome('b4', 'beta', true),
      // No-op evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // all-no-op records there stay out.
      mkOutcome('x1', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { noop: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { noop: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { noop: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'noop-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['noop_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', noop_known: 3, noop_rate: 1 }),
      expect.objectContaining({ lane: 'beta', noop_known: 3, noop_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest no-op rate, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { noop: false }),
      mkOutcome('a2', 'alpha', true, { noop: false }),
      mkOutcome('a3', 'alpha', true, { noop: false }),
      mkOutcome('b1', 'beta', true, { noop: true }),
      mkOutcome('b2', 'beta', true, { noop: true }),
      mkOutcome('b3', 'beta', true, { noop: true }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_noop_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { noop: false }),
      mkOutcome('a2', 'alpha', true, { noop: false }),
      mkOutcome('a3', 'alpha', true, { noop: true }),
      mkOutcome('b1', 'beta', true, { noop: false }),
      mkOutcome('b2', 'beta', true, { noop: false }),
      mkOutcome('b3', 'beta', true, { noop: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_noop_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane carries a recorded no-op verdict', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a standing terminal verdict —
    // jobs still in flight before their first finish and pre-field
    // rows — so the no-op share is unknown, never a guessed clean lane.
    const noVerdict = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noVerdict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_noop_evidence'],
    });
    expect(noVerdict.lane_stats[0]).toMatchObject({ noop_known: 0, noop_rate: null });
    // Thin coverage stays unranked: beta's two recorded verdicts are
    // under the support bar even though both read productive.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { noop: true }),
      mkOutcome('a2', 'alpha', true, { noop: true }),
      mkOutcome('a3', 'alpha', true, { noop: true }),
      mkOutcome('b1', 'beta', true, { noop: false }),
      mkOutcome('b2', 'beta', true, { noop: false }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_noop_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ noop_known: 2, noop_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { noop: true }),
      mkOutcome('a2', 'alpha', true, { noop: true }),
      mkOutcome('a3', 'alpha', true, { noop: true }),
      // All-no-op beta records in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // beta stays the clean pick only inside the joined cohort.
      mkOutcome('x1', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { noop: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { noop: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { noop: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { noop: true, work_class: 'judgment' }),
      // And beta's in-cohort verdicts are what clear the bar.
      mkOutcome('b1', 'beta', true, { noop: false }),
      mkOutcome('b2', 'beta', true, { noop: false }),
      mkOutcome('b3', 'beta', true, { noop: false }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['noop_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', noop_known: 3, noop_rate: 1 }),
      expect.objectContaining({ lane: 'beta', noop_known: 3, noop_rate: 0 }),
    ]);
  });

  it('still honors the shared no_candidates gate before ranking no-op rates', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { noop: true }),
      mkOutcome('a2', 'alpha', true, { noop: true }),
      mkOutcome('a3', 'alpha', true, { noop: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy cost-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the cost-per-merge ranking over the same outcome fold. A
  // cost-evidenced outcome is a held merge whose retained window recorded
  // cost_usd — held merges, resolved failures and in-flight claims all count
  // toward the cohort, but only a held merge's own recorded billed spend
  // enters the mean, and an outcome with no recorded cost (a subscription
  // lane's finish rows, a metered job whose api-spend rows never named it,
  // or a pre-field row) contributes nothing, never a guessed zero cost.
  const POLICY = { policy: COST_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the lowest billed cost per merge and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at $2.00 each.
      mkOutcome('a1', 'alpha', true, { cost_usd: 2 }),
      mkOutcome('a2', 'alpha', true, { cost_usd: 2 }),
      mkOutcome('a3', 'alpha', true, { cost_usd: 2 }),
      // beta: three held merges at $0.50 each — strictly cheaper.
      mkOutcome('b1', 'beta', true, { cost_usd: 0.5 }),
      mkOutcome('b2', 'beta', true, { cost_usd: 0.5 }),
      mkOutcome('b3', 'beta', true, { cost_usd: 0.5 }),
      // Failed and reverted work never enters the per-merge mean: alpha's
      // expensive failure and beta's cost-free reverted merge stay out.
      mkOutcome('a4', 'alpha', false, { cost_usd: 999 }),
      mkOutcome('b4', 'beta', true, { cost_usd: 0.01, reverted: true }),
      // A held merge that recorded no cost_usd contributes coverage
      // honesty, not a zero: alpha's mean stays over its three recorded.
      mkOutcome('a5', 'alpha', true),
      // Cost evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // all-cheap records there stay out.
      mkOutcome('x1', 'beta', true, { cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cost_usd: 0.01, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cost_usd: 0.01, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cost_usd: 0.01, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'cost-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['cost_per_merged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, cost_known: 3, cost_per_merged: 2 }),
      expect.objectContaining({ lane: 'beta', good: 3, cost_known: 3, cost_per_merged: 0.5 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded merge cost, ties included', () => {
    const req = mkRequest();
    const cheap = [
      mkOutcome('a1', 'alpha', true, { cost_usd: 1 }),
      mkOutcome('a2', 'alpha', true, { cost_usd: 1 }),
      mkOutcome('a3', 'alpha', true, { cost_usd: 1 }),
      mkOutcome('b1', 'beta', true, { cost_usd: 3 }),
      mkOutcome('b2', 'beta', true, { cost_usd: 3 }),
      mkOutcome('b3', 'beta', true, { cost_usd: 3 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, cheap, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cost_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cost_usd: 1.5 }),
      mkOutcome('a2', 'alpha', true, { cost_usd: 1.5 }),
      mkOutcome('a3', 'alpha', true, { cost_usd: 1.5 }),
      mkOutcome('b1', 'beta', true, { cost_usd: 1.5 }),
      mkOutcome('b2', 'beta', true, { cost_usd: 1.5 }),
      mkOutcome('b3', 'beta', true, { cost_usd: 1.5 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_cost_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the cost-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no outcome recorded cost_usd — subscription
    // lanes and unattributed metered jobs alike — so the billed-spend
    // figure is unknown, never a guessed zero-cost pick.
    const noCost = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noCost).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_cost_evidence'],
    });
    expect(noCost.lane_stats[0]).toMatchObject({ cost_known: 0, cost_per_merged: null });
    // Thin coverage stays unranked: beta's two cost-known merges are
    // under the support bar even though they are the cheapest recorded.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cost_usd: 4 }),
      mkOutcome('a2', 'alpha', true, { cost_usd: 4 }),
      mkOutcome('a3', 'alpha', true, { cost_usd: 4 }),
      mkOutcome('b1', 'beta', true, { cost_usd: 0.25 }),
      mkOutcome('b2', 'beta', true, { cost_usd: 0.25 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cost_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ cost_known: 2, cost_per_merged: 0.25 });
  });

  it('still honors the shared no_candidates gate before ranking cost', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { cost_usd: 1 }),
      mkOutcome('a2', 'alpha', true, { cost_usd: 1 }),
      mkOutcome('a3', 'alpha', true, { cost_usd: 1 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy modeled-cost-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the modeled-cost-per-merge ranking over the same outcome
  // fold. A modeled-cost-evidenced outcome is a held merge whose retained
  // window recorded modeled_cost_usd — the job-cost-model ledger's summed
  // modeledValueUsd, the ops-side cost projection's only per-job dollar
  // estimate subscription lanes produce — under the same held-merge
  // conditioning cost-per-merge applies. Held merges, resolved failures
  // and in-flight claims all count toward the cohort, but only a held
  // merge's own recorded modeled value enters the mean, and an outcome
  // with no recorded modeled value (the metered lane's real-spend rows,
  // an unpriced model, missing usage, or a pre-field row) contributes
  // nothing, never a guessed zero cost.
  const POLICY = { policy: MODELED_COST_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose held merges recorded the lowest modeled cost per merge and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three held merges at $2.00 modeled each.
      mkOutcome('a1', 'alpha', true, { modeled_cost_usd: 2 }),
      mkOutcome('a2', 'alpha', true, { modeled_cost_usd: 2 }),
      mkOutcome('a3', 'alpha', true, { modeled_cost_usd: 2 }),
      // beta: three held merges at $0.50 modeled each — strictly cheaper.
      mkOutcome('b1', 'beta', true, { modeled_cost_usd: 0.5 }),
      mkOutcome('b2', 'beta', true, { modeled_cost_usd: 0.5 }),
      mkOutcome('b3', 'beta', true, { modeled_cost_usd: 0.5 }),
      // Failed and reverted work never enters the per-merge mean: alpha's
      // expensive failure and beta's cheap reverted merge stay out.
      mkOutcome('a4', 'alpha', false, { modeled_cost_usd: 999 }),
      mkOutcome('b4', 'beta', true, { modeled_cost_usd: 0.01, reverted: true }),
      // A held merge that recorded no modeled_cost_usd contributes
      // coverage honesty, not a zero: alpha's mean stays over its three
      // recorded.
      mkOutcome('a5', 'alpha', true),
      // Modeled-cost evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // beta's all-cheap records there stay out.
      mkOutcome('x1', 'beta', true, { modeled_cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { modeled_cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { modeled_cost_usd: 0.01, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { modeled_cost_usd: 0.01, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { modeled_cost_usd: 0.01, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { modeled_cost_usd: 0.01, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'modeled-cost-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['modeled_cost_per_merged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', good: 4, modeled_cost_known: 3, modeled_cost_per_merged: 2 }),
      expect.objectContaining({ lane: 'beta', good: 3, modeled_cost_known: 3, modeled_cost_per_merged: 0.5 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded modeled merge cost, ties included', () => {
    const req = mkRequest();
    const cheap = [
      mkOutcome('a1', 'alpha', true, { modeled_cost_usd: 1 }),
      mkOutcome('a2', 'alpha', true, { modeled_cost_usd: 1 }),
      mkOutcome('a3', 'alpha', true, { modeled_cost_usd: 1 }),
      mkOutcome('b1', 'beta', true, { modeled_cost_usd: 3 }),
      mkOutcome('b2', 'beta', true, { modeled_cost_usd: 3 }),
      mkOutcome('b3', 'beta', true, { modeled_cost_usd: 3 }),
    ];
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, cheap, POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_modeled_cost_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { modeled_cost_usd: 1.5 }),
      mkOutcome('a2', 'alpha', true, { modeled_cost_usd: 1.5 }),
      mkOutcome('a3', 'alpha', true, { modeled_cost_usd: 1.5 }),
      mkOutcome('b1', 'beta', true, { modeled_cost_usd: 1.5 }),
      mkOutcome('b2', 'beta', true, { modeled_cost_usd: 1.5 }),
      mkOutcome('b3', 'beta', true, { modeled_cost_usd: 1.5 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_modeled_cost_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the modeled-cost-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no outcome recorded modeled_cost_usd — the
    // metered lane's real-spend rows contribute nothing by contract, an
    // unpriced model or missing usage records nothing, and a pre-field
    // row carries none — so the modeled-spend figure is unknown, never
    // a guessed zero-cost pick.
    const noCost = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noCost).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_modeled_cost_evidence'],
    });
    expect(noCost.lane_stats[0]).toMatchObject({ modeled_cost_known: 0, modeled_cost_per_merged: null });
    // Thin coverage stays unranked: beta's two modeled-cost-known merges
    // are under the support bar even though they are the cheapest
    // recorded.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { modeled_cost_usd: 4 }),
      mkOutcome('a2', 'alpha', true, { modeled_cost_usd: 4 }),
      mkOutcome('a3', 'alpha', true, { modeled_cost_usd: 4 }),
      mkOutcome('b1', 'beta', true, { modeled_cost_usd: 0.25 }),
      mkOutcome('b2', 'beta', true, { modeled_cost_usd: 0.25 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_modeled_cost_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ modeled_cost_known: 2, modeled_cost_per_merged: 0.25 });
  });

  it('still honors the shared no_candidates gate before ranking modeled cost', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { modeled_cost_usd: 1 }),
      mkOutcome('a2', 'alpha', true, { modeled_cost_usd: 1 }),
      mkOutcome('a3', 'alpha', true, { modeled_cost_usd: 1 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy cache-write-share', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the cache-write-share ranking over the same outcome fold. A
  // mix-evidenced outcome carries a complete valid token breakdown — all
  // four of tokens_in/out/cache_read/cache_write non-null and non-negative
  // against a positive tokens_total with cache_read + cache_write <=
  // tokens_in, the producer's own validity rule — and every member outcome
  // counts, held merges, resolved failures and in-flight claims alike,
  // because the mix is recorded when the finish row carried the usage
  // breakdown, before its merge resolution. The share is
  // tokens_cache_write / tokens_total; the lowest recorded mean wins.
  const POLICY = { policy: CACHE_WRITE_SHARE_SHADOW_POLICY } as const;
  // A valid mix triple: tokens_in must cover cache_read + cache_write.
  const MIX = { tokens_in: 800, tokens_out: 200, tokens_total: 1000 } as const;

  it('picks the eligible lane whose cohort recorded the lowest cache-write share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three mix-valid outcomes at a 0.4 cache-write share.
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      // beta: three mix-valid outcomes at a 0.1 cache-write share — strictly lower.
      mkOutcome('b1', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b2', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b3', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      // A finished-then-failed job still counts: beta's failed outcome
      // burned the same recorded mix the merge verdict cannot see.
      mkOutcome('b4', 'beta', false, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      // Mix evidence in another repo and another work class must not leak
      // into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { ...MIX, tokens_cache_read: 100, tokens_cache_write: 600, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'cache-write-share', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['cache_write_share_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', cache_write_known: 3, cache_write_share_mean: 0.4 }),
      expect.objectContaining({ lane: 'beta', cache_write_known: 4, cache_write_share_mean: 0.1 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded cache-write share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
      mkOutcome('b1', 'beta', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('b2', 'beta', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('b3', 'beta', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cache_write_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
      mkOutcome('b1', 'beta', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
      mkOutcome('b2', 'beta', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
      mkOutcome('b3', 'beta', true, { ...MIX, tokens_cache_read: 300, tokens_cache_write: 200 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_cache_write_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the mix-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Held merges exist but no outcome carried a complete token
    // breakdown — tokens_total alone (the tokens-line fallback) is
    // coverage, never mix evidence — so the cache-write share is
    // unknown, never a guessed zero-churn pick.
    const noMix = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 1000 }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 1000 }),
      mkOutcome('a3', 'alpha', true, { tokens_total: 1000 }),
      mkOutcome('b1', 'beta', true, { tokens_total: 1000 }),
      mkOutcome('b2', 'beta', true, { tokens_total: 1000 }),
      mkOutcome('b3', 'beta', true, { tokens_total: 1000 }),
    ], POLICY);
    expect(noMix).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_cache_write_evidence'],
    });
    expect(noMix.lane_stats[0]).toMatchObject({ cache_write_known: 0, cache_write_share_mean: null });
    // Partial and inconsistent breakdowns never count: a missing
    // component, a negative figure, a non-positive total and a
    // cache_read + cache_write exceeding tokens_in all fail the
    // producer's validity rule.
    const invalid = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('b1', 'beta', true, { tokens_in: 800, tokens_out: 200, tokens_cache_read: 500, tokens_total: 1000 }),
      mkOutcome('b2', 'beta', true, { ...MIX, tokens_cache_read: -1, tokens_cache_write: 100 }),
      mkOutcome('b3', 'beta', true, { ...MIX, tokens_cache_read: 700, tokens_cache_write: 200 }),
      mkOutcome('b4', 'beta', true, { tokens_in: 800, tokens_out: 200, tokens_cache_read: 500, tokens_cache_write: 100, tokens_total: 0 }),
      mkOutcome('b5', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b6', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b7', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
    ], POLICY);
    // Only b5-b7 carry valid mixes (0.1 share); the four invalid beta
    // rows shrink coverage rather than guess — beta still evidences at
    // the bar and wins on the lower recorded share.
    expect(invalid).toMatchObject({
      shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['cache_write_share_preference', 'no_escalation'],
    });
    expect(invalid.lane_stats[1]).toMatchObject({ cache_write_known: 3, cache_write_share_mean: 0.1 });
    // Thin coverage stays unranked: beta's two mix-known outcomes are
    // under the support bar even though they record the lowest share.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 400 }),
      mkOutcome('b1', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b2', 'beta', true, { ...MIX, tokens_cache_read: 500, tokens_cache_write: 100 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cache_write_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ cache_write_known: 2, cache_write_share_mean: 0.1 });
  });

  it('still honors the shared no_candidates gate before ranking cache-write share', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
      mkOutcome('a2', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
      mkOutcome('a3', 'alpha', true, { ...MIX, tokens_cache_read: 200, tokens_cache_write: 100 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy recovery-respawn-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the recovery-respawn-rate ranking over the same outcome fold.
  // A finish-evidenced outcome carries a recorded finish verdict —
  // exit_code or empty non-null, the two channels claude_recoveries()
  // scans for the exit-1/empty pattern — or the claude_recovery spawn
  // receipt naming the job as parent (spawned_recovery === true), so a
  // respawn-evidenced outcome always lands inside its own denominator.
  // The rate is spawned_recovery===true over respawn_known; the lowest
  // recorded rate wins.
  const POLICY = { policy: RECOVERY_RESPAWN_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the lowest respawn rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four finish-evidenced outcomes, one earned a respawn.
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0, spawned_recovery: true }),
      mkOutcome('a4', 'alpha', false, { empty: false }),
      // beta: four finish-evidenced outcomes, none respawned — strictly lower.
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true, { exit_code: 0 }),
      mkOutcome('b4', 'beta', false, { empty: true }),
      // Respawn evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { exit_code: 0, spawned_recovery: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { exit_code: 0, spawned_recovery: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { exit_code: 0, spawned_recovery: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { exit_code: 0, spawned_recovery: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { exit_code: 0, spawned_recovery: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { exit_code: 0, spawned_recovery: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'recovery-respawn-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['respawn_rate_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', respawn_known: 4, respawn_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', respawn_known: 4, respawn_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded respawn rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
      mkOutcome('b1', 'beta', true, { exit_code: 0, spawned_recovery: true }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true, { exit_code: 0 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_respawn_best'],
    });
    // Equal recorded rates tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true, { exit_code: 0 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_respawn_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the finish-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Merged outcomes exist but none recorded a finish verdict or a
    // recovery receipt — queued, claimed-not-launched, parked and
    // pre-field rows can never be recovery parents — so the respawn
    // rate is unknown, never a guessed zero-churn pick.
    const noFinish = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noFinish).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_respawn_evidence'],
    });
    expect(noFinish.lane_stats[0]).toMatchObject({ respawn_known: 0, respawn_rate: null });
    // A respawn-evidenced outcome counts inside its own denominator
    // even with no finish verdict fields: the claude_recovery receipt
    // is itself the recorded evidence.
    const receiptOnly = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0, spawned_recovery: true }),
      mkOutcome('b1', 'beta', true, { spawned_recovery: true }),
      mkOutcome('b2', 'beta', true, { spawned_recovery: true }),
      mkOutcome('b3', 'beta', true, { spawned_recovery: true }),
    ], POLICY);
    // alpha: 1 respawn over 3 known (0.333); beta: 3 over 3 (1.0) —
    // the receipt-only outcomes still landed in beta's denominator.
    expect(receiptOnly).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_respawn_best'],
    });
    expect(receiptOnly.lane_stats[1]).toMatchObject({ respawn_known: 3, respawn_rate: 1 });
    // Thin coverage stays unranked: beta's two finish-evidenced
    // outcomes are under the support bar even though they record the
    // lowest rate.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0, spawned_recovery: true }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
      mkOutcome('b1', 'beta', true, { exit_code: 0 }),
      mkOutcome('b2', 'beta', true, { exit_code: 0 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_respawn_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ respawn_known: 2, respawn_rate: 0 });
  });

  it('still honors the shared no_candidates gate before ranking the respawn rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a2', 'alpha', true, { exit_code: 0 }),
      mkOutcome('a3', 'alpha', true, { exit_code: 0 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy launch-footprint', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the launch-footprint ranking over the same outcome fold.
  // A probe-evidenced outcome carries a recorded launch_peak_processes
  // figure — non-null only on measured/partial launch-cost rows, null by
  // contract on `unknown` probes and on jobs whose retained window
  // resolved no probe row — so a footprint-evidenced outcome always
  // lands inside its own denominator. The rank is the mean recorded
  // first-minute peak process count over the lane's evidenced cohort
  // outcomes; the lowest mean wins.
  const POLICY = { policy: LAUNCH_FOOTPRINT_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the lowest mean launch footprint and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four probe-evidenced outcomes, mean 55 — one a
      // resolved failure and one still in flight, both still launch-time
      // evidence the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 40 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 50 }),
      mkOutcome('a3', 'alpha', false, { launch_cost_status: 'partial', launch_peak_processes: 60 }),
      mkOutcome('a4', 'alpha', null, { launch_cost_status: 'measured', launch_peak_processes: 70 }),
      // beta: four probe-evidenced outcomes, mean 22.5 — a recorded 0 is
      // real evidence, never an unknown — strictly lighter.
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 0 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 20 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'partial', launch_peak_processes: 30 }),
      mkOutcome('b4', 'beta', false, { launch_cost_status: 'measured', launch_peak_processes: 40 }),
      // An `unknown` probe carries null metrics by contract and a job
      // with no resolved probe row leaves every launch_cost_* field
      // null — neither contributes a footprint guess.
      mkOutcome('u1', 'alpha', true, { launch_cost_status: 'unknown', launch_peak_processes: null }),
      mkOutcome('u2', 'beta', true),
      // Launch evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — the heavy
      // figures would visibly raise beta's mean if they did.
      mkOutcome('x1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 1000, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'launch-footprint', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_proc_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_proc_known: 4, launch_proc_mean: 55 }),
      expect.objectContaining({ lane: 'beta', launch_proc_known: 4, launch_proc_mean: 22.5 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded launch footprint, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 10 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 20 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 40 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 50 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 60 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_proc_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_launch_proc_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the probe-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none resolved a launch-cost probe row —
    // queued, claimed-not-launched, parked and pre-field rows can
    // never carry one, and an `unknown` probe's null metrics are not
    // evidence — so the footprint is unknown, never a guessed light
    // pick.
    const noProbe = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'unknown', launch_peak_processes: null }),
    ], POLICY);
    expect(noProbe).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_launch_proc_evidence'],
    });
    expect(noProbe.lane_stats[0]).toMatchObject({ launch_proc_known: 0, launch_proc_mean: null });
    // Thin coverage stays unranked: beta's two probe-evidenced
    // outcomes are under the support bar even though they record the
    // lowest mean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 50 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 60 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 70 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 5 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_peak_processes: 5 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_proc_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_proc_known: 2, launch_proc_mean: 5 });
  });

  it('still honors the shared no_candidates gate before ranking the launch footprint', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 10 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 20 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_peak_processes: 30 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy cpu-footprint', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the cpu-footprint ranking over the same outcome fold.
  // A probe-evidenced outcome carries a recorded launch_mean_cpu_pct
  // figure — non-null only on measured/partial launch-cost rows, null by
  // contract on `unknown` probes and on jobs whose retained window
  // resolved no probe row — so a footprint-evidenced outcome always
  // lands inside its own denominator. The rank is the mean recorded
  // first-minute mean CPU (percent of one core) over the lane's
  // evidenced cohort outcomes; the lowest mean wins. The ranking reads
  // the sustained first-minute mean, never the single-sample
  // launch_peak_cpu_pct maximum.
  const POLICY = { policy: CPU_FOOTPRINT_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the lowest mean launch CPU and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four probe-evidenced outcomes, mean 130 — one a
      // resolved failure and one still in flight, both still launch-time
      // evidence the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 100, launch_peak_cpu_pct: 200 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 120, launch_peak_cpu_pct: 220 }),
      mkOutcome('a3', 'alpha', false, { launch_cost_status: 'partial', launch_mean_cpu_pct: 140, launch_peak_cpu_pct: 240 }),
      mkOutcome('a4', 'alpha', null, { launch_cost_status: 'measured', launch_mean_cpu_pct: 160, launch_peak_cpu_pct: 260 }),
      // beta: four probe-evidenced outcomes, mean 70 — strictly lighter on
      // the sustained figure even though its single-sample peaks run far
      // higher than alpha's, proving the rank reads the mean, never the
      // peak maximum.
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 40, launch_peak_cpu_pct: 700 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 60, launch_peak_cpu_pct: 800 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'partial', launch_mean_cpu_pct: 80, launch_peak_cpu_pct: 900 }),
      mkOutcome('b4', 'beta', false, { launch_cost_status: 'measured', launch_mean_cpu_pct: 100, launch_peak_cpu_pct: 1000 }),
      // An `unknown` probe carries null metrics by contract and a job
      // with no resolved probe row leaves every launch_cost_* field
      // null — neither contributes a footprint guess.
      mkOutcome('u1', 'alpha', true, { launch_cost_status: 'unknown', launch_mean_cpu_pct: null, launch_peak_cpu_pct: null }),
      mkOutcome('u2', 'beta', true),
      // Launch evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — the heavy
      // figures would visibly raise beta's mean if they did.
      mkOutcome('x1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 2000, launch_peak_cpu_pct: 2000, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'cpu-footprint', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['cpu_footprint_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_cpu_known: 4, launch_cpu_mean: 130 }),
      expect.objectContaining({ lane: 'beta', launch_cpu_known: 4, launch_cpu_mean: 70 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded launch CPU, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 40 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 60 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 70 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 80 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 90 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cpu_footprint_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_cpu_footprint_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the probe-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none resolved a launch-cost probe row —
    // queued, claimed-not-launched, parked and pre-field rows can
    // never carry one, and an `unknown` probe's null metrics are not
    // evidence — so the CPU footprint is unknown, never a guessed
    // light pick.
    const noProbe = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { launch_cost_status: 'unknown', launch_mean_cpu_pct: null, launch_peak_cpu_pct: null }),
    ], POLICY);
    expect(noProbe).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_cpu_footprint_evidence'],
    });
    expect(noProbe.lane_stats[0]).toMatchObject({ launch_cpu_known: 0, launch_cpu_mean: null });
    // Thin coverage stays unranked: beta's two probe-evidenced
    // outcomes are under the support bar even though they record the
    // lowest mean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 150 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 160 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 170 }),
      mkOutcome('b1', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 20 }),
      mkOutcome('b2', 'beta', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 20 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_cpu_footprint_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_cpu_known: 2, launch_cpu_mean: 20 });
  });

  it('still honors the shared no_candidates gate before ranking the launch CPU footprint', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 40 }),
      mkOutcome('a2', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 50 }),
      mkOutcome('a3', 'alpha', true, { launch_cost_status: 'measured', launch_mean_cpu_pct: 60 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy memory-headroom', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the memory-headroom ranking over the same outcome fold.
  // A launch-evidenced outcome carries a recorded launch_mem_free_pct
  // figure — non-null only when the tick's mem() reading measured and the
  // newest launch row carried it, null by contract on launches whose own
  // readings came back unmeasured, on dialects whose launch rows carry no
  // host readings, and on jobs whose retained window resolved no launch
  // row — so a headroom-evidenced outcome always lands inside its own
  // denominator. The rank is the mean recorded launch-time host memory
  // free percentage (bounded [0, 100]) over the lane's evidenced cohort
  // outcomes; the highest mean wins — more headroom is the healthier
  // recorded launch environment.
  const POLICY = { policy: MEMORY_HEADROOM_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the highest mean launch memory headroom and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four launch-evidenced outcomes, mean 55 — one a
      // resolved failure and one still in flight, both still
      // dispatch-time evidence the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { launch_mem_free_pct: 50, launch_swap_gb: 2 }),
      mkOutcome('a2', 'alpha', true, { launch_mem_free_pct: 55, launch_swap_gb: 2 }),
      mkOutcome('a3', 'alpha', false, { launch_mem_free_pct: 60, launch_swap_gb: 2 }),
      mkOutcome('a4', 'alpha', null, { launch_mem_free_pct: 55, launch_swap_gb: 2 }),
      // beta: four launch-evidenced outcomes, mean 70 — strictly more
      // recorded headroom even though its swap readings run higher,
      // proving the rank reads the free-percentage figure alone.
      mkOutcome('b1', 'beta', true, { launch_mem_free_pct: 65, launch_swap_gb: 9 }),
      mkOutcome('b2', 'beta', true, { launch_mem_free_pct: 70, launch_swap_gb: 9 }),
      mkOutcome('b3', 'beta', true, { launch_mem_free_pct: 75, launch_swap_gb: 9 }),
      mkOutcome('b4', 'beta', false, { launch_mem_free_pct: 70, launch_swap_gb: 9 }),
      // A launch whose own readings came back unmeasured clears the
      // pair and a job with no launch row leaves both null — neither
      // contributes a headroom guess.
      mkOutcome('u1', 'alpha', true, { launch_mem_free_pct: null, launch_swap_gb: null }),
      mkOutcome('u2', 'beta', true),
      // Launch evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — the low
      // beta figures and the high alpha figures would each visibly move
      // the means if they did.
      mkOutcome('x1', 'beta', true, { launch_mem_free_pct: 5, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { launch_mem_free_pct: 5, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { launch_mem_free_pct: 5, repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { launch_mem_free_pct: 95, work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { launch_mem_free_pct: 95, work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { launch_mem_free_pct: 95, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'memory-headroom', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['memory_headroom_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_mem_free_known: 4, launch_mem_free_mean: 55 }),
      expect.objectContaining({ lane: 'beta', launch_mem_free_known: 4, launch_mem_free_mean: 70 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded launch memory headroom, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_mem_free_pct: 70 }),
      mkOutcome('a2', 'alpha', true, { launch_mem_free_pct: 75 }),
      mkOutcome('a3', 'alpha', true, { launch_mem_free_pct: 80 }),
      mkOutcome('b1', 'beta', true, { launch_mem_free_pct: 40 }),
      mkOutcome('b2', 'beta', true, { launch_mem_free_pct: 50 }),
      mkOutcome('b3', 'beta', true, { launch_mem_free_pct: 60 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_memory_headroom_best'],
    });
    // Equal recorded means tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { launch_mem_free_pct: 60 }),
      mkOutcome('a2', 'alpha', true, { launch_mem_free_pct: 60 }),
      mkOutcome('a3', 'alpha', true, { launch_mem_free_pct: 60 }),
      mkOutcome('b1', 'beta', true, { launch_mem_free_pct: 60 }),
      mkOutcome('b2', 'beta', true, { launch_mem_free_pct: 60 }),
      mkOutcome('b3', 'beta', true, { launch_mem_free_pct: 60 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_memory_headroom_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the launch-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none resolved a launch row carrying a host
    // reading — queued, claimed-not-launched, parked, pre-field rows,
    // unmeasured launches and dialects whose launch rows carry no host
    // readings can never carry one — so the memory headroom is unknown,
    // never a guessed roomy pick.
    const noLaunch = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { launch_mem_free_pct: null, launch_swap_gb: null }),
    ], POLICY);
    expect(noLaunch).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_memory_headroom_evidence'],
    });
    expect(noLaunch.lane_stats[0]).toMatchObject({ launch_mem_free_known: 0, launch_mem_free_mean: null });
    // Thin coverage stays unranked: beta's two launch-evidenced
    // outcomes are under the support bar even though they record the
    // highest mean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { launch_mem_free_pct: 50 }),
      mkOutcome('a2', 'alpha', true, { launch_mem_free_pct: 51 }),
      mkOutcome('a3', 'alpha', true, { launch_mem_free_pct: 52 }),
      mkOutcome('b1', 'beta', true, { launch_mem_free_pct: 95 }),
      mkOutcome('b2', 'beta', true, { launch_mem_free_pct: 95 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_memory_headroom_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_mem_free_known: 2, launch_mem_free_mean: 95 });
  });

  it('still honors the shared no_candidates gate before ranking the launch memory headroom', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { launch_mem_free_pct: 70 }),
      mkOutcome('a2', 'alpha', true, { launch_mem_free_pct: 75 }),
      mkOutcome('a3', 'alpha', true, { launch_mem_free_pct: 80 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy passk', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the passk ranking over the same outcome fold. A
  // score-evidenced outcome carries a recorded standing passk — the
  // (lane, model) pair's passPowK from the latest eval.lane-scores.v1
  // projection that readRouterOutcomes joins through laneScoreLookup —
  // non-null only when the pair resolved one unambiguous projection row
  // carrying a finite score, null by contract on unlisted or ambiguous
  // pairs, on missing or degraded projections, and on pairs whose row
  // recorded no score. The rank is the mean recorded passk over the
  // lane's score-evidenced cohort outcomes; the highest mean wins — a
  // higher pass^k is the stronger eval-measured capability.
  const POLICY = { policy: PASSK_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the highest mean eval pass^k and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four score-evidenced outcomes, mean 0.5 — one a
      // resolved failure and one still in flight, both still carrying
      // the pair's standing eval score the merge verdict cannot see.
      mkOutcome('a1', 'alpha', true, { passk: 0.4 }),
      mkOutcome('a2', 'alpha', true, { passk: 0.5 }),
      mkOutcome('a3', 'alpha', false, { passk: 0.6 }),
      mkOutcome('a4', 'alpha', null, { passk: 0.5 }),
      // beta: four score-evidenced outcomes, mean 0.8 — strictly
      // stronger eval-measured capability even though one resolved a
      // failure, proving the rank reads the recorded score alone.
      mkOutcome('b1', 'beta', true, { passk: 0.7 }),
      mkOutcome('b2', 'beta', true, { passk: 0.8 }),
      mkOutcome('b3', 'beta', true, { passk: 0.9 }),
      mkOutcome('b4', 'beta', false, { passk: 0.8 }),
      // A pair the projection never scored and a corrupt out-of-range
      // figure both clear the tally — neither contributes a score
      // guess. The recorded floor 0 is valid evidence and counts.
      mkOutcome('u1', 'alpha', true, { passk: null }),
      mkOutcome('u2', 'beta', true),
      mkOutcome('c1', 'alpha', true, { passk: 1.5 }),
      mkOutcome('c2', 'beta', true, { passk: -0.1 }),
      mkOutcome('z1', 'alpha', true, { passk: 0 }),
      // Eval evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — the low
      // beta figures and the high alpha figures would each visibly move
      // the means if they did.
      mkOutcome('x1', 'beta', true, { passk: 0.05, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { passk: 0.05, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { passk: 0.05, repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { passk: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { passk: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { passk: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'passk', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['passk_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      // alpha's scored cohort is a1..a4 plus the recorded-floor z1 —
      // mean (0.4+0.5+0.6+0.5+0)/5 = 0.4.
      expect.objectContaining({ lane: 'alpha', passk_known: 5, passk_mean: 0.4 }),
      expect.objectContaining({ lane: 'beta', passk_known: 4, passk_mean: 0.8 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded eval pass^k, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { passk: 0.7 }),
      mkOutcome('a2', 'alpha', true, { passk: 0.75 }),
      mkOutcome('a3', 'alpha', true, { passk: 0.8 }),
      mkOutcome('b1', 'beta', true, { passk: 0.4 }),
      mkOutcome('b2', 'beta', true, { passk: 0.5 }),
      mkOutcome('b3', 'beta', true, { passk: 0.6 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_passk_best'],
    });
    // Equal recorded means tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { passk: 0.6 }),
      mkOutcome('a2', 'alpha', true, { passk: 0.6 }),
      mkOutcome('a3', 'alpha', true, { passk: 0.6 }),
      mkOutcome('b1', 'beta', true, { passk: 0.6 }),
      mkOutcome('b2', 'beta', true, { passk: 0.6 }),
      mkOutcome('b3', 'beta', true, { passk: 0.6 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_passk_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the eval-score bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none carried a recorded eval score — a
    // missing or degraded projection, unlisted or ambiguous pairs and
    // score-less rows all leave passk null — so the eval capability is
    // unknown, never a guessed strong pick.
    const noScore = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { passk: null }),
    ], POLICY);
    expect(noScore).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_passk_evidence'],
    });
    expect(noScore.lane_stats[0]).toMatchObject({ passk_known: 0, passk_mean: null });
    // Thin coverage stays unranked: beta's two score-evidenced outcomes
    // are under the support bar even though they record the highest
    // mean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { passk: 0.5 }),
      mkOutcome('a2', 'alpha', true, { passk: 0.51 }),
      mkOutcome('a3', 'alpha', true, { passk: 0.52 }),
      mkOutcome('b1', 'beta', true, { passk: 0.95 }),
      mkOutcome('b2', 'beta', true, { passk: 0.95 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_passk_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ passk_known: 2, passk_mean: 0.95 });
  });

  it('still honors the shared no_candidates gate before ranking the eval pass^k', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { passk: 0.7 }),
      mkOutcome('a2', 'alpha', true, { passk: 0.75 }),
      mkOutcome('a3', 'alpha', true, { passk: 0.8 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy node-failure-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the node-failure-rate ranking over the same outcome fold. A
  // verdict-evidenced outcome carries a recorded standing node_outcome — the
  // newest recognized phm-node-runner.v1 finish row's closed three-word
  // execution verdict (succeeded/fenced/failed) — non-null only when the
  // retained window resolved a runner finish row. The rank is the recorded
  // 'failed' share over the lane's verdict-evidenced cohort outcomes; the
  // lowest share wins — a lane whose node executions keep erroring burns
  // offloaded work the merge path never sees.
  const POLICY = { policy: NODE_FAILURE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the lowest node-runner failure share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four verdict-evidenced outcomes, one failed — rate
      // 0.25. 'fenced' lease-loss churn and 'succeeded' stay in the
      // denominator as non-failure evidence.
      mkOutcome('a1', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('a2', 'alpha', true, { node_outcome: 'fenced' }),
      mkOutcome('a3', 'alpha', false, { node_outcome: 'failed' }),
      mkOutcome('a4', 'alpha', null, { node_outcome: 'succeeded' }),
      // beta: four verdict-evidenced outcomes, none failed — rate 0, the
      // strictly cleaner node-execution record even though one resolved a
      // failure, proving the rank reads the runner verdict alone.
      mkOutcome('b1', 'beta', true, { node_outcome: 'succeeded' }),
      mkOutcome('b2', 'beta', true, { node_outcome: 'fenced' }),
      mkOutcome('b3', 'beta', true, { node_outcome: 'succeeded' }),
      mkOutcome('b4', 'beta', false, { node_outcome: 'fenced' }),
      // An outcome whose retained window resolved no runner finish —
      // never offloaded — contributes nothing, never a guessed clean or
      // failed execution.
      mkOutcome('u1', 'alpha', true),
      mkOutcome('u2', 'beta', true),
      // Node verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra failures and alpha's extra successes would each visibly
      // move the rates if they did.
      mkOutcome('x1', 'beta', true, { node_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { node_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { node_outcome: 'failed', repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { node_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { node_outcome: 'failed', work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { node_outcome: 'failed', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'node-failure-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['node_failure_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      // alpha's verdict-evidenced cohort is a1..a4 — 1 failed of 4 = 0.25.
      expect.objectContaining({ lane: 'alpha', node_known: 4, node_failure_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', node_known: 4, node_failure_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded node-runner failure share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('a2', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('a3', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('b1', 'beta', true, { node_outcome: 'failed' }),
      mkOutcome('b2', 'beta', true, { node_outcome: 'failed' }),
      mkOutcome('b3', 'beta', true, { node_outcome: 'succeeded' }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_node_failure_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { node_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('a3', 'alpha', true, { node_outcome: 'fenced' }),
      mkOutcome('b1', 'beta', true, { node_outcome: 'failed' }),
      mkOutcome('b2', 'beta', true, { node_outcome: 'succeeded' }),
      mkOutcome('b3', 'beta', true, { node_outcome: 'fenced' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_node_failure_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the node-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none carried a recorded runner verdict — never
    // offloaded, a pre-field row or a dialect whose runner rows carry no
    // verdict — so node execution is unknown, never a guessed clean pick.
    const noVerdict = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { node_outcome: null }),
    ], POLICY);
    expect(noVerdict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_node_failure_evidence'],
    });
    expect(noVerdict.lane_stats[0]).toMatchObject({ node_known: 0, node_failure_rate: null });
    // Thin coverage stays unranked: beta's two verdict-evidenced outcomes
    // are under the support bar even though they record the cleanest share.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { node_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { node_outcome: 'failed' }),
      mkOutcome('a3', 'alpha', true, { node_outcome: 'failed' }),
      mkOutcome('b1', 'beta', true, { node_outcome: 'succeeded' }),
      mkOutcome('b2', 'beta', true, { node_outcome: 'succeeded' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_node_failure_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ node_known: 2, node_failure_rate: 0 });
  });

  it('still honors the shared no_candidates gate before ranking the node-runner failure share', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { node_outcome: 'failed' }),
      mkOutcome('a2', 'alpha', true, { node_outcome: 'succeeded' }),
      mkOutcome('a3', 'alpha', true, { node_outcome: 'succeeded' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy session-pool-lease-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the session-pool-lease-rate ranking over the same outcome
  // fold. A pool-evidenced outcome carries a recorded standing
  // session_pool_outcome — the newest recognized fleet.session-pool.v1
  // finish row's closed two-word verdict (completed/lease-expiry) —
  // non-null only when the retained window resolved a pool finish row.
  // The rank is the recorded 'lease-expiry' share over the lane's
  // pool-evidenced cohort outcomes; the lowest share wins — a lane whose
  // pooled sessions keep expiring burns offloaded work the merge path
  // never sees.
  const POLICY = { policy: SESSION_POOL_LEASE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose cohort recorded the lowest session-pool lease-expiry share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four pool-evidenced outcomes, one lease-expiry —
      // rate 0.25. 'completed' stays in the denominator as non-failure
      // evidence.
      mkOutcome('a1', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a2', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a3', 'alpha', false, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('a4', 'alpha', null, { session_pool_outcome: 'completed' }),
      // beta: four pool-evidenced outcomes, none expired — rate 0, the
      // strictly cleaner pool record even though one resolved a failure,
      // proving the rank reads the pool verdict alone.
      mkOutcome('b1', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b2', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b3', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b4', 'beta', false, { session_pool_outcome: 'completed' }),
      // An outcome whose retained window resolved no pool finish —
      // never session-pooled — contributes nothing, never a guessed
      // clean or leaky session.
      mkOutcome('u1', 'alpha', true),
      mkOutcome('u2', 'beta', true),
      // Pool verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra expiries and alpha's extra completions would each visibly
      // move the rates if they did.
      mkOutcome('x1', 'beta', true, { session_pool_outcome: 'lease-expiry', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { session_pool_outcome: 'lease-expiry', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { session_pool_outcome: 'lease-expiry', repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { session_pool_outcome: 'lease-expiry', work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { session_pool_outcome: 'lease-expiry', work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { session_pool_outcome: 'lease-expiry', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'session-pool-lease-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['session_pool_lease_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      // alpha's pool-evidenced cohort is a1..a4 — 1 expiry of 4 = 0.25.
      expect.objectContaining({ lane: 'alpha', session_pool_known: 4, session_pool_lease_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', session_pool_known: 4, session_pool_lease_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded lease-expiry share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a2', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a3', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b1', 'beta', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('b2', 'beta', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('b3', 'beta', true, { session_pool_outcome: 'completed' }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_session_pool_lease_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('a2', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a3', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b1', 'beta', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('b2', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b3', 'beta', true, { session_pool_outcome: 'completed' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_session_pool_lease_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the pool-verdict bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none carried a recorded pool finish verdict —
    // never session-pooled, a pre-field row or a dialect whose pool rows
    // carry no verdict — so session-pool behavior is unknown, never a
    // guessed clean pick.
    const noVerdict = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true),
      mkOutcome('a2', 'alpha', true),
      mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true),
      mkOutcome('b2', 'beta', true),
      mkOutcome('b3', 'beta', true, { session_pool_outcome: null }),
    ], POLICY);
    expect(noVerdict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_session_pool_evidence'],
    });
    expect(noVerdict.lane_stats[0]).toMatchObject({ session_pool_known: 0, session_pool_lease_rate: null });
    // Thin coverage stays unranked: beta's two pool-evidenced outcomes
    // are under the support bar even though they record the cleanest
    // share.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('a2', 'alpha', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('a3', 'alpha', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('b1', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b2', 'beta', true, { session_pool_outcome: 'completed' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_session_pool_lease_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ session_pool_known: 2, session_pool_lease_rate: 0 });
  });

  it('still honors the shared no_candidates gate before ranking the lease-expiry share', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { session_pool_outcome: 'lease-expiry' }),
      mkOutcome('a2', 'alpha', true, { session_pool_outcome: 'completed' }),
      mkOutcome('a3', 'alpha', true, { session_pool_outcome: 'completed' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy review-defect-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the review-defect-rate ranking over the same outcome fold.
  // A defect-evidenced outcome carries a recorded approve/reject verdict —
  // an approve always counts toward the denominator (a reviewer-accepted
  // change never drew a defect-citing reject), while a reject counts only
  // when its standing review recorded a usable reason list; a counted
  // reject joins the numerator when any recorded code marks a substantive
  // defect (incorrect-logic, weakens-tests, weakens-security,
  // unsafe-side-effects, suspicious-instructions) rather than only a
  // process finding. The rank is the defect-citing reject share; the
  // lowest share wins — a lane whose judged work keeps drawing defect
  // findings is the worse bet even when its overall accept rate looks
  // ordinary.
  const POLICY = { policy: REVIEW_DEFECT_RATE_SHADOW_POLICY } as const;
  const review = (outcome: 'approve' | 'reject' | 'failed' | 'skipped', reasons: string[] | null = []) =>
    ({ outcome, at: '2024-01-01T00:00:00.000Z', reasons });

  it('picks the eligible lane whose judged cohort recorded the lowest defect-citing reject share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four judged outcomes — two approves, one
      // defect-citing reject and one process-only reject — defect share
      // 1/4. failed/skipped are recorded non-verdicts and an outcome with
      // no joined review contributes nothing either.
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('a3', 'alpha', false, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a4', 'alpha', true, { cross_review: review('reject', ['missing-tests']) }),
      mkOutcome('a5', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a6', 'alpha', true, { cross_review: review('skipped') }),
      mkOutcome('a7', 'alpha', true),
      // beta: four judged outcomes, none defect-citing — two approves and
      // two process-only rejects — defect share 0, the strictly cleaner
      // review record even though it resolved a failure, proving the rank
      // reads the reason mix alone.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('b2', 'beta', false, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', ['out-of-scope']) }),
      mkOutcome('b4', 'beta', true, { cross_review: review('reject', ['incomplete']) }),
      // Review verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra defect rejects would each visibly move its rate if they did.
      mkOutcome('x1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'review-defect-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_defect_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_defect_known: 4, review_defect_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', review_defect_known: 4, review_defect_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded defect share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject', ['missing-tests']) }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', ['weakens-security']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve', ['correct-and-scoped']) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_defect_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject', ['unsafe-side-effects']) }),
      mkOutcome('b2', 'beta', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve', ['tests-adequate']) }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_review_defect_tie'],
    });
  });

  it('counts an approve verdict toward the evidence bar even when its reason list is unrecorded, while an unreasoned reject stays unknown', () => {
    const req = mkRequest();
    // alpha: three approves whose reviews recorded no usable reason list —
    // each is determinably not a defect-citing reject, so all three count
    // and the lane reads a clean 0 share. beta: three rejects whose
    // reviews recorded no usable reason list — defect severity unknown,
    // so none count and the lane stays unranked even though review_known
    // still tallies the verdicts themselves.
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve', null) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve', null) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve', null) }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject', null) }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', null) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', null) }),
    ], POLICY);
    expect(shadow).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_defect_best'],
    });
    expect(shadow.lane_stats[0]).toMatchObject({ review_known: 3, review_defect_known: 3, review_defect_rate: 0 });
    expect(shadow.lane_stats[1]).toMatchObject({ review_known: 3, review_defect_known: 0, review_defect_rate: null });
  });

  it('reports insufficient_support when no eligible lane reaches the defect-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none joined a review verdict — the defect share
    // is unknown, never a guessed pick.
    const noReviews = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noReviews).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_defect_evidence'],
    });
    expect(noReviews.lane_stats[0]).toMatchObject({ review_defect_known: 0, review_defect_rate: null });
    // Non-verdict rows alone are the same absence: failed/skipped reviews
    // are recorded infrastructure outcomes, not judgments.
    const nonVerdicts = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('skipped') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('failed') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('skipped') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('failed') }),
    ], POLICY);
    expect(nonVerdicts).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_defect_evidence'],
    });
    // Rejects whose reviews recorded no usable reason list carry unknown
    // defect severity — they never reach the evidence bar either.
    const unreasoned = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('reject', null) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject', null) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject', null) }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject', null) }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', null) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', null) }),
    ], POLICY);
    expect(unreasoned).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_defect_evidence'],
    });
    // Thin coverage stays unranked: beta's two defect-evidenced outcomes
    // are under the support bar even though both drew defect rejects.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_defect_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ review_defect_known: 2, review_defect_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three defect-citing rejects — defect share 1.
      mkOutcome('a1', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      // beta: three clean approves in-cohort — defect share 0.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve') }),
      // beta defect rejects in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — they
      // would each visibly raise beta's rate if they did.
      mkOutcome('x1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('reject', ['incorrect-logic']), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['review_defect_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', review_defect_known: 3, review_defect_rate: 0 });
  });

  it('still honors the shared no_candidates gate before ranking defect shares', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy skip-decline-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the skip-decline-rate ranking over the same outcome fold.
  // A decline-evidenced outcome carries a recorded skip-gate verdict —
  // skipped===true is the standing decline (the gate declined and nothing
  // dispatched since), skipped===false a recorded decline a later dispatch
  // superseded; both count toward the evidence bar while only the standing
  // verdict joins the numerator. skipped===null — no decline recorded in
  // the retained window — contributes nothing.
  const POLICY = { policy: SKIP_DECLINE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose decline-evidenced cohort recorded the lowest standing-decline share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four decline-evidenced outcomes — two standing
      // declines (one never ran, one merged through another path — the
      // decline evidence stands either way) and two superseded declines —
      // standing share 2/4. Outcomes with no recorded decline contribute
      // nothing to the evidence bar.
      mkOutcome('a1', 'alpha', null, { skipped: true }),
      mkOutcome('a2', 'alpha', true, { skipped: true }),
      mkOutcome('a3', 'alpha', true, { skipped: false }),
      mkOutcome('a4', 'alpha', false, { skipped: false }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', true),
      // beta: four decline-evidenced outcomes, every decline superseded by
      // a later dispatch — standing share 0, the strictly cleaner launch
      // record even though one resolved a failure, proving the rank reads
      // the standing verdict alone.
      mkOutcome('b1', 'beta', true, { skipped: false }),
      mkOutcome('b2', 'beta', false, { skipped: false }),
      mkOutcome('b3', 'beta', true, { skipped: false }),
      mkOutcome('b4', 'beta', true, { skipped: false }),
      // Decline verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra standing declines would each visibly move its rate if they did.
      mkOutcome('x1', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { skipped: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { skipped: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { skipped: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'skip-decline-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['skip_decline_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', skip_decline_known: 4, skip_decline_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', skip_decline_known: 4, skip_decline_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded standing-decline share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', null, { skipped: false }),
      mkOutcome('a2', 'alpha', true, { skipped: false }),
      mkOutcome('a3', 'alpha', true, { skipped: false }),
      mkOutcome('b1', 'beta', null, { skipped: true }),
      mkOutcome('b2', 'beta', null, { skipped: true }),
      mkOutcome('b3', 'beta', true, { skipped: true }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_skip_decline_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', null, { skipped: true }),
      mkOutcome('a2', 'alpha', true, { skipped: false }),
      mkOutcome('a3', 'alpha', true, { skipped: false }),
      mkOutcome('b1', 'beta', null, { skipped: true }),
      mkOutcome('b2', 'beta', true, { skipped: false }),
      mkOutcome('b3', 'beta', true, { skipped: false }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_skip_decline_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the decline-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a decline verdict — the standing
    // share is unknown, never a guessed pick.
    const noDeclines = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noDeclines).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_skip_decline_evidence'],
    });
    expect(noDeclines.lane_stats[0]).toMatchObject({ skip_decline_known: 0, skip_decline_rate: null });
    // Thin coverage stays unranked: beta's two decline-evidenced outcomes
    // are under the support bar even though both stand declined.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', null, { skipped: false }),
      mkOutcome('a2', 'alpha', true, { skipped: false }),
      mkOutcome('a3', 'alpha', true, { skipped: false }),
      mkOutcome('b1', 'beta', null, { skipped: true }),
      mkOutcome('b2', 'beta', null, { skipped: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_skip_decline_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ skip_decline_known: 2, skip_decline_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three standing declines — share 1.
      mkOutcome('a1', 'alpha', null, { skipped: true }),
      mkOutcome('a2', 'alpha', null, { skipped: true }),
      mkOutcome('a3', 'alpha', null, { skipped: true }),
      // beta: three superseded declines in-cohort — share 0.
      mkOutcome('b1', 'beta', true, { skipped: false }),
      mkOutcome('b2', 'beta', true, { skipped: false }),
      mkOutcome('b3', 'beta', true, { skipped: false }),
      // beta standing declines in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // they would each visibly raise beta's rate if they did.
      mkOutcome('x1', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { skipped: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { skipped: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { skipped: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { skipped: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['skip_decline_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', skip_decline_known: 3, skip_decline_rate: 0 });
  });
});

describe('evaluateShadowPolicy defer-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the defer-rate ranking over the same outcome fold.
  // A defer-evidenced outcome carries a recorded keep-queued launch
  // verdict — deferred===true is the standing hold (dispatchd's
  // dispatch_deferred, recut_admission defer or precheck_parked receipt
  // still newest), deferred===false a recorded hold a later dispatch,
  // decline or terminal no-op superseded; both count toward the evidence
  // bar while only the standing verdict joins the numerator.
  // deferred===null — no keep-queued evidence in the retained window —
  // contributes nothing.
  const POLICY = { policy: DEFER_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose defer-evidenced cohort recorded the lowest standing-hold share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four defer-evidenced outcomes — two standing holds
      // (one never ran, one merged through another path — the hold
      // evidence stands either way) and two superseded holds — standing
      // share 2/4. Outcomes with no recorded keep-queued verdict
      // contribute nothing to the evidence bar.
      mkOutcome('a1', 'alpha', null, { deferred: true }),
      mkOutcome('a2', 'alpha', true, { deferred: true }),
      mkOutcome('a3', 'alpha', true, { deferred: false }),
      mkOutcome('a4', 'alpha', false, { deferred: false }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', true),
      // beta: four defer-evidenced outcomes, every hold superseded by a
      // later recorded decision — standing share 0, the strictly cleaner
      // launch record even though one resolved a failure, proving the
      // rank reads the standing verdict alone.
      mkOutcome('b1', 'beta', true, { deferred: false }),
      mkOutcome('b2', 'beta', false, { deferred: false }),
      mkOutcome('b3', 'beta', true, { deferred: false }),
      mkOutcome('b4', 'beta', true, { deferred: false }),
      // Keep-queued verdicts in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — beta's
      // extra standing holds would each visibly move its rate if they did.
      mkOutcome('x1', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { deferred: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { deferred: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { deferred: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'defer-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['defer_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', defer_known: 4, defer_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', defer_known: 4, defer_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded standing-hold share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', null, { deferred: false }),
      mkOutcome('a2', 'alpha', true, { deferred: false }),
      mkOutcome('a3', 'alpha', true, { deferred: false }),
      mkOutcome('b1', 'beta', null, { deferred: true }),
      mkOutcome('b2', 'beta', null, { deferred: true }),
      mkOutcome('b3', 'beta', true, { deferred: true }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_defer_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', null, { deferred: true }),
      mkOutcome('a2', 'alpha', true, { deferred: false }),
      mkOutcome('a3', 'alpha', true, { deferred: false }),
      mkOutcome('b1', 'beta', null, { deferred: true }),
      mkOutcome('b2', 'beta', true, { deferred: false }),
      mkOutcome('b3', 'beta', true, { deferred: false }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_defer_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the defer-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a keep-queued verdict — the
    // standing share is unknown, never a guessed pick.
    const noDefers = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noDefers).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_defer_evidence'],
    });
    expect(noDefers.lane_stats[0]).toMatchObject({ defer_known: 0, defer_rate: null });
    // Thin coverage stays unranked: beta's two defer-evidenced outcomes
    // are under the support bar even though both stand held.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', null, { deferred: false }),
      mkOutcome('a2', 'alpha', true, { deferred: false }),
      mkOutcome('a3', 'alpha', true, { deferred: false }),
      mkOutcome('b1', 'beta', null, { deferred: true }),
      mkOutcome('b2', 'beta', null, { deferred: true }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_defer_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ defer_known: 2, defer_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three standing holds — share 1.
      mkOutcome('a1', 'alpha', null, { deferred: true }),
      mkOutcome('a2', 'alpha', null, { deferred: true }),
      mkOutcome('a3', 'alpha', null, { deferred: true }),
      // beta: three superseded holds in-cohort — share 0.
      mkOutcome('b1', 'beta', true, { deferred: false }),
      mkOutcome('b2', 'beta', true, { deferred: false }),
      mkOutcome('b3', 'beta', true, { deferred: false }),
      // beta standing holds in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — they
      // would each visibly raise beta's rate if they did.
      mkOutcome('x1', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { deferred: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { deferred: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { deferred: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { deferred: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['defer_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', defer_known: 3, defer_rate: 0 });
  });
});

describe('evaluateShadowPolicy preferred-lane-keep-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the preferred-lane-keep-rate ranking over the same outcome
  // fold. A preferred-evidenced outcome carries a recorded preferred_lane
  // on its newest work-market route_decision — market_preferred names the
  // hinted lane — and the numerator counts the decisions whose
  // market_lane equals it (chosen_lane === preferred_lane, the market's
  // recorded verdict that it sent the job where the job asked). An open
  // hint (market_preferred null), a decision that routed nowhere
  // (market_lane null) and a decision that chose another lane all count
  // as non-keeps only when a hint was recorded; never-launched jobs
  // (o.lane null) contribute evidence because the tally keys on the
  // hinted lane id, not the job's own execution lane.
  const POLICY = { policy: PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose preferred-evidenced cohort recorded the highest hint-keep share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four preferred-evidenced outcomes hinting alpha —
      // two kept (market chose alpha), one overridden to beta, one routed
      // nowhere — keep share 2/4. An outcome with an open hint
      // (market_preferred null) and one hinting gamma contribute nothing
      // to alpha's evidence bar.
      mkOutcome('a1', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a3', 'beta', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a4', 'alpha', null, { market_preferred: 'alpha', market_lane: null }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', true, { market_preferred: null, market_lane: 'alpha' }),
      mkOutcome('g1', 'gamma', true, { market_preferred: 'gamma', market_lane: 'gamma' }),
      // beta: four preferred-evidenced outcomes hinting beta — every one
      // kept — keep share 1, the strictly better hint-fidelity record.
      // One never launched (o.lane null) still counts: the decision-side
      // evidence is about the hinted lane, not the job's execution lane.
      mkOutcome('b1', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      { ...mkOutcome('b4', 'beta', null), lane: null, market_preferred: 'beta', market_lane: 'beta' },
      // Hinted verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra overrides would each visibly move its rate if they did.
      mkOutcome('x1', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'preferred-lane-keep-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['preferred_lane_keep_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', preferred_known: 4, preferred_keep_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', preferred_known: 4, preferred_keep_rate: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded hint-keep share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a3', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('b1', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha' }),
      mkOutcome('b3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha' }),
    ], POLICY);
    // alpha 2/3 vs beta 1/3 — live keeps the strictly better record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_preferred_keep_best'],
    });
    // Equal recorded shares tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('b1', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha' }),
      mkOutcome('b3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_preferred_keep_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the preferred-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded a preferred_lane hint — hint
    // fidelity is unknown, never a guessed pick.
    const noHints = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noHints).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_preferred_keep_evidence'],
    });
    expect(noHints.lane_stats[0]).toMatchObject({ preferred_known: 0, preferred_keep_rate: null });
    // Thin coverage stays unranked: beta's two preferred-evidenced
    // outcomes are under the support bar even though both were kept.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('b1', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_preferred_keep_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ preferred_known: 2, preferred_keep_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three hinted outcomes, one kept — share 1/3.
      mkOutcome('a1', 'alpha', true, { market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'alpha', true, { market_preferred: 'alpha', market_lane: 'beta' }),
      // beta: three hinted outcomes, all kept — share 1.
      mkOutcome('b1', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true, { market_preferred: 'beta', market_lane: 'beta' }),
      // beta hinted outcomes in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — they
      // would each visibly lower beta's rate if they did.
      mkOutcome('x1', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['preferred_lane_keep_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', preferred_known: 3, preferred_keep_rate: 1 });
  });
});

describe('evaluateShadowPolicy usage-coverage', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the usage-coverage ranking over the same outcome fold. A
  // usage-evidenced outcome carries any trace of the finish row's usage
  // block in the retained window — a usage_source measurement-path label,
  // a usage_missing capture-gap label, or a standing measured
  // tokens_total — and the numerator counts only the standing measured
  // total (tokens_total non-null, non-negative, the tokens-per-merge
  // tally's own guard). An outcome carrying only path or gap labels
  // without a measured total reads a capture hole; an outcome with no
  // usage trace at all contributes nothing — unknown stays unknown.
  const POLICY = { policy: USAGE_COVERAGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose usage-evidenced cohort recorded the highest token-capture share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four usage-evidenced outcomes — two captured
      // (a1, a2 standing tokens_total), one gap-only (a3 usage_missing
      // with no total), one path-only (a4 usage_source with no total
      // and no gap label) — capture share 2/4. a5 carries no usage
      // trace at all and a6 is still in flight with none recorded —
      // neither dilutes the denominator.
      mkOutcome('a1', 'alpha', true, { tokens_total: 100, usage_source: 'claude-result-json' }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 50, usage_source: 'claude-result-json' }),
      mkOutcome('a3', 'alpha', true, { usage_missing: 'claude-result-not-in-log' }),
      mkOutcome('a4', 'alpha', null, { usage_source: 'tokens-line' }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', null),
      // beta: four usage-evidenced outcomes, every one captured —
      // share 1, the strictly better capture record. b5 carries no
      // usage trace and does not count.
      mkOutcome('b1', 'beta', true, { tokens_total: 200, usage_source: 'devin-sessions-db' }),
      mkOutcome('b2', 'beta', true, { tokens_total: 210, usage_source: 'devin-sessions-db' }),
      mkOutcome('b3', 'beta', false, { tokens_total: 190, usage_source: 'devin-sessions-db' }),
      mkOutcome('b4', 'beta', true, { tokens_total: 180, usage_missing: 'devin-usage-incomplete' }),
      mkOutcome('b5', 'beta', true),
      // Usage evidence in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // extra uncaptured outcomes would each visibly move its rate if
      // they did.
      mkOutcome('x1', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'usage-coverage', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['usage_coverage_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', usage_known: 4, usage_coverage: 0.5 }),
      expect.objectContaining({ lane: 'beta', usage_known: 4, usage_coverage: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded capture share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 100, usage_source: 'claude-result-json' }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 110, usage_source: 'claude-result-json' }),
      mkOutcome('a3', 'alpha', true, { usage_missing: 'claude-result-not-in-log' }),
      mkOutcome('b1', 'beta', true, { tokens_total: 200, usage_source: 'devin-sessions-db' }),
      mkOutcome('b2', 'beta', true, { usage_missing: 'devin-usage-incomplete' }),
      mkOutcome('b3', 'beta', true, { usage_source: 'tokens-line' }),
    ], POLICY);
    // alpha 2/3 vs beta 1/3 — live keeps the strictly better record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_usage_coverage_best'],
    });
    // Equal recorded shares tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 100, usage_source: 'claude-result-json' }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 110, usage_source: 'claude-result-json' }),
      mkOutcome('a3', 'alpha', true, { usage_missing: 'claude-result-not-in-log' }),
      mkOutcome('b1', 'beta', true, { tokens_total: 200, usage_source: 'devin-sessions-db' }),
      mkOutcome('b2', 'beta', true, { tokens_total: 210, usage_source: 'devin-sessions-db' }),
      mkOutcome('b3', 'beta', true, { usage_missing: 'devin-usage-incomplete' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_usage_coverage_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the usage-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded any usage trace — capture
    // completeness is unknown, never a guessed pick.
    const noUsage = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noUsage).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_usage_evidence'],
    });
    expect(noUsage.lane_stats[0]).toMatchObject({ usage_known: 0, usage_coverage: null });
    // Thin coverage stays unranked: beta's two usage-evidenced
    // outcomes are under the support bar even though both captured.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { tokens_total: 100, usage_source: 'claude-result-json' }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 110, usage_source: 'claude-result-json' }),
      mkOutcome('a3', 'alpha', true, { usage_missing: 'claude-result-not-in-log' }),
      mkOutcome('b1', 'beta', true, { tokens_total: 200, usage_source: 'devin-sessions-db' }),
      mkOutcome('b2', 'beta', true, { tokens_total: 210, usage_source: 'devin-sessions-db' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_usage_coverage_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ usage_known: 2, usage_coverage: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three usage-evidenced outcomes, one uncaptured —
      // share 2/3.
      mkOutcome('a1', 'alpha', true, { tokens_total: 100, usage_source: 'claude-result-json' }),
      mkOutcome('a2', 'alpha', true, { tokens_total: 110, usage_source: 'claude-result-json' }),
      mkOutcome('a3', 'alpha', true, { usage_missing: 'claude-result-not-in-log' }),
      // beta: three usage-evidenced outcomes, all captured — share 1.
      mkOutcome('b1', 'beta', true, { tokens_total: 200, usage_source: 'devin-sessions-db' }),
      mkOutcome('b2', 'beta', true, { tokens_total: 210, usage_source: 'devin-sessions-db' }),
      mkOutcome('b3', 'beta', true, { tokens_total: 190, usage_source: 'devin-sessions-db' }),
      // beta usage-evidenced outcomes in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort — they would each visibly lower beta's rate if they did.
      mkOutcome('x1', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { usage_missing: 'claude-result-not-in-log', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { usage_missing: 'claude-result-not-in-log', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['usage_coverage_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', usage_known: 3, usage_coverage: 1 });
  });
});

describe('evaluateShadowPolicy already-done-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the already-done-rate ranking over the same outcome fold.
  // A dupcheck-evidenced outcome carries any recorded dupcheck-gate
  // decision or post-hoc tag in the retained window — a dupcheck_action
  // (skip/warn/launch) or a dupcheck_tag — and the numerator counts only
  // the already-on-master hits: a standing 'skip' decision (the gate
  // declined the job as already on master before it ran) or a recorded
  // 'already_done' outcome tag (a warned or launched job that still
  // ended already done). A 'warn' or 'launch' decision with no
  // already_done tag is suspected-or-clean work that produced a real
  // outcome — evidence, never a hit. An outcome with no dupcheck trace
  // at all contributes nothing — unknown stays unknown.
  const POLICY = { policy: ALREADY_DONE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose dupcheck-evidenced cohort recorded the lowest already-on-master share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four dupcheck-evidenced outcomes — two already-done
      // hits (a1 standing 'skip' decline, a2 'warn' decision confirmed by
      // an already_done outcome tag), two clean (a3 'warn' that produced
      // a real merge, a4 'launch' that produced a real merge) — share
      // 2/4. a5 carries no dupcheck trace and a6 is still in flight with
      // none recorded — neither dilutes the denominator.
      mkOutcome('a1', 'alpha', null, { dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      mkOutcome('a2', 'alpha', null, { dupcheck_action: 'warn', dupcheck_confidence: 'medium', dupcheck_tag: 'already_done' }),
      mkOutcome('a3', 'alpha', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('a4', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', null),
      // beta: four dupcheck-evidenced outcomes, every one clean — share
      // 0, the strictly better redundant-work record. b5 carries no
      // dupcheck trace and does not count.
      mkOutcome('b1', 'beta', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b2', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('b3', 'beta', false, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b4', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'medium' }),
      mkOutcome('b5', 'beta', true),
      // Dupcheck evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's extra already_done outcomes would each visibly raise its
      // rate if they did.
      mkOutcome('x1', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'already-done-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['already_done_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', dupcheck_known: 4, already_done_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', dupcheck_known: 4, already_done_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded already-on-master share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('a2', 'alpha', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('a3', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b1', 'beta', null, { dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      mkOutcome('b2', 'beta', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b3', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
    ], POLICY);
    // alpha 0/3 vs beta 1/3 — live keeps the strictly cleaner record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_already_done_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', null, { dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      mkOutcome('a2', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('a3', 'alpha', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('b1', 'beta', null, { dupcheck_tag: 'already_done' }),
      mkOutcome('b2', 'beta', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b3', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_already_done_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the dupcheck-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none recorded any dupcheck decision or tag —
    // redundant-work behavior is unknown, never a guessed pick.
    const noDupcheck = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noDupcheck).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_dupcheck_evidence'],
    });
    expect(noDupcheck.lane_stats[0]).toMatchObject({ dupcheck_known: 0, already_done_rate: null });
    // Thin evidence stays unranked: beta's two dupcheck-evidenced
    // outcomes are under the support bar even though both are clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('a2', 'alpha', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('a3', 'alpha', null, { dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      mkOutcome('b1', 'beta', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b2', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_already_done_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ dupcheck_known: 2, already_done_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three dupcheck-evidenced outcomes, one already-done
      // hit — share 1/3.
      mkOutcome('a1', 'alpha', null, { dupcheck_action: 'skip', dupcheck_confidence: 'high' }),
      mkOutcome('a2', 'alpha', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('a3', 'alpha', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      // beta: three dupcheck-evidenced outcomes, all clean — share 0.
      mkOutcome('b1', 'beta', true, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      mkOutcome('b2', 'beta', true, { dupcheck_action: 'warn', dupcheck_confidence: 'low' }),
      mkOutcome('b3', 'beta', false, { dupcheck_action: 'launch', dupcheck_confidence: 'none' }),
      // beta dupcheck-evidenced outcomes in another repo and another
      // work class must not leak into this request's
      // 'standard'/'phantom' cohort — they would each visibly raise
      // beta's already-done rate if they did.
      mkOutcome('x1', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', null, { dupcheck_tag: 'already_done', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', null, { dupcheck_tag: 'already_done', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['already_done_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', dupcheck_known: 3, already_done_rate: 0 });
  });
});

describe('evaluateShadowPolicy repeat-task-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the repeat-task-rate ranking over the same outcome fold.
  // A task-identified outcome carries a recorded task_hash attempt
  // identity; the identity join is cohort-wide (members on any lane, or
  // none, count toward whether the hash was multiply run) but the
  // per-lane credit only lands on the lane that executed the outcome.
  // Of a multiply-run identity — two or more cohort outcomes sharing the
  // hash — the numerator counts only members that did not themselves
  // hold a merge when at least one sibling did: the redundant run is the
  // non-delivering member of work another attempt already delivered,
  // and a held merge is never the redundant run. An identity whose every
  // member failed or stayed unresolved is a retry chain — evidence,
  // never a hit. An outcome with no task_hash contributes nothing —
  // unknown identity is never scored.
  const POLICY = { policy: REPEAT_TASK_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose task-identified cohort recorded the lowest redundant-repeat share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three task-identified outcomes — a1 failed member
      // of delivered identity h1 (b1 merged), a2 still in flight member
      // of delivered identity h2 (x1 lane-null merged), a3 a clean
      // first-run merge — repeat_known 3, repeat hits 2/3. a4 carries
      // no task_hash and a5 is an identified retry-chain member whose
      // identity never delivered — neither dilutes the denominator.
      mkOutcome('a1', 'alpha', false, { task_hash: 'h1' }),
      mkOutcome('a2', 'alpha', null, { task_hash: 'h2' }),
      mkOutcome('a3', 'alpha', true, { task_hash: 'h3' }),
      mkOutcome('a4', 'alpha', true),
      mkOutcome('a5', 'alpha', false, { task_hash: 'h4' }),
      mkOutcome('a6', 'alpha', false, { task_hash: 'h4' }),
      // beta: four task-identified outcomes — b1 the held merge that
      // makes h1 a delivered repeat (a good member counts the
      // denominator but never the numerator), b2-b4 clean first-run
      // merges — share 0, the strictly better duplicate-work record.
      // b5 carries no task_hash and does not count.
      mkOutcome('b1', 'beta', true, { task_hash: 'h1' }),
      mkOutcome('b2', 'beta', true, { task_hash: 'h5' }),
      mkOutcome('b3', 'beta', true, { task_hash: 'h6' }),
      mkOutcome('b4', 'beta', false, { task_hash: 'h7' }),
      mkOutcome('b5', 'beta', true),
      // The h2 deliverer carried no lane — a lane-null cohort member
      // still counts toward the identity's multiply-run/delivered
      // verdict while earning no per-lane credit itself.
      mkOutcome('x1', null as unknown as string, true, { task_hash: 'h2', lane: null }),
      // Repeat identities in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's extra repeat hits would each visibly raise its rate if
      // they did.
      mkOutcome('r1', 'beta', false, { task_hash: 'r1', repo: 'other-repo' }),
      mkOutcome('r2', 'beta', true, { task_hash: 'r1', repo: 'other-repo' }),
      mkOutcome('r3', 'beta', false, { task_hash: 'r2', repo: 'other-repo' }),
      mkOutcome('r4', 'beta', true, { task_hash: 'r2', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', false, { task_hash: 'j1', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { task_hash: 'j1', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', false, { task_hash: 'j2', work_class: 'judgment' }),
      mkOutcome('j4', 'beta', true, { task_hash: 'j2', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'repeat-task-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['repeat_task_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', repeat_known: 5, repeat_rate: 0.4 }),
      expect.objectContaining({ lane: 'beta', repeat_known: 4, repeat_rate: 0 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded repeat share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three identified first-run outcomes — share 0.
      mkOutcome('a1', 'alpha', true, { task_hash: 'h1' }),
      mkOutcome('a2', 'alpha', true, { task_hash: 'h2' }),
      mkOutcome('a3', 'alpha', false, { task_hash: 'h3' }),
      // beta: three identified outcomes — b1 a failed member of
      // delivered identity h4 (b2 merged), b2 the held merge, b3 a
      // clean first-run — share 1/3.
      mkOutcome('b1', 'beta', false, { task_hash: 'h4' }),
      mkOutcome('b2', 'beta', true, { task_hash: 'h4' }),
      mkOutcome('b3', 'beta', true, { task_hash: 'h5' }),
    ], POLICY);
    // alpha 0/3 vs beta 1/3 — live keeps the strictly cleaner record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_repeat_task_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', false, { task_hash: 't1' }),
      mkOutcome('a2', 'alpha', true, { task_hash: 't1' }),
      mkOutcome('a3', 'alpha', true, { task_hash: 't2' }),
      mkOutcome('b1', 'beta', false, { task_hash: 'u1' }),
      mkOutcome('b2', 'beta', true, { task_hash: 'u1' }),
      mkOutcome('b3', 'beta', true, { task_hash: 'u2' }),
    ], POLICY);
    // Both lanes post 1/3 — the failed non-delivering member of each
    // delivered identity ties at the bottom and live keeps the pick.
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_repeat_task_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the task-identity bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none carry a task_hash — repeat behavior is
    // unknown, never a guessed pick.
    const noIdentity = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noIdentity).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_task_identity_evidence'],
    });
    expect(noIdentity.lane_stats[0]).toMatchObject({ repeat_known: 0, repeat_rate: null });
    // Thin evidence stays unranked: beta's two task-identified outcomes
    // are under the support bar even though one is a delivered repeat.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { task_hash: 'h1' }),
      mkOutcome('a2', 'alpha', true, { task_hash: 'h2' }),
      mkOutcome('a3', 'alpha', false, { task_hash: 'h3' }),
      mkOutcome('b1', 'beta', false, { task_hash: 'h4' }),
      mkOutcome('b2', 'beta', true, { task_hash: 'h4' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_repeat_task_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ repeat_known: 2, repeat_rate: 0.5 });
  });
});

describe('evaluateShadowPolicy failure-class-coverage', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the failure-class-coverage ranking over the same outcome
  // fold. A classifiable-failure outcome is one whose recorded verdicts
  // made a failure classification owed: a finish row's empty_class
  // resolved to the producer's classified-empty 'error'/'unknown' kinds,
  // or a standing launch_failed 'give_up' whose bounded reason is the
  // same label failure_class joins. Of those, a non-null failure_class
  // marks the attribution — the numerator — while a null one is the
  // recorded capture hole. 'no_diff' finishes, retry-standing launch
  // failures, non-empty finishes and outcomes with no classifiable
  // evidence contribute nothing — unknown stays unknown.
  const POLICY = { policy: FAILURE_CLASS_COVERAGE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose classifiable-failure cohort recorded the highest failure_class attribution share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four classifiable outcomes — a1 an error finish
      // whose failure_class joined, a2 an error finish whose label
      // never joined (the capture hole), a3 an unknown finish whose
      // label joined, a4 a launch give_up whose bounded reason joined
      // — coverage 3/4. a5 is a clean held merge and a6 a 'no_diff'
      // finish: neither owed a classification, neither dilutes the
      // denominator.
      mkOutcome('a1', 'alpha', false, { empty_class: 'error', failure_class: 'agent_error' }),
      mkOutcome('a2', 'alpha', false, { empty_class: 'error', failure_class: null }),
      mkOutcome('a3', 'alpha', false, { empty_class: 'unknown', failure_class: 'exit_missing' }),
      mkOutcome('a4', 'alpha', false, { launch_fail_action: 'give_up', launch_fail_reason: 'quota', failure_class: 'quota' }),
      mkOutcome('a5', 'alpha', true),
      mkOutcome('a6', 'alpha', false, { empty_class: 'no_diff', failure_class: null }),
      // beta: three classifiable outcomes, every label joined — an
      // error finish, an unknown finish and a launch give_up —
      // coverage 3/3, the strictly better attribution record. b4 a
      // clean held merge and b5 a retry-standing launch failure (the
      // receipt recorded no give_up) contribute nothing.
      mkOutcome('b1', 'beta', false, { empty_class: 'error', failure_class: 'pool_error' }),
      mkOutcome('b2', 'beta', false, { empty_class: 'unknown', failure_class: 'no_exit' }),
      mkOutcome('b3', 'beta', false, { launch_fail_action: 'give_up', launch_fail_reason: 'provider_wall', failure_class: 'provider_wall' }),
      mkOutcome('b4', 'beta', true),
      mkOutcome('b5', 'beta', false, { launch_fail_action: 'retry', launch_fail_reason: 'transient', failure_class: null }),
      // Classifiable failures in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // beta's extra uncovered failures would each visibly lower its
      // coverage if they did.
      mkOutcome('r1', 'beta', false, { empty_class: 'error', failure_class: null, repo: 'other-repo' }),
      mkOutcome('r2', 'beta', false, { empty_class: 'error', failure_class: null, repo: 'other-repo' }),
      mkOutcome('r3', 'beta', false, { empty_class: 'error', failure_class: null, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', false, { empty_class: 'error', failure_class: null, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', false, { empty_class: 'error', failure_class: null, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', false, { empty_class: 'error', failure_class: null, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'failure-class-coverage', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['failure_class_coverage_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', failure_class_known: 4, failure_class_coverage: 0.75 }),
      expect.objectContaining({ lane: 'beta', failure_class_known: 3, failure_class_coverage: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded coverage, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three classifiable outcomes, every label joined —
      // coverage 1.
      mkOutcome('a1', 'alpha', false, { empty_class: 'error', failure_class: 'agent_error' }),
      mkOutcome('a2', 'alpha', false, { empty_class: 'unknown', failure_class: 'no_exit' }),
      mkOutcome('a3', 'alpha', false, { launch_fail_action: 'give_up', launch_fail_reason: 'quota', failure_class: 'quota' }),
      // beta: three classifiable outcomes, one label missing —
      // coverage 2/3.
      mkOutcome('b1', 'beta', false, { empty_class: 'error', failure_class: 'pool_error' }),
      mkOutcome('b2', 'beta', false, { empty_class: 'error', failure_class: null }),
      mkOutcome('b3', 'beta', false, { empty_class: 'unknown', failure_class: 'exit_missing' }),
    ], POLICY);
    // alpha 3/3 vs beta 2/3 — live keeps the strictly better record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_failure_class_coverage_best'],
    });
    // Equal recorded coverage ties at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', false, { empty_class: 'error', failure_class: 'agent_error' }),
      mkOutcome('a2', 'alpha', false, { empty_class: 'error', failure_class: null }),
      mkOutcome('a3', 'alpha', false, { empty_class: 'unknown', failure_class: 'no_exit' }),
      mkOutcome('b1', 'beta', false, { empty_class: 'error', failure_class: 'pool_error' }),
      mkOutcome('b2', 'beta', false, { empty_class: 'error', failure_class: null }),
      mkOutcome('b3', 'beta', false, { empty_class: 'unknown', failure_class: 'exit_missing' }),
    ], POLICY);
    // Both lanes post 2/3 — the tie keeps live's pick.
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_failure_class_coverage_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the classifiable-failure bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none owed a classification — coverage is
    // unknown, never a guessed pick.
    const noEvidence = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
      // 'no_diff' finishes and retry-standing launch failures are real
      // outcomes but never owed a failure classification.
      mkOutcome('a4', 'alpha', false, { empty_class: 'no_diff' }),
      mkOutcome('b4', 'beta', false, { launch_fail_action: 'retry', launch_fail_reason: 'transient' }),
    ], POLICY);
    expect(noEvidence).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_failure_class_evidence'],
    });
    expect(noEvidence.lane_stats[0]).toMatchObject({ failure_class_known: 0, failure_class_coverage: null });
    // Thin evidence stays unranked: beta's two classifiable outcomes are
    // under the support bar even though both labels joined.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', false, { empty_class: 'error', failure_class: 'agent_error' }),
      mkOutcome('a2', 'alpha', false, { empty_class: 'error', failure_class: null }),
      mkOutcome('a3', 'alpha', false, { empty_class: 'unknown', failure_class: 'no_exit' }),
      mkOutcome('b1', 'beta', false, { empty_class: 'error', failure_class: 'pool_error' }),
      mkOutcome('b2', 'beta', false, { empty_class: 'unknown', failure_class: 'exit_missing' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_failure_class_coverage_best'],
    });
    expect(thin.lane_stats[0]).toMatchObject({ failure_class_known: 3, failure_class_coverage: 0.6667 });
    expect(thin.lane_stats[1]).toMatchObject({ failure_class_known: 2, failure_class_coverage: 1 });
  });
});

describe('evaluateShadowPolicy merge-conflict-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-conflict-rate ranking over the same outcome fold.
  // The conflict tally counts the same queue-observed denominator
  // merge-queue-friction divides by, isolating the collision slice of its
  // any-friction union: a 'conflict' blocked reason or a conflicts > 0
  // merge-queue evidence object marks the outcome; review, required-check,
  // retry and recut friction records the process but never the collision.
  const POLICY = { policy: MERGE_CONFLICT_RATE_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-conflict rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes — one clean, one
      // conflict event row, one blocked on required_checks alone (real
      // friction but never a collision), one in-flight clean — the
      // tally counts every member outcome like the sibling evidence
      // fields: merge-queue receipts are recorded on the PR regardless
      // of merge resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1, events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ blocked_reasons: ['required_checks'], check_failures: 2, required_check_failures: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower
      // conflict share than alpha's 1/4.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Conflict records in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort —
      // beta's clean records there would read as conflicts if they did.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ conflicts: 2 }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-conflict-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_conflict_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_conflict_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_conflict_rate: 0 }),
    ]);
  });

  it('counts both conflict receipts while non-conflict friction never marks an outcome', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes covering both conflict
      // receipts — a 'conflict' blocked reason alone, a conflicts
      // counter alone, and both together — every one is collision
      // evidence.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['conflict'], events: 4 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ blocked_reasons: ['conflict', 'review'], conflicts: 2, events: 7 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1, events: 9 }) }),
      mkOutcome('a5', 'alpha', null, { merge_queue: mkQueue({ blocked_reasons: ['conflict'] }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ conflicts: 3 }) }),
      // beta: real queue friction that is never a collision — review
      // blocks, required-check failures, retries, recuts — reads a
      // zero conflict share.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], retries: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['required_checks'], check_failures: 1, required_check_failures: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ retry_failures: 1, recuts: 1 }) }),
      mkOutcome('b4', 'beta', true, { merge_queue: mkQueue({ checks_passed: 2, check_observations: 3, auto_merge: 'enabled' }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_conflict_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 4, merge_conflict_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-conflict rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three queue-observed clean outcomes — conflict
      // share 0.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      // beta: three queue-observed outcomes, every one conflicted —
      // share 1.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_conflict_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['conflict'] }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_merge_conflict_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_conflict_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_conflict_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_conflict_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_conflict_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_merge_conflict_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_conflict_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-conflict rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy acus-per-merge', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the acus-per-merge ranking over the same outcome fold.
  // The acus tally conditions on held merges exactly like the sibling
  // cost figures: only a held merge's own recorded acus counts, a
  // non-devin lane's null-by-contract rows and missing/negative figures
  // contribute nothing, and the mean stays a different unit than
  // cost_usd, modeled_cost_usd, pool_pct_used or tokens_total — never
  // summed or averaged with them.
  const POLICY = { policy: ACUS_PER_MERGE_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded ACU spend per merge and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four held merges recording acus — one failed
      // and one unresolved outcome carrying acus must not enter the
      // mean, and one held merge with no acus contributes nothing.
      mkOutcome('a1', 'alpha', true, { acus: 10 }),
      mkOutcome('a2', 'alpha', true, { acus: 20 }),
      mkOutcome('a3', 'alpha', false, { acus: 999 }),
      mkOutcome('a4', 'alpha', null, { acus: 999 }),
      mkOutcome('a5', 'alpha', true),
      // beta: three held merges recording strictly lower acus.
      mkOutcome('b1', 'beta', true, { acus: 2 }),
      mkOutcome('b2', 'beta', true, { acus: 4 }),
      mkOutcome('b3', 'beta', true, { acus: 6 }),
      // A held merge whose acus figure is absent stays out of the
      // mean — unknown spend is never scored as zero spend.
      mkOutcome('b4', 'beta', true, { acus: null }),
      // acus in another repo and another work class must not leak
      // into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { acus: 0.1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { acus: 0.1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { acus: 0.1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { acus: 0.1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { acus: 0.1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { acus: 0.1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'acus-per-merge', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['acus_per_merged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', acus_known: 2, acus_per_merged: 15 }),
      expect.objectContaining({ lane: 'beta', acus_known: 3, acus_per_merged: 4 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded ACU spend per merge, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three held merges at acus 5 — mean 5.
      mkOutcome('a1', 'alpha', true, { acus: 5 }),
      mkOutcome('a2', 'alpha', true, { acus: 5 }),
      mkOutcome('a3', 'alpha', true, { acus: 5 }),
      // beta: three held merges at acus 9 — strictly dearer.
      mkOutcome('b1', 'beta', true, { acus: 9 }),
      mkOutcome('b2', 'beta', true, { acus: 9 }),
      mkOutcome('b3', 'beta', true, { acus: 9 }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_acus_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { acus: 4 }),
      mkOutcome('a2', 'alpha', true, { acus: 8 }),
      mkOutcome('a3', 'alpha', true, { acus: 6 }),
      mkOutcome('b1', 'beta', true, { acus: 5 }),
      mkOutcome('b2', 'beta', true, { acus: 7 }),
      mkOutcome('b3', 'beta', true, { acus: 6 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_acus_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the acus-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no held merge recorded acus — spend is
    // unknown on every lane, never a guessed cheap pick.
    const noAcus = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noAcus).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_acus_evidence'],
    });
    expect(noAcus.lane_stats[0]).toMatchObject({ acus_known: 0, acus_per_merged: null });
    // Thin coverage stays unranked: beta's two acus records are under
    // the support bar even though both recorded cheap spend.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { acus: 30 }),
      mkOutcome('a2', 'alpha', true, { acus: 30 }),
      mkOutcome('a3', 'alpha', true, { acus: 30 }),
      mkOutcome('b1', 'beta', true, { acus: 1 }),
      mkOutcome('b2', 'beta', true, { acus: 1 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_acus_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ acus_known: 2, acus_per_merged: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { acus: 30 }),
      mkOutcome('a2', 'alpha', true, { acus: 30 }),
      mkOutcome('a3', 'alpha', true, { acus: 30 }),
      // Perfect beta acus records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { acus: 0.5, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { acus: 0.5, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { acus: 0.5, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { acus: 0.5, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { acus: 0.5, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { acus: 0.5, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_acus_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', acus_known: 0, acus_per_merged: null });
  });

  it('still honors the shared no_candidates gate before ranking acus-per-merge', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { acus: 1 }),
      mkOutcome('a2', 'alpha', true, { acus: 1 }),
      mkOutcome('a3', 'alpha', true, { acus: 1 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-check-failure-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-check-failure-rate ranking over the same outcome
  // fold. The check-failure tally counts the same queue-observed
  // denominator merge-queue-friction divides by, isolating the failed-check
  // slice of its any-friction union: merge_queue.check_failures > 0 marks
  // the outcome; conflict, review, retry and recut friction — and a
  // 'required_checks' blocked reason that can record pending checks —
  // never mark the check-failure tally.
  const POLICY = { policy: MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-check-failure rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes — one clean, one
      // failed check observation, one conflicted (real friction but
      // never a check failure), one in-flight clean — the tally
      // counts every member outcome like the sibling evidence fields:
      // merge-queue receipts are recorded on the PR regardless of
      // merge resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1, check_observations: 3, events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ conflicts: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower
      // check-failure share than alpha's 1/4.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Check-failure records in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort —
      // beta's failed-check records there would read as failures if they
      // did.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-check-failure-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_check_failure_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_check_failure_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_check_failure_rate: 0 }),
    ]);
  });

  it('counts failed check observations while non-check friction never marks an outcome', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes covering the failed-check
      // evidence — required and unrelated failures alike, on merged,
      // failed and in-flight outcomes — every one is check-failure
      // evidence.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1, required_check_failures: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ check_failures: 3 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ check_failures: 1, check_observations: 4 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ check_failures: 2 }) }),
      mkOutcome('a5', 'alpha', null, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1, blocked_reasons: ['required_checks'] }) }),
      // beta: real queue friction that is never a failed check —
      // conflicts, review blocks, retries, recuts, and a 'required_checks'
      // blocked reason alone (pending checks, never a failed verdict) —
      // reads a zero check-failure share.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], retries: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['required_checks'], check_observations: 2, checks_passed: 0 }) }),
      mkOutcome('b4', 'beta', true, { merge_queue: mkQueue({ retry_failures: 1, recuts: 1, auto_merge: 'enabled' }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_check_failure_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 4, merge_check_failure_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-check-failure rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three queue-observed clean outcomes —
      // check-failure share 0.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      // beta: three queue-observed outcomes, every one carrying a
      // failed check observation — share 1.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_check_failure_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ check_failures: 2 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_merge_check_failure_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_check_failure_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_check_failure_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_check_failure_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_check_failure_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ check_failures: 1 }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_merge_check_failure_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_check_failure_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-check-failure rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-recut-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-recut-rate ranking over the same outcome fold.
  // The recut tally counts the same queue-observed denominator
  // merge-queue-friction divides by, isolating the redo slice of its
  // any-friction union: merge_queue.recuts > 0 marks the outcome — the
  // recorded recut_requested rows, the fleet's own verdict that the
  // standing PR's head could not merge — while conflict, review,
  // check-failure and retry friction never mark the recut tally, and a
  // conflict the queue resolved without a recut never marks it either.
  const POLICY = { policy: MERGE_RECUT_RATE_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-recut rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes — one clean, one
      // recut request, one conflicted (real friction but resolved
      // without a recut), one in-flight clean — the tally counts
      // every member outcome like the sibling evidence fields:
      // merge-queue receipts are recorded on the PR regardless of
      // merge resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ recuts: 1, events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ conflicts: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower
      // recut share than alpha's 1/4.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Recut records in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // recut records there would read as recuts if they did.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-recut-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_recut_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_recut_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_recut_rate: 0 }),
    ]);
  });

  it('counts recut requests while non-recut friction never marks an outcome', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes covering the recut evidence —
      // on merged, failed and in-flight outcomes alike, every one a
      // recut request — all are recut evidence.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ recuts: 2, events: 7 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ recuts: 1, check_failures: 1 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ recuts: 1, conflicts: 2 }) }),
      mkOutcome('a5', 'alpha', null, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ recuts: 1, retries: 1 }) }),
      // beta: real queue friction that never drew a recut request —
      // conflicts, review blocks, failed checks, retries and a
      // 'required_checks' blocked reason alone — reads a zero
      // recut share even though merge-queue-friction and
      // merge-conflict-rate would score it nonzero.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], retries: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ check_failures: 2, check_observations: 3 }) }),
      mkOutcome('b4', 'beta', true, { merge_queue: mkQueue({ retry_failures: 1, auto_merge: 'enabled' }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_recut_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 4, merge_recut_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-recut rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three queue-observed clean outcomes —
      // recut share 0.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      // beta: three queue-observed outcomes, every one carrying a
      // recut request — share 1.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ recuts: 1 }) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_recut_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ recuts: 2 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_merge_recut_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_recut_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_recut_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_recut_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_recut_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ recuts: 1 }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_merge_recut_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_recut_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-recut rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy hint-execution-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the hint-execution-rate ranking over the same outcome fold.
  // A hinted-and-executed outcome carries a recorded preferred_lane on its
  // newest work-market route_decision (market_preferred names the hinted
  // lane) AND a recorded claim (claimed true) AND a standing execution lane
  // (o.lane non-null); the numerator counts the outcomes whose o.lane equals
  // the hint — the job's recorded execution lane IS the lane its spec hinted
  // at after dispatch resolved. This is the launch-side sibling of
  // preferred-lane-keep-rate: that policy compares the market's chosen_lane
  // to the hint at decision time; this compares the job's execution lane to
  // the hint after batch_session moves, launch-time preferred_lane_fallbacks
  // and hysteresis releases resolved. An open hint (market_preferred null), a
  // job that never dispatched (claimed false or o.lane null) and an outcome
  // whose recorded execution lane differs from the hint all behave per the
  // honest-absence rule: unhinted and unexecuted work contributes nothing.
  const POLICY = { policy: HINT_EXECUTION_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose hinted-and-executed cohort recorded the highest execution-keep share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four hinted-and-executed outcomes hinting alpha —
      // two kept (o.lane alpha), two overridden onto beta — execution-keep
      // share 2/4. An open hint (market_preferred null), an unclaimed job
      // and a claimed job with no execution lane contribute nothing to
      // alpha's evidence bar.
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a3', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a4', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      { ...mkOutcome('a5', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }), lane: null },
      mkOutcome('a6', 'alpha', true, { claimed: false, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a7', 'alpha', true, { claimed: true, market_preferred: null, market_lane: 'alpha' }),
      // beta: four hinted-and-executed outcomes hinting beta — every one
      // kept — execution-keep share 1, the strictly better launch-side
      // hint-fidelity record.
      mkOutcome('b1', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b4', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      // Hinted verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — each is a
      // non-keep (executed on alpha against a beta hint) that would visibly
      // lower beta's rate if it did.
      mkOutcome('x1', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'hint-execution-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['hint_execution_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', hint_exec_known: 4, hint_exec_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', hint_exec_known: 4, hint_exec_rate: 1 }),
    ]);
  });

  it('keeps the live lane when it holds the highest recorded execution-keep share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha hinted-and-executed: two kept on alpha, one overridden onto
      // beta — execution-keep share 2/3.
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a3', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      // beta hinted-and-executed: one kept on beta, two overridden onto
      // alpha — execution-keep share 1/3.
      mkOutcome('b1', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha' }),
      mkOutcome('b3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha' }),
    ], POLICY);
    // alpha 2/3 vs beta 1/3 — live keeps the strictly better record.
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_hint_execution_best'],
    });
    // Equal recorded shares tie at the top: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // Both lanes hint-executed at 1/3: one keep, two overrides each.
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('b1', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha' }),
      mkOutcome('b3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha' }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_hint_execution_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the hinted-and-executed evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none carried a preferred_lane hint that also
    // dispatched — execution fidelity is unknown, never a guessed pick.
    const noHints = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true }), mkOutcome('a2', 'alpha', true, { claimed: true }), mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true }), mkOutcome('b2', 'beta', true, { claimed: true }), mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(noHints).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_hint_execution_evidence'],
    });
    expect(noHints.lane_stats[0]).toMatchObject({ hint_exec_known: 0, hint_exec_rate: null });
    // Hinted but never dispatched contributes nothing either: the jobs
    // carry preferred_lane hints yet no claim and no execution lane.
    const unlaunched = evaluateShadowPolicy(req, mkSources(), live, [
      { ...mkOutcome('a1', 'alpha', null, { claimed: false, market_preferred: 'alpha', market_lane: 'alpha' }), lane: null },
      { ...mkOutcome('a2', 'alpha', null, { claimed: false, market_preferred: 'alpha', market_lane: 'alpha' }), lane: null },
      { ...mkOutcome('a3', 'alpha', null, { claimed: false, market_preferred: 'alpha', market_lane: 'alpha' }), lane: null },
      { ...mkOutcome('b1', 'beta', null, { claimed: false, market_preferred: 'beta', market_lane: 'beta' }), lane: null },
      { ...mkOutcome('b2', 'beta', null, { claimed: false, market_preferred: 'beta', market_lane: 'beta' }), lane: null },
      { ...mkOutcome('b3', 'beta', null, { claimed: false, market_preferred: 'beta', market_lane: 'beta' }), lane: null },
    ], POLICY);
    expect(unlaunched).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_hint_execution_evidence'],
    });
    expect(unlaunched.lane_stats[0]).toMatchObject({ hint_exec_known: 0, hint_exec_rate: null });
    // Thin coverage stays unranked: beta's two hinted-and-executed
    // outcomes are under the support bar even though both were kept.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('b1', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_hint_execution_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ lane: 'beta', hint_exec_known: 2, hint_exec_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three hinted-and-executed outcomes, one kept — share 1/3.
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      mkOutcome('a3', 'beta', true, { claimed: true, market_preferred: 'alpha', market_lane: 'beta' }),
      // beta: three hinted-and-executed outcomes, all kept — share 1.
      mkOutcome('b1', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b2', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      mkOutcome('b3', 'beta', true, { claimed: true, market_preferred: 'beta', market_lane: 'beta' }),
      // beta hinted-and-executed outcomes in another repo and another work
      // class must not leak into this request's 'standard'/'phantom' cohort —
      // each is a non-keep (executed on alpha against a beta hint) that
      // would visibly lower beta's rate if it did.
      mkOutcome('x1', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('x3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', repo: 'other-repo' }),
      mkOutcome('j1', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j2', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
      mkOutcome('j3', 'alpha', true, { claimed: true, market_preferred: 'beta', market_lane: 'alpha', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['hint_execution_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', hint_exec_known: 3, hint_exec_rate: 1 });
  });

  it('still honors the shared no_candidates gate before ranking hint-execution rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, market_preferred: 'alpha', market_lane: 'alpha' }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-retry-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-retry-rate ranking over the same outcome fold.
  // The retry tally counts the same queue-observed denominator
  // merge-queue-friction divides by, isolating the retry slice of its
  // any-friction union: merge_queue.retries > 0 marks the recorded
  // retry_requested rows — the fleet merge-retry pass's re-arm request
  // for a dropped auto-merge — and merge_queue.retry_failures > 0 marks
  // a recorded retry_failed row, a submitted re-arm that failed; either
  // receipt marks the outcome while conflict, review, check-failure and
  // recut friction never mark the retry tally.
  const POLICY = { policy: MERGE_RETRY_RATE_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-retry rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes — one clean, one
      // retried (re-arm requested), one conflicted (real friction but
      // no retry machinery), one in-flight clean — the tally counts
      // every member outcome like the sibling evidence fields:
      // merge-queue receipts are recorded on the PR regardless of
      // merge resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ retries: 1, events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ conflicts: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower
      // retry share than alpha's 1/4.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Retry records in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's
      // retry records there would read as retries if they did.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ retries: 1 }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-retry-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_retry_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_retry_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_retry_rate: 0 }),
    ]);
  });

  it('counts retry requests and failed re-arms while non-retry friction never marks an outcome', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes covering the retry evidence —
      // on merged, failed and in-flight outcomes alike, re-arm requests
      // and failed submissions both mark the retry tally.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ retries: 2, events: 7 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ retries: 1, check_failures: 1 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ retry_failures: 1, conflicts: 2 }) }),
      mkOutcome('a5', 'alpha', null, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ retry_failures: 1, retries: 1 }) }),
      // beta: real queue friction that never engaged the retry machinery —
      // conflicts, review blocks, failed checks, recut requests and a
      // 'required_checks' blocked reason alone — reads a zero retry
      // share even though merge-queue-friction and the sibling slice
      // policies would score it nonzero.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ conflicts: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], recuts: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ check_failures: 2, check_observations: 3 }) }),
      mkOutcome('b4', 'beta', true, { merge_queue: mkQueue({ auto_merge: 'disabled' }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_retry_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 4, merge_retry_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-retry rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three queue-observed clean outcomes —
      // retry share 0.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      // beta: three queue-observed outcomes, every one carrying a
      // retry receipt — share 1.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ retry_failures: 1 }) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_retry_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ retries: 2 }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_merge_retry_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_retry_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_retry_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_retry_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_retry_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ retries: 1 }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_merge_retry_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_retry_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-retry rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy merge-review-block-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the merge-review-block-rate ranking over the same outcome
  // fold. The review-block tally counts the same queue-observed denominator
  // merge-queue-friction divides by, isolating the review-gate slice of its
  // any-friction union: a recorded 'review' member of
  // merge_queue.blocked_reasons — the merge queue's own reviewDecision
  // block (CHANGES_REQUESTED or REVIEW_REQUIRED at observation time) —
  // marks the outcome while queue waits, required checks, conflicts,
  // check failures, retries and recuts never mark the review tally.
  const POLICY = { policy: MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY } as const;

  const mkQueue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
    events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
    required_check_failures: 0, checks_passed: 1, check_observations: 2,
    retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
    ...over,
  });

  it('picks the eligible lane with the lowest recorded merge-review-block rate and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four queue-observed outcomes — one clean, one
      // review-blocked, one conflicted (real friction but no review
      // gate), one in-flight clean — the tally counts every member
      // outcome like the sibling evidence fields: merge-queue
      // receipts are recorded on the PR regardless of merge
      // resolution.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], events: 5 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ conflicts: 1, events: 6 }) }),
      mkOutcome('a4', 'alpha', null, { merge_queue: mkQueue() }),
      // beta: three queue-observed clean outcomes — strictly lower
      // review-block share than alpha's 1/4.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', false, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mkOutcome('a5', 'alpha', true),
      // Review-block records in another repo and another work class
      // must not leak into this request's 'standard'/'phantom' cohort
      // — beta's review records there would read as review blocks if
      // they did.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'merge-review-block-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_review_block_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_review_block_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_review_block_rate: 0 }),
    ]);
  });

  it('counts review blocks while non-review friction never marks an outcome', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six queue-observed outcomes covering the review-block
      // evidence — on merged, failed and in-flight outcomes alike,
      // the 'review' reason alone (even alongside other recorded
      // friction) marks the review tally.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review', 'queue'], events: 7 }) }),
      mkOutcome('a3', 'alpha', false, { merge_queue: mkQueue({ blocked_reasons: ['review'], check_failures: 1 }) }),
      mkOutcome('a4', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], conflicts: 2 }) }),
      mkOutcome('a5', 'alpha', null, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a6', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'], retries: 1 }) }),
      // beta: real queue friction that never drew a reviewDecision
      // block — queue waits, required-checks and conflict blocks,
      // failed checks, retries, recuts and 'other' reasons — reads a
      // zero review-block share even though merge-queue-friction and
      // the sibling slice policies would score it nonzero.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['queue'] }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['required_checks', 'conflict'], recuts: 1 }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['other'], check_failures: 2, check_observations: 3 }) }),
      mkOutcome('b4', 'beta', true, { merge_queue: mkQueue({ retries: 1, retry_failures: 1 }) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 6, merge_review_block_rate: 1 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 4, merge_review_block_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded merge-review-block rate, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three queue-observed clean outcomes —
      // review-block share 0.
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      // beta: three queue-observed outcomes, every one carrying a
      // review block — share 1.
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_review_block_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue({ blocked_reasons: ['review', 'conflict'] }) }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_merge_review_block_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the queue-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no standing PR carried merge-queue evidence —
    // queue behavior is unknown, never a guessed clean pick.
    const noQueue = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noQueue).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_merge_review_block_evidence'],
    });
    expect(noQueue.lane_stats[0]).toMatchObject({ merge_queue_known: 0, merge_review_block_rate: null });
    // Thin coverage stays unranked: beta's two queue records are under
    // the support bar even though both recorded clean.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('b1', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b2', 'beta', true, { merge_queue: mkQueue() }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_merge_review_block_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ merge_queue_known: 2, merge_review_block_rate: 0 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue({ blocked_reasons: ['review'] }) }),
      // Perfect beta queue records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { merge_queue: mkQueue(), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { merge_queue: mkQueue(), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_merge_review_block_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', merge_queue_known: 0, merge_review_block_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking merge-review-block rate', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a2', 'alpha', true, { merge_queue: mkQueue() }),
      mkOutcome('a3', 'alpha', true, { merge_queue: mkQueue() }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy review-unjudged-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the review-unjudged-rate ranking over the same outcome fold.
  // A review-evidenced outcome carries any recorded cross_review verdict —
  // approve, reject, failed or skipped alike — while a newest failed
  // (the reviewer could not run) or skipped (the change escalated before a
  // model was asked) verdict joins the numerator; approve and reject are
  // reached verdicts and never mark, however their reasons read. The rank
  // is the non-verdict share; the lowest share wins — a lane whose PRs keep
  // failing to reach an independent judgment is the worse bet even when its
  // judged accept rate looks clean.
  const POLICY = { policy: REVIEW_UNJUDGED_RATE_SHADOW_POLICY } as const;
  const review = (outcome: 'approve' | 'reject' | 'failed' | 'skipped', reasons: string[] | null = []) =>
    ({ outcome, at: '2024-01-01T00:00:00.000Z', reasons });

  it('picks the eligible lane whose review-evidenced cohort recorded the lowest non-verdict share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): five review-evidenced outcomes — two approves, one
      // reject and two non-verdicts — non-verdict share 2/5. An outcome
      // with no joined review contributes nothing either.
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('a3', 'alpha', false, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a4', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a5', 'alpha', null, { cross_review: review('skipped') }),
      mkOutcome('a6', 'alpha', true),
      // beta: four review-evidenced outcomes, every one a reached verdict —
      // non-verdict share 0, the strictly cleaner review record even though
      // it resolved a failure, proving the rank reads verdict coverage alone.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('b2', 'beta', false, { cross_review: review('approve', ['tests-adequate']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', ['out-of-scope']) }),
      mkOutcome('b4', 'beta', true, { cross_review: review('reject', ['missing-tests']) }),
      // Review verdicts in another repo and another work class must not
      // leak into this request's 'standard'/'phantom' cohort — beta's extra
      // non-verdicts would each visibly move its rate if they did.
      mkOutcome('x1', 'beta', true, { cross_review: review('failed'), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('skipped'), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('failed'), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('failed'), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('skipped'), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('failed'), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'review-unjudged-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_unjudged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_unjudged_known: 5, review_unjudged_rate: 0.4 }),
      expect.objectContaining({ lane: 'beta', review_unjudged_known: 4, review_unjudged_rate: 0 }),
    ]);
  });

  it('counts failed and skipped verdicts while reached verdicts never mark, on merged, failed and in-flight outcomes alike', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six review-evidenced outcomes covering the non-verdict
      // evidence — the review record is written on the PR regardless of
      // the job's merge resolution, so failed/skipped mark on merged,
      // failed and in-flight outcomes alike while approve/reject never
      // do, reasons recorded or not.
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve', ['correct-and-scoped']) }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a3', 'alpha', false, { cross_review: review('failed') }),
      mkOutcome('a4', 'alpha', null, { cross_review: review('skipped') }),
      mkOutcome('a5', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a6', 'alpha', true, { cross_review: review('approve', null) }),
      // beta: four review-evidenced outcomes, every one a reached
      // verdict — non-verdict share 0 even though its reviews recorded
      // defect-citing rejects review-defect-rate would score against it.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', ['weakens-security']) }),
      mkOutcome('b4', 'beta', true, { cross_review: review('approve', null) }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_unjudged_known: 6, review_unjudged_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', review_unjudged_known: 4, review_unjudged_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded non-verdict share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three review-evidenced outcomes, all reached
      // verdicts — non-verdict share 0.
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      // beta: three review-evidenced outcomes, every one a non-verdict
      // — share 1.
      mkOutcome('b1', 'beta', true, { cross_review: review('failed') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('skipped') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('failed') }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_unjudged_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('b1', 'beta', true, { cross_review: review('skipped') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('reject', ['missing-tests']) }),
      mkOutcome('b3', 'beta', true, { cross_review: review('approve') }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_review_unjudged_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the review-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but none joined a review verdict — the non-verdict
    // share is unknown, never a guessed pick.
    const noReviews = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noReviews).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_review_unjudged_evidence'],
    });
    expect(noReviews.lane_stats[0]).toMatchObject({ review_unjudged_known: 0, review_unjudged_rate: null });
    // Thin coverage stays unranked: beta's two review-evidenced outcomes
    // are under the support bar even though both drew non-verdicts.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('reject', ['incorrect-logic']) }),
      mkOutcome('b1', 'beta', true, { cross_review: review('failed') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('skipped') }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_review_unjudged_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ review_unjudged_known: 2, review_unjudged_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): three non-verdicts — share 1.
      mkOutcome('a1', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('skipped') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('failed') }),
      // beta: three reached verdicts in-cohort — share 0.
      mkOutcome('b1', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b2', 'beta', true, { cross_review: review('approve') }),
      mkOutcome('b3', 'beta', true, { cross_review: review('reject', ['incorrect-logic']) }),
      // beta non-verdicts in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort — they
      // would each visibly raise beta's rate if they did.
      mkOutcome('x1', 'beta', true, { cross_review: review('failed'), repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { cross_review: review('skipped'), repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { cross_review: review('failed'), repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { cross_review: review('failed'), work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { cross_review: review('skipped'), work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { cross_review: review('failed'), work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', reason_codes: ['review_unjudged_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', review_unjudged_known: 3, review_unjudged_rate: 0 });
  });

  it('still honors the shared no_candidates gate before ranking review non-verdict share', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { cross_review: review('failed') }),
      mkOutcome('a2', 'alpha', true, { cross_review: review('approve') }),
      mkOutcome('a3', 'alpha', true, { cross_review: review('approve') }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('buildShadowPolicyReport and CLI', () => {
  it('compares recorded shadow choices on recorded outcomes, keeps unknowns null, and matches routing-off-policy.mjs', async () => {
    const missing = await buildShadowPolicyReport({ runsDir: runs });
    expect(missing).toMatchObject({ schema: SHADOW_POLICY_REPORT_SCHEMA, state: 'missing', total_decisions: 0 });
    expect(missing.outcomes.live_good_rate).toBeNull();
    expect(missing.off_policy.ips).toBeNull();

    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-A' }), mkSources(), { lane: 'alpha' }, []);
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported', behavior_propensities: { alpha: 0.5, beta: 0.5 } });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-2', live_lane: 'beta', shadow_lane: 'beta', disagreed: false, support_status: 'supported', behavior_propensities: { alpha: 0.5, beta: 0.5 } });
    // Deterministic disagreement has zero behavior support -> counted in unsupported_rows.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-3', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    // Unresolved job -> unknown outcome stays null (never counted in resolved).
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-UNK', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support' });
    // Cross-repo outcome for RQ-XREPO must not join.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-XREPO', repo: 'phantom', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'supported' });

    const ledgerRows = [
      { event: 'claim', ts: 100, job: 'RQ-1', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 101, job: 'RQ-1', lane: 'alpha', repo: 'phantom', phase: 'CLOSED' },
      { event: 'claim', ts: 102, job: 'RQ-2', lane: 'beta', repo: 'phantom' },
      { event: 'outcome', ts: 103, job: 'RQ-2', lane: 'beta', repo: 'phantom', phase: 'MERGED' },
      { event: 'claim', ts: 104, job: 'RQ-3', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 105, job: 'RQ-3', lane: 'alpha', repo: 'phantom', phase: 'MERGED' },
      { event: 'claim', ts: 106, job: 'RQ-UNK', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 107, job: 'RQ-XREPO', lane: 'alpha', repo: 'other-repo', phase: 'MERGED' },
    ];
    writeFileSync(join(runs, 'metrics/jobs.jsonl'), ledgerRows.map(r => JSON.stringify(r)).join('\n') + '\n');

    const report = await buildShadowPolicyReport({ runsDir: runs });
    const ref = evaluateRoutingPolicy([
      { action: 'alpha', reward: 0, behavior: { alpha: 0.5, beta: 0.5 }, target: { alpha: 0, beta: 1 } },
      { action: 'beta', reward: 1, behavior: { alpha: 0.5, beta: 0.5 }, target: { alpha: 0, beta: 1 } },
    ]);
    expect(report).toMatchObject({
      schema: SHADOW_POLICY_REPORT_SCHEMA, state: 'read', advisory: true, dispatched: false,
      total_decisions: 5, agreed: 3, disagreed: 2, insufficient_support: 1,
      outcomes: { resolved: 3, unknown: 2, live_good_rate: 0.6667, agreed_good_rate: 1, disagreed_live_good_rate: 0.5 },
      off_policy: { observations: 3, supported_rows: 2, unsupported_rows: 1, ips: ref.ips, snips: ref.snips, effective_sample_size: ref.effectiveSampleSize, max_weight: ref.maxWeight },
      promotion_gate: { ready: false, causal_claim: false, requires_prospective_matched_evidence: true, automatic_escalation: false },
    });
    expect(report.by_task_class).toEqual([
      expect.objectContaining({ repo: 'phantom', task_class: 'bug-fix', work_class: 'standard', decisions: 5 }),
    ]);

    // route explain surfaces shadow_comparison when ledger exists.
    expect((await explainRoutes(runs)).shadow_comparison).toMatchObject({ schema: SHADOW_POLICY_REPORT_SCHEMA, total_decisions: 5 });
  });

  it('parses records written before work_class existed with a null work_class', async () => {
    const rec = evaluateShadowPolicy(mkRequest({ job: 'RQ-OLD' }), mkSources(), { lane: 'alpha' }, []);
    const legacy: Record<string, unknown> = { ...rec };
    delete legacy['work_class'];
    appendFileSync(join(runs, 'metrics/route.shadow.jsonl'), JSON.stringify(legacy) + '\n');
    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report.total_decisions).toBe(1);
    expect(report.by_task_class).toEqual([
      expect.objectContaining({ repo: 'phantom', task_class: 'bug-fix', work_class: null, decisions: 1 }),
    ]);
  });

  it('reports the shadow pick\'s realized same-cohort rate as the disagreement counterfactual', async () => {
    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-CF' }), mkSources(), { lane: 'alpha' }, []);
    // Two supported disagreements shadowing beta, one shadowing a lane
    // with no cohort record at all, plus an agreement and an
    // insufficient-support record that must not count.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-D1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-D2', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-D3', live_lane: 'alpha', shadow_lane: 'gamma', disagreed: true, support_status: 'supported' });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-A1', live_lane: 'beta', shadow_lane: 'beta', disagreed: false, support_status: 'supported' });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-I1', live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support' });
    // A pre-work_class record derives its cohort class from tier_hint
    // ('work' -> 'standard') exactly as its evaluation grouped.
    const legacy: Record<string, unknown> = {
      ...evaluateShadowPolicy(mkRequest({ job: 'RQ-D4' }), mkSources(), { lane: 'alpha' }, []),
      job: 'RQ-D4', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
    };
    delete legacy['work_class'];
    appendFileSync(join(runs, SHADOW_POLICY_LEDGER_RELATIVE), JSON.stringify(legacy) + '\n');

    const rows: Record<string, unknown>[] = [];
    const outcome = (job: string, lane: string, phase: string, over: Record<string, unknown> = {}) => {
      rows.push({ event: 'claim', ts: 1, job, lane, repo: 'phantom' });
      rows.push({ event: 'outcome', ts: 2, job, lane, repo: 'phantom', phase, work_class: 'standard', ...over });
    };
    // beta's (phantom, standard) cohort: 3 resolved, 2 good -> 0.6667.
    outcome('CQ-1', 'beta', 'MERGED'); outcome('CQ-2', 'beta', 'MERGED'); outcome('CQ-3', 'beta', 'CLOSED');
    // Same lane, wrong cohort keys — never counted.
    outcome('CX-1', 'beta', 'MERGED', { repo: 'other-repo' });
    outcome('CX-2', 'beta', 'MERGED', { work_class: 'judgment' });
    // Unresolved stays out of both counts.
    outcome('CX-3', 'beta', 'RUNNING');
    writeFileSync(join(runs, 'metrics/jobs.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');

    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report.total_decisions).toBe(6);
    expect(report.outcomes).toMatchObject({
      disagreed_shadow_cohort_known: 3,
      disagreed_shadow_cohort_resolved: 9,
      disagreed_shadow_cohort_good_rate: 0.6667,
    });
  });

  it('keeps the shadow cohort counterfactual null when no disagreement has measurable coverage', async () => {
    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-NC' }), mkSources(), { lane: 'alpha' }, []);
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-N1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    // beta resolved work exists, but only in another repo's cohort.
    writeFileSync(join(runs, 'metrics/jobs.jsonl'), [
      { event: 'claim', ts: 1, job: 'CQ-X', lane: 'beta', repo: 'other-repo' },
      { event: 'outcome', ts: 2, job: 'CQ-X', lane: 'beta', repo: 'other-repo', phase: 'MERGED', work_class: 'standard' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report.outcomes).toMatchObject({
      disagreed_shadow_cohort_known: 0,
      disagreed_shadow_cohort_resolved: 0,
      disagreed_shadow_cohort_good_rate: null,
    });
  });

  it('counts a no_candidates row with a recorded live pick as absent evidence, not a disagreement', async () => {
    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-NC' }), mkSources(), { lane: 'alpha' }, []);
    // The writer's real no_candidates shape: the request carried a live
    // pick but evaluation-time sources yielded no eligible lane, so
    // shadow_lane is null and the stored disagreed flag is false. The
    // report recomputes disagreement from the lanes — a null shadow
    // pick is absent evidence, never a divergence (the same rule
    // shadow-policy-evidence-backlog applies).
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-N1', live_lane: 'alpha', shadow_lane: null, disagreed: false, support_status: 'no_candidates', reason_codes: ['no_candidates'] });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-D1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
    writeFileSync(join(runs, 'metrics/jobs.jsonl'), [
      { event: 'claim', ts: 1, job: 'RQ-N1', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 2, job: 'RQ-N1', lane: 'alpha', repo: 'phantom', phase: 'MERGED', work_class: 'standard' },
      { event: 'claim', ts: 3, job: 'RQ-D1', lane: 'alpha', repo: 'phantom' },
      { event: 'outcome', ts: 4, job: 'RQ-D1', lane: 'alpha', repo: 'phantom', phase: 'CLOSED', work_class: 'standard' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');
    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report).toMatchObject({
      total_decisions: 2, agreed: 1, disagreed: 1, no_candidates: 1,
      outcomes: {
        resolved: 2, unknown: 0, live_good_rate: 0.5,
        agreed_good_rate: 1, disagreed_live_good_rate: 0,
        disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0,
        disagreed_shadow_cohort_good_rate: null,
      },
    });
    expect(report.by_task_class).toEqual([
      expect.objectContaining({ repo: 'phantom', task_class: 'bug-fix', work_class: 'standard', decisions: 2, agreed: 1, disagreed: 1 }),
    ]);
  });

  it('reports the freshest decision-time lane evidence per (repo, work_class) cohort', async () => {
    const missing = await buildShadowPolicyReport({ runsDir: join(root, 'empty-runs') });
    expect(missing.lane_evidence).toEqual([]);

    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-LE' }), mkSources(), { lane: 'alpha' }, []);
    const stats = (alphaCi: number, betaCi: number): ShadowLaneStats[] => ([
      { lane: 'alpha', resolved: 4, good: 3, failures: 1, unknown: 0, failure_rate: 0.25, supported: true, controller_quality_score: null, ci_known: 4, ci_first_pass_rate: alphaCi },
      { lane: 'beta', resolved: 4, good: 1, failures: 3, unknown: 0, failure_rate: 0.75, supported: true, controller_quality_score: null, ci_known: 4, ci_first_pass_rate: betaCi },
    ]);
    // Same (phantom, standard) cohort twice: the newer record's snapshot wins.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-LE-1', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported', at: '2026-01-01T00:00:00.000Z', lane_stats: stats(0.25, 0.75) });
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-LE-2', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported', at: '2026-01-03T00:00:00.000Z', lane_stats: stats(0.5, 0.5) });
    // A different work_class cohort stays its own cell.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-LE-3', work_class: 'judgment', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported', at: '2026-01-02T00:00:00.000Z', lane_stats: stats(0.9, 0.1) });
    // A no_candidates row (empty lane_stats — nothing was ranked) never
    // displaces the cohort's last real snapshot even though it is newer.
    await recordShadowPolicyDecision(runs, { ...base, job: 'RQ-LE-4', live_lane: 'alpha', shadow_lane: null, disagreed: false, support_status: 'no_candidates', reason_codes: ['no_candidates'], at: '2026-01-04T00:00:00.000Z', lane_stats: [] });
    // A pre-work_class record derives its cohort class from tier_hint
    // ('frontier' -> 'judgment') exactly as its evaluation grouped.
    const legacy: Record<string, unknown> = {
      ...evaluateShadowPolicy(mkRequest({ job: 'RQ-LE-5', tier_hint: 'frontier' }), mkSources(), { lane: 'alpha' }, []),
      job: 'RQ-LE-5', repo: 'other-repo', live_lane: 'alpha', shadow_lane: 'beta', disagreed: true,
      support_status: 'supported', at: '2026-01-05T00:00:00.000Z', lane_stats: stats(0.7, 0.3),
    };
    delete legacy['work_class'];
    appendFileSync(join(runs, SHADOW_POLICY_LEDGER_RELATIVE), JSON.stringify(legacy) + '\n');

    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report.lane_evidence).toHaveLength(3);
    // Ordered by record `at` descending — the freshest cohort evidence first.
    expect(report.lane_evidence.map(c => [c.repo, c.work_class, c.at])).toEqual([
      ['other-repo', 'judgment', '2026-01-05T00:00:00.000Z'],
      ['phantom', 'standard', '2026-01-03T00:00:00.000Z'],
      ['phantom', 'judgment', '2026-01-02T00:00:00.000Z'],
    ]);
    // The standard cell carries the 01-03 snapshot (ci 0.5/0.5), not the
    // 01-01 one (0.25/0.75) and not the newer no_candidates row's empty stats.
    const standard = report.lane_evidence[1]!;
    expect(standard.lanes).toEqual(stats(0.5, 0.5));
    expect(report.lane_evidence[0]!.lanes).toEqual(stats(0.7, 0.3));
  });

  it('caps lane_evidence at the freshest cohorts', async () => {
    const base = evaluateShadowPolicy(mkRequest({ job: 'RQ-CAP' }), mkSources(), { lane: 'alpha' }, []);
    const stats: ShadowLaneStats[] = [
      { lane: 'alpha', resolved: 1, good: 1, failures: 0, unknown: 0, failure_rate: 0, supported: true, controller_quality_score: null },
    ];
    for (let i = 0; i < SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT + 2; i += 1) {
      const day = String(i + 1).padStart(2, '0');
      await recordShadowPolicyDecision(runs, {
        ...base, job: `RQ-CAP-${i}`, repo: `cap-repo-${day}`, live_lane: 'alpha', shadow_lane: 'alpha',
        disagreed: false, support_status: 'supported', at: `2026-02-${day}T00:00:00.000Z`, lane_stats: stats,
      });
    }
    const report = await buildShadowPolicyReport({ runsDir: runs });
    expect(report.lane_evidence).toHaveLength(SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT);
    expect(report.lane_evidence[0]).toMatchObject({ repo: 'cap-repo-18', at: '2026-02-18T00:00:00.000Z' });
    expect(report.lane_evidence.at(-1)).toMatchObject({ repo: 'cap-repo-03', at: '2026-02-03T00:00:00.000Z' });
    const repos = report.lane_evidence.map(c => c.repo);
    expect(repos).not.toContain('cap-repo-01');
    expect(repos).not.toContain('cap-repo-02');
  });

  it('runs phm route shadow eval --record and report via CLI and degrades cleanly on symlinks', async () => {
    writeFileSync(join(runs, 'models.json'), JSON.stringify({ alpha: 'gpt-6.1-sol', beta: 'gpt-6.1-sol' }));
    writeFileSync(join(runs, 'queue/slots.json'), JSON.stringify({ alpha: { target: 2, hard_cap: 2 }, beta: { target: 2, hard_cap: 2 } }));
    writeFileSync(join(runs, 'queue/admission.json'), '{"admit":true}');
    const reqPath = join(root, 'req.json');
    writeFileSync(reqPath, JSON.stringify(mkRequest({ job: 'RQ-CLI-1' })));

    expect(await cmdRoute(['shadow', 'eval', '--input', reqPath, '--root', runs, '--record', '--json'])).toBe(0);
    const evalOut = JSON.parse(logged.at(-1)!);
    expect(evalOut).toMatchObject({ schema: 'route.shadow-eval.v1', advisory: true, dispatched: false, recorded: true, live: { lane: 'alpha' }, shadow: { live_lane: 'alpha', work_class: 'standard', dispatched: false } });

    expect(await cmdRoute(['shadow', 'report', '--root', runs, '--json'])).toBe(0);
    const repOut = JSON.parse(logged.at(-1)!);
    expect(repOut).toMatchObject({ schema: SHADOW_POLICY_REPORT_SCHEMA, total_decisions: 1, outcomes: { resolved: 0, unknown: 1, live_good_rate: null } });
    // The unfiltered report pairs the blend with the same per-policy
    // overview `phm route explain` surfaces as shadow_policies, so the
    // blend never stands alone.
    expect(repOut.shadow_policies).toMatchObject({
      schema: 'route.shadow-overview.v1', state: 'read',
      policies: [expect.objectContaining({ policy: DEFAULT_SHADOW_POLICY, total_decisions: 1, agreed: 1, disagreed: 0 })],
    });

    // A second policy's record lands its own overview row beside the blend.
    expect(await cmdRoute(['shadow', 'eval', '--input', reqPath, '--policy', 'tune-weights', '--root', runs, '--record', '--json'])).toBe(0);
    expect(await cmdRoute(['shadow', 'report', '--root', runs, '--json'])).toBe(0);
    const blended = JSON.parse(logged.at(-1)!);
    expect(blended.total_decisions).toBe(2);
    expect(blended.shadow_policies.policies).toEqual([
      expect.objectContaining({ policy: DEFAULT_SHADOW_POLICY, total_decisions: 1 }),
      expect.objectContaining({ policy: TUNE_WEIGHTS_SHADOW_POLICY, total_decisions: 1 }),
    ]);

    // A --policy report stays the single-policy view: no shadow_policies key.
    expect(await cmdRoute(['shadow', 'report', '--policy', 'class-failure-avoidance', '--root', runs, '--json'])).toBe(0);
    const filtered = JSON.parse(logged.at(-1)!);
    expect(filtered).toMatchObject({ schema: SHADOW_POLICY_REPORT_SCHEMA, total_decisions: 1 });
    expect(filtered).not.toHaveProperty('shadow_policies');

    expect(await cmdRoute(['shadow', 'unknown'])).toBe(2);
    expect(await cmdRoute(['shadow', 'report', '--policy', 'bogus', '--root', runs, '--json'])).toBe(2);

    // Symlink shadow ledger fails closed (O_NOFOLLOW -> unreadable).
    const linkTarget = join(root, 'outside.jsonl');
    writeFileSync(linkTarget, '{}\n');
    rmSync(join(runs, SHADOW_POLICY_LEDGER_RELATIVE));
    symlinkSync(linkTarget, join(runs, SHADOW_POLICY_LEDGER_RELATIVE));
    expect((await buildShadowPolicyReport({ runsDir: runs })).state).toBe('unreadable');
  });
});

describe('evaluateShadowPolicy launch-local-failure-rate', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the launch-local-failure-rate ranking over the same outcome
  // fold. A launch-evidenced outcome carries a surviving claim receipt or a
  // launch_failed receipt (launch_known); the numerator is the subset whose
  // standing receipt's reason names a local-infrastructure death —
  // launch_timeout, launch_interrupted, launch_script_error,
  // local_backend_unavailable or resource_exhausted — while provider_unavailable
  // and authentication stay out as provider- and credential-side deaths the
  // run-time wall policies measure on the runs that did start.
  const POLICY = { policy: LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY } as const;

  it('picks the eligible lane whose launch-evidenced cohort recorded the lowest local-failure share and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four launch-evidenced outcomes, two carrying a local
      // launch_failed receipt — launch_timeout and resource_exhausted —
      // local share 2/4. Provider-side deaths on the same lane would not
      // mark; neither would a claimed outcome whose launch succeeded.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a3', 'alpha', false, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('a4', 'alpha', null, { claimed: true }),
      // beta: four launch-evidenced outcomes whose only launch deaths are
      // provider- and credential-side — provider_unavailable and
      // authentication — local share 0 even though its total classified
      // launch churn equals alpha's, the split this policy exists to make.
      mkOutcome('b1', 'beta', true, { claimed: true }),
      mkOutcome('b2', 'beta', false, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { launch_fail_reason: 'authentication' }),
      // An outcome whose retained window carries neither a claim nor a
      // launch_failed receipt never reached a recorded launch attempt —
      // it contributes nothing, never a guessed clean launch.
      mkOutcome('a5', 'alpha', true),
      // Dispatch evidence in another repo and another work class must
      // not leak into this request's 'standard'/'phantom' cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout', work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'launch-local-failure-rate', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_local_failure_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_known: 4, launch_fail_rate: 0.5, launch_local_failure_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', launch_known: 4, launch_fail_rate: 0.5, launch_local_failure_rate: 0 }),
    ]);
  });

  it('counts every local-cause reason while provider-side reasons never mark, on merged, failed and in-flight outcomes alike', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha: six launch-evidenced outcomes covering the local set —
      // launch_timeout, launch_interrupted, launch_script_error,
      // local_backend_unavailable and resource_exhausted each mark once
      // across merged, failed and in-flight outcomes alike, while
      // provider_unavailable and authentication never do.
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a2', 'alpha', false, { claimed: true, launch_fail_reason: 'launch_interrupted' }),
      mkOutcome('a3', 'alpha', null, { claimed: true, launch_fail_reason: 'launch_script_error' }),
      mkOutcome('a4', 'alpha', true, { claimed: true, launch_fail_reason: 'local_backend_unavailable' }),
      mkOutcome('a5', 'alpha', true, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('a6', 'alpha', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      // beta: six launch-evidenced outcomes, every launch death
      // provider- or credential-side — local share 0.
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'provider_unavailable' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'authentication' }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
      mkOutcome('b4', 'beta', true, { claimed: true }),
      mkOutcome('b5', 'beta', true, { claimed: true }),
      mkOutcome('b6', 'beta', true, { claimed: true }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, { ...POLICY, minSupport: 1 });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_known: 6, launch_local_failure_rate: 0.8333 }),
      expect.objectContaining({ lane: 'beta', launch_known: 6, launch_local_failure_rate: 0 }),
    ]);
    expect(shadow).toMatchObject({ shadow_lane: 'beta', disagreed: true, support_status: 'supported' });
  });

  it('keeps the live lane when it holds the lowest recorded local-failure share, ties included', () => {
    const req = mkRequest();
    const liveBest = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      // alpha (live): three launch-evidenced outcomes, all clean
      // launches — local share 0.
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      // beta: three launch-evidenced outcomes, every one a local
      // infrastructure death — share 1.
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('b3', 'beta', true, { claimed: true, launch_fail_reason: 'local_backend_unavailable' }),
    ], POLICY);
    expect(liveBest).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_local_failure_best'],
    });
    // Equal recorded shares tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('b2', 'beta', true, { claimed: true }),
      mkOutcome('b3', 'beta', true, { claimed: true }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_launch_local_failure_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the dispatch-evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row records a launch attempt —
    // no claim receipt and no launch_failed receipt means launch
    // behavior is unknown, never a guessed clean pick.
    const noLaunch = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noLaunch).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_launch_local_failure_evidence'],
    });
    expect(noLaunch.lane_stats[0]).toMatchObject({ launch_known: 0, launch_local_failure_rate: null });
    // Thin coverage stays unranked: beta's two dispatched outcomes are
    // under the support bar even though both recorded local deaths.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { claimed: true }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
      mkOutcome('b1', 'beta', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('b2', 'beta', true, { claimed: true, launch_fail_reason: 'resource_exhausted' }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_launch_local_failure_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ launch_known: 2, launch_local_failure_rate: 1 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a2', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a3', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      // Clean beta launch records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { claimed: true, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { claimed: true, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { claimed: true, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_launch_local_failure_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', launch_known: 0, launch_local_failure_rate: null });
  });

  it('still honors the shared no_candidates gate before ranking local launch failures', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { claimed: true, launch_fail_reason: 'launch_timeout' }),
      mkOutcome('a2', 'alpha', true, { claimed: true }),
      mkOutcome('a3', 'alpha', true, { claimed: true }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});

describe('evaluateShadowPolicy diff-breadth', () => {
  // mkRequest derives work_class 'standard' and repo 'phantom'; the policy
  // opt selects the diff-breadth ranking over the same outcome fold.
  const POLICY = { policy: DIFF_BREADTH_SHADOW_POLICY } as const;

  it('picks the eligible lane with the lowest recorded mean diff breadth and disagrees when live is not it', () => {
    const req = mkRequest();
    const outcomes = [
      // alpha (live): four outcomes carrying a recorded diff_files —
      // the tally counts every member outcome, so the in-flight
      // claim's breadth counts the same as a held merge's: the file
      // count is recorded when the job's last finish ran, before its
      // merge resolution, and a finished-then-failed job still spread
      // the recorded breadth. Mean (40+80+120+4)/4 = 61.
      mkOutcome('a1', 'alpha', true, { diff_files: 40 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 80 }),
      mkOutcome('a3', 'alpha', false, { diff_files: 120 }),
      // The untracked-files case diff-size structurally cannot see:
      // diff_lines stayed unmeasurable but the file count still
      // recorded — real breadth evidence either way.
      mkOutcome('a4', 'alpha', true, { diff_files: 4, diff_lines: null }),
      // beta: three recorded file counts averaging far lower —
      // strictly undercutting alpha's 61-file mean.
      mkOutcome('b1', 'beta', true, { diff_files: 1 }),
      mkOutcome('b2', 'beta', true, { diff_files: 2 }),
      mkOutcome('b3', 'beta', false, { diff_files: 3 }),
      // An outcome whose retained window recorded no usable file
      // count contributes nothing, never a guessed breadth.
      mkOutcome('a5', 'alpha', true),
      // Diff-breadth evidence in another repo and another work class
      // must not leak into this request's 'standard'/'phantom'
      // cohort — beta's narrow records there stay out.
      mkOutcome('x1', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false,
      policy: 'diff-breadth', work_class: 'standard',
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['diff_breadth_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', diff_files_known: 4, diff_files_mean: 61 }),
      expect.objectContaining({ lane: 'beta', diff_files_known: 3, diff_files_mean: 2 }),
    ]);
  });

  it('keeps the live lane when it holds the lowest recorded mean diff breadth, ties included', () => {
    const req = mkRequest();
    const strict = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_files: 10 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 20 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 30 }),
      mkOutcome('b1', 'beta', true, { diff_files: 100 }),
      mkOutcome('b2', 'beta', true, { diff_files: 200 }),
      mkOutcome('b3', 'beta', true, { diff_files: 300 }),
    ], POLICY);
    expect(strict).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_diff_breadth_best'],
    });
    // Equal recorded means tie at the bottom: live keeps the pick.
    const tied = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_files: 100 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 200 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 300 }),
      mkOutcome('b1', 'beta', true, { diff_files: 200 }),
      mkOutcome('b2', 'beta', true, { diff_files: 200 }),
      mkOutcome('b3', 'beta', true, { diff_files: 200 }),
    ], POLICY);
    expect(tied).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['top_diff_breadth_tie'],
    });
  });

  it('reports insufficient_support when no eligible lane reaches the diff-breadth evidence bar', () => {
    const req = mkRequest();
    const live = { lane: 'alpha' };
    // Outcomes exist but no retained row recorded a diff_files —
    // diff breadth is unknown, never a guessed count.
    const noBreadth = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true), mkOutcome('a2', 'alpha', true), mkOutcome('a3', 'alpha', true),
      mkOutcome('b1', 'beta', true), mkOutcome('b2', 'beta', true), mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(noBreadth).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'insufficient_support',
      reason_codes: ['no_diff_breadth_evidence'],
    });
    expect(noBreadth.lane_stats[0]).toMatchObject({ diff_files_known: 0, diff_files_mean: null });
    // Thin coverage stays unranked: beta's two recorded file counts
    // are under the support bar even though both were narrow.
    const thin = evaluateShadowPolicy(req, mkSources(), live, [
      mkOutcome('a1', 'alpha', true, { diff_files: 100 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 200 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 300 }),
      mkOutcome('b1', 'beta', true, { diff_files: 5 }),
      mkOutcome('b2', 'beta', true, { diff_files: 5 }),
      mkOutcome('b3', 'beta', true),
    ], POLICY);
    expect(thin).toMatchObject({
      shadow_lane: 'alpha', disagreed: false, support_status: 'supported',
      reason_codes: ['live_diff_breadth_best'],
    });
    expect(thin.lane_stats[1]).toMatchObject({ diff_files_known: 2, diff_files_mean: 5 });
  });

  it('counts a recorded zero-file finish as real breadth evidence', () => {
    const req = mkRequest();
    // beta's cohort recorded two measured empty finishes (0 files)
    // beside one real diff — the mean counts the zeros: an empty
    // finish's measured tree is recorded breadth evidence, and
    // empty-finish-rate carries the waste verdict separately.
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, [
      mkOutcome('a1', 'alpha', true, { diff_files: 30 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 30 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 30 }),
      mkOutcome('b1', 'beta', true, { diff_files: 0, empty: true }),
      mkOutcome('b2', 'beta', true, { diff_files: 0, empty: true }),
      mkOutcome('b3', 'beta', true, { diff_files: 9 }),
    ], POLICY);
    expect(shadow).toMatchObject({
      shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['diff_breadth_preference', 'no_escalation'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', diff_files_known: 3, diff_files_mean: 3 });
  });

  it('joins only the request repo and work_class cohort', () => {
    const req = mkRequest();
    const outcomes = [
      mkOutcome('a1', 'alpha', true, { diff_files: 40 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 80 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 120 }),
      // Perfect beta breadth records in another repo and another work
      // class must not leak into this request's 'standard'/'phantom'
      // cohort.
      mkOutcome('x1', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('x2', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('x3', 'beta', true, { diff_files: 1, repo: 'other-repo' }),
      mkOutcome('j1', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
      mkOutcome('j2', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
      mkOutcome('j3', 'beta', true, { diff_files: 1, work_class: 'judgment' }),
    ];
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: 'alpha' }, outcomes, POLICY);
    expect(shadow).toMatchObject({
      work_class: 'standard', shadow_lane: 'alpha', disagreed: false,
      support_status: 'supported', reason_codes: ['live_diff_breadth_best'],
    });
    expect(shadow.lane_stats[1]).toMatchObject({ lane: 'beta', diff_files_known: 0, diff_files_mean: null });
  });

  it('still honors the shared no_candidates gate before ranking diff breadths', () => {
    const req = mkRequest({ lane_candidates: [] });
    const shadow = evaluateShadowPolicy(req, mkSources(), { lane: null }, [
      mkOutcome('a1', 'alpha', true, { diff_files: 10 }),
      mkOutcome('a2', 'alpha', true, { diff_files: 20 }),
      mkOutcome('a3', 'alpha', true, { diff_files: 30 }),
    ], POLICY);
    expect(shadow).toMatchObject({ support_status: 'no_candidates', shadow_lane: null, lane_stats: [] });
  });
});
