import { describe, expect, it } from 'vitest';
import { DriveNodes } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
import { emptyState, parseState, type NodesState, type NodesStore } from '../src/core/drive/nodes/state.js';
import { planRoutes } from '../src/core/drive/nodes/router.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = parseState(draft);
    return structuredClone(result);
  }
}
function fixture() {
  const store = new MemoryStore();
  const nodes = new DriveNodes(store, { now: () => 1000 });
  return { nodes, store };
}

describe('node slot admission', () => {
  it('admits only nodes with a known heartbeat less than five minutes old, even with long leases', () => {
    const store = new MemoryStore();
    let now = 1_000;
    const nodes = new DriveNodes(store, { now: () => now, nodeTtlMs: 1_000_000, leaderTtlMs: 1_000_000 });
    const worker = nodes.join('worker', { owners: ['mason'] })!;
    const leader = nodes.heartbeat(worker)!.leader!;
    nodes.enqueue('job', { owner: 'mason' });
    now += 299_999;
    expect(nodes.plan()[0]?.nodeId).toBe('worker');
    now++;
    expect(nodes.plan()[0]?.nodeId).toBeNull();
    expect(nodes.pull(worker)).toBeNull();
    expect(nodes.claim(leader, worker, 'job')).toBeNull();
    store.state.nodes[0]!.heartbeatAt = 0;
    expect(planRoutes(store.state, now)[0]?.nodeId).toBeNull();
    store.state.nodes[0]!.heartbeatAt = now + 1;
    expect(planRoutes(store.state, now)[0]?.nodeId).toBeNull();
  });
  it('bounds planned and held claims across heterogeneous Macs', () => {
    const { nodes } = fixture();
    const air = nodes.join('air16', { owners: ['mason'], slots: 2 })!;
    const pro = nodes.join('pro8', { owners: ['mason'], slots: 1 })!;
    for (let i = 0; i < 5; i++) nodes.enqueue(`job${i}`, { owner: 'mason' });
    expect(nodes.plan().map(a => a.nodeId)).toEqual(['air16', 'pro8', 'air16', null, null]);
    expect(nodes.pull(air)).not.toBeNull();
    expect(nodes.pull(pro)).not.toBeNull();
    expect(nodes.pull(air)).not.toBeNull();
    expect(nodes.pull(air)).toBeNull();
    expect(nodes.pull(pro)).toBeNull();
    expect(nodes.plan()[0]?.fix).toContain('no free job slots');
    // The capacity fix names capacity, not one resource: slot exhaustion and
    // measured holds (memory, disk, cpu, host slots) share this reason.
    expect(nodes.plan()[0]?.fix).toContain('capacity to recover');
    expect(nodes.plan()[0]?.fix).not.toContain('memory headroom');
  });

  it('holds immediately at zero slots and resumes from a fresh heartbeat', () => {
    const { nodes } = fixture();
    const session = nodes.join('air', { owners: ['mason'], slots: 2 })!;
    nodes.enqueue('job', { owner: 'mason' });
    nodes.heartbeat(session, { slots: 0 });
    expect(nodes.pull(session)).toBeNull();
    expect(nodes.view(['mason']).nodes[0]?.slots).toBe(0);
    nodes.heartbeat(session, { slots: 1 });
    expect(nodes.pull(session)?.job.id).toBe('job');
  });

  it('names a zero advertised bound instead of exhausted slots when nothing runs', () => {
    const { nodes } = fixture();
    nodes.join('parked', { owners: ['mason'], slots: 0 });
    nodes.enqueue('job', { owner: 'mason' });
    const [route] = nodes.plan();
    expect(route?.nodeId).toBeNull();
    expect(route?.fix).toContain('advertise zero job slots');
    expect(route?.fix).not.toContain('no free job slots');
    expect(route?.fix).not.toContain('Wait for work to finish');
    expect(route?.fix).toContain('--slots');
  });

  it('names a declared --slots 0 bound as durable join state, not a measurement wait', () => {
    const { nodes } = fixture();
    nodes.join('parked', { owners: ['mason'], slots: 0 });
    nodes.enqueue('job', { owner: 'mason' });
    const fix = nodes.plan()[0]?.fix ?? '';
    // slotsBound 0 is the bound the join declared: measured beats compute
    // min(0, sample) and never lift it, so the fix names the rejoin that
    // raises it — not "wait for measurement", which can never clear it.
    expect(fix).toContain('Leave and rejoin with --slots N');
    expect(fix).not.toContain('re-derives the advertised slots');
  });

  it('names a beat-advertised zero as per-beat evidence the measurement re-derives', () => {
    const { nodes } = fixture();
    // No --slots at join: slotsBound stays undefined, so the beat's --slots 0
    // is per-beat evidence — the keep-alive's unreportable-hold zero or a
    // manual beat — never a declared bound.
    const session = nodes.join('held', { owners: ['mason'] })!;
    nodes.heartbeat(session, { slots: 0 });
    nodes.enqueue('job', { owner: 'mason' });
    const fix = nodes.plan()[0]?.fix ?? '';
    expect(fix).toContain('advertise zero job slots');
    expect(fix).toContain('not a --slots 0 it joined with');
    expect(fix).toContain('capacity measurement to report free slots again');
    expect(fix).not.toContain('Leave and rejoin with --slots N');
  });

  it('names both zero kinds when declared and beat-advertised zeros block together', () => {
    const { nodes } = fixture();
    nodes.join('parked', { owners: ['mason'], slots: 0 });
    const held = nodes.join('held', { owners: ['mason'] })!;
    nodes.heartbeat(held, { slots: 0 });
    nodes.enqueue('job', { owner: 'mason' });
    const fix = nodes.plan()[0]?.fix ?? '';
    expect(fix).toContain('advertise zero job slots');
    expect(fix).toContain('Leave and rejoin with --slots N');
    expect(fix).toContain('not a --slots 0 it joined with');
  });

  it('names the last measured hold after the sample outlives the beat interval', () => {
    const store = new MemoryStore();
    let now = 1_000;
    const nodes = new DriveNodes(store, { now: () => now });
    const session = nodes.join('pro', { owners: ['mason'] })!;
    nodes.enqueue('job', { owner: 'mason' });
    nodes.heartbeat(session, { capacity: { hostId: 'mac', ramBytes: 8 * 1024 ** 3,
      slots: 0, held: 'memory-pressure', sampledAtMs: now } });
    // A watch pass measures and beats together, so mid-interval the stored
    // sample is already older than the pool's two-heartbeat freshness window
    // while the session stays live. The last measured hold — the same verdict
    // the beat reply, an empty pull and `phm nodes` report — must still be the
    // fix named, not a declared zero bound the node never advertised.
    for (const age of [0, 7_000, 20_000]) {
      now = 1_000 + age;
      const [route] = nodes.plan();
      expect(route?.nodeId).toBeNull();
      expect(route?.fix, `sample age ${age}`).toContain("are held by measured capacity (memory pressure)");
      expect(route?.fix, `sample age ${age}`).not.toContain('advertise zero job slots');
    }
  });

  it('keeps the exhausted-slots fix when running claims fill a zeroed bound', () => {
    const { nodes } = fixture();
    const session = nodes.join('busy', { owners: ['mason'], slots: 1 })!;
    nodes.enqueue('job', { owner: 'mason' });
    nodes.enqueue('job2', { owner: 'mason' });
    expect(nodes.pull(session)?.job.id).toBe('job');
    nodes.heartbeat(session, { slots: 0 });
    const route = nodes.plan().find(r => r.jobId === 'job2');
    expect(route?.nodeId).toBeNull();
    expect(route?.fix).toBe("Nodes owned by 'mason' have no free job slots. Wait for work to finish or capacity to recover.");
  });

  it('names a zero bound and exhausted slots together when nodes block differently', () => {
    const { nodes } = fixture();
    nodes.join('parked', { owners: ['mason'], slots: 0 });
    const busy = nodes.join('busy', { owners: ['mason'], slots: 1 })!;
    nodes.enqueue('job', { owner: 'mason' });
    nodes.enqueue('job2', { owner: 'mason' });
    expect(nodes.pull(busy)?.job.id).toBe('job');
    const route = nodes.plan().find(r => r.jobId === 'job2');
    expect(route?.nodeId).toBeNull();
    expect(route?.fix).toContain('advertise zero job slots');
    expect(route?.fix).toContain('no free job slots');
  });

  it('keeps shared reservations in the owner-scoped preview used before a pull', () => {
    const { nodes } = fixture();
    const worker = nodes.join('shared', { owners: ['acme', 'mason'], slots: 1 })!;
    nodes.enqueue('first', { owner: 'acme' });
    nodes.enqueue('second', { owner: 'mason' });

    expect(nodes.plan('mason')).toEqual(nodes.view(['mason']).routes);
    expect(nodes.plan('mason')).toEqual([
      { jobId: 'second', owner: 'mason', nodeId: null, fix: expect.stringContaining('no free job slots') },
    ]);
    const first = nodes.pull(worker)!;
    expect(first.job.id).toBe('first');
    expect(nodes.complete(first.claim, 'done')).toBe(true);
    expect(nodes.plan('mason')[0]?.nodeId).toBe('shared');
    expect(nodes.pull(worker)?.job.id).toBe('second');
  });

  it('also enforces slots on the direct queue claim API', () => {
    const { nodes } = fixture();
    const session = nodes.join('pro', { owners: ['mason'], slots: 0 })!;
    const leader = nodes.heartbeat(session)!.leader!;
    nodes.enqueue('job', { owner: 'mason' });
    expect(nodes.claim(leader, session, 'job')).toBeNull();
  });

  it('keeps newer capacity when delayed beats arrive out of order', () => {
    const store = new MemoryStore();
    let now = 1_000;
    const nodes = new DriveNodes(store, { now: () => now });
    const session = nodes.join('pro', { owners: ['mason'] })!;
    const held = { hostId: 'mac', ramBytes: 8 * 1024 ** 3, sampledAtMs: now, slots: 0, held: 'memory-pressure' as const };
    nodes.heartbeat(session, { capacity: held });
    nodes.enqueue('job', { owner: 'mason' });

    now++;
    const ready = { ...held, sampledAtMs: held.sampledAtMs - 1, slots: 2, held: null };
    const leader = nodes.heartbeat(session, { capacity: ready, slots: 2 })!.leader!;
    expect(nodes.view(['mason']).nodes[0]).toMatchObject({ heartbeatAt: now, capacity: held, slots: 0 });
    expect(nodes.claim(leader, session, 'job')).toBeNull();
    expect(nodes.pull(session)).toBeNull();

    nodes.heartbeat(session, { capacity: { ...ready, sampledAtMs: now } });
    now++;
    nodes.heartbeat(session, { capacity: held });
    expect(nodes.pull(session)?.job.id).toBe('job');
  });

  it('accepts corrected capacity after a future-dated sample', () => {
    const { nodes } = fixture();
    const session = nodes.join('pro', { owners: ['mason'] })!;
    const sample = { hostId: 'mac', ramBytes: 8 * 1024 ** 3, slots: 1, held: null };
    nodes.heartbeat(session, { capacity: { ...sample, sampledAtMs: 2_000 } });
    nodes.heartbeat(session, { capacity: { ...sample, sampledAtMs: 1_000 } });
    expect(nodes.view(['mason']).nodes[0]?.capacity?.sampledAtMs).toBe(1_000);
  });

  it('keeps the newer capacity and slot bound when a delayed beat arrives', () => {
    const store = new MemoryStore();
    let now = 1000;
    const nodes = new DriveNodes(store, { now: () => now });
    const session = nodes.join('pro', { owners: ['mason'] })!;
    const sample = { hostId: 'pro', ramBytes: 16 * 1024 ** 3 };
    nodes.enqueue('job', { owner: 'mason' });
    nodes.heartbeat(session, { capacity: { ...sample, slots: 0, held: 'memory-pressure', sampledAtMs: now } });

    now++;
    nodes.heartbeat(session, { slots: 2, capacity: { ...sample, slots: 2, held: null, sampledAtMs: now - 2 } });
    expect(nodes.view(['mason']).nodes[0]).toMatchObject({
      heartbeatAt: now, slots: 0, capacity: { held: 'memory-pressure', sampledAtMs: now - 1 },
    });
    expect(nodes.pull(session)).toBeNull();

    nodes.heartbeat(session, { capacity: { ...sample, slots: 1, held: null, sampledAtMs: now } });
    nodes.heartbeat(session, { capacity: { ...sample, slots: 0, held: 'memory-pressure', sampledAtMs: now - 1 } });
    expect(nodes.pull(session)?.job.id).toBe('job');
  });

  it('keeps existing records without slots compatible', () => {
    const { nodes } = fixture();
    nodes.join('legacy', { owners: ['mason'] });
    for (let i = 0; i < 70; i++) nodes.enqueue(`job${i}`, { owner: 'mason' });
    expect(nodes.plan().every(r => r.nodeId === 'legacy')).toBe(true);
  });

  it.each([-1, 65, 1.5, NaN, Infinity])('refuses invalid slot count %s before changing state', slots => {
    const { nodes, store } = fixture();
    expect(() => nodes.join('bad', { owners: ['mason'], slots })).toThrow(/slots/);
    expect(store.state.nodes).toHaveLength(0);
    const session = nodes.join('good', { owners: ['mason'], slots: 1 })!;
    expect(() => nodes.heartbeat(session, { slots })).toThrow(/slots/);
    expect(store.state.nodes[0]?.slots).toBe(1);
    const bad = structuredClone(store.state);
    bad.nodes[0]!.slots = slots;
    expect(() => parseState(bad)).toThrow();
  });

  it('accepts slot reports through the existing strict node command parser', () => {
    const { nodes } = fixture();
    const joined = executeNodeFleet('join', ['--node', 'pro', '--owner', 'mason', '--slots', '1'], nodes);
    executeNodeFleet('beat', ['--node', 'pro', '--session', String(joined['session']), '--slots', '0'], nodes);
    expect(nodes.view(['mason']).nodes[0]?.slots).toBe(0);
    expect(() => executeNodeFleet('join', ['--node', 'bad', '--owner', 'mason', '--slots', '65'], nodes)).toThrow();
  });

  it('beat replies with the advertised slots and measured hold the keep-alive just applied', () => {
    const { nodes } = fixture();
    const joined = executeNodeFleet('join', ['--node', 'air', '--owner', 'mason', '--slots', '2'], nodes);
    const session = String(joined['session']);
    // A healthy beat reports the bound and no hold; an unreported node stays absent, never a guessed zero.
    const ok = executeNodeFleet('beat', ['--node', 'air', '--session', session], nodes);
    expect(ok['slots']).toBe(2);
    expect(ok['held']).toBeUndefined();
    // A --capacity sample reporting memory pressure holds admission at zero slots;
    // the beat echoes both so `beat --watch` can say the node is held, not just alive.
    const held = executeNodeFleet('beat', ['--node', 'air', '--session', session, '--capacity',
      JSON.stringify({ hostId: 'air', ramBytes: 17179869184, slots: 0, held: 'memory-pressure', sampledAtMs: 1000 })], nodes);
    expect(held['slots']).toBe(0);
    expect(held['held']).toBe('memory-pressure');
    // The hold persists on later beats that carry no fresh sample — it is the last measured hold.
    const again = executeNodeFleet('beat', ['--node', 'air', '--session', session], nodes);
    expect(again['slots']).toBe(0);
    expect(again['held']).toBe('memory-pressure');
  });

  it('lets an explicit --slots bound win over a fresh capacity sample', () => {
    const { nodes } = fixture();
    const joined = executeNodeFleet('join', ['--node', 'air', '--owner', 'mason'], nodes);
    const session = String(joined['session']);
    // `beat --watch --slots 4` re-measures --capacity every pass; the operator's
    // bound must survive the measured sample's own slots count.
    const beat = executeNodeFleet('beat', ['--node', 'air', '--session', session, '--slots', '4', '--capacity',
      JSON.stringify({ hostId: 'air', ramBytes: 17179869184, slots: 8, held: null, sampledAtMs: 1000 })], nodes);
    expect(beat['slots']).toBe(4);
    const view = nodes.view(['mason']).nodes[0]!;
    expect(view.slots).toBe(4);
    // The sample itself is still stored: host grouping keeps the measured evidence.
    expect(view.capacity?.slots).toBe(8);
    // A later capacity-only beat returns to the measured bound.
    const measured = executeNodeFleet('beat', ['--node', 'air', '--session', session, '--capacity',
      JSON.stringify({ hostId: 'air', ramBytes: 17179869184, slots: 8, held: null, sampledAtMs: 1000 })], nodes);
    expect(measured['slots']).toBe(8);
  });

  it('still advertises zero when a fresh capacity hold meets an explicit --slots', () => {
    const { nodes } = fixture();
    const joined = executeNodeFleet('join', ['--node', 'air', '--owner', 'mason', '--slots', '4'], nodes);
    const session = String(joined['session']);
    const beat = executeNodeFleet('beat', ['--node', 'air', '--session', session, '--slots', '4', '--capacity',
      JSON.stringify({ hostId: 'air', ramBytes: 17179869184, slots: 0, held: 'memory-pressure', sampledAtMs: 1000 })], nodes);
    expect(beat['slots']).toBe(0);
    expect(beat['held']).toBe('memory-pressure');
    expect(nodes.view(['mason']).nodes[0]?.slots).toBe(0);
  });

  it('applies an explicit --slots even when the capacity sample is rejected', () => {
    const { nodes } = fixture();
    const joined = executeNodeFleet('join', ['--node', 'air', '--owner', 'mason'], nodes);
    const session = String(joined['session']);
    // A future-dated sample is refused as evidence (now is pinned at 1000) but
    // must not silently discard the beat's own advertised bound.
    const beat = executeNodeFleet('beat', ['--node', 'air', '--session', session, '--slots', '3', '--capacity',
      JSON.stringify({ hostId: 'air', ramBytes: 17179869184, slots: 8, held: null, sampledAtMs: 2000 })], nodes);
    expect(beat['slots']).toBe(3);
    expect(nodes.view(['mason']).nodes[0]?.capacity).toBeUndefined();
    expect(nodes.view(['mason']).nodes[0]?.slots).toBe(3);
  });

  it('projects the durable slotsBound beside the effective slots a hold can zero', () => {
    const { nodes } = fixture();
    // A join --slots 4 advertises the bound: the view carries it as slotsBound
    // while slots stays the effective admission bound.
    const bounded = executeNodeFleet('join', ['--node', 'bounded', '--owner', 'mason', '--slots', '4'], nodes);
    const boundedSession = String(bounded['session']);
    expect(nodes.view(['mason']).nodes.find(n => n.nodeId === 'bounded'))
      .toMatchObject({ slots: 4, slotsBound: 4 });
    // A measured hold zeroes the effective bound; slotsBound keeps the
    // operator's number — the value every rejoin hint restores.
    executeNodeFleet('beat', ['--node', 'bounded', '--session', boundedSession, '--capacity',
      JSON.stringify({ hostId: 'bounded', ramBytes: 17179869184, slots: 0, held: 'memory-pressure', sampledAtMs: 1000 })], nodes);
    expect(nodes.view(['mason']).nodes.find(n => n.nodeId === 'bounded'))
      .toMatchObject({ slots: 0, slotsBound: 4 });
    // An unbounded join whose beats only self-measure carries the sample in
    // slots and no slotsBound at all — a rejoin hint must not read the sample
    // as an advertised bound.
    const open = executeNodeFleet('join', ['--node', 'open', '--owner', 'mason'], nodes);
    const openSession = String(open['session']);
    executeNodeFleet('beat', ['--node', 'open', '--session', openSession, '--capacity',
      JSON.stringify({ hostId: 'open', ramBytes: 34359738368, slots: 6, held: null, sampledAtMs: 1000 })], nodes);
    const openView = nodes.view(['mason']).nodes.find(n => n.nodeId === 'open');
    expect(openView?.slots).toBe(6);
    expect(openView).not.toHaveProperty('slotsBound');
    // A per-beat --slots is likewise never durable: it moves slots only.
    executeNodeFleet('beat', ['--node', 'open', '--session', openSession, '--slots', '2'], nodes);
    const beatView = nodes.view(['mason']).nodes.find(n => n.nodeId === 'open');
    expect(beatView?.slots).toBe(2);
    expect(beatView).not.toHaveProperty('slotsBound');
  });
});
