import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdRoute } from '../src/cli/route.js';
import type { MergeQueueEvidence, RouterOutcome } from '../src/core/router/outcomes.js';
import {
  ACUS_PER_MERGE_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, buildShadowRouteRequestRow, CACHE_WRITE_SHARE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY, DIFF_BREADTH_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, MODELED_COST_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, MERGE_RECUT_RATE_SHADOW_POLICY, MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, parseShadowRouteRequestRow, PASSK_SHADOW_POLICY, PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY, recordShadowRouteRequest, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY,
  REVIEW_ACCEPTANCE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, REVIEW_UNJUDGED_RATE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, SKIP_DECLINE_RATE_SHADOW_POLICY,
  ALREADY_DONE_RATE_SHADOW_POLICY, FAILURE_CLASS_COVERAGE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY, SHADOW_POLICY_NAMES, SHADOW_REQUEST_SCHEMA, SHADOW_REQUESTS_LEDGER_RELATIVE,
  tuneWeightEvidenceKey, TUNE_WEIGHTS_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY,
} from '../src/core/router/shadow-policy.js';
import {
  syncRouteShadowEvaluations, SHADOW_EVAL_STATE_RELATIVE, SHADOW_EVAL_STATE_SCHEMA,
  type ShadowEvalSyncDeps,
} from '../src/core/router/shadow-request-sync.js';
import type { TuneWeightTableRead } from '../src/core/router/tune-weight-ledger.js';
import type { RouteSources } from '../src/core/routing/decision-candidates.js';
import type { RouteRequest } from '../src/core/routing/decision-schema.js';

let root: string;
let runs: string;
let logged: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'route-shadow-sync-'));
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

const mkSources = (): RouteSources => ({
  models: { alpha: 'gpt-6.1-sol', beta: 'gpt-6.1-sol' },
  slots: { alpha: { target: 2, hard_cap: 2 }, beta: { target: 2, hard_cap: 2 } },
  admission: { admit: true },
});

const mkOutcome = (job_id: string, lane: string, merged: boolean | null, tokens_total: number | null = null, ci_first_pass: boolean | null = null, wall_s: number | null = null, cross_review: RouterOutcome['cross_review'] = null, ttm_s: number | null = null, empty: boolean | null = null): RouterOutcome => ({
  job_id, lane, repo: 'phantom', work_class: 'standard', merged, reverted: false, tokens_total, ci_first_pass, wall_s, cross_review, ttm_s, empty,
} as RouterOutcome);

const requestRows = (): string[] =>
  readFileSync(join(runs, SHADOW_REQUESTS_LEDGER_RELATIVE), 'utf8').split('\n').filter(Boolean);
const shadowRows = (): string[] =>
  readFileSync(join(runs, 'metrics/route.shadow.jsonl'), 'utf8').split('\n').filter(Boolean);

const deps = (over: Partial<ShadowEvalSyncDeps> = {}): ShadowEvalSyncDeps => ({
  sources: async () => mkSources(),
  outcomes: async () => [
    mkOutcome('j1', 'alpha', false), mkOutcome('j2', 'alpha', false), mkOutcome('j3', 'alpha', true),
    mkOutcome('j4', 'beta', true), mkOutcome('j5', 'beta', true), mkOutcome('j6', 'beta', true),
  ],
  quality: async () => [],
  ...over,
});

/** A readTuneWeightTable-shaped read; mkRequest derives work_class 'standard'. */
const weightRead = (weights: Map<string, number>): TuneWeightTableRead => ({
  state: 'read', path: join(runs, 'metrics', 'router-weights.jsonl'),
  weights, proposals: weights.size, malformed: 0, truncated: false,
});

describe('request row capture contract', () => {
  it('round-trips a built row and rejects malformed lines', async () => {
    const decision = { lane: 'alpha', model: 'gpt-6.1-sol', reason_codes: ['cheapest'], path: 'x' };
    const row = buildShadowRouteRequestRow(mkRequest(), decision, 1_700_000_000_000);
    expect(row).toMatchObject({
      schema: SHADOW_REQUEST_SCHEMA, at: '2023-11-14T22:13:20.000Z',
      live: { lane: 'alpha', model: 'gpt-6.1-sol', reason_codes: ['cheapest'] },
    });
    // A decision without a lane field records live:null, never a guessed pick.
    expect(buildShadowRouteRequestRow(mkRequest(), { pairing: true }).live).toBeNull();

    await recordShadowRouteRequest(runs, row);
    const parsed = parseShadowRouteRequestRow(JSON.parse(requestRows()[0]!));
    expect(parsed).toMatchObject({ schema: SHADOW_REQUEST_SCHEMA, live: { lane: 'alpha' } });
    expect(parsed?.request.lane_candidates).toEqual(['alpha', 'beta']);

    expect(parseShadowRouteRequestRow(null)).toBeNull();
    expect(parseShadowRouteRequestRow({ schema: 'other' })).toBeNull();
    expect(parseShadowRouteRequestRow({ schema: SHADOW_REQUEST_SCHEMA, at: 'x', request: { bogus: true } })).toBeNull();
    expect(parseShadowRouteRequestRow({
      schema: SHADOW_REQUEST_SCHEMA, at: 'x', request: mkRequest(), live: { lane: 42 },
    })).toBeNull();
  });
});

describe('syncRouteShadowEvaluations', () => {
  it('reports missing and unreadable journals without writing', async () => {
    const missing = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(missing).toMatchObject({ state: 'missing', requests_seen: 0, evaluated: 0 });

    rmSync(join(runs, 'metrics'), { recursive: true, force: true });
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, '{}\n');
    symlinkSync(outside, join(runs, SHADOW_REQUESTS_LEDGER_RELATIVE));
    const linked = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(linked.state).toBe('unreadable');
    rmSync(join(runs, SHADOW_REQUESTS_LEDGER_RELATIVE));
  });

  it('evaluates recorded requests into route.shadow.v1 rows using the recorded live pick', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-LIVE-1' }), { lane: 'alpha', model: 'm', reason_codes: ['x'] }, 1));
    const result = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    // One request row, fifty-six always-on policy records: class-failure-avoidance,
    // tokens-per-merge, ci-first-pass, wall-time-per-merge,
    // review-acceptance, merge-latency, empty-finish-rate,
    // merge-queue-friction, review-load, launch-failure-rate,
    // provider-wall-rate, empty-error-rate, pool-throttle-rate,
    // queue-wait, nonzero-exit-rate, revert-rate, publish-yield,
    // empty-starvation-rate, pool-pct-per-merge, publish-wait,
    // diff-size, session-handoff-rate, launch-give-up-rate,
    // break-master-rate, ci-wall, batch-retry-rate,
    // noop-rate, cost-per-merge, cache-write-share,
    // recovery-respawn-rate, launch-footprint, cpu-footprint,
    // memory-headroom, node-failure-rate, session-pool-lease-rate,
    // quota-wall-rate, modeled-cost-per-merge, review-defect-rate,
    // skip-decline-rate, defer-rate, preferred-lane-keep-rate,
    // usage-coverage, already-done-rate, repeat-task-rate,
    // failure-class-coverage, merge-conflict-rate, acus-per-merge,
    // merge-check-failure-rate, merge-recut-rate, hint-execution-rate,
    // merge-retry-rate, merge-review-block-rate, review-unjudged-rate,
    // launch-local-failure-rate and diff-breadth
    // all rank on the outcome fold the run already read.
    expect(result).toMatchObject({ state: 'read', requests_seen: 1, invalid_rows: 0, evaluated: 56, failed: 0, deferred_rows: 0 });

    const rows = shadowRows().map(l => JSON.parse(l));
    expect(rows).toHaveLength(56);
    expect(rows[0]).toMatchObject({
      schema: 'route.shadow.v1', advisory: true, dispatched: false,
      job: 'RQ-LIVE-1', repo: 'phantom', live_lane: 'alpha', shadow_lane: 'beta',
      disagreed: true, support_status: 'supported', work_class: 'standard',
    });
    // The deps outcomes recorded no tokens_total, so tokens-per-merge
    // reports the honest absence rather than a guessed cheap lane.
    expect(rows[1]).toMatchObject({
      policy: TOKENS_PER_MERGE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_token_evidence'],
    });
    // The deps outcomes recorded no ci_first_pass verdicts either, so
    // ci-first-pass reports the same honest absence beside them.
    expect(rows[2]).toMatchObject({
      policy: CI_FIRST_PASS_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no wall_s, so wall-time-per-merge reports the same honest
    // absence beside them.
    expect(rows[3]).toMatchObject({
      policy: WALL_TIME_PER_MERGE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_wall_evidence'],
    });
    // And no cross_review verdicts either, so review-acceptance reports
    // the same honest absence beside them.
    expect(rows[4]).toMatchObject({
      policy: REVIEW_ACCEPTANCE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_evidence'],
    });
    // And no merge verdict recorded ttm_s, so merge-latency reports the
    // same honest absence beside them.
    expect(rows[5]).toMatchObject({
      policy: MERGE_LATENCY_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(rows[6]).toMatchObject({
      policy: EMPTY_FINISH_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no outcome's standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(rows[7]).toMatchObject({
      policy: MERGE_QUEUE_FRICTION_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest absence.
    expect(rows[8]).toMatchObject({
      policy: REVIEW_LOAD_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence.
    expect(rows[9]).toMatchObject({
      policy: LAUNCH_FAILURE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence.
    expect(rows[10]).toMatchObject({
      policy: PROVIDER_WALL_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence.
    expect(rows[11]).toMatchObject({
      policy: EMPTY_ERROR_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence.
    expect(rows[12]).toMatchObject({
      policy: POOL_THROTTLE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
    // And no outcome carried queue-wait evidence either, so
    // queue-wait reports the same honest absence.
    expect(rows[13]).toMatchObject({
      policy: QUEUE_WAIT_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_queue_wait_evidence'],
    });
    // And no finish row recorded an exit status either, so
    // nonzero-exit-rate reports the same honest absence.
    expect(rows[14]).toMatchObject({
      policy: NONZERO_EXIT_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_exit_evidence'],
    });
    // revert-rate reads the merge verdict the same outcomes did record:
    // beta's three held merges clear the bar at a 0 revert rate while
    // alpha's single merged outcome stays under it, so the durable lane
    // disagrees with the live pick.
    expect(rows[15]).toMatchObject({
      policy: REVERT_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'beta',
      disagreed: true, support_status: 'supported', reason_codes: ['revert_preference', 'no_escalation'],
    });
    // And no outcome's standing publish row recorded a verdict either, so
    // publish-yield reports the same honest absence.
    expect(rows[16]).toMatchObject({
      policy: PUBLISH_YIELD_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_publish_evidence'],
    });
    // And no outcome's job carried a recorded empty-job WHY tag either,
    // so empty-starvation-rate reports the same honest absence.
    expect(rows[17]).toMatchObject({
      policy: EMPTY_STARVATION_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_starvation_evidence'],
    });
    // And no held merge recorded pool_pct_used either, so
    // pool-pct-per-merge reports the same honest absence beside them.
    expect(rows[18]).toMatchObject({
      policy: POOL_PCT_PER_MERGE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_pool_pct_evidence'],
    });
    // And no outcome proves a wall-check channel was live either —
    // no claim, advisory or market evaluation — so
    // session-handoff-rate reports the same honest absence.
    expect(rows[21]).toMatchObject({
      policy: SESSION_HANDOFF_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_handoff_evidence'],
    });
    // And no outcome carries a severity-resolved launch-attempt
    // receipt either — no claim, launch_failed verdict or recorded
    // action — so launch-give-up-rate reports the same honest
    // absence.
    expect(rows[22]).toMatchObject({
      policy: LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_giveup_evidence'],
    });
    // break-master-rate reads the same merge verdicts revert-rate did:
    // beta's three merged outcomes clear the bar at a 0 breakage rate
    // (none carried red_master evidence) while alpha's single merged
    // outcome stays under it, so the clean lane disagrees with live.
    expect(rows[23]).toMatchObject({
      policy: BREAK_MASTER_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'beta',
      disagreed: true, support_status: 'supported', reason_codes: ['break_master_preference', 'no_escalation'],
    });
    // ci-wall reads the same outcome fold but none of the fixture
    // outcomes carried a recorded ci_wall_s boundary pair, so the
    // policy reports the same honest absence the other
    // evidence-gated policies did above.
    expect(rows[24]).toMatchObject({
      policy: CI_WALL_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ci_wall_evidence'],
    });
    // And no outcome's member carried a recorded task_outcome word
    // either — solo jobs record none — so batch-retry-rate reports
    // the same honest absence beside them.
    expect(rows[25]).toMatchObject({
      policy: BATCH_RETRY_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_batch_retry_evidence'],
    });
    // And no outcome recorded a finish verdict or a claude_recovery
    // spawn receipt either, so recovery-respawn-rate reports the same
    // honest absence.
    expect(rows[29]).toMatchObject({
      policy: RECOVERY_RESPAWN_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_respawn_evidence'],
    });
    // And no outcome resolved a launch-cost probe row either, so
    // launch-footprint reports the same honest absence.
    expect(rows[30]).toMatchObject({
      policy: LAUNCH_FOOTPRINT_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_proc_evidence'],
    });
    // cpu-footprint reads the same probe rows' CPU figure, so it
    // reports the same honest absence.
    expect(rows[31]).toMatchObject({
      policy: CPU_FOOTPRINT_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_cpu_footprint_evidence'],
    });
    // And no outcome's standing launch row recorded a host memory
    // reading either, so memory-headroom reports the same honest
    // absence.
    expect(rows[32]).toMatchObject({
      policy: MEMORY_HEADROOM_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_memory_headroom_evidence'],
    });
    // And no outcome carried an eval pass^k score either, so passk
    // reports the same honest absence.
    expect(rows[33]).toMatchObject({
      policy: PASSK_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_passk_evidence'],
    });
    // And no outcome carried a node-runner verdict either, so
    // node-failure-rate reports the same honest absence.
    expect(rows[34]).toMatchObject({
      policy: NODE_FAILURE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_node_failure_evidence'],
    });
    // And no outcome carried a session-pool finish verdict either, so
    // session-pool-lease-rate reports the same honest absence.
    expect(rows[35]).toMatchObject({
      policy: SESSION_POOL_LEASE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_session_pool_evidence'],
    });
    // And no held merge recorded modeled_cost_usd either, so
    // modeled-cost-per-merge reports the same honest absence.
    expect(rows[37]).toMatchObject({
      policy: MODELED_COST_PER_MERGE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_modeled_cost_evidence'],
    });
    // And no outcome joined a review verdict with a usable reason list
    // either, so review-defect-rate reports the same honest absence.
    expect(rows[38]).toMatchObject({
      policy: REVIEW_DEFECT_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_defect_evidence'],
    });
    // And no outcome carried a standing skip-gate decline verdict either,
    // so skip-decline-rate reports the same honest absence.
    expect(rows[39]).toMatchObject({
      policy: SKIP_DECLINE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_skip_decline_evidence'],
    });
    // And no outcome recorded an acus figure either, so acus-per-merge
    // reports the same honest absence beside them.
    expect(rows[47]).toMatchObject({
      policy: ACUS_PER_MERGE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_acus_evidence'],
    });
    // And no outcome carried merge-queue evidence either, so
    // merge-check-failure-rate reports the same honest absence.
    expect(rows[48]).toMatchObject({
      policy: MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_check_failure_evidence'],
    });
    // And no outcome carried a recut request either, so
    // merge-recut-rate reports the same honest absence.
    expect(rows[49]).toMatchObject({
      policy: MERGE_RECUT_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_recut_evidence'],
    });
    // And no outcome carried a hinted-and-executed verdict either, so
    // hint-execution-rate reports the same honest absence.
    expect(rows[50]).toMatchObject({
      policy: HINT_EXECUTION_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_hint_execution_evidence'],
    });
    // And no outcome carried merge-retry evidence either, so
    // merge-retry-rate reports the same honest absence.
    expect(rows[51]).toMatchObject({
      policy: MERGE_RETRY_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_retry_evidence'],
    });
    // And no outcome carried a review verdict of any kind either, so
    // review-unjudged-rate reports the same honest absence.
    expect(rows[53]).toMatchObject({
      policy: REVIEW_UNJUDGED_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_unjudged_evidence'],
    });
    // No outcome carried a claim receipt or a launch_failed receipt
    // either, so launch-local-failure-rate reports the same honest
    // absence.
    expect(rows[54]).toMatchObject({
      policy: LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_local_failure_evidence'],
    });
    // And no outcome carried a recorded diff_files either, so
    // diff-breadth reports the same honest absence beside them.
    expect(rows[55]).toMatchObject({
      policy: DIFF_BREADTH_SHADOW_POLICY, live_lane: 'alpha', shadow_lane: 'alpha',
      disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_diff_breadth_evidence'],
    });
    // Watermark persisted past the one row.
    const state = JSON.parse(readFileSync(join(runs, SHADOW_EVAL_STATE_RELATIVE), 'utf8'));
    expect(state).toMatchObject({ schema: SHADOW_EVAL_STATE_SCHEMA, offset: requestRows()[0]!.length + 1 });

    // Second run sees nothing new.
    const again = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(again).toMatchObject({ requests_seen: 0, evaluated: 0 });
    expect(shadowRows()).toHaveLength(56);
  });

  it('evaluates every registered policy — the registry is the sync\'s only policy source', async () => {
    // The sync derives its per-request evaluation set from
    // SHADOW_POLICY_NAMES, so a policy registered in shadow-policy.ts is
    // evaluated on production traffic by construction. This pins the
    // invariant the hardcoded list used to carry by hand: every name in
    // the registry minus the weights-conditional tune-weights lands
    // exactly one route.shadow.v1 record per request row.
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-ALL-POLICIES' }), { lane: 'alpha' }, 1));
    const result = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    const expected = SHADOW_POLICY_NAMES.filter(p => p !== TUNE_WEIGHTS_SHADOW_POLICY);
    expect(result).toMatchObject({ evaluated: expected.length, failed: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    expect(rows).toHaveLength(expected.length);
    expect(new Set(rows.map(r => r.policy))).toEqual(new Set(expected));
  });

  it('skips malformed lines, honors the per-run cap, and defers the rest', async () => {
    appendFileSync(join(runs, SHADOW_REQUESTS_LEDGER_RELATIVE), 'not json\n');
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-A' }), { lane: 'alpha' }, 1));
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-B' }), { lane: 'alpha' }, 2));

    const first = await syncRouteShadowEvaluations({ runsDir: runs, maxEvals: 1, deps: deps() });
    // Fifty-six always-on policies: the row cap floors at the policy count, so
    // one request's fifty-six records land and the second request defers whole.
    expect(first).toMatchObject({ requests_seen: 3, invalid_rows: 1, evaluated: 56, deferred_rows: 1 });
    expect(shadowRows()).toHaveLength(56);

    const second = await syncRouteShadowEvaluations({ runsDir: runs, maxEvals: 1, deps: deps() });
    expect(second).toMatchObject({ requests_seen: 1, evaluated: 56, deferred_rows: 0 });
    expect(shadowRows()).toHaveLength(112);
    expect(shadowRows().map(l => JSON.parse(l).job)).toEqual([...Array(56).fill('RQ-A'), ...Array(56).fill('RQ-B')]);
  });

  it('defers valid rows when evidence reads fail and retries next run', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-DEFER' }), { lane: 'alpha' }, 1));
    const failing = deps({ outcomes: async () => { throw new Error('ledger down'); } });
    const deferred = await syncRouteShadowEvaluations({ runsDir: runs, deps: failing });
    expect(deferred).toMatchObject({ state: 'deferred', evaluated: 0, deferred_rows: 1 });
    expect(() => readFileSync(join(runs, 'metrics/route.shadow.jsonl'), 'utf8')).toThrow();

    const recovered = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(recovered).toMatchObject({ evaluated: 56, deferred_rows: 0 });
    expect(shadowRows()).toHaveLength(56);
  });

  it('counts evaluation failures without stalling the journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-OK' }), { lane: 'alpha' }, 1));
    const boom = deps({
      evaluate: () => { throw new Error('eval boom'); },
      record: async () => { throw new Error('never reached'); },
    });
    const result = await syncRouteShadowEvaluations({ runsDir: runs, deps: boom });
    // All fifty-six always-on policies' evaluations throw — counted per policy,
    // never retried, and the watermark still advances past the row.
    expect(result).toMatchObject({ evaluated: 0, failed: 56, deferred_rows: 0 });
    // The failed row still advanced the watermark — poison cannot stall.
    const state = JSON.parse(readFileSync(join(runs, SHADOW_EVAL_STATE_RELATIVE), 'utf8'));
    expect(state.offset).toBeGreaterThan(0);
  });

  it('evaluates tune-weights, tokens-per-merge, ci-first-pass, wall-time-per-merge, review-acceptance, merge-latency, empty-finish-rate, merge-queue-friction, review-load, launch-failure-rate, provider-wall-rate, empty-error-rate, pool-throttle-rate, queue-wait, nonzero-exit-rate, revert-rate, publish-yield, empty-starvation-rate, pool-pct-per-merge, publish-wait, diff-size, session-handoff-rate, launch-give-up-rate, break-master-rate, ci-wall, batch-retry-rate, noop-rate, cost-per-merge, cache-write-share, recovery-respawn-rate, launch-footprint, cpu-footprint, memory-headroom and passk beside class-failure-avoidance', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-TW-1' }), { lane: 'alpha' }, 1));
    const table = new Map([[tuneWeightEvidenceKey('standard', 'beta'), 1.2]]);
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ weights: async () => weightRead(table) }),
    });
    // One request row, fifty-seven policy records — the fifty-six
    // outcome-evidence policies plus tune-weights on the live weights read.
    expect(result).toMatchObject({ evaluated: 57, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    expect(rows).toHaveLength(57);
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    expect(byPolicy['class-failure-avoidance']).toMatchObject({ live_lane: 'alpha', shadow_lane: 'beta', disagreed: true });
    // tune-weights: beta's recorded 1.2 beats unproposed alpha's 1.0 prior.
    expect(byPolicy[TUNE_WEIGHTS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['tune_weight_preference', 'no_escalation'],
    });
    // tokens-per-merge: the deps outcomes recorded no tokens_total, so the
    // policy reports the honest absence beside the other verdicts.
    expect(byPolicy[TOKENS_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_token_evidence'],
    });
    // ci-first-pass: the deps outcomes recorded no ci_first_pass verdict,
    // so the policy reports the same honest absence.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // wall-time-per-merge: the deps outcomes recorded no wall_s either,
    // so the policy reports the same honest absence beside them.
    expect(byPolicy[WALL_TIME_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_wall_evidence'],
    });
    // review-acceptance: the deps outcomes recorded no cross_review
    // verdicts either, so the policy reports the same honest absence.
    expect(byPolicy[REVIEW_ACCEPTANCE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_evidence'],
    });
    // merge-latency: the deps outcomes' merge verdicts recorded no
    // ttm_s either, so the policy reports the same honest absence.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // empty-finish-rate: the deps outcomes' finish rows recorded no
    // empty verdict either, so the policy reports the same honest
    // absence.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // merge-queue-friction: the deps outcomes' standing PRs carried no
    // merge-queue evidence either, so the policy reports the same
    // honest absence.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // review-load: the deps outcomes' standing PRs carried no
    // findings-known review-gate observation either, so the policy
    // reports the same honest absence.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // launch-failure-rate: the deps outcomes carried no dispatch
    // evidence either, so the policy reports the same honest absence.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
    // And no outcome carried queue-wait evidence either, so
    // queue-wait reports the same honest absence beside them.
    expect(byPolicy[QUEUE_WAIT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_queue_wait_evidence'],
    });
    // revert-rate reads the merge verdicts the same outcomes recorded:
    // beta's three held merges clear the bar at a 0 revert rate while
    // alpha's single merged outcome stays under it.
    expect(byPolicy[REVERT_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['revert_preference', 'no_escalation'],
    });
    // And no outcome's standing publish row recorded a verdict either,
    // so publish-yield reports the same honest absence beside them.
    expect(byPolicy[PUBLISH_YIELD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_publish_evidence'],
    });
    // And no outcome's job carried a recorded empty-job WHY tag either,
    // so empty-starvation-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_STARVATION_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_starvation_evidence'],
    });
    // And no held merge recorded pool_pct_used either, so
    // pool-pct-per-merge reports the same honest absence beside them.
    expect(byPolicy[POOL_PCT_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_pct_evidence'],
    });
    // And no outcome carried publish-wait evidence either, so
    // publish-wait reports the same honest absence beside them.
    expect(byPolicy[PUBLISH_WAIT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_publish_wait_evidence'],
    });
    // And no outcome carried diff-size evidence either, so
    // diff-size reports the same honest absence beside them.
    expect(byPolicy[DIFF_SIZE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_diff_evidence'],
    });
    // And no outcome proves a wall-check channel was live either —
    // no claim, advisory or market evaluation — so
    // session-handoff-rate reports the same honest absence.
    expect(byPolicy[SESSION_HANDOFF_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_handoff_evidence'],
    });
    // And no outcome carries a severity-resolved launch-attempt
    // receipt either, so launch-give-up-rate reports the same
    // honest absence beside them.
    expect(byPolicy[LAUNCH_GIVE_UP_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_giveup_evidence'],
    });
    // break-master-rate reads the same merge verdicts revert-rate did:
    // beta's three merged outcomes clear the bar at a 0 breakage rate
    // while alpha's single merged outcome stays under it.
    expect(byPolicy[BREAK_MASTER_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['break_master_preference', 'no_escalation'],
    });
    // And no outcome carried a recorded ci_wall_s boundary pair
    // either, so ci-wall reports the same honest absence beside
    // them.
    expect(byPolicy[CI_WALL_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_wall_evidence'],
    });
    // And no outcome's member carried a recorded task_outcome word
    // either — solo jobs record none — so batch-retry-rate reports
    // the same honest absence beside them.
    expect(byPolicy[BATCH_RETRY_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_batch_retry_evidence'],
    });
    // And no held merge recorded cost_usd either, so
    // cost-per-merge reports the same honest absence beside them.
    expect(byPolicy[COST_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_cost_evidence'],
    });
    // And no outcome carried a complete token breakdown either, so
    // cache-write-share reports the same honest absence beside them.
    expect(byPolicy[CACHE_WRITE_SHARE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_cache_write_evidence'],
    });
    // And no outcome recorded a finish verdict or a claude_recovery
    // spawn receipt either, so recovery-respawn-rate reports the same
    // honest absence beside them.
    expect(byPolicy[RECOVERY_RESPAWN_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_respawn_evidence'],
    });
    // And no outcome resolved a launch-cost probe row either, so
    // launch-footprint reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FOOTPRINT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_proc_evidence'],
    });
    // cpu-footprint reads the same probe rows' CPU figure, so it
    // reports the same honest absence beside them.
    expect(byPolicy[CPU_FOOTPRINT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_cpu_footprint_evidence'],
    });
    // And no outcome's standing launch row recorded a host memory
    // reading either, so memory-headroom reports the same honest
    // absence beside them.
    expect(byPolicy[MEMORY_HEADROOM_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_memory_headroom_evidence'],
    });
    // And no outcome carried an eval pass^k score either, so passk
    // reports the same honest absence beside them.
    expect(byPolicy[PASSK_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_passk_evidence'],
    });
    // And no outcome carried a node-runner verdict either, so
    // node-failure-rate reports the same honest absence beside them.
    expect(byPolicy[NODE_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_node_failure_evidence'],
    });
    // And no outcome carried a session-pool finish verdict either, so
    // session-pool-lease-rate reports the same honest absence beside them.
    expect(byPolicy[SESSION_POOL_LEASE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_session_pool_evidence'],
    });
  });

  it('evaluates tokens-per-merge on recorded token evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-TK-1' }), { lane: 'alpha' }, 1));
    const tokenOutcomes = [
      mkOutcome('t1', 'alpha', true, 1000), mkOutcome('t2', 'alpha', true, 1000), mkOutcome('t3', 'alpha', true, 1000),
      mkOutcome('t4', 'beta', true, 400), mkOutcome('t5', 'beta', true, 400), mkOutcome('t6', 'beta', true, 400),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => tokenOutcomes }),
    });
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's held merges recorded 400 tokens each against alpha's 1000 —
    // the efficiency pick disagrees with the live alpha lane.
    expect(byPolicy[TOKENS_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['tokens_per_merged_preference', 'no_escalation'],
    });
    expect(byPolicy[TOKENS_PER_MERGE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', token_known: 3, tokens_per_merged: 1000 }),
      expect.objectContaining({ lane: 'beta', token_known: 3, tokens_per_merged: 400 }),
    ]);
    // The same outcomes recorded no ci_first_pass verdict, so
    // ci-first-pass reports the honest absence beside them.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no wall_s either, so wall-time-per-merge reports the same
    // honest absence.
    expect(byPolicy[WALL_TIME_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_wall_evidence'],
    });
    // And no cross_review verdicts, so review-acceptance reports the
    // same honest absence beside them.
    expect(byPolicy[REVIEW_ACCEPTANCE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_evidence'],
    });
    // And no merge verdict recorded ttm_s, so merge-latency reports the
    // same honest absence beside them.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates ci-first-pass on recorded CI verdicts without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-CI-1' }), { lane: 'alpha' }, 1));
    const ciOutcomes = [
      mkOutcome('c1', 'alpha', true, null, false), mkOutcome('c2', 'alpha', true, null, false), mkOutcome('c3', 'alpha', true, null, true),
      mkOutcome('c4', 'beta', true, null, true), mkOutcome('c5', 'beta', true, null, true), mkOutcome('c6', 'beta', true, null, true),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => ciOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort went 3/3 first-pass against alpha's 1/3 — the
    // cleanliness pick disagrees with the live alpha lane.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['ci_first_pass_preference', 'no_escalation'],
    });
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', ci_known: 3, ci_first_pass_rate: 0.3333 }),
      expect.objectContaining({ lane: 'beta', ci_known: 3, ci_first_pass_rate: 1 }),
    ]);
    // The same outcomes recorded no wall_s, so wall-time-per-merge
    // reports the honest absence beside them.
    expect(byPolicy[WALL_TIME_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_wall_evidence'],
    });
    // And no cross_review verdicts, so review-acceptance reports the
    // same honest absence beside them.
    expect(byPolicy[REVIEW_ACCEPTANCE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_evidence'],
    });
    // And no merge verdict recorded ttm_s, so merge-latency reports the
    // same honest absence beside them.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates wall-time-per-merge on recorded wall evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-WT-1' }), { lane: 'alpha' }, 1));
    const wallOutcomes = [
      mkOutcome('w1', 'alpha', true, null, null, 1200), mkOutcome('w2', 'alpha', true, null, null, 1200), mkOutcome('w3', 'alpha', true, null, null, 1200),
      mkOutcome('w4', 'beta', true, null, null, 300), mkOutcome('w5', 'beta', true, null, null, 300), mkOutcome('w6', 'beta', true, null, null, 300),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => wallOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's held merges recorded a 300s mean wall against alpha's
    // 1200s — the speed pick disagrees with the live alpha lane.
    expect(byPolicy[WALL_TIME_PER_MERGE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['wall_time_preference', 'no_escalation'],
    });
    expect(byPolicy[WALL_TIME_PER_MERGE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', wall_known: 3, wall_s_mean: 1200 }),
      expect.objectContaining({ lane: 'beta', wall_known: 3, wall_s_mean: 300 }),
    ]);
    // And no merge verdict recorded ttm_s, so merge-latency reports the
    // same honest absence beside them.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates review-acceptance on recorded review verdicts without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-RA-1' }), { lane: 'alpha' }, 1));
    const review = (outcome: 'approve' | 'reject') => ({ outcome, at: '2024-01-01T00:00:00.000Z', reasons: [] });
    const reviewOutcomes = [
      mkOutcome('r1', 'alpha', true, null, null, null, review('approve')),
      mkOutcome('r2', 'alpha', true, null, null, null, review('approve')),
      mkOutcome('r3', 'alpha', true, null, null, null, review('reject')),
      // beta's verdicts judge its resolved failure the same as its held
      // merges — the review verdict is about the PR, not the merge.
      mkOutcome('r4', 'beta', false, null, null, null, review('approve')),
      mkOutcome('r5', 'beta', true, null, null, null, review('approve')),
      mkOutcome('r6', 'beta', true, null, null, null, review('approve')),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => reviewOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort went 3/3 accepted against alpha's 2/3 — the
    // review-quality pick disagrees with the live alpha lane.
    expect(byPolicy[REVIEW_ACCEPTANCE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_acceptance_preference', 'no_escalation'],
    });
    expect(byPolicy[REVIEW_ACCEPTANCE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_known: 3, review_accept_rate: 0.6667 }),
      expect.objectContaining({ lane: 'beta', review_known: 3, review_accept_rate: 1 }),
    ]);
    // The same outcomes recorded no ci_first_pass verdict, so
    // ci-first-pass reports the honest absence beside them.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no merge verdict recorded ttm_s, so merge-latency reports the
    // same honest absence beside them.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates merge-latency on recorded merge-latency evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-ML-1' }), { lane: 'alpha' }, 1));
    const ttmOutcomes = [
      mkOutcome('m1', 'alpha', true, null, null, null, null, 7200), mkOutcome('m2', 'alpha', true, null, null, null, null, 7200), mkOutcome('m3', 'alpha', true, null, null, null, null, 7200),
      mkOutcome('m4', 'beta', true, null, null, null, null, 1800), mkOutcome('m5', 'beta', true, null, null, null, null, 1800), mkOutcome('m6', 'beta', true, null, null, null, null, 1800),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => ttmOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's held merges recorded a 1800s mean opened-to-merged against
    // alpha's 7200s — the latency pick disagrees with the live alpha lane.
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_latency_preference', 'no_escalation'],
    });
    expect(byPolicy[MERGE_LATENCY_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', ttm_known: 3, ttm_s_mean: 7200 }),
      expect.objectContaining({ lane: 'beta', ttm_known: 3, ttm_s_mean: 1800 }),
    ]);
    // The same outcomes recorded no ci_first_pass verdict, so
    // ci-first-pass reports the honest absence beside them.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no finish row recorded the empty verdict either, so
    // empty-finish-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates empty-finish-rate on recorded finish verdicts without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-EF-1' }), { lane: 'alpha' }, 1));
    const emptyOutcomes = [
      // alpha (live): four recorded finish verdicts, one empty — the
      // tally counts every member outcome, so the resolved failure and
      // the in-flight claim carrying the verdict count the same as a
      // held merge's: an empty finish never reaches a merge verdict.
      mkOutcome('e1', 'alpha', true, null, null, null, null, null, false),
      mkOutcome('e2', 'alpha', true, null, null, null, null, null, false),
      mkOutcome('e3', 'alpha', false, null, null, null, null, null, true),
      mkOutcome('e4', 'alpha', null, null, null, null, null, null, false),
      // beta: three recorded non-empty finishes — strictly lower
      // empty-finish rate (0 over 3 against alpha's 1 over 4).
      mkOutcome('e5', 'beta', true, null, null, null, null, null, false),
      mkOutcome('e6', 'beta', true, null, null, null, null, null, false),
      mkOutcome('e7', 'beta', false, null, null, null, null, null, false),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => emptyOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded zero empty finishes against alpha's 1-in-4 —
    // the productivity pick disagrees with the live alpha lane.
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['empty_finish_preference', 'no_escalation'],
    });
    expect(byPolicy[EMPTY_FINISH_RATE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', empty_known: 4, empty_rate: 0.25 }),
      expect.objectContaining({ lane: 'beta', empty_known: 3, empty_rate: 0 }),
    ]);
    // The same outcomes recorded no ci_first_pass verdict, so
    // ci-first-pass reports the honest absence beside them.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no standing PR carried merge-queue evidence, so
    // merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no standing PR carried a findings-known review-gate
    // observation either, so review-load reports the same honest
    // absence beside them.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates merge-queue-friction on recorded merge-queue evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-MQ-1' }), { lane: 'alpha' }, 1));
    const queue = (over: Partial<MergeQueueEvidence> = {}): MergeQueueEvidence => ({
      events: 3, blocked_reasons: [], conflicts: 0, check_failures: 0,
      required_check_failures: 0, checks_passed: 1, check_observations: 2,
      retries: 0, retry_failures: 0, recuts: 0, auto_merge: null,
      ...over,
    });
    const mqOutcome = (job_id: string, lane: string, merged: boolean | null, merge_queue: MergeQueueEvidence | null): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), merge_queue,
    });
    const frictionOutcomes = [
      // alpha (live): four queue-observed outcomes, two frictioned — the
      // tally counts every member outcome, so the in-flight claim's
      // clean queue record counts the same as a held merge's.
      mqOutcome('q1', 'alpha', true, queue()),
      mqOutcome('q2', 'alpha', true, queue({ conflicts: 1, events: 5 })),
      mqOutcome('q3', 'alpha', false, queue({ blocked_reasons: ['required_checks'], check_failures: 2, required_check_failures: 1, events: 6 })),
      mqOutcome('q4', 'alpha', null, queue()),
      // beta: three queue-observed clean merges — strictly lower
      // friction rate (0 over 3 against alpha's 2 over 4).
      mqOutcome('q5', 'beta', true, queue()),
      mqOutcome('q6', 'beta', false, queue()),
      mqOutcome('q7', 'beta', true, queue()),
      // An outcome whose standing PR carried no merge-queue evidence
      // contributes nothing — unknown queue behavior is never scored.
      mqOutcome('q8', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => frictionOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded zero queue friction against alpha's 2-in-4 —
    // the friction pick disagrees with the live alpha lane.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['merge_queue_friction_preference', 'no_escalation'],
    });
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', merge_queue_known: 4, merge_queue_friction_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', merge_queue_known: 3, merge_queue_friction_rate: 0 }),
    ]);
    // The same outcomes recorded no ci_first_pass verdict, so
    // ci-first-pass reports the honest absence beside them.
    expect(byPolicy[CI_FIRST_PASS_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates review-load on recorded review-gate observations without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-RL-1' }), { lane: 'alpha' }, 1));
    const load = (findings: number | null, state: 'triggered' | 'refused' = 'triggered') =>
      ({ state, findings, sampled: findings ?? 0, at: '2024-01-01T00:00:00.000Z' });
    const rlOutcome = (job_id: string, lane: string, merged: boolean | null, review_load: RouterOutcome['review_load']): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), review_load,
    });
    const loadOutcomes = [
      // alpha (live): four findings-known triggered observations, mean 6 —
      // the tally counts every member outcome, so the resolved failure's
      // and the in-flight claim's observations count the same as a held
      // merge's: review attention is recorded on the PR regardless of
      // the job's merge resolution.
      rlOutcome('l1', 'alpha', true, load(8)),
      rlOutcome('l2', 'alpha', true, load(4)),
      rlOutcome('l3', 'alpha', false, load(6)),
      rlOutcome('l4', 'alpha', null, load(6)),
      // beta: three findings-known observations at mean 2 — strictly
      // lower recorded review findings.
      rlOutcome('l5', 'beta', true, load(2)),
      rlOutcome('l6', 'beta', false, load(2)),
      rlOutcome('l7', 'beta', true, load(2)),
      // Non-measurements contribute nothing: a refused observation never
      // read findings, a triggered row whose fetch failed carries null,
      // and an outcome with no joined observation stays unknown.
      rlOutcome('l8', 'alpha', true, load(null, 'refused')),
      rlOutcome('l9', 'alpha', true, load(null)),
      rlOutcome('l10', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => loadOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a mean of 2 findings against alpha's 6 —
    // the lighter-review pick disagrees with the live alpha lane.
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['review_load_preference', 'no_escalation'],
    });
    expect(byPolicy[REVIEW_LOAD_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', review_load_known: 4, review_findings_mean: 6 }),
      expect.objectContaining({ lane: 'beta', review_load_known: 3, review_findings_mean: 2 }),
    ]);
    // The same outcomes' standing PRs carried no merge-queue evidence,
    // so merge-queue-friction reports the same honest absence beside them.
    expect(byPolicy[MERGE_QUEUE_FRICTION_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'],
    });
    // And no outcome carried dispatch evidence either, so
    // launch-failure-rate reports the same honest absence beside them.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'],
    });
    // And no outcome carried run evidence either, so
    // provider-wall-rate reports the same honest absence beside them.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'],
    });
    // And no finish row carried an empty-diff classification either, so
    // empty-error-rate reports the same honest absence beside them.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'],
    });
    // And no outcome carried run evidence either, so pool-throttle-rate
    // reports the same honest absence beside them.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'alpha', disagreed: false,
      support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'],
    });
  });

  it('evaluates launch-failure-rate on recorded launch-failure evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-LF-1' }), { lane: 'alpha' }, 1));
    const lfOutcome = (job_id: string, lane: string, merged: boolean | null, claimed: boolean, launch_fail_reason: string | null): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), claimed, launch_fail_reason,
    });
    const launchOutcomes = [
      // alpha (live): four dispatched outcomes, two carrying a recorded
      // launch_failed receipt — launch churn the merge verdict cannot
      // see: a retried-then-merged job still burned attempts.
      lfOutcome('f1', 'alpha', true, true, null),
      lfOutcome('f2', 'alpha', true, true, 'provider_unavailable'),
      lfOutcome('f3', 'alpha', false, true, 'resource_exhausted'),
      lfOutcome('f4', 'alpha', null, true, null),
      // beta: four dispatched outcomes, one recorded launch failure —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // launch_failed-only row proves dispatch without a surviving
      // claim receipt — post-claim execution evidence.
      lfOutcome('f5', 'beta', true, true, null),
      lfOutcome('f6', 'beta', true, true, null),
      lfOutcome('f7', 'beta', false, true, null),
      lfOutcome('f8', 'beta', true, false, 'provider_unavailable'),
      // An outcome whose retained window carries neither a claim nor a
      // launch_failed receipt contributes nothing — unknown launch
      // behavior is never scored.
      lfOutcome('f9', 'alpha', true, false, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => launchOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 1-in-4 launch-failure rate against
    // alpha's 2-in-4 — the churn pick disagrees with the live alpha lane.
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['launch_failure_preference', 'no_escalation'],
    });
    expect(byPolicy[LAUNCH_FAILURE_RATE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', launch_known: 4, launch_fail_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', launch_known: 4, launch_fail_rate: 0.25 }),
    ]);
  });

  it('evaluates provider-wall-rate on recorded provider-wall evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-PW-1' }), { lane: 'alpha' }, 1));
    const pwOutcome = (job_id: string, lane: string, merged: boolean | null, claimed: boolean, walled: boolean): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), claimed,
      provider_wall_trigger: walled ? 'usage-limit' : null,
      provider_wall_pattern: walled ? 'claude_usage_limit' : null,
      provider_wall_lane: walled ? lane : null,
    });
    const wallOutcomes = [
      // alpha (live): four run-evidenced outcomes, two carrying a
      // recorded autobackoff_hold receipt — a provider wall the merge
      // verdict cannot see: a walled run that recovered and merged
      // still burned the hold window.
      pwOutcome('w1', 'alpha', true, true, false),
      pwOutcome('w2', 'alpha', true, true, true),
      pwOutcome('w3', 'alpha', false, true, true),
      pwOutcome('w4', 'alpha', null, true, false),
      // beta: four run-evidenced outcomes, one recorded provider wall —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // wall-only row proves the run without a surviving claim receipt
      // — post-claim execution evidence.
      pwOutcome('w5', 'beta', true, true, false),
      pwOutcome('w6', 'beta', true, true, false),
      pwOutcome('w7', 'beta', false, true, false),
      pwOutcome('w8', 'beta', true, false, true),
      // An outcome whose retained window carries neither a claim nor a
      // provider-wall receipt contributes nothing — unknown wall
      // behavior is never scored.
      pwOutcome('w9', 'alpha', true, false, false),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => wallOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 1-in-4 provider-wall rate against
    // alpha's 2-in-4 — the wall pick disagrees with the live alpha lane.
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['provider_wall_preference', 'no_escalation'],
    });
    expect(byPolicy[PROVIDER_WALL_RATE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', provider_wall_known: 4, provider_wall_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', provider_wall_known: 4, provider_wall_rate: 0.25 }),
    ]);
  });

  it('evaluates empty-error-rate on recorded empty-class evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-EE-1' }), { lane: 'alpha' }, 1));
    const eeOutcome = (job_id: string, lane: string, merged: boolean | null, empty_class: RouterOutcome['empty_class']): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), empty_class,
    });
    const classOutcomes = [
      // alpha (live): four classification-evidenced outcomes, two
      // carrying an 'error'-class empty finish — the tally counts
      // every member outcome, so the in-flight claim's recorded
      // classification counts the same as a held merge's: an
      // infra-error empty is recorded on the job regardless of merge
      // resolution — a retried-then-merged job still burned the
      // error-class finish the merge verdict cannot see.
      eeOutcome('e1', 'alpha', true, 'no_diff'),
      eeOutcome('e2', 'alpha', true, 'error'),
      eeOutcome('e3', 'alpha', false, 'unknown'),
      eeOutcome('e4', 'alpha', null, 'error'),
      // beta: four classification-evidenced outcomes, one 'error' —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // no_diff and unknown labels stay in the denominator as
      // classified non-error evidence, the same split the producer's
      // own empty_error_rate rollup keeps.
      eeOutcome('e5', 'beta', true, 'no_diff'),
      eeOutcome('e6', 'beta', true, 'no_diff'),
      eeOutcome('e7', 'beta', false, 'unknown'),
      eeOutcome('e8', 'beta', true, 'error'),
      // An outcome whose retained window recorded no empty-diff
      // classification contributes nothing — unknown empty behavior
      // is never scored.
      eeOutcome('e9', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => classOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 1-in-4 error-class share against
    // alpha's 2-in-4 — the clean-classification pick disagrees with
    // the live alpha lane.
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['empty_error_preference', 'no_escalation'],
    });
    expect(byPolicy[EMPTY_ERROR_RATE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', empty_error_known: 4, empty_error_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', empty_error_known: 4, empty_error_rate: 0.25 }),
    ]);
  });

  it('evaluates pool-throttle-rate on recorded pool-throttle evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-PT-1' }), { lane: 'alpha' }, 1));
    const ptOutcome = (job_id: string, lane: string, merged: boolean | null, claimed: boolean, throttled: boolean): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), claimed,
      pool_kind: throttled ? 'usage_limit' : null,
    });
    const throttleOutcomes = [
      // alpha (live): four run-evidenced outcomes, two carrying a
      // recorded pool receipt — a slot-throttle detection the merge
      // verdict cannot see: a throttled run that recovered and
      // merged still burned the limit window.
      ptOutcome('p1', 'alpha', true, true, false),
      ptOutcome('p2', 'alpha', true, true, true),
      ptOutcome('p3', 'alpha', false, true, true),
      ptOutcome('p4', 'alpha', null, true, false),
      // beta: four run-evidenced outcomes, one recorded pool receipt —
      // strictly lower rate (1 over 4 against alpha's 2 over 4). The
      // pool-only row proves the run without a surviving claim
      // receipt — detection-time execution evidence.
      ptOutcome('p5', 'beta', true, true, false),
      ptOutcome('p6', 'beta', true, true, false),
      ptOutcome('p7', 'beta', false, true, false),
      ptOutcome('p8', 'beta', true, false, true),
      // An outcome whose retained window carries neither a claim, a
      // provider-wall receipt nor a pool receipt contributes nothing —
      // unknown throttle behavior is never scored.
      ptOutcome('p9', 'alpha', true, false, false),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => throttleOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 1-in-4 slot-throttle rate against
    // alpha's 2-in-4 — the low-throttle pick disagrees with the live
    // alpha lane.
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['pool_throttle_preference', 'no_escalation'],
    });
    expect(byPolicy[POOL_THROTTLE_RATE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', pool_throttle_known: 4, pool_throttle_rate: 0.5 }),
      expect.objectContaining({ lane: 'beta', pool_throttle_known: 4, pool_throttle_rate: 0.25 }),
    ]);
  });

  it('evaluates queue-wait on recorded queue-wait evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-QW-1' }), { lane: 'alpha' }, 1));
    const qwOutcome = (job_id: string, lane: string, merged: boolean | null, wait: number | null): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), queue_wait_s: wait,
    });
    const waitOutcomes = [
      // alpha (live): four outcomes carrying recorded queue waits —
      // the tally counts every member outcome, so the in-flight
      // claim's wait counts the same as a held merge's: the wait is
      // recorded on the job before its run resolves.
      qwOutcome('w1', 'alpha', true, 100),
      qwOutcome('w2', 'alpha', true, 200),
      qwOutcome('w3', 'alpha', false, 300),
      qwOutcome('w4', 'alpha', null, 400),
      // beta: four recorded waits averaging far lower — strictly
      // undercutting alpha's 250s mean.
      qwOutcome('w5', 'beta', true, 10),
      qwOutcome('w6', 'beta', true, 20),
      qwOutcome('w7', 'beta', false, 30),
      qwOutcome('w8', 'beta', true, 40),
      // An outcome whose retained window recorded no
      // arrival→first-dispatch pair contributes nothing — unknown
      // wait is never scored as a zero.
      qwOutcome('w9', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => waitOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 25s mean queue wait against alpha's
    // 250s — the low-wait pick disagrees with the live alpha lane.
    expect(byPolicy[QUEUE_WAIT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['queue_wait_preference', 'no_escalation'],
    });
    expect(byPolicy[QUEUE_WAIT_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', queue_wait_known: 4, queue_wait_s_mean: 250 }),
      expect.objectContaining({ lane: 'beta', queue_wait_known: 4, queue_wait_s_mean: 25 }),
    ]);
  });

  it('evaluates publish-wait on recorded publish-wait evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-PW-1' }), { lane: 'alpha' }, 1));
    const pwOutcome = (job_id: string, lane: string, merged: boolean | null, wait: number | null): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), publish_wait_s: wait,
    });
    const waitOutcomes = [
      // alpha (live): four outcomes carrying recorded publish waits —
      // the tally counts every member outcome, so the in-flight
      // claim's wait counts the same as a held merge's: the wait is
      // recorded when finished work reaches the station, before its
      // merge resolution.
      pwOutcome('p1', 'alpha', true, 100),
      pwOutcome('p2', 'alpha', true, 200),
      pwOutcome('p3', 'alpha', false, 300),
      pwOutcome('p4', 'alpha', null, 400),
      // beta: four recorded waits averaging far lower — strictly
      // undercutting alpha's 250s mean.
      pwOutcome('p5', 'beta', true, 10),
      pwOutcome('p6', 'beta', true, 20),
      pwOutcome('p7', 'beta', false, 30),
      pwOutcome('p8', 'beta', true, 40),
      // An outcome whose retained window recorded no finish→publish
      // pair contributes nothing — unknown wait is never scored as a
      // zero.
      pwOutcome('p9', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => waitOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 25s mean publish wait against alpha's
    // 250s — the low-wait pick disagrees with the live alpha lane.
    expect(byPolicy[PUBLISH_WAIT_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['publish_wait_preference', 'no_escalation'],
    });
    expect(byPolicy[PUBLISH_WAIT_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', publish_wait_known: 4, publish_wait_s_mean: 250 }),
      expect.objectContaining({ lane: 'beta', publish_wait_known: 4, publish_wait_s_mean: 25 }),
    ]);
  });

  it('evaluates diff-size on recorded diff-size evidence without any weights journal', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-DS-1' }), { lane: 'alpha' }, 1));
    const dsOutcome = (job_id: string, lane: string, merged: boolean | null, lines: number | null): RouterOutcome => ({
      ...mkOutcome(job_id, lane, merged), diff_lines: lines,
    });
    const sizeOutcomes = [
      // alpha (live): four outcomes carrying recorded diff sizes —
      // the tally counts every member outcome, so the in-flight
      // claim's size counts the same as a held merge's: the size is
      // recorded when the job's last finish ran, before its merge
      // resolution.
      dsOutcome('d1', 'alpha', true, 1000),
      dsOutcome('d2', 'alpha', true, 2000),
      dsOutcome('d3', 'alpha', false, 3000),
      dsOutcome('d4', 'alpha', null, 4000),
      // beta: four recorded sizes averaging far lower — strictly
      // undercutting alpha's 2500-line mean.
      dsOutcome('d5', 'beta', true, 100),
      dsOutcome('d6', 'beta', true, 200),
      dsOutcome('d7', 'beta', false, 300),
      dsOutcome('d8', 'beta', true, 400),
      // An outcome whose retained window recorded no usable line
      // total contributes nothing — unknown size is never scored as
      // a guessed small or large diff.
      dsOutcome('d9', 'alpha', true, null),
    ];
    const result = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ outcomes: async () => sizeOutcomes }),
    });
    // Fifty-six always-on policies evaluate; tune-weights stays out
    // while the weights journal retains nothing.
    expect(result).toMatchObject({ evaluated: 56, failed: 0, deferred_rows: 0 });
    const rows = shadowRows().map(l => JSON.parse(l));
    const byPolicy = Object.fromEntries(rows.map(r => [r.policy, r]));
    // beta's cohort recorded a 250-line mean diff against alpha's
    // 2500 — the small-diff pick disagrees with the live alpha lane.
    expect(byPolicy[DIFF_SIZE_SHADOW_POLICY]).toMatchObject({
      live_lane: 'alpha', shadow_lane: 'beta', disagreed: true, support_status: 'supported',
      reason_codes: ['diff_size_preference', 'no_escalation'],
    });
    expect(byPolicy[DIFF_SIZE_SHADOW_POLICY].lane_stats).toEqual([
      expect.objectContaining({ lane: 'alpha', diff_lines_known: 4, diff_lines_mean: 2500 }),
      expect.objectContaining({ lane: 'beta', diff_lines_known: 4, diff_lines_mean: 250 }),
    ]);
  });

  it('records only the outcome-evidence policies when the weights read is missing, empty, unreadable-state or throwing', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-TW-2' }), { lane: 'alpha' }, 1));
    // Empty class-scoped table: no usable proposals -> tune-weights stays
    // out while the fifty-six outcome-evidence policies still record.
    const empty = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ weights: async () => weightRead(new Map()) }),
    });
    expect(empty.evaluated).toBe(56);
    expect(shadowRows().map(l => JSON.parse(l).policy)).toEqual(['class-failure-avoidance', TOKENS_PER_MERGE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY, MODELED_COST_PER_MERGE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY, SKIP_DECLINE_RATE_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY, PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY, ALREADY_DONE_RATE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY, FAILURE_CLASS_COVERAGE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY, ACUS_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, MERGE_RECUT_RATE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY, MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY, REVIEW_UNJUDGED_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, DIFF_BREADTH_SHADOW_POLICY]);
    // The watermark stays — only the output ledger resets between cases.
    rmSync(join(runs, 'metrics/route.shadow.jsonl'));

    // A throwing weights read must never defer the shared evaluation.
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-TW-3' }), { lane: 'alpha' }, 2));
    const threw = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({ weights: async () => { throw new Error('weights down'); } }),
    });
    expect(threw).toMatchObject({ state: 'read', evaluated: 56 });
    expect(shadowRows().map(l => JSON.parse(l).policy)).toEqual(['class-failure-avoidance', TOKENS_PER_MERGE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY, MODELED_COST_PER_MERGE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY, SKIP_DECLINE_RATE_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY, PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY, ALREADY_DONE_RATE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY, FAILURE_CLASS_COVERAGE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY, ACUS_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, MERGE_RECUT_RATE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY, MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY, REVIEW_UNJUDGED_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, DIFF_BREADTH_SHADOW_POLICY]);
    rmSync(join(runs, 'metrics/route.shadow.jsonl'));

    // A non-read state (missing journal) is the same absence.
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-TW-4' }), { lane: 'alpha' }, 3));
    const missing = await syncRouteShadowEvaluations({
      runsDir: runs,
      deps: deps({
        weights: async () => ({ state: 'missing', path: 'x', weights: new Map(), proposals: 0, malformed: 0, truncated: false }),
      }),
    });
    expect(missing.evaluated).toBe(56);
    expect(shadowRows().map(l => JSON.parse(l).policy)).toEqual(['class-failure-avoidance', TOKENS_PER_MERGE_SHADOW_POLICY, CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY, MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY, REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY, EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY, NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY, EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY, DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY, BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY, NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY, RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY, MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY, SESSION_POOL_LEASE_RATE_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY, MODELED_COST_PER_MERGE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY, SKIP_DECLINE_RATE_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY, PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY, ALREADY_DONE_RATE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY, FAILURE_CLASS_COVERAGE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY, ACUS_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY, MERGE_RECUT_RATE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY, MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY, REVIEW_UNJUDGED_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY, DIFF_BREADTH_SHADOW_POLICY]);
  });

  it('admits a request row only when every policy record fits the per-run cap', async () => {
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-CAP-A' }), { lane: 'alpha' }, 1));
    await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: 'RQ-CAP-B' }), { lane: 'alpha' }, 2));
    const table = new Map([[tuneWeightEvidenceKey('standard', 'beta'), 1.2]]);
    // maxEvals 1 under fifty-seven policies: the row cap floors at the policy
    // count so the journal cannot stall — one row's fifty-seven records land,
    // the second row defers whole rather than half-evaluating.
    const first = await syncRouteShadowEvaluations({
      runsDir: runs, maxEvals: 1,
      deps: deps({ weights: async () => weightRead(table) }),
    });
    expect(first).toMatchObject({ evaluated: 57, deferred_rows: 1 });
    expect(shadowRows()).toHaveLength(57);
    expect(shadowRows().map(l => JSON.parse(l).job)).toEqual(Array(57).fill('RQ-CAP-A'));

    const second = await syncRouteShadowEvaluations({
      runsDir: runs, maxEvals: 1,
      deps: deps({ weights: async () => weightRead(table) }),
    });
    expect(second).toMatchObject({ evaluated: 57, deferred_rows: 0 });
    expect(shadowRows()).toHaveLength(114);
    expect(shadowRows().map(l => JSON.parse(l).job)).toEqual([...Array(57).fill('RQ-CAP-A'), ...Array(57).fill('RQ-CAP-B')]);
  });

  it('drains MAX_SHADOW_REQUESTS_PER_RUN request rows per run on the default budget', async () => {
    // Twelve pending requests under the default (record-denominated
    // override absent) budget: the floor admits ten full request
    // evaluations — 560 records at fifty-six policies — and defers the
    // remaining two whole. The flat 100-record cap this replaces
    // admitted barely one request at the current registry size, so the
    // request floor is what keeps the per-cadence drain at the rate the
    // original ~11-policy registry provided.
    for (let i = 1; i <= 12; i++) {
      await recordShadowRouteRequest(runs, buildShadowRouteRequestRow(mkRequest({ job: `RQ-DEF-${i}` }), { lane: 'alpha' }, i));
    }
    const first = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(first).toMatchObject({ requests_seen: 12, invalid_rows: 0, evaluated: 560, failed: 0, deferred_rows: 2 });
    expect(shadowRows()).toHaveLength(560);
    expect(new Set(shadowRows().map(l => JSON.parse(l).job))).toEqual(
      new Set(Array.from({ length: 10 }, (_, i) => `RQ-DEF-${i + 1}`)),
    );

    const second = await syncRouteShadowEvaluations({ runsDir: runs, deps: deps() });
    expect(second).toMatchObject({ requests_seen: 2, evaluated: 112, failed: 0, deferred_rows: 0 });
    expect(shadowRows()).toHaveLength(672);
    expect(shadowRows().slice(-112).map(l => JSON.parse(l).job)).toEqual([...Array(56).fill('RQ-DEF-11'), ...Array(56).fill('RQ-DEF-12')]);
  });
});

describe('phm route decide capture', () => {
  it('appends a shadow-request row after answering, and the env flag opts out', async () => {
    writeFileSync(join(runs, 'models.json'), JSON.stringify({ alpha: 'gpt-6.1-sol', beta: 'gpt-6.1-sol' }));
    writeFileSync(join(runs, 'queue/slots.json'), JSON.stringify({ alpha: { target: 2, hard_cap: 2 }, beta: { target: 2, hard_cap: 2 } }));
    writeFileSync(join(runs, 'queue/admission.json'), '{"admit":true}');
    const reqPath = join(root, 'req.json');
    writeFileSync(reqPath, JSON.stringify(mkRequest({ job: 'RQ-DECIDE-1' })));

    expect(await cmdRoute(['decide', '--input', reqPath, '--root', runs, '--json'])).toBe(0);
    const decision = JSON.parse(logged.at(-1)!);
    expect(decision.lane).toBeTruthy();

    const rows = requestRows().map(l => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      schema: SHADOW_REQUEST_SCHEMA,
      request: { job: 'RQ-DECIDE-1', repo: 'phantom' },
      live: { lane: decision.lane },
    });

    vi.stubEnv('ASHLR_ROUTE_SHADOW_RECORD', '0');
    expect(await cmdRoute(['decide', '--input', reqPath, '--root', runs, '--json'])).toBe(0);
    expect(requestRows()).toHaveLength(1);
  });
});
