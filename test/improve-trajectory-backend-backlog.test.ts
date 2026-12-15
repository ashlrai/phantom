import { describe, expect, it, vi } from 'vitest';
import {
  TRAJECTORY_BACKEND_ADVERSE_RATE,
  TRAJECTORY_BACKEND_MIN_ADVERSE,
  TRAJECTORY_BACKEND_MIN_MERGED,
  TRAJECTORY_BACKEND_MIN_TRAJECTORIES,
  TRAJECTORY_BACKEND_WINDOW_HOURS,
  trajectoryBackendBacklogItems,
} from '../src/core/improve/trajectory-backend-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import type { TrajectoryLearningStatus, TrajectoryProducerOutcomeRow } from '../src/core/autonomy/trajectory-records.js';

vi.mock('../src/core/improve/trajectory-backend-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/trajectory-backend-backlog.js')>();
  return { ...actual, trajectoryBackendBacklogItems: vi.fn(actual.trajectoryBackendBacklogItems) };
});

const feedMock = vi.mocked(trajectoryBackendBacklogItems);

const REPO = 'ashlrai/phantom';

function row(overrides: Partial<TrajectoryProducerOutcomeRow> = {}): TrajectoryProducerOutcomeRow {
  return {
    backend: 'codex',
    trajectories: TRAJECTORY_BACKEND_MIN_TRAJECTORIES,
    terminalOutcomes: { merged: TRAJECTORY_BACKEND_MIN_MERGED },
    realizedOutcomes: {
      reverted: TRAJECTORY_BACKEND_MIN_ADVERSE,
      regressed: 0,
      'followed-up': 1,
    },
    ...overrides,
  };
}

function summary(overrides: Partial<TrajectoryLearningStatus> = {}): TrajectoryLearningStatus {
  return {
    version: 1,
    windowHours: TRAJECTORY_BACKEND_WINDOW_HOURS,
    trajectories: 120,
    population: { observed: 120, learningEligible: 100, incomplete: 10, degraded: 0 },
    coverage: {},
    routeSpine: {},
    skillObservation: { eventState: 'none', sampleState: 'none' },
    traces: { state: 'unavailable', records: [] },
    gaps: [],
    producerOutcomes: { backends: [] },
    ...overrides,
  };
}

describe('trajectoryBackendBacklogItems', () => {
  it('emits a per-backend item at the recurring bars', async () => {
    const items = await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({ producerOutcomes: { backends: [row()] } }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^trajectory-backend-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('backend codex');
    expect(items[0]!.title).toContain(`${TRAJECTORY_BACKEND_MIN_ADVERSE} of ${TRAJECTORY_BACKEND_MIN_MERGED}`);
    expect(items[0]!.area).toBe('trajectory-outcomes');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.repo).toBe(REPO);
    expect(items[0]!.prompt).toContain('producerOutcomes');
    expect(items[0]!.prompt).toContain('reverted');
  });

  it('stays quiet below each bar and on a withheld projection', async () => {
    const base = { producerOutcomes: { backends: [row()] } };
    // Below the trajectory bar.
    expect(await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({ producerOutcomes: { backends: [row({ trajectories: TRAJECTORY_BACKEND_MIN_TRAJECTORIES - 1 })] } }),
    })).toEqual([]);
    // Below the merged bar.
    expect(await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({ producerOutcomes: { backends: [row({ terminalOutcomes: { merged: TRAJECTORY_BACKEND_MIN_MERGED - 1 } })] } }),
    })).toEqual([]);
    // Below the adverse bar.
    expect(await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({
        producerOutcomes: {
          backends: [row({ realizedOutcomes: { reverted: TRAJECTORY_BACKEND_MIN_ADVERSE - 1, regressed: 0 } })],
        },
      }),
    })).toEqual([]);
    // Adverse count met but below the rate on a larger merge set.
    const bigMerged = TRAJECTORY_BACKEND_MIN_MERGED + Math.ceil(TRAJECTORY_BACKEND_MIN_ADVERSE / TRAJECTORY_BACKEND_ADVERSE_RATE);
    expect(await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({
        producerOutcomes: {
          backends: [row({
            terminalOutcomes: { merged: bigMerged },
            realizedOutcomes: { reverted: TRAJECTORY_BACKEND_MIN_ADVERSE, regressed: 0 },
          })],
        },
      }),
    })).toEqual([]);
    expect(await trajectoryBackendBacklogItems({ repo: REPO, summary: null })).toEqual([]);
    expect(await trajectoryBackendBacklogItems({ repo: REPO, summary: summary() })).toEqual([]);
    expect(await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: { ...summary(base), producerOutcomes: undefined },
    })).toEqual([]);
  });

  it('does not count followed-up or pooled terminal outcomes as adverse', async () => {
    const items = await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({
        producerOutcomes: {
          backends: [row({
            // Many merges, only followed-up realized outcomes: not adverse.
            terminalOutcomes: { merged: 40 },
            realizedOutcomes: { 'followed-up': 30 },
          })],
        },
      }),
    });
    expect(items).toEqual([]);
  });

  it('names the attribution gap for the unknown-backend row', async () => {
    const items = await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({
        producerOutcomes: { backends: [row({ backend: 'unknown' })] },
      }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('unattributed-backend');
    expect(items[0]!.prompt).toContain('no backend field');
  });

  it('emits only for the fleet repository, honors the cap, and orders worst-first', async () => {
    const healthy = row({ backend: 'healthy', trajectories: 50, terminalOutcomes: { merged: 30 }, realizedOutcomes: { reverted: 1, regressed: 0 } });
    const bad = row({ backend: 'bad', trajectories: 20, terminalOutcomes: { merged: 8 }, realizedOutcomes: { reverted: 4, regressed: 0 } });
    const worse = row({ backend: 'worse', trajectories: 20, terminalOutcomes: { merged: 8 }, realizedOutcomes: { reverted: 6, regressed: 2 } });
    const populated = summary({ producerOutcomes: { backends: [healthy, bad, worse] } });
    expect(await trajectoryBackendBacklogItems({ repo: 'someone/else', summary: populated })).toEqual([]);
    expect(await trajectoryBackendBacklogItems({ repo: 'someone/phantom', summary: populated })).toEqual([]);
    const items = await trajectoryBackendBacklogItems({ repo: REPO, summary: populated });
    for (const alias of [' Phantom ', 'ASHLRAI/PHANTOM']) {
      expect((await trajectoryBackendBacklogItems({ repo: alias, summary: populated })).map((item) => item.id))
        .toEqual(items.map((item) => item.id));
    }
    // healthy stays quiet (1 adverse < 3); worse (8/8 adverse) ranks above bad (4/8).
    expect(items.map((i) => i.title)).toHaveLength(2);
    expect(items[0]!.title).toContain('worse');
    expect(items[1]!.title).toContain('bad');
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    const capped = await trajectoryBackendBacklogItems({ repo: REPO, summary: populated, limit: 1 });
    expect(capped).toHaveLength(1);
    expect(capped[0]!.title).toContain('worse');
  });

  it('keeps ids stable across refreshes with shifted counts', async () => {
    const first = await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({ producerOutcomes: { backends: [row()] } }),
    });
    const shifted = await trajectoryBackendBacklogItems({
      repo: REPO,
      summary: summary({
        producerOutcomes: { backends: [row({ realizedOutcomes: { reverted: 4, regressed: 1 } })] },
      }),
    });
    expect(first[0]!.id).toBe(shifted[0]!.id);
  });
});

describe('discoverBacklog wiring [improve-trajectory-backend-backlog]', () => {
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
