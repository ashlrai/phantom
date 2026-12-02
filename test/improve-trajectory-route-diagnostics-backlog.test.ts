import { describe, expect, it, vi } from 'vitest';
import {
  TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES,
  TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_MIN,
  TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS,
  trajectoryRouteDiagnosticsBacklogItems,
} from '../src/core/improve/trajectory-route-diagnostics-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import type { TrajectoryLearningStatus } from '../src/core/autonomy/trajectory-records.js';
import type { GeneratedRepairRouteReason } from '../src/core/fleet/router.js';

vi.mock('../src/core/improve/trajectory-route-diagnostics-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/trajectory-route-diagnostics-backlog.js')>();
  return { ...actual, trajectoryRouteDiagnosticsBacklogItems: vi.fn(actual.trajectoryRouteDiagnosticsBacklogItems) };
});

const feedMock = vi.mocked(trajectoryRouteDiagnosticsBacklogItems);

const REPO = 'ashlrai/phantom';

function reasonCounts(
  counts: Partial<Record<GeneratedRepairRouteReason, number>>,
): Record<GeneratedRepairRouteReason, number> {
  return {
    feasible: 0,
    'provenance-unavailable': 0,
    'lifecycle-unavailable': 0,
    'editing-backend-unavailable': 0,
    'same-tier-backend-unavailable': 0,
    'same-tier-alternative-unavailable': 0,
    'inspection-unavailable': 0,
    'route-capacity-unavailable': 0,
    ...counts,
  };
}

function summary(overrides: Partial<TrajectoryLearningStatus> = {}): TrajectoryLearningStatus {
  return {
    version: 1,
    windowHours: TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS,
    trajectories: 120,
    coverage: {},
    routeSpine: {},
    skillObservation: { eventState: 'none', sampleState: 'none' },
    traces: { state: 'unavailable', records: [] },
    gaps: [],
    ...overrides,
  };
}

function withDiagnostics(
  trajectories: number,
  counts: Partial<Record<GeneratedRepairRouteReason, number>>,
): TrajectoryLearningStatus {
  return summary({ routeDiagnostics: { trajectories, reasonCounts: reasonCounts(counts) } });
}

describe('trajectoryRouteDiagnosticsBacklogItems', () => {
  it('emits a dominant-reason item at the recurring bars', async () => {
    const items = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      summary: withDiagnostics(12, { 'same-tier-backend-unavailable': 9, 'route-capacity-unavailable': 3 }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^trajectory-route-diag-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('no backend at the required tier');
    expect(items[0]!.title).toContain('9 of 12');
    expect(items[0]!.area).toBe('trajectory-evidence');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain("'same-tier-backend-unavailable'");
    expect(items[0]!.prompt).toContain('trajectoryLearning.routeDiagnostics');
    expect(items[0]!.prompt).toContain('inspectGeneratedRepairRouteFeasibility');
  });

  it('stays quiet below the trajectory bar, without diagnostics, and on a null projection', async () => {
    expect(await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      summary: withDiagnostics(TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES - 1, {
        'editing-backend-unavailable': TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES - 1,
      }),
    })).toEqual([]);
    expect(await trajectoryRouteDiagnosticsBacklogItems({ repo: REPO, summary: summary() })).toEqual([]);
    expect(await trajectoryRouteDiagnosticsBacklogItems({ repo: REPO, summary: null })).toEqual([]);
  });

  it('requires the majority-rate signature, not just an absolute count', async () => {
    const items = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      // 8 occurrences clear the absolute bar but cover only 40% of 20.
      summary: withDiagnostics(20, {
        'route-capacity-unavailable': TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_MIN + 4,
        'lifecycle-unavailable': 6,
        'provenance-unavailable': 6,
      }),
    });
    expect(items).toEqual([]);
  });

  it('emits one item per majority reason on an exact split', async () => {
    const items = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      summary: withDiagnostics(12, {
        'editing-backend-unavailable': 6,
        'route-capacity-unavailable': 6,
      }),
    });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    // Equal counts: reason name is the deterministic tiebreak.
    expect(items.map((i) => i.title)).toEqual([
      expect.stringContaining('no installed editing backend'),
      expect.stringContaining('route capacity exhausted'),
    ]);
  });

  it('never emits a feasible verdict and skips unknown reason spellings', async () => {
    const items = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      // 'feasible' is not in REASON_ORDER and cannot appear under the
      // current writer; even a dominant count stays quiet.
      summary: withDiagnostics(12, { feasible: 12 }),
    });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository and honors the item cap', async () => {
    // Two majority cells require an exact 50/50 split under the rate bar;
    // the reason-name tiebreak then ranks editing-backend first.
    const populated = withDiagnostics(16, {
      'editing-backend-unavailable': 8,
      'route-capacity-unavailable': 8,
    });
    expect(await trajectoryRouteDiagnosticsBacklogItems({ repo: 'someone/else', summary: populated })).toEqual([]);
    expect(await trajectoryRouteDiagnosticsBacklogItems({ repo: 'someone/phantom', summary: populated })).toEqual([]);
    const items = await trajectoryRouteDiagnosticsBacklogItems({ repo: REPO, summary: populated });
    for (const alias of [' Phantom ', 'ASHLRAI/PHANTOM']) {
      expect((await trajectoryRouteDiagnosticsBacklogItems({ repo: alias, summary: populated })).map((item) => item.id))
        .toEqual(items.map((item) => item.id));
    }
    expect(items).toHaveLength(2);
    const capped = await trajectoryRouteDiagnosticsBacklogItems({ repo: REPO, summary: populated, limit: 1 });
    expect(capped).toHaveLength(1);
    expect(capped[0]!.title).toContain('no installed editing backend');
  });

  it('keeps ids stable across refreshes with shifted counts', async () => {
    const first = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      summary: withDiagnostics(12, { 'same-tier-backend-unavailable': 9, 'route-capacity-unavailable': 3 }),
    });
    const shifted = await trajectoryRouteDiagnosticsBacklogItems({
      repo: REPO,
      summary: withDiagnostics(13, { 'same-tier-backend-unavailable': 10, 'route-capacity-unavailable': 3 }),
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
