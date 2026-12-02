import { describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_CAUSE_MIN,
  ATTEMPT_COVERAGE_GAP_MIN,
  ATTEMPT_COVERAGE_WINDOW_HOURS,
  attemptCoverageBacklogItems,
} from '../src/core/improve/attempt-coverage-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import type {
  AttemptCausalCoverage,
  AttemptCoverageStatus,
} from '../src/core/autonomy/attempt-records.js';

vi.mock('../src/core/improve/attempt-coverage-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/attempt-coverage-backlog.js')>();
  return { ...actual, attemptCoverageBacklogItems: vi.fn(actual.attemptCoverageBacklogItems) };
});

const feedMock = vi.mocked(attemptCoverageBacklogItems);

const REPO = 'ashlrai/phantom';

function summary(overrides: Partial<AttemptCoverageStatus> = {}): AttemptCoverageStatus {
  return {
    windowHours: ATTEMPT_COVERAGE_WINDOW_HOURS,
    attempts: 120,
    recent: [],
    coverage: {},
    causalCoverage: {
      trajectoryId: { count: 0, rate: 0 },
      routeSnapshot: { count: 0, rate: 0 },
      runEventSummary: { count: 0, rate: 0 },
      routerPolicyVersion: { count: 0, rate: 0 },
      currentRouterPolicyVersion: { count: 0, rate: 0 },
      learningEpoch: { count: 0, rate: 0 },
      currentLearningEpoch: { count: 0, rate: 0 },
      labelAuthoritative: { count: 0, rate: 0 },
      currentAuthoritativeLabel: { count: 0, rate: 0 },
    },
    causalWeak: { weak: false, minAttempts: 3, threshold: 0.95, labelThreshold: 0.8, reasons: [] },
    causalGapDiagnostics: {
      blockedCurrentLabels: 0,
      causes: [],
      actionableCauses: [],
      bySource: [],
      byBackend: [],
      byLearningSource: [],
      byLabelBasis: [],
      byLearningKind: [],
    },
    production: {
      attempts: 120,
      proposalCreated: 40,
      policySuppressed: 0,
      labelAuthoritativeAttempts: 100,
      legacyUnversionedAttempts: 0,
      diagnosticAttempts: 60,
      diagnosticNoProposal: 20,
      diagnosticProposalRate: 40 / 60,
      diagnosticNoProposalRate: 20 / 60,
      attemptShape: { backendNoDiff: 0, captureOrGateBlocked: 0, repairAttempts: 0, policyDisabled: 0 },
    },
    gaps: [],
    causalGaps: [],
    ...overrides,
  };
}

function weakReason(
  kind: keyof AttemptCausalCoverage,
  covered: number,
  denominator: number | undefined,
  threshold: number,
) {
  return {
    kind,
    count: covered,
    rate: denominator && denominator > 0 ? covered / denominator : 0,
    threshold,
    ...(denominator !== undefined ? { denominator } : {}),
    sampleRefs: [],
  };
}

describe('attemptCoverageBacklogItems', () => {
  it('emits a causal-dimension item when a below-bar join is recurring and material', async () => {
    const items = await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({
        causalWeak: {
          weak: true,
          minAttempts: 3,
          threshold: 0.95,
          labelThreshold: 0.8,
          // routeSnapshot: 20 of 120 covered -> 100 missing, rate 0.167.
          reasons: [weakReason('routeSnapshot', 20, undefined, 0.95)],
        },
      }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^attempt-coverage-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('route snapshot');
    expect(items[0]!.area).toBe('attempt-evidence');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('routeSnapshot');
    expect(items[0]!.prompt).toContain('causalWeak');
  });

  it('stays quiet on weak reasons below the recurrence or share bars', async () => {
    // Missing count under the absolute bar (7 of 120 missing, rate 0.94 < 0.95).
    expect(await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({
        causalWeak: {
          weak: true, minAttempts: 3, threshold: 0.95, labelThreshold: 0.8,
          reasons: [weakReason('trajectoryId', 113, undefined, 0.95)],
        },
      }),
    })).toEqual([]);
    // Missing count at the absolute bar but share under the material bar
    // (8 of 120 missing -> 6.7% < 20%).
    expect(await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({
        causalWeak: {
          weak: true, minAttempts: 3, threshold: 0.95, labelThreshold: 0.8,
          reasons: [weakReason('trajectoryId', 112, 120, 0.95)],
        },
      }),
    })).toEqual([]);
    // The fold itself did not mark the projection weak.
    expect(await attemptCoverageBacklogItems({ repo: REPO, summary: summary() })).toEqual([]);
    expect(await attemptCoverageBacklogItems({ repo: REPO, summary: null })).toEqual([]);
  });

  it('emits one item per recurring non-transient gap cause', async () => {
    const items = await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({
        causalGapDiagnostics: {
          blockedCurrentLabels: 40,
          causes: [],
          actionableCauses: [
            { cause: 'current-writer-unlabeled-attempt', count: 30, sampleRefs: [] },
            { cause: 'missing-route-snapshot', count: 40, sampleRefs: [] },
            // Transient rotation: excluded by name.
            { cause: 'stale-router-policy-version', count: 90, sampleRefs: [] },
            // Below the bars: quiet.
            { cause: 'missing-run-summary', count: ATTEMPT_CAUSE_MIN - 1, sampleRefs: [] },
          ],
          bySource: [],
          byBackend: [],
          byLearningSource: [],
          byLabelBasis: [],
          byLearningKind: [],
        },
      }),
    });
    expect(items.map((i) => i.title)).toHaveLength(2);
    expect(items[0]!.title).toContain('current-writer-unlabeled-attempt');
    expect(items[1]!.title).toContain('missing-route-snapshot');
    expect(items[0]!.prompt).toContain('authoritative learning label');
    expect(items[0]!.prompt).not.toContain('stale-router-policy-version');
  });

  it('emits one item per majority-missing evidence join', async () => {
    const items = await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({
        gaps: [
          { kind: 'decision', count: 70, sampleRefs: [] },
          { kind: 'agentAction', count: ATTEMPT_COVERAGE_GAP_MIN, sampleRefs: [] },
          // Below the absolute bar: quiet.
          { kind: 'worked', count: ATTEMPT_COVERAGE_GAP_MIN - 1, sampleRefs: [] },
        ],
      }),
    });
    // decision: 70 >= 50% of 120 -> emits; agentAction: 8 < 60 -> quiet;
    // worked: below the absolute bar -> quiet.
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('decision');
    expect(items[0]!.prompt).toContain('decision ledger');
  });

  it('requires the majority-rate signature on coverage gaps', async () => {
    const items = await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({ attempts: 400, gaps: [{ kind: 'evidence', count: 30, sampleRefs: [] }] }),
    });
    // 30 of 400 is recurring but not a majority-missing join.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository and honors the item cap', async () => {
    const populated = summary({
      attempts: 120,
      causalWeak: {
        weak: true, minAttempts: 3, threshold: 0.95, labelThreshold: 0.8,
        reasons: [
          weakReason('routeSnapshot', 20, undefined, 0.95),
          weakReason('runEventSummary', 20, undefined, 0.95),
        ],
      },
      causalGapDiagnostics: {
        blockedCurrentLabels: 40,
        causes: [],
        actionableCauses: [{ cause: 'missing-route-snapshot', count: 40, sampleRefs: [] }],
        bySource: [], byBackend: [], byLearningSource: [], byLabelBasis: [], byLearningKind: [],
      },
      gaps: [
        { kind: 'decision', count: 90, sampleRefs: [] },
        { kind: 'evidence', count: 80, sampleRefs: [] },
      ],
    });
    expect(await attemptCoverageBacklogItems({ repo: 'someone/else', summary: populated })).toEqual([]);
    expect(await attemptCoverageBacklogItems({ repo: 'someone/phantom', summary: populated })).toEqual([]);
    const items = await attemptCoverageBacklogItems({ repo: REPO, summary: populated });
    for (const alias of [' Phantom ', 'ASHLRAI/PHANTOM']) {
      expect((await attemptCoverageBacklogItems({ repo: alias, summary: populated })).map((item) => item.id))
        .toEqual(items.map((item) => item.id));
    }
    // 2 causal + 1 cause + 2 coverage = 5 cells, all under the default cap.
    expect(items).toHaveLength(5);
    expect(new Set(items.map((i) => i.id)).size).toBe(5);
    const capped = await attemptCoverageBacklogItems({ repo: REPO, summary: populated, limit: 2 });
    expect(capped).toHaveLength(2);
    // Causal verdicts rank first.
    expect(capped[0]!.title).toContain('route snapshot');
  });

  it('keeps ids stable across refreshes with shifted counts', async () => {
    const base = summary({
      gaps: [{ kind: 'decision', count: 70, sampleRefs: [] }],
    });
    const first = await attemptCoverageBacklogItems({ repo: REPO, summary: base });
    const shifted = await attemptCoverageBacklogItems({
      repo: REPO,
      summary: summary({ gaps: [{ kind: 'decision', count: 71, sampleRefs: [] }] }),
    });
    expect(first[0]!.id).toBe(shifted[0]!.id);
  });
});

describe('discoverBacklog wiring', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('runs the feed during discovery with the fleet repo', async () => {
    feedMock.mockClear();
    await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
  });
});
