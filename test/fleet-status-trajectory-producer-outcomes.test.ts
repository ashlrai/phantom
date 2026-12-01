/**
 * fleet-status-trajectory-producer-outcomes.test.ts — the producerOutcomes
 * partition: per-backend trajectory outcome tallies from
 * summarizeTrajectoryLearning, and their source-health withholding through
 * withholdTrajectoryMetrics in fleet status.
 */
import { describe, expect, it } from 'vitest';
import { withholdTrajectoryMetrics } from '../src/core/fleet/status.js';
import {
  summarizeTrajectoryLearning,
  type TrajectoryLearningStatus,
  type TrajectoryRecord,
} from '../src/core/autonomy/trajectory-records.js';

const TS0 = '2026-07-09T12:00:00.000Z';
const TS4 = '2026-07-09T12:04:00.000Z';

function producerRecord(id: string, overrides: Partial<TrajectoryRecord> = {}): TrajectoryRecord {
  return {
    version: 1,
    id,
    key: id,
    startedAt: TS0,
    latestAt: TS4,
    terminalOutcome: 'merged',
    coverage: {
      dispatch: true, proposal: true, evidence: true,
      decision: true, agentAction: true, skillUse: false,
    },
    timeline: [],
    ...overrides,
  };
}

describe('summarizeTrajectoryLearning producerOutcomes', () => {
  it('partitions trajectory outcomes by recorded producing backend', () => {
    const summary = summarizeTrajectoryLearning([
      producerRecord('t-codex-merged', { backend: 'codex', realizedOutcome: 'reverted' }),
      producerRecord('t-codex-failed', { backend: 'codex', terminalOutcome: 'failed' }),
      producerRecord('t-claude-pending', { backend: 'claude', terminalOutcome: 'pending' }),
      producerRecord('t-no-backend', { terminalOutcome: 'handoff' }),
      producerRecord('t-null-backend', { backend: null, terminalOutcome: 'cancelled' }),
      // Not learning-eligible: no proposal coverage, so it never enters the partition.
      producerRecord('t-ineligible', {
        backend: 'codex',
        terminalOutcome: 'merged',
        coverage: {
          dispatch: true, proposal: false, evidence: true,
          decision: true, agentAction: true, skillUse: false,
        },
      }),
    ], 24);

    expect(summary.producerOutcomes?.backends).toEqual([
      {
        backend: 'codex',
        trajectories: 2,
        terminalOutcomes: { merged: 1, failed: 1 },
        realizedOutcomes: { reverted: 1 },
      },
      {
        backend: 'unknown',
        trajectories: 2,
        terminalOutcomes: { handoff: 1, cancelled: 1 },
      },
      {
        backend: 'claude',
        trajectories: 1,
        terminalOutcomes: { pending: 1 },
      },
    ]);
    // The partition covers exactly the learning-eligible population the
    // pooled tallies count — ineligible records never leak into a backend row.
    const total = summary.producerOutcomes!.backends.reduce((n, row) => n + row.trajectories, 0);
    expect(total).toBe(summary.population?.learningEligible);
    expect(summary.terminalOutcomes).toMatchObject({
      merged: 1, failed: 1, pending: 1, handoff: 1, cancelled: 1,
    });
  });

  it('groups blank and missing backends under unknown, never guessing', () => {
    const summary = summarizeTrajectoryLearning([
      producerRecord('t-blank', { backend: '   ', terminalOutcome: 'failed' }),
      producerRecord('t-undefined', { terminalOutcome: 'rejected' }),
    ], 24);

    expect(summary.producerOutcomes?.backends).toEqual([
      {
        backend: 'unknown',
        trajectories: 2,
        terminalOutcomes: { failed: 1, rejected: 1 },
      },
    ]);
  });
});

function statusSummary(): TrajectoryLearningStatus {
  return {
    version: 1,
    windowHours: 24,
    trajectories: 3,
    population: { observed: 3, learningEligible: 3, incomplete: 0, degraded: 0 },
    terminalOutcomes: {
      merged: 2, rejected: 0, handoff: 0, pending: 1,
      'no-proposal': 0, cancelled: 0, failed: 0, unknown: 0,
    },
    realizedOutcomes: { 'followed-up': 0, reverted: 1, regressed: 0 },
    producerOutcomes: {
      backends: [
        {
          backend: 'codex',
          trajectories: 2,
          terminalOutcomes: { merged: 1, pending: 1 },
          realizedOutcomes: { reverted: 1 },
        },
        {
          backend: 'unknown',
          trajectories: 1,
          terminalOutcomes: { merged: 1 },
        },
      ],
    },
    coverage: {
      dispatch: { count: 3, rate: 1 },
      proposal: { count: 3, rate: 1 },
      evidence: { count: 3, rate: 1 },
      decision: { count: 3, rate: 1 },
      agentAction: { count: 3, rate: 1 },
    },
    routeSpine: {
      dispatchToDecision: { count: 3, rate: 1 },
      dispatchToEvidence: { count: 3, rate: 1 },
      dispatchToMerge: { count: 2, rate: 2 / 3 },
    },
    skillObservation: { eventState: 'none', sampleState: 'none' },
    traces: { state: 'available', records: [] },
    gaps: [],
    recent: [{
      ref: 'trajectory:abc123',
      latestAt: '2026-07-10T12:00:00.000Z',
      terminalOutcome: 'merged',
      realizedOutcome: 'reverted',
      backend: 'codex',
      coverage: { dispatch: true },
    }],
  };
}

describe('withholdTrajectoryMetrics producerOutcomes', () => {
  it('passes producer outcomes through when terminal and realized evidence are available', () => {
    const withheld = withholdTrajectoryMetrics(statusSummary(), new Set(), {
      terminal: true, realized: true, traces: true,
    });
    expect(withheld.producerOutcomes).toEqual(statusSummary().producerOutcomes);
  });

  it('withholds the whole partition when terminal evidence is unavailable', () => {
    const withheld = withholdTrajectoryMetrics(statusSummary(), new Set(), {
      terminal: false, realized: false, traces: false,
    });
    expect(withheld.producerOutcomes).toBeUndefined();
    expect(withheld.terminalOutcomes).toBeUndefined();
    expect(withheld.realizedOutcomes).toBeUndefined();
    expect(withheld.recent).toBeUndefined();
  });

  it('strips only realized tallies when realized evidence is unavailable', () => {
    const withheld = withholdTrajectoryMetrics(statusSummary(), new Set(), {
      terminal: true, realized: false, traces: true,
    });
    expect(withheld.realizedOutcomes).toBeUndefined();
    expect(withheld.producerOutcomes?.backends).toEqual([
      {
        backend: 'codex',
        trajectories: 2,
        terminalOutcomes: { merged: 1, pending: 1 },
      },
      {
        backend: 'unknown',
        trajectories: 1,
        terminalOutcomes: { merged: 1 },
      },
    ]);
    // The pooled terminal tallies and per-record recent evidence keep standing.
    expect(withheld.terminalOutcomes).toBeDefined();
    expect(withheld.recent).toHaveLength(1);
  });
});
