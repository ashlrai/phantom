import { describe, expect, it } from 'vitest';
import { admissionPolicy, admitNode, nodeRamSlots, pressureFromHostStats, type HostPressure } from '../src/core/drive/nodes/admission.js';
import { assessNodeCapacity, swapoutRate } from '../src/core/drive/nodes/capacity.js';
import { planRoutes, routerAdmission } from '../src/core/drive/nodes/router.js';
import { emptyState, type HostStats, type NodeRecord, type NodesState } from '../src/core/drive/nodes/state.js';

const GIB = 1024 ** 3;
const NOW = 1_800_000_000_000;

/** A healthy host of `ram` GiB: every gate passes. */
const healthy = (ram: number, over: Partial<HostPressure> = {}): HostPressure => ({
  ramBytes: ram * GIB, freeMemoryPercent: 50, pressureLevel: 1, swapUsedGb: 0, swapoutsPerMin: 0,
  freeDiskBytes: 100 * GIB, load1: 1, cores: 8, ...over,
});

describe('RAM-scaled admission policy', () => {
  it('gives the 8 GB Mac one slot, the 16 GB Mac three and the 128 GB Mac its RAM cap', () => {
    expect(admissionPolicy(8 * GIB)).toMatchObject({ maxSlots: 1, minFreeMemoryPercent: 20, maxSwapGb: 4, minFreeDiskGb: 20, maxLoadPerCore: 1.5 });
    expect(admissionPolicy(16 * GIB)).toMatchObject({ maxSlots: 3, minFreeMemoryPercent: 20, maxSwapGb: 6 });
    expect(admissionPolicy(32 * GIB)).toMatchObject({ maxSlots: 8, maxLoadPerCore: 2 });
    expect(admissionPolicy(128 * GIB)).toMatchObject({ maxSlots: nodeRamSlots(128 * GIB), maxSwapGb: 48, maxLoadPerCore: 2 });
    expect(nodeRamSlots(128 * GIB)).toBe(64);
    // Too little RAM for even one job after the host reserve.
    expect(admissionPolicy(3 * GIB).maxSlots).toBe(0);
    expect(admissionPolicy(Number.NaN).maxSlots).toBe(0);
  });

  it('takes per-node overrides, ignores invalid ones and never lifts slots past the RAM', () => {
    expect(admissionPolicy(8 * GIB, { maxSlots: 2, maxSwapGb: 1, minFreeDiskGb: 40, maxLoadPerCore: 1 }))
      .toMatchObject({ maxSlots: 2, maxSwapGb: 1, minFreeDiskGb: 40, maxLoadPerCore: 1 });
    expect(admissionPolicy(8 * GIB, { maxSlots: 64 }).maxSlots).toBe(nodeRamSlots(8 * GIB));
    expect(admissionPolicy(16 * GIB, { maxSwapGb: -1, minFreeMemoryPercent: Number.NaN })).toMatchObject({ maxSwapGb: 6, minFreeMemoryPercent: 20 });
  });
});

describe('admitNode gates, one fixture each', () => {
  const p16 = admissionPolicy(16 * GIB);
  it('admits a healthy host and names its readings', () => {
    expect(admitNode('air', healthy(16), p16)).toEqual({
      node: 'air', admit: true, slots: 3, maxSlots: 3, running: 0, held: null, detail: '',
      reason: 'air: admitting, 3 of 3 slots free (memory 50% free, swap 0 GB, disk 100 GB free, load 0.1 per core)',
    });
  });
  it.each<[string, Partial<HostPressure>, string, string]>([
    ['free memory', { freeMemoryPercent: 19 }, 'memory-pressure', 'memory 19% free (floor 20%)'],
    ['kernel pressure', { pressureLevel: 2 }, 'memory-pressure', 'kernel memory pressure warning'],
    ['swap used', { swapUsedGb: 6.2 }, 'memory-pressure', 'swap 6.2 GB used (ceiling 6 GB)'],
    ['swap-out rate', { swapoutsPerMin: 250 }, 'memory-pressure', 'swapping out 250 pages/min (limit 100)'],
    ['free disk', { freeDiskBytes: 19 * GIB }, 'disk-pressure', 'disk 19 GB free (floor 20 GB)'],
    ['load per core', { load1: 12.8, cores: 8 }, 'cpu-pressure', 'load 12.8 on 8 cores (ceiling 1.5 per core)'],
    ['unmeasured memory', { freeMemoryPercent: null }, 'memory-unmeasured', 'memory not measured'],
    ['unmeasured swap', { swapUsedGb: null }, 'memory-unmeasured', 'swap not measured'],
    ['unmeasured kernel pressure', { pressureLevel: null }, 'memory-unmeasured', 'memory pressure not measured'],
    ['unmeasured disk', { freeDiskBytes: null }, 'disk-unmeasured', 'disk not measured'],
  ])('refuses on %s', (_gate, over, held, detail) => {
    const verdict = admitNode('air', healthy(16, over), p16);
    expect(verdict).toMatchObject({ admit: false, slots: 0, held, detail, reason: `air: ${detail}, refusing` });
  });
  it('treats each limit as inclusive', () => {
    for (const over of [{ freeMemoryPercent: 20 }, { swapUsedGb: 6 }, { swapoutsPerMin: 100 }, { freeDiskBytes: 20 * GIB }, { load1: 12, cores: 8 }]) {
      expect(admitNode('air', healthy(16, over), p16).admit).toBe(true);
    }
  });
  it('skips gates a source does not report, but never treats unknown as healthy', () => {
    const bare: HostPressure = { ramBytes: 16 * GIB, freeMemoryPercent: 50 };
    expect(admitNode('air', bare, p16).admit).toBe(true);
    // No load average (Windows) and no swap-out rate yet (first sample) skip those gates only.
    expect(admitNode('air', healthy(16, { load1: null, swapoutsPerMin: null }), p16).admit).toBe(true);
    expect(admitNode('air', { ...bare, freeMemoryPercent: Number.NaN }, p16).held).toBe('memory-unmeasured');
  });
  it('counts running jobs against the slot cap', () => {
    expect(admitNode('air', healthy(16), p16, 2)).toMatchObject({ admit: true, slots: 1, reason: expect.stringMatching(/^air: admitting, 1 of 3 slots free/) });
    expect(admitNode('air', healthy(16), p16, 3)).toMatchObject({ admit: false, slots: 0, held: null, reason: 'air: all 3 slots busy, refusing' });
  });
});

describe('the three Macs from the Dec 15 evidence', () => {
  // muse: 8 GB, swap 8.45 of 9.2 GB, 28% memory free, load 17.9 on 8 cores.
  const muse = healthy(8, { freeMemoryPercent: 28, swapUsedGb: 8.45, load1: 17.9, cores: 8 });
  // air: 16 GB with 24 GB of 228 free.
  const air = healthy(16, { freeDiskBytes: 24 * GIB, freeMemoryPercent: 40, load1: 3, cores: 8 });
  // main: 128 GB, host load 60.8 on 18 cores — unowned load counts.
  const main = healthy(128, { freeMemoryPercent: 45, swapUsedGb: 2, load1: 60.8, cores: 18 });

  it('refuses muse on swap and load, in plain words, with every failing gate named', () => {
    expect(admitNode('muse', muse, admissionPolicy(8 * GIB)).reason)
      .toBe('muse: swap 8.5 GB used (ceiling 4 GB); load 17.9 on 8 cores (ceiling 1.5 per core), refusing');
  });
  it('admits the Air with three slots and refuses the overloaded main Mac', () => {
    expect(admitNode('air', air, admissionPolicy(16 * GIB))).toMatchObject({ admit: true, slots: 3 });
    expect(admitNode('macbook-pro', main, admissionPolicy(128 * GIB))).toMatchObject({ admit: false, held: 'cpu-pressure' });
  });
  it('join enrollment offers the 16 GB Air 3 slots, not the RAM-only 11', () => {
    const headroom = { freePercent: 40, swapGb: 0.5, pressureLevel: 1 as const };
    expect(assessNodeCapacity(16 * GIB, headroom, 24 * GIB, false, { node: 'air' })).toMatchObject({ slots: 3, held: null });
    expect(nodeRamSlots(16 * GIB)).toBe(11);
    expect(assessNodeCapacity(8 * GIB, { freePercent: 28, swapGb: 8.45, pressureLevel: 1 }, 100 * GIB, false, { node: 'muse' }))
      .toMatchObject({ slots: 0, held: 'memory-pressure', reason: 'muse: swap 8.5 GB used (ceiling 4 GB), refusing' });
  });
});

describe('swap-out rate between samples', () => {
  it('needs a previous sample inside 15 minutes and a counter that did not reset', () => {
    const t = 5_000_000;
    swapoutRate(null, t);
    expect(swapoutRate(1_000, t)).toBeNull();
    expect(swapoutRate(1_300, t + 60_000)).toBe(300);
    expect(swapoutRate(10, t + 120_000)).toBeNull();
    expect(swapoutRate(20, t + 120_000 + 16 * 60_000)).toBeNull();
    expect(swapoutRate(Number.NaN, t + 120_000 + 17 * 60_000)).toBeNull();
  });
});

const stats = (ramGb: number, over: Partial<HostStats> = {}): HostStats => ({
  sampledAtMs: NOW - 1_000, uptimeSeconds: 1_000, load: [1, 1, 1], ramTotal: ramGb * GIB, ramUsed: ramGb * GIB / 2,
  diskFree: 100 * GIB, cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })), ...over,
});
const record = (nodeId: string, over: Partial<NodeRecord> = {}): NodeRecord => ({
  nodeId, session: 1, owners: ['ashlr'], caps: ['codex'], heartbeatAt: NOW - 1_000, expiresAt: NOW + 30_000, ...over,
});
const withJobs = (nodes: NodeRecord[], jobs = 1): NodesState => ({
  ...emptyState(), nodes, jobs: Array.from({ length: jobs }, (_, i) => ({ id: `job-${i + 1}`, state: 'pending' as const, owner: 'ashlr', requires: ['codex'] })),
});

describe('router placement over whole-host admission', () => {
  it('reads free memory, disk and load from fresh beat telemetry only', () => {
    expect(pressureFromHostStats(stats(16))).toEqual({ ramBytes: 16 * GIB, freeMemoryPercent: 50, freeDiskBytes: 100 * GIB, load1: 1, cores: 8 });
    expect(pressureFromHostStats(stats(16, { diskFree: null, load: [null, null, null] }))).toEqual({ ramBytes: 16 * GIB, freeMemoryPercent: 50 });
    expect(routerAdmission(record('air', { hostStats: stats(16) }), NOW)).toMatchObject({ admit: true, maxSlots: 3 });
    expect(routerAdmission(record('air', { hostStats: stats(16, { sampledAtMs: NOW - 121_000 }) }), NOW)).toBeNull();
    expect(routerAdmission(record('air', { hostStats: stats(16, { sampledAtMs: NOW + 1 }) }), NOW)).toBeNull();
    expect(routerAdmission(record('air'), NOW)).toBeNull();
  });

  it('skips a node over its gate and offers its work to the next least-loaded node', () => {
    const muse = record('muse', { usage: 0, hostStats: stats(8, { load: [17.9, 17, 16] }) });
    const air = record('air', { usage: 300, hostStats: stats(16) });
    const main = record('macbook-pro', { usage: 600, hostStats: stats(128) });
    // muse is the least loaded by usage, but over its load gate: air gets the job.
    expect(planRoutes(withJobs([muse, air, main]), NOW).map(r => r.nodeId)).toEqual(['air']);
    // Air over its disk floor too: the work fails over to main.
    const lowAir = { ...air, hostStats: stats(16, { diskFree: 5 * GIB }) };
    expect(planRoutes(withJobs([muse, lowAir, main]), NOW).map(r => r.nodeId)).toEqual(['macbook-pro']);
  });

  it('spreads several jobs across admitted nodes and never onto the refused one', () => {
    const muse = record('muse', { usage: 0, hostStats: stats(8, { ramUsed: 7.5 * GIB }) });
    const air = record('air', { usage: 0, hostStats: stats(16) });
    const main = record('macbook-pro', { usage: 0, hostStats: stats(128) });
    const placed = planRoutes(withJobs([muse, air, main], 4), NOW).map(r => r.nodeId);
    expect(placed).not.toContain('muse');
    expect(new Set(placed)).toEqual(new Set(['air', 'macbook-pro']));
  });

  it('names the refusing gate when no node can take the work', () => {
    const muse = record('muse', { hostStats: stats(8, { load: [17.9, 17, 16] }) });
    const [route] = planRoutes(withJobs([muse]), NOW);
    expect(route?.nodeId).toBeNull();
    expect(route?.fix).toContain('muse: load 17.9 on 8 cores (ceiling 1.5 per core)');
  });

  it('applies per-node overrides from the caller', () => {
    const muse = record('muse', { hostStats: stats(8, { load: [14, 14, 14] }) });
    expect(planRoutes(withJobs([muse]), NOW)[0]?.nodeId).toBeNull();
    expect(planRoutes(withJobs([muse]), NOW, undefined, id => id === 'muse' ? { maxLoadPerCore: 2 } : {})[0]?.nodeId).toBe('muse');
  });

  it('leaves nodes without telemetry to their advertised slots', () => {
    expect(planRoutes(withJobs([record('legacy')]), NOW)[0]?.nodeId).toBe('legacy');
  });
});
