import { describe, expect, it } from 'vitest';
import type { TrajectoryRecord } from '../src/core/autonomy/trajectory-records.js';
import { projectFleetTrajectoryEligibility } from '../src/core/fleet/status.js';

const KEY = Buffer.alloc(32, 7);
const STARTED_AT = '2026-07-01T00:00:00.000Z';
const LATEST_AT = '2026-07-01T00:01:00.000Z';

function trajectory(overrides: Partial<TrajectoryRecord> = {}): TrajectoryRecord {
  return {
    version: 1,
    id: 'record-1',
    key: 'raw-key-must-not-persist',
    startedAt: STARTED_AT,
    latestAt: LATEST_AT,
    terminalOutcome: 'merged',
    proposalId: 'proposal-secret-1',
    runId: 'run-secret-1',
    trajectoryId: 'trajectory-secret-1',
    evidenceOutcome: { verificationPassed: true },
    coverage: {
      dispatch: true,
      proposal: true,
      evidence: true,
      decision: true,
      agentAction: true,
      skillUse: false,
    },
    timeline: [{
      ts: LATEST_AT,
      kind: 'evidence',
      outcome: 'passed',
      evidence: {
        target: 'branch',
        trustBasis: 'evidence',
        riskClass: 'low',
        verificationPassed: true,
        commandKinds: ['test'],
      },
    }],
    ...overrides,
  };
}

const DEPS = { identityKey: () => KEY };

describe('projectFleetTrajectoryEligibility', () => {
  it('surfaces the observation-only census without member digests or raw identity', () => {
    const result = projectFleetTrajectoryEligibility(
      [trajectory()],
      { trajectorySourceComplete: true, learningEpoch: '2026-07-01' },
      DEPS,
    );
    expect(result).toMatchObject({
      authority: 'observation-only',
      policyEligible: false,
      recursiveLearningEligible: false,
      evaluated: 1,
      learningEpoch: '2026-07-01',
      sourceComplete: true,
      selectionPropensityAvailable: false,
      candidateSetDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(result.unavailableReason).toBeUndefined();
    // This call supplies no post-merge population and no selection-propensity
    // ids, so those refusals are reported honestly rather than hidden.
    expect(result.refusalCounts).toMatchObject({
      'denominator-incomplete': 1,
      'selection-propensity-unavailable': 1,
      'protected-merge-unproven': 1,
      'post-merge-unobserved': 1,
    });
    const serialized = JSON.stringify(result);
    for (const raw of [
      'record-1',
      'proposal-secret-1',
      'run-secret-1',
      'trajectory-secret-1',
      'subjectDigest',
      'proposalDigest',
      'members',
    ]) expect(serialized).not.toContain(raw);
  });

  it('marks every member trajectory-source-incomplete when the join spine is degraded', () => {
    const result = projectFleetTrajectoryEligibility(
      [trajectory(), trajectory({
        id: 'record-2',
        trajectoryId: 'trajectory-secret-2',
        proposalId: 'proposal-secret-2',
      })],
      { trajectorySourceComplete: false, learningEpoch: '2026-07-01' },
      DEPS,
    );
    expect(result.evaluated).toBe(2);
    expect(result.sourceComplete).toBe(false);
    expect(result.refusalCounts['trajectory-source-incomplete']).toBe(2);
  });

  it('clears the selection-propensity refusal for trajectories the receipt store proves', () => {
    const result = projectFleetTrajectoryEligibility(
      [trajectory(), trajectory({
        id: 'record-2',
        trajectoryId: 'trajectory-secret-2',
        proposalId: 'proposal-secret-2',
      })],
      {
        trajectorySourceComplete: true,
        learningEpoch: '2026-07-01',
        selectionPropensityTrajectoryIds: new Set(['trajectory-secret-1']),
      },
      DEPS,
    );
    expect(result.evaluated).toBe(2);
    // Only the receipt-proven trajectory escapes the refusal; the aggregate
    // stays false because not every member has recorded propensity.
    expect(result.selectionPropensityAvailable).toBe(false);
    expect(result.refusalCounts['selection-propensity-unavailable']).toBe(1);
  });

  it('reports identity-key-unavailable with null measured fields, never a zeroed census', () => {
    const result = projectFleetTrajectoryEligibility(
      [trajectory()],
      { trajectorySourceComplete: true, learningEpoch: '2026-07-01' },
      { identityKey: () => null },
    );
    expect(result).toMatchObject({
      authority: 'observation-only',
      policyEligible: false,
      recursiveLearningEligible: false,
      unavailableReason: 'identity-key-unavailable',
      evaluated: null,
      sourceComplete: null,
      selectionPropensityAvailable: null,
      refusalCounts: {},
      candidateSetDigest: null,
    });
  });

  it('rejects an invalid learning epoch as unavailable input', () => {
    const result = projectFleetTrajectoryEligibility(
      [trajectory()],
      { trajectorySourceComplete: true, learningEpoch: '' },
      DEPS,
    );
    expect(result.unavailableReason).toBe('invalid-input');
    expect(result.evaluated).toBeNull();
  });
});
