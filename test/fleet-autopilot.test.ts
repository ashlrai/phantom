import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FLEET_AUTOPILOT_SCHEMA,
  autopilotLanes,
  planFleetAutopilot,
  readFleetAutopilotState,
  type FleetAutopilotState,
} from '../src/core/fleet/autopilot.js';
import { readFleetQueue } from '../src/core/fleet/runs-parked-queue.js';
import { parseReadyMarketRows } from '../src/core/fleet/unfed-market.js';
import { cmdFleetAutopilot, formatAutopilotReport } from '../src/cli/fleet-autopilot.js';
import type { FleetAdmissionReport } from '../src/cli/fleet-admission.js';
import { parseAdmissionCtl } from '../src/core/fleet/load-owners.js';
import { settleAdvice } from '../src/core/fleet/settle-advice.js';
import type { FleetQueueV1 } from '../src/core/fleet/runs-parked-queue.js';
import type { LaneTargetsV1 } from '../src/core/fleet/runs-lane-targets.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const admissionLane = (
  lane: string, running: number, target: number, queued: number, held = false,
): FleetAdmissionReport['lanes'][number] => ({ lane, running, target, queued, held, reason: 'ok', status: 'ok' });

const admission = (
  lanes: FleetAdmissionReport['lanes'], cap = 18, running = 18, atCap?: boolean,
  nonCapClosed = false, admitReason?: string | null,
): FleetAdmissionReport => {
  const at = atCap ?? running >= cap;
  return {
    schema: 'fleet.admission.v1', readOnly: true, status: 'ok',
    statusAsOf: '2026-11-07T00:00:00.000Z', statusFresh: true,
    global: {
      cap, running, load1: 1,
      admit_reason: admitReason !== undefined ? admitReason : (atCap === undefined ? null : (atCap ? 'at_cap: global running reached the cap' : 'ok')),
      at_cap: at, closed: at || nonCapClosed, non_cap_closed: nonCapClosed,
    },
    lanes,
    launchGuard: parseAdmissionCtl(null),
    settleAdvice: settleAdvice(null, 0),
  };
};

const queueView = (patch: Partial<FleetQueueV1> = {}): FleetQueueV1 => ({
  v: 1, generatedAt: '2026-11-07T00:00:00.000Z',
  sources: { ready: 'healthy', skips: 'healthy' },
  total: 0, ready: 0, parked: 0, malformed: 0, unhinted: 0,
  byLane: [], nextUp: [], groups: [], unmetDeps: [], metDeps: [], skips: [], skipsLast24h: 0,
  ...patch,
});

const slotsView = (lanes: LaneTargetsV1['lanes'] = [], sourceState: LaneTargetsV1['sourceState'] = 'healthy'): LaneTargetsV1 => ({
  v: 1, generatedAt: '2026-11-07T00:00:00.000Z', sourceState, lanes,
});

const slotLane = (lane: string, target: number, held = false): LaneTargetsV1['lanes'][number] => ({
  lane, target, floor: 0, ceiling: 8, held, heldReason: null, heldUntil: null, pausedFrom: null, lastChange: null, changedBy: null,
});

const state = (patch: Partial<FleetAutopilotState> = {}): FleetAutopilotState => ({
  generatedAt: '2026-11-07T00:00:00.000Z',
  sources: { status: 'healthy', queue: 'healthy', slots: 'healthy', rebase: 'unconfigured' },
  admission: admission([]), queue: queueView(), slots: slotsView(), rebase: null,
  ...patch,
});

// ---------------------------------------------------------------------------
// planFleetAutopilot — pure planner
// ---------------------------------------------------------------------------

describe('planFleetAutopilot', () => {
  it.each([
    { workers: 1, cap: 10, target: 3, freeSlots: 1, restock: 1 },
    { workers: 0, cap: 10, target: 2, freeSlots: 0, restock: null },
    { workers: 8, cap: 10, target: 5, freeSlots: 3, restock: 3 },
    { workers: 8, cap: 3, target: 5, freeSlots: 3, restock: 1 },
    { workers: null, cap: 10, target: 5, freeSlots: 3, restock: 3 },
  ])('bounds local restock with $workers additional workers and fleet cap $cap', ({ workers, cap, target, freeSlots, restock }) => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('codex-local', 2, 6, 0)], cap, 2),
      slots: slotsView([slotLane('codex-local', 5)]),
      localWorkers: workers,
    }));
    expect(report.lanes).toMatchObject([{ lane: 'codex-local', running: 2, target, freeSlots }]);
    if (restock === null) expect(report.action).toMatchObject({ kind: 'no-op' });
    else expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', lane: 'codex-local', count: restock });
  });

  it('keeps local running and headroom unknown when only configuration and memory are available', () => {
    const report = planFleetAutopilot(state({
      admission: null,
      sources: { status: 'degraded', queue: 'healthy', slots: 'healthy', rebase: 'unconfigured' },
      slots: slotsView([slotLane('codex-local', 5)]),
      localWorkers: 1,
    }));
    expect(report.lanes).toMatchObject([{ lane: 'codex-local', target: 5, running: null, freeSlots: null }]);
    expect(report.action).toMatchObject({ kind: 'no-op' });
  });

  it('reports fleet-healthy when every lane is at target', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 2, 2, 3), admissionLane('codex-local', 1, 1, 0)]),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 3, parked: 0 }] }),
      slots: slotsView([slotLane('devin', 2), slotLane('codex-local', 1)]),
    }));
    expect(report.schema).toBe(FLEET_AUTOPILOT_SCHEMA);
    expect(report.readOnly).toBe(true);
    expect(report.status).toBe('ok');
    expect(report.gaps).toEqual([]);
    expect(report.topGap).toBeNull();
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
    expect(report.lanes.find((l) => l.lane === 'devin')).toMatchObject({ running: 2, target: 2, ready: 3, utilization: 1, freeSlots: 0 });
  });

  it('proposes hold-lane for a starved lane at the cap with an over-deep sibling', () => {
    const report = planFleetAutopilot(state({
      admission: admission([
        admissionLane('devin', 0, 2, 6),        // starved: 0 of 2, 6 queued
        admissionLane('codex-local', 3, 2, 12), // running 3 over target 2, deep queue
      ], 3, 3),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }, { lane: 'codex-local', ready: 12, parked: 0 }] }),
    }));
    expect(report.topGap?.kind).toBe('starved-lane');
    expect(report.topGap?.lane).toBe('devin');
    expect(report.action).toMatchObject({ kind: 'hold-lane', lane: 'codex-local' });
  });

  it('answers capacity-bound when the starved lane has no holdable sibling', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, 6), admissionLane('codex-local', 2, 2, 1)], 2, 2),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }, { lane: 'codex-local', ready: 1, parked: 0 }] }),
    }));
    expect(report.topGap?.kind).toBe('starved-lane');
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'capacity-bound' });
  });

  it.each([
    { secondHeld: true, expected: { kind: 'no-op', reason: 'capacity-bound', detail: expect.stringContaining('jobs on held lanes') } },
    { secondHeld: false, expected: { kind: 'hold-lane', lane: 'claude' } },
  ])('checks whether existing holds can drain below the cap (second held: $secondHeld)', ({ secondHeld, expected }) => {
    const report = planFleetAutopilot(state({
      admission: admission([
        admissionLane('devin', 0, 2, 6),
        admissionLane('codex', 1, 1, 0, true),
        admissionLane('codex-local', 1, 1, 0),
        admissionLane('claude', 2, 2, 8),
      ], 3, 4),
      operatorHolds: new Set(secondHeld ? ['codex-local'] : []),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }, { lane: 'claude', ready: 8, parked: 0 }] }),
    }));
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.action).toMatchObject(expected);
  });

  it.each([
    { cap: 2, expected: { kind: 'hold-lane', lane: 'claude' } },
    { cap: 1, expected: { kind: 'no-op', reason: 'capacity-bound' } },
  ])('checks whether a sibling can drain below a reduced cap of $cap', ({ cap, expected }) => {
    const report = planFleetAutopilot(state({
      admission: admission([
        admissionLane('devin', 0, 2, 6),
        admissionLane('codex', 1, 1, 12),
        admissionLane('claude', 2, 2, 8),
      ], cap, 3),
      queue: queueView({ byLane: [
        { lane: 'devin', ready: 6, parked: 0 },
        { lane: 'codex', ready: 12, parked: 0 },
        { lane: 'claude', ready: 8, parked: 0 },
      ] }),
    }));
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.action).toMatchObject(expected);
  });

  it.each([
    { cap: 2, expected: { kind: 'hold-lane', lane: 'claude', detail: expect.stringContaining('already-held lanes') } },
    { cap: 1, expected: { kind: 'no-op', reason: 'capacity-bound' } },
  ])('counts existing and proposed holds together at cap $cap', ({ cap, expected }) => {
    const report = planFleetAutopilot(state({
      admission: admission([
        admissionLane('devin', 0, 2, 6),
        admissionLane('codex', 1, 1, 0, true),
        admissionLane('claude', 1, 1, 8),
        admissionLane('grok', 1, 1, 0),
      ], cap, 3),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }, { lane: 'claude', ready: 8, parked: 0 }] }),
    }));
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.action).toMatchObject(expected);
  });

  it('answers dispatch-stall when a lane is starved while the fleet is under the cap', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, 4), admissionLane('codex-local', 2, 2, 2)], 18, 2),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 4, parked: 0 }, { lane: 'codex-local', ready: 2, parked: 0 }] }),
    }));
    expect(report.topGap?.kind).toBe('starved-lane');
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'dispatch-stall' });
  });

  it('answers admission-closed, not dispatch-stall, when the load gate shuts admission under the cap', () => {
    const report = planFleetAutopilot(state({
      admission: admission(
        [admissionLane('devin', 0, 2, 4), admissionLane('codex-local', 2, 2, 2)],
        18, 2, false, true, 'loadavg 1m 14.2 > max 12.0',
      ),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 4, parked: 0 }, { lane: 'codex-local', ready: 2, parked: 0 }] }),
    }));
    expect(report.topGap?.kind).toBe('starved-lane');
    expect(report.global).toMatchObject({ atCap: false, closed: true, nonCapClosed: true });
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'admission-closed' });
    expect(report.action).toMatchObject({ detail: expect.stringContaining('loadavg 1m 14.2') });
  });

  it('prefers admission-closed over hold-lane when the gate and the cap are both shut', () => {
    const report = planFleetAutopilot(state({
      admission: admission(
        [admissionLane('devin', 0, 2, 6), admissionLane('codex-local', 3, 2, 12)],
        3, 3, true, true, 'loadavg 1m 14.2 > max 12.0; at_cap running 3 >= cap 3',
      ),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }, { lane: 'codex-local', ready: 12, parked: 0 }] }),
    }));
    expect(report.topGap?.kind).toBe('starved-lane');
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'admission-closed' });
  });

  it('proposes an unpark sweep for stale parked deps whose gates all merged', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 2, 2, 0)]),
      queue: queueView({
        byLane: [{ lane: 'devin', ready: 0, parked: 2 }],
        metDeps: [{ job: 'RQ-OLD-1', lane: 'devin', gates: ['RQ-A'] }, { job: 'RQ-OLD-2', lane: 'devin', gates: ['RQ-B'] }],
      }),
    }));
    expect(report.topGap?.kind).toBe('stale-parked-deps');
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'unpark', count: 2, lane: 'devin' });
  });

  it('proposes restock for a lane with free slots and an empty ready queue', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 3, 0)], 18, 0),
      queue: queueView({ byLane: [] }),
      slots: slotsView([slotLane('devin', 3)]),
    }));
    expect(report.topGap?.kind).toBe('missing-restock');
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: 3, lane: 'devin' });
  });

  it.each([
    { running: 3, closed: false, expected: { kind: 'enqueue', type: 'restock', count: 1, lane: 'devin' } },
    { running: 4, closed: false, expected: { kind: 'no-op', reason: 'capacity-bound' } },
    { running: 3, closed: true, expected: { kind: 'no-op', reason: 'admission-closed' } },
  ])('honors shared admission for restock with $running of 4 slots used and gate closed=$closed', ({ running, closed, expected }) => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 3, 0)], 4, running, undefined, closed),
    }));
    expect(report.topGap).toMatchObject({ kind: 'missing-restock', evidence: { freeSlots: 3 } });
    expect(report.action).toMatchObject(expected);
  });

  it('does not propose restock while lane-open rows wait as open supply', () => {
    // Unhinted READY rows are launchable supply the market may place on any
    // lane — a free lane is fed-pending, not missing restock.
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 3, 0)], 18, 0),
      queue: queueView({ ready: 2, total: 2, unhinted: 2 }),
      slots: slotsView([slotLane('devin', 3)]),
    }));
    expect(report.gaps.every((g) => g.kind !== 'missing-restock')).toBe(true);
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
  });

  it.each(['codex-local', 'omlx'])('proposes restock for %s while open work feeds cloud lanes', local => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 3, 0), admissionLane(local, 0, 2, 0)], 18, 0),
      queue: queueView({ ready: 2, total: 2, unhinted: 2 }),
    }));
    expect(report.gaps.map(gap => [gap.kind, gap.lane])).toEqual([['missing-restock', local]]);
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: 2, lane: local });
  });

  it('proposes rebase jobs for uncovered conflicting PRs, capped', () => {
    const report = planFleetAutopilot(state({
      sources: { status: 'healthy', queue: 'healthy', slots: 'healthy', rebase: 'ok' },
      rebase: [{ repo: 'ashlrai/phantom', source: 'ok', conflicting: 30, uncovered: 22, staleHeadOnly: 3 }],
    }));
    expect(report.topGap?.kind).toBe('uncovered-conflicts');
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'rebase', count: 20, lane: null, repos: ['ashlrai/phantom'] });
  });

  it('ranks uncovered conflicts above a starved lane', () => {
    const report = planFleetAutopilot(state({
      sources: { status: 'healthy', queue: 'healthy', slots: 'healthy', rebase: 'ok' },
      admission: admission([admissionLane('devin', 0, 2, 6)], 3, 3),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }] }),
      rebase: [{ repo: 'ashlrai/phantom', source: 'ok', conflicting: 1, uncovered: 1, staleHeadOnly: 0 }],
    }));
    expect(report.gaps.map((g) => g.kind)).toEqual(['uncovered-conflicts', 'starved-lane']);
    expect(report.action.kind).toBe('enqueue');
    expect(report.action).toMatchObject({ type: 'rebase' });
  });

  it('never flags held lanes for starvation or restock', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, 5, true)]),
      queue: queueView({ byLane: [] }),
    }));
    expect(report.gaps).toEqual([]);
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
  });

  it.each([0, 5])('honors a new slots hold before dispatcher status catches up with %i ready rows', (ready) => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, ready)], 4, 0),
      queue: queueView({ byLane: [{ lane: 'devin', ready, parked: 0 }] }),
      slots: slotsView([slotLane('devin', 2, true)]),
    }));
    expect(report.lanes[0]).toMatchObject({ held: true, freeSlots: null, ready });
    expect(report.gaps).toEqual([]);
    expect(report.action.kind).toBe('no-op');
  });

  it.each([0, 5])('honors a lower configured target before the next tick with %i ready rows', (ready) => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 1, 3, ready)], 4, 1),
      queue: queueView({ byLane: [{ lane: 'devin', ready, parked: 0 }] }),
      slots: slotsView([slotLane('devin', 1)]),
    }));
    expect(report.lanes[0]).toMatchObject({ running: 1, target: 1, utilization: 1, freeSlots: 0 });
    expect(report.gaps).toEqual([]);
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
  });

  it('keeps the last tick’s launch ceiling when the configured target is higher', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 1, 1, 5)], 4, 1),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 5, parked: 0 }] }),
      slots: slotsView([slotLane('devin', 3)]),
    }));
    expect(report.lanes[0]).toMatchObject({ target: 1, freeSlots: 0 });
    expect(report.gaps).toEqual([]);
  });

  it('skips a sibling already held in slots when looking for a lane to hold', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, 5), admissionLane('codex', 2, 2, 12)], 2, 2),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 5, parked: 0 }, { lane: 'codex', ready: 12, parked: 0 }] }),
      slots: slotsView([slotLane('codex', 2, true)]),
    }));
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'capacity-bound' });
  });

  it('does not flag a lane whose only queued rows are parked (unmet deps are waiting, not starvation)', () => {
    const report = planFleetAutopilot(state({
      admission: admission([admissionLane('devin', 0, 2, 1)]),
      queue: queueView({
        byLane: [{ lane: 'devin', ready: 0, parked: 1 }],
        unmetDeps: [{ job: 'RQ-WAIT', lane: 'devin', unmet: ['RQ-UP'] }],
      }),
    }));
    // ready = 0 with a free slot reads as missing-restock — supply, not starvation.
    expect(report.gaps.every((g) => g.kind !== 'starved-lane')).toBe(true);
    expect(report.lanes[0]).toMatchObject({ lane: 'devin', ready: 0, depWaiting: 1 });
  });

  it('answers state-unreadable when no local source is usable', () => {
    const report = planFleetAutopilot(state({
      sources: { status: 'degraded', queue: 'missing', slots: 'degraded', rebase: 'unconfigured' },
      admission: null, queue: null, slots: null,
    }));
    expect(report.status).toBe('unreadable');
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'state-unreadable' });
  });

  it('marks status degraded when a source is partial but still plans', () => {
    const report = planFleetAutopilot(state({
      sources: { status: 'healthy', queue: 'degraded', slots: 'healthy', rebase: 'unconfigured' },
      queue: queueView({ sources: { ready: 'degraded', skips: 'healthy' } }),
    }));
    expect(report.status).toBe('degraded');
    expect(report.action.kind).toBe('no-op');
  });

  it.each(['missing', 'degraded'] as const)('keeps queue gaps unknown when ready supply is %s', (source) => {
    const report = planFleetAutopilot(state({
      sources: { status: 'healthy', queue: source, slots: 'healthy', rebase: 'unconfigured' },
      admission: admission([
        admissionLane('devin', 0, 2, 6),
        admissionLane('codex-local', 0, 2, 0),
      ]),
      queue: queueView({ sources: { ready: source, skips: 'healthy' } }),
    }));

    expect(report.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ lane: 'devin', ready: null, queued: 6 }),
      expect.objectContaining({ lane: 'codex-local', ready: null, queued: 0 }),
    ]));
    expect(report.gaps).toEqual([]);
    expect(report.action).toMatchObject({ kind: 'no-op', detail: expect.stringContaining('ready queue supply is unknown') });
  });

  it('joins a lane seen only in slots with unknown utilization and no free slots', () => {
    const [lane] = autopilotLanes(state({
      admission: admission([]),
      slots: slotsView([slotLane('devin', 3)]),
      queue: queueView(),
    }));
    expect(lane).toMatchObject({ lane: 'devin', running: null, target: 3, freeSlots: null, utilization: null });
  });
});

// ---------------------------------------------------------------------------
// planFleetAutopilot — work-market launchable replay
// ---------------------------------------------------------------------------

const marketRows = (lines: string[]) => parseReadyMarketRows(lines.join('\n'), null).rows;
const devinRows = (n: number) => Array.from({ length: n }, (_, i) => `RQ-M-${i}\tphantom\tdevin\twork\tp${i}.md`);
const marketState = (
  patch: Partial<FleetAutopilotState>, slots: unknown, rows: string[],
): FleetAutopilotState => state({
  ...patch,
  market: {
    inputs: { slots: JSON.stringify(slots), nowMs: Date.parse('2026-11-07T00:00:00Z') },
    rows: marketRows(rows),
  },
});

describe('planFleetAutopilot work-market replay', () => {
  it('suppresses starvation when the market rejects every hinted row', () => {
    // devin's slot advertises quota 0 — the market rejects all six hinted
    // rows, so the lane is blocked on quota, not starved of slots.
    const report = planFleetAutopilot(marketState({
      admission: admission([admissionLane('devin', 0, 2, 6)], 18, 0),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 6, parked: 0 }] }),
    }, { devin: { quota: 0 } }, devinRows(6)));
    expect(report.lanes[0]).toMatchObject({ lane: 'devin', ready: 6, launchable: 0 });
    expect(report.gaps.every((g) => g.kind !== 'starved-lane')).toBe(true);
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
  });

  it('counts only the hinted rows the market would launch', () => {
    // The lane drops the gh capability, so the two gh-needing rows are
    // rejected while the two plain rows stay launchable.
    const rows = [
      ...devinRows(2),
      'RQ-M-GH1\tphantom\tdevin\twork\tp.md\t{"needs":["gh"]}',
      'RQ-M-GH2\tphantom\tdevin\twork\tp.md\t{"needs":["gh"]}',
    ];
    const report = planFleetAutopilot(marketState({
      admission: admission([admissionLane('devin', 0, 2, 4)], 18, 0),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 4, parked: 0 }] }),
    }, { devin: { capabilities: ['git', 'node'] } }, rows));
    expect(report.lanes[0]).toMatchObject({ lane: 'devin', ready: 4, launchable: 2 });
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.topGap?.evidence).toMatchObject({ waiting: 2, ready: 4, launchable: 2 });
    expect(report.topGap?.detail).toContain('2 launchable jobs');
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'dispatch-stall' });
  });

  it('keeps the ready count when the market inputs cannot be read', () => {
    const report = planFleetAutopilot(marketState({
      admission: admission([admissionLane('devin', 0, 2, 4)], 18, 0),
      queue: queueView({ byLane: [{ lane: 'devin', ready: 4, parked: 0 }] }),
    }, 'not json', devinRows(4)));
    // slots: 'not json' — marketContext cannot parse it, so launchable stays
    // unmeasured and starvation falls back to the queue's ready count.
    expect(report.lanes[0]).toMatchObject({ ready: 4, launchable: null });
    expect(report.topGap).toMatchObject({ kind: 'starved-lane', lane: 'devin' });
    expect(report.topGap?.evidence).toMatchObject({ waiting: 4 });
  });
});

// ---------------------------------------------------------------------------
// readFleetAutopilotState — bounded state assembly
// ---------------------------------------------------------------------------

describe('readFleetAutopilotState', () => {
  it('assembles all four sources and maps the rebase projection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-'));
    dirs.push(dir);
    const slots = slotsView([slotLane('devin', 2)]);
    const queue = queueView({ byLane: [{ lane: 'devin', ready: 1, parked: 0 }] });
    const assembled = await readFleetAutopilotState({
      runsDir: dir,
      repos: ['ashlrai/phantom'],
      statusText: async () => JSON.stringify({
        last_tick: '2026-11-06T23:59:00Z',
        admission: { admit: true, cap: 4, running: 2, load1: 1, reason: null },
        lanes: { devin: { running: 1, target: 2, queued: 1, held: false } },
      }),
      queue: async () => queue,
      slots: async () => slots,
      rebase: async () => ({
        v: 1, generatedAt: '', queueSource: 'healthy',
        repos: [{ repo: 'ashlrai/phantom', source: 'ok' as const, summary: {
          conflicting: 2,
          ageSeconds: { oldest: 10, median: 5, unknown: 0 },
          coverage: { currentHead: 1, staleHeadOnly: 0, unknownHead: 0, uncovered: 1 },
        } }],
      }),
      now: () => new Date('2026-11-07T00:00:00Z'),
    });
    expect(assembled.sources).toEqual({ status: 'healthy', queue: 'healthy', slots: 'healthy', rebase: 'ok' });
    expect(assembled.admission?.lanes[0]).toMatchObject({ lane: 'devin', running: 1, target: 2 });
    expect(assembled.rebase).toEqual([{ repo: 'ashlrai/phantom', source: 'ok', conflicting: 2, uncovered: 1, staleHeadOnly: 0 }]);
  });

  it.each([undefined, 'invalid', '2026-11-06T23:58:59.999Z', '2026-11-07T00:00:00.001Z'])(
    'withholds utilization recommendations when the dispatcher tick is %s',
    async (last_tick) => {
      const state = await readFleetAutopilotState({
        now: () => new Date('2026-11-07T00:00:00Z'),
        statusText: async () => JSON.stringify({
          last_tick,
          admission: { admit: true, cap: 4, running: 1, load1: 1, reason: null },
          lanes: {
            devin: { running: 1, target: 2, queued: 1, held: false },
            codex: { running: 0, target: 2, queued: 0, held: false },
          },
        }),
        queue: async () => queueView({ byLane: [{ lane: 'devin', ready: 1, parked: 0 }] }),
        slots: async () => slotsView([slotLane('devin', 2), slotLane('codex', 2)]),
      });
      const report = planFleetAutopilot(state);
      expect(report.sources.status).toBe('degraded');
      expect(report.global).toMatchObject({ running: null, cap: null, atCap: null });
      expect(report.lanes.find((lane) => lane.lane === 'devin')).toMatchObject({
        running: null, queued: null, freeSlots: null, ready: 1, target: 2,
      });
      expect(report.gaps).toEqual([]);
      expect(report.action).toMatchObject({ kind: 'no-op' });
    },
  );

  it.each([
    ['2026-11-07T00:00:00Z', 'healthy', 'enqueue'],
    ['2026-11-06T23:59:30Z', 'degraded', 'no-op'],
    [null, 'degraded', 'no-op'],
  ])('checks embedded admission tick %s against fresh dispatcher status', async (ts, source, action) => {
    const lastTick = '2026-11-07T00:00:00Z';
    const assembled = await readFleetAutopilotState({
      now: () => new Date(lastTick),
      statusText: async () => JSON.stringify({
        last_tick: lastTick,
        admission: { ts, admit: true, cap: 4, running: 1, load1: 1 },
        lanes: { devin: { running: 0, target: 2, queued: 0, held: false } },
      }),
      queue: async () => queueView(),
      slots: async () => slotsView([slotLane('devin', 2)]),
    });
    const report = planFleetAutopilot(assembled);
    expect(report.sources.status).toBe(source);
    expect(report.global.cap).toBe(source === 'healthy' ? 4 : null);
    expect(report.lanes[0]).toMatchObject({ ready: 0, target: 2 });
    expect(report.action.kind).toBe(action);
  });

  it.each([
    { fields: {}, closed: null },
    { fields: { admit: 'true' }, closed: null },
    { fields: { decision: 'unknown' }, closed: null },
    { fields: { admit: true, decision: 'stop' }, closed: null },
    { fields: { admit: false, decision: 'admit' }, closed: null },
    { fields: { decision: 'admit' }, closed: false },
    { fields: { admit: false }, closed: true },
    { fields: { admit: false, decision: 'stop' }, closed: true },
  ])('requires usable dispatcher admission evidence from $fields', async ({ fields, closed }) => {
    const lastTick = '2026-11-07T00:00:00Z';
    const assembled = await readFleetAutopilotState({
      now: () => new Date(lastTick),
      statusText: async () => JSON.stringify({
        last_tick: lastTick,
        admission: { ...fields, ts: lastTick, cap: 4, running: 1, load1: 1 },
        lanes: { devin: { running: 1, target: 2, queued: 0, held: false } },
      }),
      queue: async () => queueView(),
      slots: async () => slotsView([slotLane('devin', 2)]),
    });
    const report = planFleetAutopilot(assembled);
    expect(report.sources.status).toBe(closed === null ? 'degraded' : 'healthy');
    expect(report.global.closed).toBe(closed);
    expect(report.lanes[0]).toMatchObject({ ready: 0, target: 2, freeSlots: closed === null ? null : 1 });
    expect(report.action).toMatchObject(closed === false
      ? { kind: 'enqueue', type: 'restock', count: 1 }
      : { kind: 'no-op', reason: closed ? 'admission-closed' : 'fleet-healthy' });
  });

  it.each([
    { ready: 2, critical: false, timestamped: true, gap: null },
    { ready: 0, critical: false, timestamped: true, gap: null },
    { ready: 2, critical: true, timestamped: true, gap: 'starved-lane' },
    { ready: 0, critical: undefined, timestamped: true, gap: 'missing-restock' },
    { ready: 0, critical: false, timestamped: false, gap: 'missing-restock' },
  ])('uses fresh quota evidence for $ready ready jobs, critical=$critical, timestamped=$timestamped',
    async ({ ready, critical, timestamped, gap }) => {
      const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-'));
      dirs.push(dir);
      const lastTick = '2026-11-07T00:00:00Z';
      const assembled = await readFleetAutopilotState({
        runsDir: dir,
        now: () => new Date(lastTick),
        statusText: async () => JSON.stringify({
          last_tick: lastTick,
          admission: {
            admit: true,
            ts: timestamped ? lastTick : undefined,
            cap: 4, running: 0, load1: 1,
            lanes: { devin: { routine: { admit: false }, critical: { admit: critical } } },
          },
          lanes: { devin: { running: 0, target: 2, queued: ready, held: false } },
        }),
        queue: async () => queueView({ ready, byLane: [{ lane: 'devin', ready, parked: 0 }] }),
        slots: async () => slotsView([slotLane('devin', 2)]),
      });
      const report = planFleetAutopilot(assembled);
      expect(report.lanes[0]).toMatchObject({ running: 0, ready, freeSlots: 2, held: false });
      if (gap === null) {
        expect(report.gaps).toEqual([]);
        expect(report.action).toMatchObject({ kind: 'no-op', detail: expect.stringContaining('quota deferrals') });
      } else {
        expect(report.topGap?.kind).toBe(gap);
      }
    });

  it('reports missing status and skips rebase reads without --repo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-'));
    dirs.push(dir);
    const rebase = vi.fn();
    const assembled = await readFleetAutopilotState({ runsDir: dir, rebase });
    expect(assembled.sources.status).toBe('missing');
    expect(assembled.sources.rebase).toBe('unconfigured');
    expect(assembled.rebase).toBeNull();
    expect(rebase).not.toHaveBeenCalled();
  });

  it('marks the rebase source partial when one repo read fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-'));
    dirs.push(dir);
    const assembled = await readFleetAutopilotState({
      runsDir: dir,
      repos: ['ashlrai/phantom', 'ashlrai/other'],
      statusText: async () => { throw Object.assign(new Error('nope'), { code: 'EACCES' }); },
      queue: async () => queueView(),
      slots: async () => slotsView(),
      rebase: async () => ({
        v: 1, generatedAt: '', queueSource: 'healthy',
        repos: [
          { repo: 'ashlrai/phantom', source: 'ok' as const, summary: { conflicting: 0, ageSeconds: { oldest: null, median: null, unknown: 0 }, coverage: { currentHead: 0, staleHeadOnly: 0, unknownHead: 0, uncovered: 0 } } },
          { repo: 'ashlrai/other', source: 'unavailable' as const, summary: null },
        ],
      }),
    });
    expect(assembled.sources.status).toBe('degraded');
    expect(assembled.sources.rebase).toBe('partial');
    expect(assembled.rebase?.[1]).toMatchObject({ repo: 'ashlrai/other', uncovered: null });
  });
});

// ---------------------------------------------------------------------------
// cmdFleetAutopilot — CLI surface
// ---------------------------------------------------------------------------

const sampleReport = planFleetAutopilot(state({
  admission: admission([admissionLane('devin', 0, 3, 0)], 18, 0),
  queue: queueView(),
}));

describe('cmdFleetAutopilot', () => {
  const loadState = (s: FleetAutopilotState) => vi.fn(async () => s);

  it('prints the plan as JSON with --once --json', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const load = loadState(state({
      admission: admission([admissionLane('devin', 0, 3, 0)], 18, 0),
      queue: queueView(),
    }));
    expect(await cmdFleetAutopilot(['--once', '--json', '--runs-dir', '/tmp/x'], { loadState: load })).toBe(0);
    expect(load).toHaveBeenCalledWith({ runsDir: '/tmp/x', repos: [] });
    const printed = JSON.parse(log.mock.calls[0]![0] as string);
    expect(printed.schema).toBe(FLEET_AUTOPILOT_SCHEMA);
    expect(printed.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: 3, lane: 'devin' });
  });

  it('prints a human summary without --json', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const load = loadState(state({ admission: admission([admissionLane('devin', 2, 2, 0)]) }));
    expect(await cmdFleetAutopilot([], { loadState: load })).toBe(0);
    const text = log.mock.calls[0]![0] as string;
    expect(text).toContain('Autopilot ok');
    expect(text).toContain('devin');
    expect(text).toContain('no-op (fleet-healthy)');
    expect(formatAutopilotReport(sampleReport)).toContain('enqueue 3 restock');
  });

  it('passes repeated --repo values to the state read', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const load = loadState(state());
    expect(await cmdFleetAutopilot(['--json', '--repo', 'ashlrai/phantom', '--repo', 'ashlrai/other'], { loadState: load })).toBe(0);
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ repos: ['ashlrai/phantom', 'ashlrai/other'] }));
  });

  it.each([
    ['--bogus'],
    ['--runs-dir', 'relative/path'],
    ['--repo', 'not-a-repo'],
    ['--repo', 'a/b', '--repo', 'c/b'],      // duplicate repo basename
    ['--repo'],                             // missing value
    ['--json', '--json'],
    ['--once', '--once'],
  ])('rejects invalid arguments %j (row %#)', async (...args: string[]) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const load = vi.fn();
    expect(await cmdFleetAutopilot(args, { loadState: load })).toBe(2);
    expect(error).toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('answers a --json usage refusal with the fleet.autopilot.v1 envelope on stdout', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const load = vi.fn();
    for (const args of [['--bogus', '--json'], ['--json', '--repo'], ['--json', '--json']]) {
      log.mockClear();
      expect(await cmdFleetAutopilot(args, { loadState: load })).toBe(2);
      const printed = JSON.parse(log.mock.calls[0]![0] as string);
      expect(printed).toEqual({ schema: FLEET_AUTOPILOT_SCHEMA, readOnly: true, error: expect.stringContaining('Usage: phm fleet autopilot') });
      expect(error).toHaveBeenCalled();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it('prints usage on --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetAutopilot(['--help'])).toBe(0);
    expect(log.mock.calls[0]![0]).toContain('fleet autopilot');
  });
});

// ---------------------------------------------------------------------------
// metDeps projection + end-to-end through the real readers (fixture runs dir)
// ---------------------------------------------------------------------------

describe('readFleetQueue depDetail metDeps', () => {
  const seed = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-deps-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
    await mkdir(join(dir, 'metrics'), { recursive: true });
    return dir;
  };

  it.each([
    { hint: 'devin', readyFirst: false },
    { hint: 'devin', readyFirst: true },
    { hint: '', readyFirst: false },
    { hint: '', readyFirst: true },
  ])('skips dependency recovery for a READY copy ($hint, first=$readyFirst)', async ({ hint, readyFirst }) => {
    const dir = await seed();
    const metPrompt = join(dir, 'queue', 'prompts', 'met.md');
    const unmetPrompt = join(dir, 'queue', 'prompts', 'unmet.md');
    await writeFile(metPrompt, 'DEPENDENCY GATE: RQ-DONE\n');
    await writeFile(unmetPrompt, 'DEPENDENCY GATE: RQ-OPEN\n');
    const ready = `RQ-MET\tphantom\t${hint}\twork\t${metPrompt}`;
    const parked = `RQ-MET\tphantom\tPARKED-DEP.devin\twork\t${metPrompt}`;
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      ...(readyFirst ? [ready, parked] : [parked, ready]),
      `RQ-UNMET\tphantom\tPARKED-DEP.devin\twork\t${unmetPrompt}`,
    ].join('\n'));
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'), '{"event":"outcome","state":"MERGED","job":"RQ-DONE"}\n');

    const queue = await readFleetQueue({ runsDir: dir, depDetail: true });
    expect(queue).toMatchObject({ ready: 1, parked: 2, malformed: 0, unhinted: hint === '' ? 1 : 0, metDeps: [] });
    expect(queue.unmetDeps).toEqual([{ job: 'RQ-UNMET', lane: 'devin', unmet: ['RQ-OPEN'] }]);
    const report = planFleetAutopilot(state({ queue }));
    expect(report.gaps.some((gap) => gap.kind === 'stale-parked-deps')).toBe(false);
  });

  it('caps met and unmet dependency projections independently at 50 rows', async () => {
    const dir = await seed();
    const metPrompt = join(dir, 'queue', 'prompts', 'met.md');
    const unmetPrompt = join(dir, 'queue', 'prompts', 'unmet.md');
    await writeFile(metPrompt, 'DEPENDENCY GATE: RQ-DONE\n');
    await writeFile(unmetPrompt, 'DEPENDENCY GATE: RQ-OPEN\n');
    const rows = Array.from({ length: 60 }, (_, i) => [
      `PARKED-DEP.devin\tRQ-A-MET-${i}\tdevin\twork\tphantom\t${metPrompt}`,
      `PARKED-DEP.devin\tRQ-Z-UNMET-${i}\tdevin\twork\tphantom\t${unmetPrompt}`,
    ]).flat();
    await writeFile(join(dir, 'queue', 'ready.tsv'), rows.join('\n'));
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'),
      `${JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-DONE' })}\n`);
    const report = await readFleetQueue({ runsDir: dir, depDetail: true });
    expect(report.metDeps).toHaveLength(50);
    expect(report.unmetDeps).toHaveLength(50);
    expect(report.metDeps?.every((row) => row.gates.includes('RQ-DONE'))).toBe(true);
    expect(report.unmetDeps?.every((row) => row.unmet.includes('RQ-OPEN'))).toBe(true);
  });

  it('emits metDeps only with depDetail, alongside unmetDeps', async () => {
    const dir = await seed();
    const metPrompt = join(dir, 'queue', 'prompts', 'met.md');
    const unmetPrompt = join(dir, 'queue', 'prompts', 'unmet.md');
    await writeFile(metPrompt, 'DEPENDENCY GATE: RQ-DONE\n');
    await writeFile(unmetPrompt, 'DEPENDENCY GATE: RQ-DONE, RQ-OPEN\n');
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      `PARKED-DEP.devin\tRQ-MET\tdevin\twork\tphantom\t${metPrompt}`,
      `PARKED-DEP.devin\tRQ-UNMET\tdevin\twork\tphantom\t${unmetPrompt}`,
    ].join('\n'));
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'),
      `${JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-DONE' })}\n`);

    const off = await readFleetQueue({ runsDir: dir });
    expect(off.metDeps).toBeUndefined();

    const on = await readFleetQueue({ runsDir: dir, depDetail: true });
    expect(on.unmetDeps).toEqual([{ job: 'RQ-UNMET', lane: 'devin', unmet: ['RQ-OPEN'] }]);
    expect(on.metDeps).toEqual([{ job: 'RQ-MET', lane: 'devin', gates: ['RQ-DONE'] }]);
  });
});

describe('fleet autopilot end-to-end on a fixture runs dir', () => {
  it.each([
    { ceiling: 8, hardCap: 0, running: 0, ready: 1, target: 0, restock: 0 },
    { ceiling: 8, hardCap: 1, running: 1, ready: 0, target: 1, restock: 0 },
    { ceiling: 3, hardCap: 2, running: 1, ready: 0, target: 2, restock: 1 },
    { ceiling: 2, hardCap: 8, running: 1, ready: 0, target: 2, restock: 1 },
    { ceiling: 4, hardCap: 'invalid', running: 1, ready: 0, target: 4, restock: 3 },
  ])('applies current lane bounds ($ceiling, $hardCap) before the next tick', async ({
    ceiling, hardCap, running, ready, target, restock,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'));
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      ready ? 'READY\tRQ-NEW\tdevin\twork\tphantom\tprompts/x.md\n' : '');
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 8, running, load1: 1, reason: null },
      lanes: { devin: { running, target: 4, queued: ready, held: false } },
    }));
    await writeFile(join(dir, 'queue', 'slots.json'), JSON.stringify({
      devin: { target: 4, floor: 0, ceiling, hard_cap: hardCap },
    }));

    const state = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    const report = planFleetAutopilot(state);
    expect(report.lanes).toMatchObject([{ lane: 'devin', running, ready, target, freeSlots: restock }]);
    if (restock > 0) {
      expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: restock, lane: 'devin' });
    } else {
      expect(report.gaps).toEqual([]);
      expect(report.action).toMatchObject({ kind: 'no-op', reason: 'fleet-healthy' });
    }
  });

  it('honors operator lane holds before the next dispatcher tick', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'));
    await writeFile(join(dir, 'HOLD'), 'devin\t\ncodex-local\n');
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      'READY\tRQ-NEW\tdevin\twork\tphantom\tprompts/x.md\n');
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 1, load1: 1, reason: null },
      lanes: {
        devin: { running: 1, target: 2, queued: 1, held: false },
        'codex-local': { running: 0, target: 2, queued: 0, held: false },
        claude: { running: 0, target: 1, queued: 0, held: false },
      },
    }));

    const state = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    const report = planFleetAutopilot(state);
    expect(report.lanes).toMatchObject([
      { lane: 'claude', held: false, freeSlots: 1 },
      { lane: 'codex-local', held: true, freeSlots: null },
      { lane: 'devin', held: true, freeSlots: null },
    ]);
    expect(report.gaps.map(({ kind, lane }) => ({ kind, lane }))).toEqual([
      { kind: 'missing-restock', lane: 'claude' },
    ]);
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: 1, lane: 'claude' });
  });

  it('proposes an unpark sweep from real queue/status/slots files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
    await mkdir(join(dir, 'metrics'), { recursive: true });
    const prompt = join(dir, 'queue', 'prompts', 'stale.md');
    await writeFile(prompt, 'DEPENDENCY GATE: RQ-DONE\n\nno merge without Security pin\n');
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      `PARKED-DEP.devin\tRQ-STALE\tdevin\twork\tphantom\t${prompt}\n`);
    await writeFile(join(dir, 'metrics', 'jobs.jsonl'),
      `${JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-DONE' })}\n`);
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 2, load1: 1, reason: null },
      lanes: { devin: { running: 2, target: 2, queued: 1, held: false } },
    }));
    await writeFile(join(dir, 'queue', 'slots.json'), JSON.stringify({
      devin: { target: 2, floor: 0, ceiling: 4 },
    }));

    const st = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    expect(st.sources).toEqual({ status: 'healthy', queue: 'healthy', slots: 'healthy', rebase: 'unconfigured' });
    const report = planFleetAutopilot(st);
    expect(report.topGap?.kind).toBe('stale-parked-deps');
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'unpark', count: 1, lane: 'devin' });
    const rendered = JSON.stringify(report);
    expect(rendered).not.toContain('no merge without Security pin');
    expect(rendered).not.toContain(prompt);
  });

  it('proposes restock when a lane has free slots and no ready rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      'READY\tRQ-NEW\tdevin\twork\tphantom\tprompts/x.md\n');
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 1, load1: 1, reason: null },
      lanes: {
        devin: { running: 1, target: 1, queued: 1, held: false },
        'codex-local': { running: 0, target: 2, queued: 0, held: false },
      },
    }));
    const st = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    const report = planFleetAutopilot(st);
    expect(report.topGap?.kind).toBe('missing-restock');
    expect(report.action).toMatchObject({ kind: 'enqueue', type: 'restock', count: 2, lane: 'codex-local' });
    // The starved sibling (running 1/1) is at target — no starvation gap.
    expect(report.gaps).toHaveLength(1);
  });

  it('replays market eligibility so a quota-blocked lane earns no starvation gap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'ready.tsv'), [
      'RQ-B-1\tphantom\tdevin\twork\tp1.md',
      'RQ-B-2\tphantom\tdevin\twork\tp2.md',
      'RQ-B-3\tphantom\tdevin\twork\tp3.md',
      'RQ-C-1\tphantom\tclaude\twork\tp4.md',
      'RQ-C-2\tphantom\tclaude\twork\tp5.md',
    ].join('\n') + '\n');
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 0, load1: 1, reason: null },
      lanes: {
        devin: { running: 0, target: 2, queued: 3, held: false },
        claude: { running: 0, target: 1, queued: 2, held: false },
      },
    }));
    // devin's slot advertises zero quota: the market rejects its three hinted
    // rows, so only claude's two launchable rows may claim starvation.
    await writeFile(join(dir, 'queue', 'slots.json'), JSON.stringify({
      devin: { target: 2, quota: 0 },
      claude: { target: 1 },
    }));

    const st = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    expect(st.market?.rows).toHaveLength(5);
    const report = planFleetAutopilot(st);
    expect(report.lanes.find((l) => l.lane === 'devin')).toMatchObject({ ready: 3, launchable: 0 });
    expect(report.lanes.find((l) => l.lane === 'claude')).toMatchObject({ ready: 2, launchable: 2 });
    expect(report.gaps.map((g) => [g.kind, g.lane])).toEqual([['starved-lane', 'claude']]);
    expect(report.action).toMatchObject({ kind: 'no-op', reason: 'dispatch-stall' });
  });

  it('reads prompt-file size declarations for the market launchable replay', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
    await writeFile(join(dir, 'queue', 'prompts', 'RQ-A.md'),
      'RQ-A (P1, pool=codex-local, size<=100): too big for local\n');
    await writeFile(join(dir, 'queue', 'ready.tsv'),
      'RQ-A\tphantom\tcodex-local\tmid\tp.md\n');
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 0, load1: 1, reason: null },
      lanes: { 'codex-local': { running: 0, target: 2, queued: 1, held: false } },
    }));
    await writeFile(join(dir, 'queue', 'slots.json'), '{}');

    const st = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    // dispatchd's _size_hint prompt leg: the envelope-less row's bound comes
    // from queue/prompts/RQ-A.md, so the local scope gate rejects it and the
    // lane reads blocked, not launchable — like `phm fleet unfed` reports.
    expect(st.market?.rows[0]).toMatchObject({ id: 'RQ-A', sizeHint: 100 });
    const report = planFleetAutopilot(st);
    expect(report.lanes.find((l) => l.lane === 'codex-local')).toMatchObject({ ready: 1, launchable: 0 });
  });

  it('leaves the market unmeasured when ready.tsv is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-autopilot-e2e-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'status.json'), JSON.stringify({
      last_tick: '2026-11-07T00:00:00Z',
      admission: { admit: true, cap: 4, running: 0, load1: 1, reason: null },
      lanes: { devin: { running: 0, target: 2, queued: 0, held: false } },
    }));
    const st = await readFleetAutopilotState({ runsDir: dir, now: () => new Date('2026-11-07T00:00:00Z') });
    expect(st.market).toBeNull();
  });
});
