import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOCAL_FLEET_BACKLOG_MAX_ITEMS,
  LOCAL_FLEET_MIN_DISPATCHED_TURNS,
  foldLocalFleetCells,
  localFleetBacklogItems,
  type LocalFleetRead,
} from '../src/core/improve/local-fleet-backlog.js';
import { localFleetSnapshotPath } from '../src/core/daemon/local-fleet.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'local-fleet-backlog-'));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Snapshot fixtures — the shallow fields validSnapshot requires plus the
// nested health/recent/totals the fold reads.
// ---------------------------------------------------------------------------

type Outcome = 'proposed' | 'no-proposal' | 'failed' | 'timeout' | 'cancelled' | 'skipped';

function completion(outcome: Outcome, i = 0) {
  return {
    agentId: `agent-${i}`,
    itemId: `item-${i}`,
    repo: 'ashlrai/phantom',
    title: `turn ${i}`,
    engine: 'llama-server',
    outcome,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 1000,
    detail: '',
  };
}

function snapshot(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    authority: 'none',
    observedAt: new Date().toISOString(),
    pid: 1234,
    instanceId: 'inst-1',
    enabled: true,
    runtime: { runtime: 'llama-server', endpoint: '127.0.0.1:8080', state: 'up', slots: 4, busySlots: 0, detail: 'up' },
    slots: { total: 4, busy: 0, idle: 4, utilizationPct: 0 },
    concurrency: { slots: 4, configuredLocal: null, effective: 4, limiter: 'slots', reason: '' },
    inFlight: [],
    queue: { depth: 0, next: [] },
    recent: [],
    health: {
      state: 'healthy',
      consecutiveRuntimeFailures: 0,
      lastRuntimeFailureAt: null,
      lastRuntimeSuccessAt: new Date().toISOString(),
      backoffMs: 0,
      timeouts: 0,
      reasons: [],
    },
    limiter: { kind: 'slots', concurrency: 4, maxDispatchesPerDay: null, dispatchesToday: 0, note: '' },
    totals: { started: 0, completed: 0, proposed: 0, failed: 0, timedOut: 0 },
    ...over,
  };
}

function readOf(snap: Record<string, unknown> | null, freshness: LocalFleetRead['freshness']): LocalFleetRead {
  return { freshness, snapshot: snap as LocalFleetRead['snapshot'], ageMs: freshness === 'fresh' ? 1000 : null, reason: 'test' };
}

// ---------------------------------------------------------------------------
// foldLocalFleetCells — pure
// ---------------------------------------------------------------------------

describe('foldLocalFleetCells', () => {
  it('emits the unreadable cell on a failed read and nothing else', () => {
    expect(foldLocalFleetCells({ freshness: 'unreadable', snapshot: null, ageMs: null, reason: 'not valid JSON' }))
      .toEqual([{ kind: 'unreadable', reason: 'not valid JSON' }]);
  });

  it('emits nothing for missing or stale reads — measured absence, never inferred failure', () => {
    expect(foldLocalFleetCells(readOf(null, 'missing'))).toEqual([]);
    expect(foldLocalFleetCells(readOf(snapshot(), 'stale'))).toEqual([]);
  });

  it('emits nothing for a fresh snapshot whose fleet is not enabled', () => {
    expect(foldLocalFleetCells(readOf(snapshot({ enabled: false }), 'fresh'))).toEqual([]);
    expect(foldLocalFleetCells(readOf(snapshot({ enabled: undefined }), 'fresh'))).toEqual([]);
  });

  it('emits nothing on a healthy verdict with a clean recent tail', () => {
    const snap = snapshot({ recent: [completion('proposed', 1), completion('no-proposal', 2)] });
    expect(foldLocalFleetCells(readOf(snap, 'fresh'))).toEqual([]);
  });

  it('does not fire on degraded — exactly one consecutive failure is the transient case', () => {
    const snap = snapshot({
      health: { state: 'degraded', consecutiveRuntimeFailures: 1, backoffMs: 5000, lastRuntimeFailureAt: 't', reasons: ['probe failed'], timeouts: 0 },
    });
    expect(foldLocalFleetCells(readOf(snap, 'fresh'))).toEqual([]);
  });

  it('emits the runtime-down cell on the monitor\'s own verdict with its evidence', () => {
    const snap = snapshot({
      health: {
        state: 'runtime-down',
        consecutiveRuntimeFailures: 3,
        backoffMs: 20000,
        lastRuntimeFailureAt: '2026-11-30T00:00:00.000Z',
        reasons: ['connection refused', 'HTTP 500 on /completion'],
        timeouts: 2,
      },
    });
    const cells = foldLocalFleetCells(readOf(snap, 'fresh'));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'runtime-down',
      state: 'runtime-down',
      consecutiveRuntimeFailures: 3,
      backoffMs: 20000,
      lastRuntimeFailureAt: '2026-11-30T00:00:00.000Z',
    });
    expect((cells[0] as { reasons: string[] }).reasons).toEqual(['connection refused', 'HTTP 500 on /completion']);
  });

  it('emits the adverse-outcomes cell when ≥50% of ≥8 dispatched turns failed or timed out', () => {
    const recent = [
      ...Array.from({ length: 5 }, (_, i) => completion('failed', i)),
      ...Array.from({ length: 3 }, (_, i) => completion('timeout', 10 + i)),
      completion('proposed', 20),
      completion('no-proposal', 21),
      completion('cancelled', 22),
      completion('skipped', 23),
    ];
    const cells = foldLocalFleetCells(readOf(snapshot({ recent }), 'fresh'));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      kind: 'adverse-outcomes',
      observed: recent.length,
      dispatched: 10, // 5 failed + 3 timeout + 1 proposed + 1 no-proposal
      adverse: 8,
      proposed: 1,
      noProposal: 1,
      failed: 5,
      timedOut: 3,
      cancelled: 1,
      skipped: 1,
    });
  });

  it('stays silent below the dispatched-turn floor even at a high adverse rate', () => {
    const recent = Array.from(
      { length: LOCAL_FLEET_MIN_DISPATCHED_TURNS - 1 },
      (_, i) => completion('failed', i),
    );
    // dispatched = MIN - 1 < LOCAL_FLEET_MIN_DISPATCHED_TURNS → no cell.
    expect(foldLocalFleetCells(readOf(snapshot({ recent }), 'fresh'))).toEqual([]);
  });

  it('stays silent when the adverse rate is under half', () => {
    const recent = [
      ...Array.from({ length: 3 }, (_, i) => completion('failed', i)),
      ...Array.from({ length: 9 }, (_, i) => completion('proposed', 10 + i)),
    ];
    // 3/12 adverse = 25% → no cell.
    expect(foldLocalFleetCells(readOf(snapshot({ recent }), 'fresh'))).toEqual([]);
  });

  it('ignores unknown outcome strings rather than guessing them', () => {
    const recent = [
      ...Array.from({ length: 9 }, (_, i) => completion('proposed', i)),
      { ...completion('bogus' as Outcome, 99) },
    ];
    expect(foldLocalFleetCells(readOf(snapshot({ recent }), 'fresh'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// localFleetBacklogItems — repo gate + real reader path
// ---------------------------------------------------------------------------

describe('localFleetBacklogItems', () => {
  it('emits nothing for another repository', async () => {
    const snap = snapshot({ health: { state: 'runtime-down', consecutiveRuntimeFailures: 4, backoffMs: 30000, lastRuntimeFailureAt: null, reasons: [], timeouts: 0 } });
    expect(await localFleetBacklogItems({ repo: 'someone/else', readSnapshot: () => readOf(snap, 'fresh') })).toEqual([]);
  });

  it('emits a grounded runtime-down item through an injected read', async () => {
    const snap = snapshot({
      health: { state: 'runtime-down', consecutiveRuntimeFailures: 2, backoffMs: 10000, lastRuntimeFailureAt: '2026-11-30T01:02:03.000Z', reasons: ['probe timeout'], timeouts: 1 },
    });
    const items = await localFleetBacklogItems({ repo: REPO, readSnapshot: () => readOf(snap, 'fresh') });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('local-fleet');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.prompt).toContain('runtime-down');
    expect(item.prompt).toContain('2 consecutive');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('reads the real snapshot file under HOME and emits on runtime-down', async () => {
    const dir = join(home, '.ashlr', 'local-fleet');
    mkdirSync(dir, { recursive: true });
    writeFileSync(localFleetSnapshotPath(), `${JSON.stringify(snapshot({
      health: { state: 'runtime-down', consecutiveRuntimeFailures: 5, backoffMs: 40000, lastRuntimeFailureAt: null, reasons: ['HTTP 503'], timeouts: 3 },
    }))}\n`, 'utf8');
    const items = await localFleetBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('runtime-down');
    expect(items[0]!.prompt).toContain('5 consecutive');
  });

  it('emits nothing when the snapshot file is absent (fleet never enabled)', async () => {
    expect(await localFleetBacklogItems({ repo: REPO })).toEqual([]);
  });

  it('emits the unreadable item for a corrupt snapshot file', async () => {
    const dir = join(home, '.ashlr', 'local-fleet');
    mkdirSync(dir, { recursive: true });
    writeFileSync(localFleetSnapshotPath(), 'this is not json\n', 'utf8');
    const items = await localFleetBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('localfleet-snapshot-unreadable');
    expect(items[0]!.prompt).toContain('unreadable');
  });

  it('emits at most one cell per read and respects the limit', async () => {
    // The cells are mutually exclusive — runtime-down returns before the
    // outcome fold runs — so a single snapshot yields at most one item.
    const snap = snapshot({
      health: { state: 'runtime-down', consecutiveRuntimeFailures: 9, backoffMs: 60000, lastRuntimeFailureAt: null, reasons: [], timeouts: 0 },
      recent: Array.from({ length: 12 }, (_, i) => completion(i % 2 === 0 ? 'failed' : 'timeout', i)),
    });
    const items = await localFleetBacklogItems({ repo: REPO, readSnapshot: () => readOf(snap, 'fresh'), limit: 1 });
    expect(items).toHaveLength(1);
    expect(items.length).toBeLessThanOrEqual(LOCAL_FLEET_BACKLOG_MAX_ITEMS);
  });
});
