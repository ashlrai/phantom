/**
 * Snapshot bounds for skill-use receipts and post-merge observations.
 * Carried from the D23 source PRs without editing the large trajectory suite,
 * which the file-scoped typecheck already rejects on master.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listTrajectoryRecords,
  summarizeTrajectoryLearning,
  type TrajectoryRecordReadDeps,
} from '../src/core/autonomy/trajectory-records.js';
import type { OutcomeRecord } from '../src/core/autonomy/outcome-records.js';
import type { DispatchProductionEvent } from '../src/core/fleet/dispatch-production-ledger.js';
import type { AgentActionEvent } from '../src/core/fleet/agent-action-ledger.js';
import type { Proposal, SkillUseEvent } from '../src/core/types.js';
import type { PostMergeObservation } from '../src/core/fleet/post-merge-observations.js';
import { ROUTER_POLICY_VERSION } from '../src/core/learning/causal.js';

const TS0 = '2026-07-09T12:00:00.000Z';
const TS1 = '2026-07-09T12:01:00.000Z';
const TS2 = '2026-07-09T12:02:00.000Z';
const TS3 = '2026-07-09T12:03:00.000Z';
const TS4 = '2026-07-09T12:04:00.000Z';
const REPO = '/tmp/ashlr-hub-fixture';
const RAW_SECRET = 'RAW_EVIDENCE_SECRET_SHOULD_NOT_LEAK';
const DIFF_SECRET = 'diff --git a/secret.ts b/secret.ts';
const STDOUT_SECRET = 'stdout contained literal-secret-value';
const TEST_NOW_MS = Date.parse('2026-07-10T12:00:00.000Z');

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(TEST_NOW_MS);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function dispatch(overrides: Partial<DispatchProductionEvent> = {}): DispatchProductionEvent {
  return {
    schemaVersion: 1,
    ts: TS0,
    itemId: 'item-1',
    source: 'goal',
    repo: REPO,
    title: 'Add elite verifier coverage',
    backend: 'local-coder',
    tier: 'local',
    model: 'qwen',
    assignedBy: 'test',
    routeReason: `route with ${RAW_SECRET}`,
    outcome: 'proposal-created',
    proposalCreated: true,
    proposalId: 'prop-1',
    runId: 'run-1',
    trajectoryId: 'traj-1',
    routeSnapshot: {
      backend: 'local-coder',
      tier: 'local',
      model: 'qwen',
      assignedBy: 'test',
      reason: 'metadata route snapshot',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
    },
    runEventSummary: {
      runId: 'run-1',
      status: 'done',
      outcome: 'proposal-created',
      proposalCreated: true,
      proposalId: 'prop-1',
      diffFiles: 2,
      diffLines: 24,
      actionCounts: { proposalCreated: 1, diffFiles: 2 },
    },
    evidenceOutcome: {
      target: 'proposal',
      trustBasis: 'verification',
      riskClass: 'low',
      verificationPassed: true,
      policyAllowed: true,
      gateCount: 5,
    },
    learningSource: 'dispatch-production',
    labelBasis: 'run-proposal-outcome',
    routerPolicyVersion: ROUTER_POLICY_VERSION,
    learningEpoch: '2026-07-09',
    spentUsd: 0,
    basis: 'run-proposal-outcome',
    ...overrides,
  };
}

function action(overrides: Partial<AgentActionEvent> = {}): AgentActionEvent {
  return {
    schemaVersion: 1,
    ts: TS4,
    actor: 'daemon',
    kind: 'dispatch',
    outcome: 'proposal-created',
    action: 'daemon:dispatch',
    summary: `agent action ${STDOUT_SECRET}`,
    repo: REPO,
    itemId: 'item-1',
    source: 'goal',
    proposalId: 'prop-1',
    runId: 'run-1',
    trajectoryId: 'traj-1',
    backend: 'local-coder',
    tier: 'local',
    model: 'qwen',
    routeSnapshot: {
      backend: 'local-coder',
      tier: 'local',
      model: 'qwen',
      assignedBy: 'test',
      reason: 'metadata route snapshot',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
    },
    routerPolicyVersion: ROUTER_POLICY_VERSION,
    learningEpoch: '2026-07-09',
    ...overrides,
  };
}

function outcomeRecord(overrides: Partial<OutcomeRecord> = {}): OutcomeRecord {
  return ({
    version: 1,
    proposal: {
      id: 'prop-1',
      repo: REPO,
      origin: 'agent',
      kind: 'patch',
      status: 'pending',
      title: 'Verifier proposal',
      createdAt: TS1,
      workItemId: 'item-1',
      workSource: 'goal',
      runId: 'run-1',
      trajectoryId: 'traj-1',
      riskClass: 'low',
      verifyResult: { passed: true, commands: ['npm test'], source: 'manual' },
      diffHash: 'sha256:diff-1',
      routeSnapshot: {
        backend: 'local-coder',
        tier: 'local',
        model: 'qwen',
        routerPolicyVersion: ROUTER_POLICY_VERSION,
      },
      runEventSummary: {
        runId: 'run-1',
        status: 'done',
        outcome: 'proposal-created',
        proposalCreated: true,
        proposalId: 'prop-1',
      },
      evidenceOutcome: {
        target: 'proposal',
        trustBasis: 'verification',
        riskClass: 'low',
        verificationPassed: true,
        policyAllowed: true,
      },
      learningSource: 'proposal-outcome',
      labelBasis: 'proposal-status',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
      learningEpoch: '2026-07-09',
    },
    lastActivityAt: TS3,
    evidencePacks: [{
      generatedAt: TS2,
      target: 'proposal',
      trustBasis: 'verification',
      riskClass: 'low',
      policy: {
        tier: 'docs-only',
        action: 'allow',
        allowed: true,
        reason: RAW_SECRET,
      },
      gates: {
        authority: { ok: true, detail: RAW_SECRET },
        provenance: { ok: true, detail: RAW_SECRET },
        verification: { ok: true, detail: `${RAW_SECRET} ${DIFF_SECRET}` },
        risk: { ok: true, detail: RAW_SECRET },
        scope: { ok: true, detail: RAW_SECRET },
      },
      verification: {
        passed: true,
        detail: `${RAW_SECRET} ${STDOUT_SECRET}`,
        commandKinds: ['typecheck', 'test'],
        baseBranch: 'main',
        baseHead: 'abc123',
        diffHash: 'sha256:diff-1',
        verifiedAt: TS2,
        source: 'contract',
      },
      trajectoryId: 'traj-1',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
      learningEpoch: '2026-07-09',
    }],
    decisions: [{
      ts: TS3,
      proposalId: 'prop-1',
      action: 'merged',
      verdict: 'ship',
      reason: `decision ${RAW_SECRET}`,
      workItemId: 'item-1',
      workSource: 'goal',
      runId: 'run-1',
      trajectoryId: 'traj-1',
      engine: 'codex',
      model: 'gpt-5.5',
      routerPolicyVersion: ROUTER_POLICY_VERSION,
      learningEpoch: '2026-07-09',
    }],
    judgeTraces: [],
    workedEvents: [],
    ...overrides,
  } as OutcomeRecord);
}

function skillUse(overrides: Partial<SkillUseEvent> = {}): SkillUseEvent {
  return {
    schemaVersion: 1,
    eventId: 'skill-use:event-1',
    ts: TS1,
    skillId: 'skill.proposal.private-id',
    skillRevision: 2,
    contentHash: 'a'.repeat(64),
    selectedAt: TS1,
    skillPolicyVersion: 'verified-skills-v1',
    mode: 'shadow',
    stage: 'selected',
    outcome: 'unknown',
    rank: 0,
    score: 0.9,
    reason: 'private selection reason',
    proposalId: 'prop-1',
    runId: 'run-1',
    trajectoryId: 'traj-1',
    ...overrides,
  };
}

function deps(overrides: Partial<TrajectoryRecordReadDeps> = {}): TrajectoryRecordReadDeps {
  return {
    readDispatchProductionEvents: () => [dispatch()],
    listOutcomeRecords: () => [outcomeRecord()],
    readAgentActions: () => [action()],
    readSkillUseEvents: () => [],
    loadProposal: (id) => ({
      id,
      repo: REPO,
      origin: 'agent',
      kind: 'patch',
      title: 'Verifier proposal',
      summary: 'summary',
      status: 'applied',
      createdAt: TS1,
      realizedMerge: {
        schemaVersion: 1,
        source: 'local-default-branch',
        base: 'main',
        baseBeforeOid: '1'.repeat(40),
        proposalHeadOid: '2'.repeat(40),
        mergeCommitOid: '3'.repeat(40),
        observedAt: TS3,
      },
    } as Proposal),
    ...overrides,
  };
}

describe('trajectory snapshot bounds', () => {
  it('counts skill-use receipts toward the publication gate only once their timestamp arrives', () => {
    const futureMs = TEST_NOW_MS + 1;
    const ids = ['a', 'b', 'c'];
    const readDeps = deps({
      readDispatchProductionEvents: () => ids.map((id) => dispatch({
        itemId: `item-${id}`, runId: `run-${id}`, trajectoryId: `traj-${id}`, proposalId: `prop-${id}`,
      })),
      listOutcomeRecords: () => ids.map((id) => outcomeRecord({
        proposal: {
          ...outcomeRecord().proposal,
          id: `prop-${id}`, workItemId: `item-${id}`, runId: `run-${id}`, trajectoryId: `traj-${id}`,
        },
      })),
      readAgentActions: () => [],
      readSkillUseEvents: () => ids.map((id) => skillUse({
        eventId: `skill-use:${id}`, runId: `run-${id}`, trajectoryId: `traj-${id}`, proposalId: `prop-${id}`,
        ts: id === 'c' ? new Date(futureMs).toISOString() : TS1,
      })),
    });
    const before = listTrajectoryRecords({ windowHours: 48, deps: readDeps });
    expect(before.find((record) => record.runId === 'run-c')?.coverage.skillUse).toBe(false);
    expect(summarizeTrajectoryLearning(before, 48).skillOutcomes).toBeUndefined();

    vi.mocked(Date.now).mockReturnValue(futureMs);
    const atReceipt = listTrajectoryRecords({ windowHours: 48, deps: readDeps });
    expect(summarizeTrajectoryLearning(atReceipt, 48).skillOutcomes?.selections).toBe(3);
  });

  it('withholds skill outcomes until a future selection time is inside the snapshot', () => {
    const options = {
      windowHours: 24,
      deps: deps({
        readDispatchProductionEvents: () => [
          dispatch({ ts: TS1, proposalId: undefined, runId: 'run-a', trajectoryId: 'traj-a' }),
          dispatch({ ts: TS2, proposalId: undefined, runId: 'run-b', trajectoryId: 'traj-b' }),
          dispatch({ ts: TS3, proposalId: undefined, runId: 'run-c', trajectoryId: 'traj-c' }),
        ],
        listOutcomeRecords: () => [],
        readAgentActions: () => [],
        readSkillUseEvents: () => [
          skillUse({ eventId: 'skill-use:a', proposalId: undefined, runId: 'run-a', trajectoryId: 'traj-a' }),
          skillUse({ eventId: 'skill-use:b', proposalId: undefined, runId: 'run-b', trajectoryId: 'traj-b' }),
          skillUse({
            eventId: 'skill-use:c-future-selection',
            ts: TS3,
            selectedAt: new Date(TEST_NOW_MS + 60_000).toISOString(),
            proposalId: undefined,
            runId: 'run-c',
            trajectoryId: 'traj-c',
          }),
        ],
      }),
    };
    const before = summarizeTrajectoryLearning(listTrajectoryRecords(options), 24);
    expect(before.skillObservation.sampleState).toBe('insufficient-sample');
    expect(before.skillOutcomes).toBeUndefined();

    vi.mocked(Date.now).mockReturnValue(TEST_NOW_MS + 60_000);
    const atBoundary = summarizeTrajectoryLearning(listTrajectoryRecords(options), 24);
    expect(atBoundary.skillObservation.sampleState).toBe('observed');
    expect(atBoundary.skillObservation.observedTrajectoryCoverage?.count).toBe(3);
  });

  it('ignores a post-merge observation dated after the snapshot', () => {
    const future: PostMergeObservation = {
      schemaVersion: 1,
      eventId: 'f'.repeat(64),
      observedAt: new Date(TEST_NOW_MS + 1).toISOString(),
      authority: 'observation-only',
      outcome: 'reverted',
      basis: 'git-revert-reference',
      confidence: 'deterministic',
      repo: REPO,
      proposalId: 'prop-1',
      runId: 'run-1',
      trajectoryId: 'traj-1',
      workItemId: 'item-1',
      mergeCommit: 'a'.repeat(40),
      observedHead: 'b'.repeat(40),
      baselineHead: 'c'.repeat(40),
      labelBasis: 'post-merge-regression',
      attestation: 'd'.repeat(64),
    };
    const [record] = listTrajectoryRecords({
      windowHours: 1000,
      deps: deps({
        listOutcomeRecords: () => [outcomeRecord({ postMergeObservations: [future] })],
      }),
    });
    expect(record?.timeline.some((event) => event.kind === 'post-merge')).toBe(false);
    expect(record?.realizedOutcome).toBeUndefined();
  });
});
