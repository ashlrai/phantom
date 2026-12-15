import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { projectFleetAwareness } from '../src/core/fleet/awareness.js';
import { readFleetAwareness } from '../src/core/fleet/awareness-read.js';
import { emptyState, isNodeCapacity, parseState, type NodeCapacitySample, type NodesStore } from '../src/core/drive/nodes/state.js';
import { executePool, initializePool } from '../src/core/drive/nodes/pool.js';
import { DriveNodes } from '../src/core/drive/nodes/index.js';

function fixture() {
  let now = 100_000;
  const state = emptyState();
  const store: NodesStore = { transaction: fn => { const result = fn(state); parseState(state); return structuredClone(result); } };
  initializePool(store, 'primary', 'backup', now);
  const run = (verb: string, args: string[] = []) => executePool(store, { origin: 'primary', action: 'execute', verb, args }, 'mason', now).result;
  const beat = (nodeId: string, sample: Partial<NodeCapacitySample> = {}) => {
    const node = state.nodes.find(n => n.nodeId === nodeId)!;
    run('beat', ['--node', nodeId, '--session', String(node.session), '--capacity', JSON.stringify({
      ramBytes: 128 * 1024 ** 3, slots: 22, held: null, hostId: nodeId, sampledAtMs: now, ...sample })]);
  };
  const add = (nodeId: string, sample: Partial<NodeCapacitySample> = {}, caps = 'codex') => {
    run('join', ['--node', nodeId, '--caps', caps, '--slots', '64']); beat(nodeId, sample);
    return state.nodes.find(n => n.nodeId === nodeId)!;
  };
  const enqueue = (id = 'job') => run('enqueue', ['--job', id, '--requires', 'codex']);
  const plan = () => new DriveNodes(store, { now: () => now }).plan();
  return { state, store, run, beat, add, enqueue, plan, now: () => now, advance: (ms: number) => { now += ms; } };
}

test('pool dispatch prefers measured free slots and shares one host budget across workers', () => {
  const f = fixture();
  f.add('mbp-w1', { hostId: 'mbp', slots: 3 }); f.add('mbp-w2', { hostId: 'mbp', slots: 3 });
  f.add('air', { slots: 1 }); f.add('held', { slots: 0, held: 'memory-pressure' });
  for (let i = 0; i < 6; i++) f.enqueue(`j${i}`);
  expect(f.plan().map(r => r.nodeId)).toEqual(['mbp-w1', 'mbp-w2', 'air', 'mbp-w1', null, null]);
  const node = f.state.nodes[0]!;
  expect(f.run('pull', ['--node', node.nodeId, '--session', String(node.session)]).pulled).toBe(true);
  const report = projectFleetAwareness(f.state, f.now(), { schema: 'dispatchd.status.v1', last_tick: new Date(f.now()).toISOString(), paused: null,
    lanes: { codex: { running: 2, target: 5, effective_target: 4, floor: 1, queued: 6, held: false } } });
  expect(report.hosts.find(h => h.hostId === 'mbp')).toMatchObject({ slots: 3, running: 1, freeSlots: 2 });
  expect(report.lanes[0]).toMatchObject({ running: 2, target: 5, effectiveTarget: 4, floor: 1, queued: 6, available: 2 });
  expect(report.queue).toEqual({ nodePending: 5, laneQueued: 6 });
  expect(f.plan().filter(r => r.nodeId)).toHaveLength(3);
  expect(f.plan()[0]).toMatchObject({ nodeId: 'mbp-w2', jobId: 'j1' });
  const sibling = f.state.nodes.find(n => n.nodeId === 'mbp-w2')!;
  expect(f.run('pull', ['--node', sibling.nodeId, '--session', String(sibling.session)])).toMatchObject({
    pulled: true, job: { id: 'j1' },
  });
  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'mbp'))
    .toMatchObject({ slots: 3, running: 2, freeSlots: 1 });
});

test.each([1, 2])('pool protects a specialist host with %i shared slot(s) only as needed', slots => {
  const f = fixture();
  const specialist = f.add('a-worker', { hostId: 'specialist', slots }, 'codex,build');
  const sibling = f.add('b-worker', { hostId: 'specialist', slots }, 'codex,build');
  const general = f.add('z-worker', { slots: 1 });
  f.enqueue('flexible');
  f.run('enqueue', ['--job', 'specialized', '--requires', 'build']);

  // One shared slot: flexible leaves the specialist host for the job only it
  // can run. Two slots: flexible may use the specialist host, and the build
  // job then prefers the idle sibling on that same host.
  const flexibleNode = slots === 1 ? general : specialist;
  const specializedNode = slots === 1 ? specialist : sibling;
  expect(f.plan().map(({ jobId, nodeId }) => [jobId, nodeId])).toEqual([
    ['flexible', flexibleNode.nodeId],
    ['specialized', specializedNode.nodeId],
  ]);
  const nodes = new DriveNodes(f.store, { now: f.now });
  expect(nodes.pull(flexibleNode)?.job.id).toBe('flexible');
  expect(nodes.pull(specializedNode)?.job.id).toBe('specialized');
});

test('pool pull favors an idle sibling when the other worker already holds a claim', () => {
  const f = fixture();
  const a = f.add('a', { hostId: 'mac', slots: 2 });
  const b = f.add('b', { hostId: 'mac', slots: 2 });
  const pull = (node: typeof a) => f.run('pull', ['--node', node.nodeId, '--session', String(node.session)]);
  f.enqueue('first');
  f.enqueue('second');
  f.enqueue('overflow');

  expect(pull(a).pulled).toBe(true);
  expect(f.plan().map(r => [r.jobId, r.nodeId])).toEqual([['second', 'b'], ['overflow', null]]);
  expect(pull(b).pulled).toBe(true);
  expect(f.state.jobs[1]?.claim?.nodeId).toBe('b');
  expect(f.plan()[0]).toMatchObject({ jobId: 'overflow', nodeId: null });
});

test('unknown, stale, future and expired reports never become pool capacity; exact two-interval boundary is fresh', () => {
  const f = fixture(); const n = f.add('node'); f.enqueue();
  f.advance(6000); expect(f.plan()[0]?.nodeId).toBe('node');
  f.advance(1); expect(f.plan()[0]?.nodeId).toBeNull();
  f.run('beat', ['--node', n.nodeId, '--session', String(n.session)]);
  expect(f.plan()[0]?.nodeId).toBeNull(); // a heartbeat alone cannot refresh a capacity sample
  f.beat('node', { sampledAtMs: f.now() + 1 }); expect(f.plan()[0]?.nodeId).toBeNull();
  f.beat('node'); expect(f.plan()[0]?.nodeId).toBe('node');
  n.expiresAt = f.now(); expect(f.plan()[0]?.nodeId).toBeNull();
  const legacy = fixture(); legacy.run('join', ['--node', 'legacy', '--slots', '64']); legacy.enqueue();
  expect(legacy.plan()[0]?.nodeId).toBeNull();
  expect(projectFleetAwareness(legacy.state, legacy.now()).hosts[0]?.freeSlots).toBeNull();
});

test('a slots-only zero heartbeat invalidates an older positive shared host budget', () => {
  const f = fixture();
  const a = f.add('a', { hostId: 'mac', slots: 2 });
  const b = f.add('b', { hostId: 'mac', slots: 2 });
  const other = f.add('other', { slots: 1 });
  f.enqueue();
  expect(f.plan()[0]?.nodeId).toBe('a');

  f.advance(1);
  f.run('beat', ['--node', a.nodeId, '--session', String(a.session), '--slots', '0']);
  const nodes = new DriveNodes(f.store, { now: f.now });
  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'mac')).toMatchObject({
    nodeIds: ['a', 'b'], state: 'unknown', slots: null, freeSlots: null,
  });
  expect(nodes.pull(b)).toBeNull();
  expect(nodes.claim(f.state.leader!, b, 'job')).toBeNull();
  expect(f.plan()[0]?.nodeId).toBe(other.nodeId);

  f.beat('a', { hostId: 'mac', slots: 2 });
  expect(f.plan()[0]?.nodeId).toBe('a');
  expect(nodes.pull(a)?.claim.jobId).toBe('job');
});

test('late capacity reports cannot undo a host hold or hide its recovery', () => {
  const f = fixture();
  const worker = f.add('worker', { slots: 2 });
  f.enqueue();
  f.advance(1000);
  f.beat('worker', { slots: 0, held: 'memory-pressure' });
  f.advance(1000);
  f.run('beat', ['--node', worker.nodeId, '--session', String(worker.session), '--slots', '2',
    '--capacity', JSON.stringify({ ...worker.capacity, sampledAtMs: f.now() - 2000, held: null, slots: 2 })]);
  expect(worker.heartbeatAt).toBe(f.now());
  expect(worker.slots).toBe(0);
  expect(f.plan()[0]?.nodeId).toBeNull();
  const pull = () => f.run('pull', ['--node', worker.nodeId, '--session', String(worker.session)]);
  expect(pull().pulled).toBe(false);

  f.beat('worker', { slots: 2 });
  f.beat('worker', { sampledAtMs: f.now() - 1000, slots: 0, held: 'memory-pressure' });
  f.beat('worker', { sampledAtMs: f.now() + 1, slots: 0, held: 'disk-pressure' });
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]).toMatchObject({ freeSlots: 2, held: null });
  expect(pull().pulled).toBe(true);
});

test('delayed or future capacity reports renew liveness without replacing a newer host hold', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'mac', slots: 1 });
  const older = f.now();
  f.advance(100);
  f.beat('worker', { hostId: 'mac', slots: 0, held: 'memory-pressure' });
  const heldAt = f.now();
  f.enqueue();
  const nodes = new DriveNodes(f.store, { now: f.now });

  for (const sampledAtMs of [older, f.now() + 1_000]) {
    f.advance(100);
    expect(nodes.heartbeat(worker, { slots: 1, capacity: {
      hostId: 'mac', ramBytes: 128 * 1024 ** 3, slots: 1, held: null, sampledAtMs,
    } })).not.toBeNull();
    expect(nodes.view(['mason']).nodes[0]).toMatchObject({
      heartbeatAt: f.now(), slots: 0, capacity: { held: 'memory-pressure', sampledAtMs: heldAt },
    });
    expect(f.plan()[0]?.nodeId).toBeNull();
    expect(nodes.pull(worker)).toBeNull();
  }

  f.beat('worker', { hostId: 'mac', slots: 1 });
  expect(nodes.pull(worker)?.job.id).toBe('job');
});

test('a pool worker advertising a zero bound names the bound, not exhausted slots', () => {
  const f = fixture();
  f.run('join', ['--node', 'parked', '--caps', 'codex', '--slots', '0']);
  f.enqueue();
  const [route] = f.plan();
  expect(route?.nodeId).toBeNull();
  expect(route?.fix).toContain('advertise zero job slots');
  expect(route?.fix).not.toContain('no free job slots');
  expect(route?.fix).not.toContain('Wait for work to finish');
  expect(route?.fix).toContain('--slots');
});

test('out-of-order heartbeats preserve the newest capacity and still renew the session', () => {
  const f = fixture();
  const worker = f.add('worker', { slots: 2 });
  const pull = () => f.run('pull', ['--node', worker.nodeId, '--session', String(worker.session)]);
  f.enqueue();
  const openAt = f.now();
  f.advance(1000);
  const heldAt = f.now();
  f.beat('worker', { slots: 0, held: 'memory-pressure' });
  f.advance(1000);
  f.beat('worker', { slots: 2, sampledAtMs: openAt });
  expect(worker.heartbeatAt).toBe(f.now());
  expect(worker.slots).toBe(0);
  expect(f.plan()[0]?.nodeId).toBeNull();
  expect(pull().pulled).toBe(false);

  f.beat('worker', { slots: 1 });
  f.advance(1000);
  f.beat('worker', { slots: 0, held: 'memory-pressure', sampledAtMs: heldAt });
  expect(worker.slots).toBe(1);
  expect(f.plan()[0]?.nodeId).toBe(worker.nodeId);
  expect(pull().pulled).toBe(true);
});

test('a delayed capacity heartbeat preserves the latest host hold and slot budget', () => {
  const f = fixture();
  const worker = f.add('worker', { slots: 2 });
  const readyAt = f.now();
  f.enqueue();
  f.advance(1000);
  const heldAt = f.now();
  f.beat('worker', { slots: 0, held: 'memory-pressure' });
  f.advance(1000);
  const pull = () => f.run('pull', ['--node', worker.nodeId, '--session', String(worker.session)]);
  f.run('beat', ['--node', worker.nodeId, '--session', String(worker.session), '--slots', '2',
    '--capacity', JSON.stringify({ ...worker.capacity, sampledAtMs: readyAt, slots: 2, held: null })]);
  expect(worker).toMatchObject({ heartbeatAt: f.now(), slots: 0, capacity: { sampledAtMs: heldAt, held: 'memory-pressure' } });
  expect(f.plan()[0]?.nodeId).toBeNull();
  expect(pull().pulled).toBe(false);

  f.beat('worker', { slots: 2 });
  f.advance(1000);
  f.beat('worker', { sampledAtMs: heldAt, slots: 0, held: 'memory-pressure' });
  expect(f.plan()[0]?.nodeId).toBe('worker');
  expect(pull().pulled).toBe(true);
});

test('delayed and future samples cannot replace the latest observed host capacity', () => {
  const f = fixture();
  const node = f.add('node', { slots: 2 });
  f.enqueue();
  f.advance(1);
  f.beat('node', { sampledAtMs: f.now() - 2, slots: 0, held: 'memory-pressure' });
  f.beat('node', { sampledAtMs: f.now() + 1, slots: 0, held: 'disk-pressure' });
  expect(node.heartbeatAt).toBe(f.now());
  expect(node.slots).toBe(2);
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]).toMatchObject({ freeSlots: 2, held: null });
  expect(f.run('pull', ['--node', node.nodeId, '--session', String(node.session)]).pulled).toBe(true);

  f.advance(1);
  f.beat('node', { slots: 0, held: 'memory-pressure' });
  f.beat('node', { sampledAtMs: f.now() - 1, slots: 2 });
  f.enqueue('next');
  expect(node.slots).toBe(0);
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]).toMatchObject({ freeSlots: 0, held: 'memory-pressure' });
  expect(f.run('pull', ['--node', node.nodeId, '--session', String(node.session)]).pulled).toBe(false);
});

test('delayed capacity samples cannot clear or reinstate a newer host hold', () => {
  const f = fixture();
  const sibling = f.add('a-worker', { hostId: 'mac', slots: 2 });
  const reporter = f.add('b-worker', { hostId: 'mac', slots: 2 });
  f.enqueue();
  const readyAt = f.now();
  f.advance(1000);
  const heldAt = f.now();
  f.beat(reporter.nodeId, { hostId: 'mac', slots: 0, held: 'memory-pressure' });

  f.advance(1000);
  f.beat(reporter.nodeId, { hostId: 'mac', slots: 2, sampledAtMs: readyAt });
  expect(reporter).toMatchObject({
    heartbeatAt: f.now(),
    slots: 0,
    capacity: { sampledAtMs: heldAt, held: 'memory-pressure' },
  });
  expect(f.plan()[0]?.nodeId).toBeNull();
  expect(f.run('pull', ['--node', sibling.nodeId, '--session', String(sibling.session)])).toMatchObject({ pulled: false });

  const recoveredAt = f.now();
  f.beat(reporter.nodeId, { hostId: 'mac', slots: 2 });
  f.advance(1000);
  f.beat(reporter.nodeId, { hostId: 'mac', slots: 0, held: 'memory-pressure', sampledAtMs: heldAt });
  expect(reporter).toMatchObject({ slots: 2, capacity: { sampledAtMs: recoveredAt, held: null } });
  expect(f.plan()[0]?.nodeId).toBe(sibling.nodeId);
  expect(f.run('pull', ['--node', sibling.nodeId, '--session', String(sibling.session)])).toMatchObject({ pulled: true });
});

test.each([
  { paused: 'disk guard' },
  { admission: { admit: false } },
  { admission: { decision: 'stop' } },
])('fleet lane availability honors a fresh dispatcher stop (%j)', stop => {
  const now = 100_000;
  const status = {
    schema: 'dispatchd.status.v1', last_tick: new Date(now).toISOString(), paused: null,
    lanes: { codex: { running: 1, target: 4, effective_target: 3, queued: 5, held: false } },
    ...stop,
  };
  expect(projectFleetAwareness(null, now, status).lanes[0]).toMatchObject({
    running: 1, target: 4, effectiveTarget: 3, queued: 5, available: 0,
  });
  expect(projectFleetAwareness(null, now + 60_001, status).lanes[0]?.available).toBeNull();
});

test('a fresh lane hold establishes zero availability with missing counts', () => {
  const now = 100_000;
  const status = {
    last_tick: new Date(now).toISOString(),
    lanes: {
      codex: { held: true },
      claude: { held: false },
    },
  };
  const [held, open] = projectFleetAwareness(null, now + 60_000, status).lanes;
  expect(held).toMatchObject({ running: null, target: null, available: 0 });
  expect(open).toMatchObject({ running: null, target: null, available: null });
  expect(projectFleetAwareness(null, now + 60_001, status).lanes[0]?.available).toBeNull();
  expect(projectFleetAwareness(null, now - 1, status).lanes[0]?.available).toBeNull();
});

test.each([
  { admit: true, decision: 'stop' },
  { admit: false, decision: 'admit' },
  { admit: 'false', decision: 'stop' },
  { admit: false, decision: null },
])('fleet availability ignores a malformed embedded admission record (%j)', verdict => {
  const now = 100_000;
  const lastTick = new Date(now).toISOString();
  const status = {
    schema: 'dispatchd.status.v1', last_tick: lastTick, paused: null,
    lanes: { codex: { running: 1, target: 4, held: false } },
    admission: { ts: lastTick, cap: 2, running: 2, ...verdict },
  };
  expect(projectFleetAwareness(null, now, status).lanes[0]?.available).toBe(3);
  expect(projectFleetAwareness(null, now, { ...status, paused: true }).lanes[0]?.available).toBe(0);
});

test('a claim fenced by a rejoined session frees its host slots at once', () => {
  const f = fixture();
  const n = f.add('worker', { hostId: 'mac', slots: 2 });
  f.enqueue();
  const nodes = new DriveNodes(f.store, { now: f.now });
  expect(nodes.pull(n)!.claim.jobId).toBe('job');
  f.run('leave', ['--node', 'worker', '--session', String(n.session)]);
  f.add('worker', { hostId: 'mac', slots: 2 });
  const report = projectFleetAwareness(f.state, f.now());
  expect(report.hosts).toHaveLength(1);
  expect(report.hosts[0]).toMatchObject({ hostId: 'mac', slots: 2, running: 0, freeSlots: 2 });
});

test.each(['memory-pressure', 'disk-pressure', 'memory-unmeasured', 'disk-unmeasured'] as const)('hold %s blocks siblings and direct claims', held => {
  const f = fixture(); const a = f.add('a', { hostId: 'mac' }); f.add('b', { hostId: 'mac', slots: 0, held }); f.enqueue();
  expect(f.plan()[0]?.nodeId).toBeNull();
  const nodes = new DriveNodes(f.store, { now: f.now });
  expect(nodes.claim(f.state.leader!, a, 'job')).toBeNull();
  f.advance(6001); f.beat('a');
  expect(f.plan()[0]?.nodeId).toBe('a'); // stale held sibling is unknown, cannot itself be assigned
  expect(nodes.claim(f.state.leader!, f.state.nodes[1]!, 'job')).toBeNull();
});

test('an unplaced job names unmeasured capacity as unknown, never "no free job slots"', () => {
  const f = fixture();
  const n = f.add('node');
  f.enqueue();
  // The session stays live on plain beats but the capacity sample ages out:
  // the host's free slots are unknown, not zero.
  f.advance(2 * 3000 + 1);
  f.run('beat', ['--node', 'node', '--session', String(n.session)]);
  const [route] = f.plan();
  expect(route?.nodeId).toBeNull();
  expect(route?.fix).toContain('unknown, not zero');
  expect(route?.fix).not.toContain('no free job slots');
  expect(route?.fix).toContain('phm node beat --watch');
});

test('an unplaced job names a measured capacity hold instead of exhausted slots', () => {
  const f = fixture();
  f.add('node', { slots: 0, held: 'memory-pressure' });
  f.enqueue();
  const [route] = f.plan();
  expect(route?.nodeId).toBeNull();
  expect(route?.fix).toContain('memory pressure');
  expect(route?.fix).not.toContain('no free job slots');
});

test('a genuinely full host keeps the measured-full fix, including the shared host budget', () => {
  const f = fixture();
  f.add('w1', { hostId: 'mac', slots: 1 });
  f.add('w2', { hostId: 'mac', slots: 1 });
  f.enqueue('j1'); f.enqueue('j2');
  // j1 reserves the host's only slot; j2 sees every in-scope node full.
  const routes = f.plan();
  expect(routes.map(r => r.nodeId)).toEqual(['w1', null]);
  expect(routes[1]?.fix).toBe("Nodes owned by 'mason' have no free job slots. Wait for work to finish or capacity to recover.");
});

test('accepted witness boundaries weight observed latency and discard expired or incomplete samples', () => {
  const f = fixture(); const slow = f.add('a-slow', { slots: 1 });
  f.enqueue('slow'); const first = new DriveNodes(f.store, { now: f.now }).pull(slow)!;
  f.advance(4000); expect(new DriveNodes(f.store, { now: f.now }).complete(first.claim, 'result:slow')).toBe(true);
  f.beat('a-slow', { slots: 0, held: 'disk-pressure' });
  const fast = f.add('z-fast', { slots: 1 }); f.enqueue('fast');
  const second = new DriveNodes(f.store, { now: f.now }).pull(fast)!;
  f.advance(1000); expect(new DriveNodes(f.store, { now: f.now }).complete(second.claim, 'result:fast')).toBe(true);
  f.beat('a-slow', { slots: 1 }); f.beat('z-fast', { slots: 1 }); f.enqueue('next');
  expect(f.plan()[0]?.nodeId).toBe('z-fast');
  expect(projectFleetAwareness(f.state, f.now()).hosts.map(h => h.latency.medianMs)).toEqual([4000, 1000]);
  delete f.state.jobs[1]!.startedAt; expect(projectFleetAwareness(f.state, f.now()).hosts[1]!.latency.medianMs).toBeNull();
  f.advance(86_400_001); expect(projectFleetAwareness(f.state, f.now()).hosts.every(h => h.latency.samples === 0)).toBe(true);
});

test.each(['held', 'incompatible'] as const)('pool latency fallback excludes %s hosts for the current job', unavailable => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const slow = f.add('slow', { slots: 1 });
  f.enqueue('slow-sample');
  const slowClaim = nodes.pull(slow)!.claim;
  f.advance(4000);
  expect(nodes.complete(slowClaim, 'done')).toBe(true);
  f.beat('slow', { slots: 0, held: 'disk-pressure' });

  const fast = f.add('fast', { slots: 1 });
  f.enqueue('fast-sample');
  const fastClaim = nodes.pull(fast)!.claim;
  f.advance(1000);
  expect(nodes.complete(fastClaim, 'done')).toBe(true);
  f.beat('fast', { slots: 1 });
  f.beat('slow', { slots: 1 });
  const newcomer = f.add('newcomer', { slots: 2 });
  f.enqueue('next');
  expect(f.plan()).toMatchObject([{ jobId: 'next', nodeId: 'fast' }]);

  if (unavailable === 'held') f.beat('slow', { slots: 0, held: 'disk-pressure' });
  else slow.caps = ['claude'];
  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'slow')?.latency.medianMs).toBe(4000);
  expect(f.plan()).toMatchObject([{ jobId: 'next', nodeId: 'newcomer' }]);
  expect(nodes.pull(newcomer)?.job.id).toBe('next');
});

test.each([
  { duration: 100, held: true, expected: ['a-slow', 'z-unmeasured'] },
  { duration: 0, held: false, expected: ['b-fast', 'z-unmeasured'] },
])('pool fallback uses available host medians for ranking (%j)', ({ duration, held, expected }) => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const slow = f.add('a-slow', { slots: 1 });
  f.enqueue('slow');
  const first = nodes.pull(slow)!;
  f.advance(4000);
  expect(nodes.complete(first.claim, 'done')).toBe(true);
  f.beat('a-slow', { slots: 0, held: 'disk-pressure' });
  const fast = f.add('b-fast', { slots: 1 });
  f.enqueue('fast');
  const second = nodes.pull(fast)!;
  f.advance(duration);
  expect(nodes.complete(second.claim, 'done')).toBe(true);
  f.beat('b-fast', held ? { slots: 0, held: 'disk-pressure' } : { slots: 1 });
  f.beat('a-slow', { slots: 1 });
  f.add('z-unmeasured', { slots: 1 });
  f.enqueue('next');
  f.enqueue('following');
  expect(f.plan().map(route => route.nodeId)).toEqual(expected);
  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'b-fast')?.latency.medianMs).toBe(duration);
  expect(hosts.find(h => h.hostId === 'z-unmeasured')?.latency.medianMs).toBeNull();
});

test('legacy completions without a recorded execution host do not affect host ranking', () => {
  const f = fixture();
  const worker = f.add('a-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const { claim } = nodes.pull(worker)!;
  f.advance(1000);
  expect(nodes.complete(claim, 'result:legacy')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;
  expect(nodes.leave(worker)).toBe(true);
  f.add('a-worker', { hostId: 'new-mac', slots: 1 });
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]?.latency)
    .toMatchObject({ samples: 0, medianMs: null });
});

test('a legacy completion without an execution host cannot bias placement after a worker moves', () => {
  const f = fixture();
  const worker = f.add('z-worker', { hostId: 'old-host', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.run('leave', ['--node', worker.nodeId, '--session', String(worker.session)]);
  const measured = f.add('a-worker', { slots: 1 });
  f.enqueue('measured');
  const claim = nodes.pull(measured)!;
  f.advance(1000);
  expect(nodes.complete(claim.claim, 'done')).toBe(true);
  f.add('z-worker', { hostId: 'new-host', slots: 1 });
  f.enqueue('next');

  const report = projectFleetAwareness(f.state, f.now());
  expect(report.hosts.find(h => h.hostId === 'new-host')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(f.plan()).toEqual([{ jobId: 'next', owner: 'mason', nodeId: 'a-worker' }]);
});

test('pool routing uses only eligible hosts to rank a host with unknown latency', () => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const unrelated = f.add('unrelated', { slots: 1 });
  f.enqueue('unrelated-history');
  const previous = nodes.pull(unrelated)!;
  f.advance(5000);
  expect(nodes.complete(previous.claim, 'done')).toBe(true);
  f.beat('unrelated', { slots: 0, held: 'disk-pressure' });
  const measured = f.add('measured', { slots: 1 });
  f.enqueue('measured-history');
  const sample = nodes.pull(measured)!;
  f.advance(1000);
  expect(nodes.complete(sample.claim, 'done')).toBe(true);
  f.beat('measured', { slots: 1 });
  const newcomer = f.add('newcomer', { slots: 2 });
  f.enqueue('next');

  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'newcomer')?.latency.medianMs).toBeNull();
  expect(f.plan()).toEqual([{ jobId: 'next', owner: 'mason', nodeId: 'newcomer' }]);
  expect(nodes.pull(newcomer)?.claim.jobId).toBe('next');
});

test('legacy pool completions do not steer routing toward a worker’s current host', () => {
  const f = fixture();
  const worker = f.add('z-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;
  f.beat('z-worker', { hostId: 'new-mac', slots: 0, held: 'disk-pressure' });

  const other = f.add('a-worker', { hostId: 'other-mac', slots: 1 });
  f.enqueue('measured');
  const measured = nodes.pull(other)!;
  f.advance(1000);
  expect(nodes.complete(measured.claim, 'done')).toBe(true);
  f.beat('z-worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');

  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === 'other-mac')?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
  expect(f.plan()[0]?.nodeId).toBe('a-worker');
});

test.each(['offline', 'held', 'full'])('an %s host does not set the fallback latency for a new worker', unavailable => {
  const f = fixture();
  const fast = f.add('fast', { slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('fast-sample');
  const first = nodes.pull(fast)!.claim;
  f.advance(100);
  expect(nodes.complete(first, 'done')).toBe(true);
  f.advance(6001);
  if (unavailable === 'held') f.beat('fast', { slots: 0, held: 'disk-pressure' });
  if (unavailable === 'full') f.beat('fast', { slots: 0 });

  const measured = f.add('a-measured', { slots: 1 });
  f.enqueue('measured-sample');
  const second = nodes.pull(measured)!.claim;
  f.advance(1000);
  expect(nodes.complete(second, 'done')).toBe(true);
  f.add('z-new', { slots: 1 });
  f.enqueue('next');

  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'fast')?.latency.medianMs).toBe(100);
  expect(hosts.find(h => h.hostId === 'z-new')?.latency.medianMs).toBeNull();
  expect(f.plan()).toMatchObject([{ jobId: 'next', nodeId: 'a-measured' }]);
});

test('a legacy completion without a claim-time host does not bias pool placement', () => {
  const f = fixture();
  const first = f.add('a-worker', { slots: 1 });
  f.enqueue('measured');
  const nodes = new DriveNodes(f.store, { now: f.now });
  const measured = nodes.pull(first)!;
  f.advance(2000);
  expect(nodes.complete(measured.claim, 'done')).toBe(true);

  f.beat('a-worker', { slots: 0, held: 'memory-pressure' });
  const second = f.add('z-worker', { slots: 1 });
  f.enqueue('legacy');
  const legacy = nodes.pull(second)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs.find(job => job.id === 'legacy')!.executionHostId;
  f.beat('z-worker', { hostId: 'new-mac', slots: 1 });
  f.beat('a-worker', { slots: 1 });
  f.enqueue('next');

  expect(projectFleetAwareness(f.state, f.now()).hosts.map(host => [host.hostId, host.latency.medianMs]))
    .toEqual([['a-worker', 2000], ['new-mac', null]]);
  expect(f.plan()[0]?.nodeId).toBe('a-worker');
});

test('an idle pool sibling can pull while a worker on the same host holds a claim', () => {
  const f = fixture();
  const busy = f.add('worker-a', { hostId: 'mac', slots: 2 });
  const idle = f.add('worker-b', { hostId: 'mac', slots: 2 });
  const pull = (worker: typeof busy) => f.run('pull', ['--node', worker.nodeId, '--session', String(worker.session)]);
  f.enqueue('first');
  expect(pull(busy)).toMatchObject({ pulled: true, job: { id: 'first' } });
  f.enqueue('second');
  expect(f.plan()[0]).toMatchObject({ jobId: 'second', nodeId: idle.nodeId });
  expect(pull(idle)).toMatchObject({ pulled: true, job: { id: 'second' } });
  f.enqueue('third');
  expect(pull(busy).pulled).toBe(false);
  expect(pull(idle).pulled).toBe(false);
});

test('pool latency ignores legacy completions without a recorded execution host', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.beat('worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('measured');
  const measured = nodes.pull(worker)!;
  f.advance(1000);
  expect(nodes.complete(measured.claim, 'done')).toBe(true);
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]).toMatchObject({
    hostId: 'new-mac', latency: { samples: 1, medianMs: 1000 },
  });

  // Give the peer its own measured completion while the moved worker is full.
  f.beat('worker', { hostId: 'new-mac', slots: 0 });
  const peer = f.add('peer', { slots: 1 });
  f.enqueue('peer-sample');
  const peerSample = nodes.pull(peer)!;
  f.advance(700);
  expect(nodes.complete(peerSample.claim, 'done')).toBe(true);
  f.beat('worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');
  expect(f.plan()[0]?.nodeId).toBe('peer');
});

test.each(['held', 'stale', 'incompatible'] as const)('pool latency fallback excludes a %s host', unavailable => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const slow = f.add('slow', { slots: 1 });
  f.enqueue('slow-sample');
  const slowClaim = nodes.pull(slow)!.claim;
  f.advance(4000);
  expect(nodes.complete(slowClaim, 'ok')).toBe(true);
  f.beat('slow', { slots: 0, held: 'disk-pressure' });

  const fast = f.add('fast', { slots: 1 });
  f.enqueue('fast-sample');
  const fastClaim = nodes.pull(fast)!.claim;
  f.advance(1000);
  expect(nodes.complete(fastClaim, 'ok')).toBe(true);
  f.advance(6001);
  f.beat('fast', { slots: 1 });
  const unmeasured = f.add('unmeasured', { slots: 2 });

  if (unavailable === 'incompatible') {
    slow.caps = ['claude'];
    f.beat('slow', { slots: 1 });
  } else if (unavailable === 'stale') {
    f.beat('slow', { slots: 1, sampledAtMs: f.now() - 6001 });
  } else {
    f.beat('slow', { slots: 0, held: 'disk-pressure' });
  }
  f.enqueue('next');
  expect(f.plan()[0]).toMatchObject({ jobId: 'next', nodeId: 'unmeasured' });
  expect(nodes.pull(unmeasured)?.claim.jobId).toBe('next');
});

test('legacy completions without an execution host do not weight the worker’s current host', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac', slots: 1 });
  f.enqueue('legacy');
  const nodes = new DriveNodes(f.store, { now: f.now });
  const { claim } = nodes.pull(worker)!;
  f.advance(500);
  expect(nodes.complete(claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.beat('worker', { hostId: 'new-mac', slots: 1 });
  const peer = f.add('peer', { slots: 1 });
  f.enqueue('measured');
  const peerClaim = nodes.pull(peer)!.claim;
  f.advance(1000);
  expect(nodes.complete(peerClaim, 'done')).toBe(true);

  f.enqueue('next');
  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === 'peer')?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
  expect(f.plan()[0]).toMatchObject({ jobId: 'next', nodeId: 'peer' });
});

test('pool latency ignores legacy completions without a recorded execution host (2)', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac' });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.beat('worker', { hostId: 'new-mac' });
  f.enqueue('current');
  const current = nodes.pull(worker)!;
  f.advance(2000);
  expect(nodes.complete(current.claim, 'done')).toBe(true);

  expect(projectFleetAwareness(f.state, f.now()).hosts).toEqual([
    expect.objectContaining({ hostId: 'new-mac', latency: { samples: 1, medianMs: 2000, windowMs: 86_400_000 } }),
  ]);
});

test('a legacy completion without a recorded host cannot improve the current host ranking', () => {
  const f = fixture();
  const worker = f.add('z-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.beat('z-worker', { hostId: 'new-mac', slots: 0, held: 'disk-pressure' });
  const peer = f.add('a-peer', { slots: 1 });
  f.enqueue('measured');
  const measured = nodes.pull(peer)!;
  f.advance(1000);
  expect(nodes.complete(measured.claim, 'done')).toBe(true);
  f.beat('z-worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');

  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === 'a-peer')?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
  expect(f.plan()[0]).toMatchObject({ jobId: 'next', nodeId: 'a-peer' });
});

test('a legacy completion without a host cannot change pool placement after a worker moves', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(4000);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId; // Legacy witness record.
  f.beat('worker', { slots: 0, held: 'disk-pressure' });
  const peer = f.add('z-peer', { slots: 1 });
  f.enqueue('peer');
  const observed = nodes.pull(peer)!;
  f.advance(1000);
  expect(nodes.complete(observed.claim, 'done')).toBe(true);
  f.beat('worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');
  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'new-mac')?.latency)
    .toMatchObject({ samples: 0, medianMs: null });
  expect(f.plan()[0]?.nodeId).toBe('worker');
});

test('missing host latency uses only the medians of hosts eligible for each job', () => {
  const f = fixture();
  const slow = f.add('a-slow', { slots: 1 });
  f.enqueue('slow');
  const nodes = new DriveNodes(f.store, { now: f.now });
  const first = nodes.pull(slow)!;
  f.advance(5000);
  expect(nodes.complete(first.claim, 'done')).toBe(true);
  slow.caps = ['other'];

  const fast = f.add('b-fast', { slots: 1 });
  f.enqueue('fast');
  const second = nodes.pull(fast)!;
  f.advance(1000);
  expect(nodes.complete(second.claim, 'done')).toBe(true);
  f.add('c-unmeasured', { slots: 2 });
  f.enqueue('next');

  expect(projectFleetAwareness(f.state, f.now()).hosts.map(h => h.latency.medianMs)).toEqual([5000, 1000, null]);
  expect(f.plan()).toEqual([expect.objectContaining({ jobId: 'next', nodeId: 'c-unmeasured' })]);
});

test('legacy completion without an execution host cannot skew placement after a worker moves', () => {
  const f = fixture();
  const worker = f.add('a-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(1000);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;

  f.beat('a-worker', { hostId: 'new-mac', slots: 0, held: 'disk-pressure' });
  const peer = f.add('b-worker', { slots: 2 });
  f.enqueue('measured');
  const measured = nodes.pull(peer)!;
  f.advance(4000);
  expect(nodes.complete(measured.claim, 'done')).toBe(true);
  f.beat('a-worker', { hostId: 'new-mac', slots: 1 });
  f.beat('b-worker', { slots: 2 });
  f.enqueue('next');

  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === 'b-worker')?.latency).toMatchObject({ samples: 1, medianMs: 4000 });
  expect(f.plan()[0]?.nodeId).toBe('b-worker');
});

test('unbound legacy completions cannot give a worker’s current host a placement advantage', () => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const legacy = f.add('z-worker', { hostId: 'old-mac', slots: 1 });
  f.enqueue('legacy');
  const first = nodes.pull(legacy)!;
  f.advance(100);
  expect(nodes.complete(first.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;
  f.beat('z-worker', { hostId: 'new-mac', slots: 0, held: 'disk-pressure' });

  const measured = f.add('a-worker', { slots: 1 });
  f.enqueue('measured');
  const second = nodes.pull(measured)!;
  f.advance(1000);
  expect(nodes.complete(second.claim, 'done')).toBe(true);
  f.beat('z-worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');

  const report = projectFleetAwareness(f.state, f.now());
  expect(report.hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(report.hosts.find(h => h.hostId === 'a-worker')?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
  expect(f.plan()[0]?.nodeId).toBe('a-worker');
});

test('an unattributed completion cannot bias pool placement after a worker moves', () => {
  const f = fixture();
  const worker = f.add('a-worker', { hostId: 'old-mac', slots: 1 });
  f.enqueue('legacy');
  const nodes = new DriveNodes(f.store, { now: f.now });
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'result:legacy')).toBe(true);
  delete f.state.jobs[0]!.executionHostId; // Completion persisted by a witness without host attribution.
  f.beat(worker.nodeId, { hostId: 'new-mac', slots: 1 });

  const other = f.add('z-worker', { slots: 2 });
  f.enqueue('measured');
  const measured = nodes.claim(f.state.leader!, other, 'measured')!;
  f.advance(1000);
  expect(nodes.complete(measured, 'result:measured')).toBe(true);

  f.enqueue('next');
  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === other.nodeId)?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
  expect(f.plan()[0]?.nodeId).toBe(other.nodeId);
});

test('pool latency ignores completions without a recorded execution host after a worker moves', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(500);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId; // Older persisted completion.

  f.enqueue('recorded');
  const recorded = nodes.pull(worker)!;
  f.advance(1000);
  expect(nodes.complete(recorded.claim, 'done')).toBe(true);
  f.run('leave', ['--node', worker.nodeId, '--session', String(worker.session)]);
  f.add('worker', { hostId: 'new-mac', slots: 1 });
  f.add('sibling', { hostId: 'old-mac', slots: 1 });

  const hosts = projectFleetAwareness(f.state, f.now()).hosts;
  expect(hosts.find(h => h.hostId === 'new-mac')?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(hosts.find(h => h.hostId === 'old-mac')?.latency).toMatchObject({ samples: 1, medianMs: 1000 });
});

test('hosts without free slots do not set the routing weight for unmeasured hosts', () => {
  const f = fixture();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const slow = f.add('slow', { slots: 1 });
  f.enqueue('slow-sample');
  const slowClaim = nodes.pull(slow)!.claim;
  f.advance(5000);
  expect(nodes.complete(slowClaim, 'done')).toBe(true);
  f.beat('slow', { slots: 0, held: 'memory-pressure' });

  const fast = f.add('fast', { slots: 1 });
  f.enqueue('fast-sample');
  const fastClaim = nodes.pull(fast)!.claim;
  f.advance(1000);
  expect(nodes.complete(fastClaim, 'done')).toBe(true);
  const unmeasured = f.add('unmeasured', { slots: 2 });
  f.enqueue('next');

  expect(projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'slow'))
    .toMatchObject({ freeSlots: 0, latency: { medianMs: 5000 } });
  expect(f.plan()).toEqual([{ jobId: 'next', owner: 'mason', nodeId: 'unmeasured' }]);
  expect(nodes.pull(fast)).toBeNull();
  expect(nodes.pull(unmeasured)?.job.id).toBe('next');
});

test('a producer withdrawal is a fence, not latency evidence; accepted completions still count', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'mac', slots: 4 });
  f.enqueue('fenced');
  const nodes = new DriveNodes(f.store, { now: f.now });
  expect(nodes.pull(worker)!.claim.jobId).toBe('fenced');
  f.advance(31_000); // claim, node and leader leases all lapse
  expect(f.run('withdraw', ['--job', 'fenced'])).toMatchObject({ state: 'withdrawn' });
  const rejoined = f.add('worker', { hostId: 'mac', slots: 4 });
  f.enqueue('real');
  const second = nodes.pull(rejoined)!;
  f.advance(2000);
  expect(nodes.complete(second.claim, 'result:real')).toBe(true);
  const host = projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'mac')!;
  expect(host.latency).toEqual({ samples: 1, medianMs: 2000, windowMs: 86_400_000 });
});

test('unattributed completions cannot give a reassigned worker a routing advantage', () => {
  const f = fixture();
  const worker = f.add('z-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'result:legacy')).toBe(true);
  delete f.state.jobs[0]!.executionHostId; // Older records may lack claim-time host evidence.
  f.run('leave', ['--node', worker.nodeId, '--session', String(worker.session)]);

  const measured = f.add('a-worker', { hostId: 'measured-mac', slots: 1 });
  f.enqueue('measured');
  const run = nodes.pull(measured)!;
  f.advance(4000);
  expect(nodes.complete(run.claim, 'result:measured')).toBe(true);
  f.beat(measured.nodeId, { hostId: 'measured-mac', slots: 1 });
  f.add(worker.nodeId, { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');

  expect(projectFleetAwareness(f.state, f.now()).hosts.map(h => [h.hostId, h.latency.medianMs]))
    .toEqual([['measured-mac', 4000], ['new-mac', null]]);
  expect(f.plan()[0]?.nodeId).toBe(measured.nodeId);
});

test('capacity cannot bypass owner/capability/auth fences and status stays scoped', () => {
  const f = fixture(); f.add('node');
  const nodes = new DriveNodes(f.store, { now: f.now });
  nodes.enqueue('foreign', { owner: 'other' }); nodes.enqueue('auth', { owner: 'mason', requires: ['gh'] });
  expect(nodes.plan().every(r => r.nodeId === null)).toBe(true);
  nodes.join('foreign-node', { owners: ['other'] });
  const view = f.run('status');
  expect(JSON.stringify(view)).not.toContain('foreign');
  expect(view.nodes).toEqual([expect.objectContaining({ capacity: expect.objectContaining({ slots: 22, held: null }) })]);
  for (const bad of [null, {}, { ...f.state.nodes[0]!.capacity, slots: 65 }, { ...f.state.nodes[0]!.capacity, token: 'refused' },
    { ...f.state.nodes[0]!.capacity, held: 'memory-pressure' }]) expect(isNodeCapacity(bad)).toBe(false);
  expect(() => f.run('beat', ['--node', 'node', '--session', String(f.state.nodes[0]!.session), '--capacity', '{}'])).toThrow();
});

test('unattributed live claims hold capacity and executor identity binds latency across node moves', () => {
  const f = fixture(); const n = f.add('worker', { hostId: 'old-mac' }); f.enqueue();
  const nodes = new DriveNodes(f.store, { now: f.now }), pulled = nodes.pull(n)!;
  f.advance(100); nodes.complete(pulled.claim, 'done');
  f.beat('worker', { hostId: 'new-mac' });
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]!.latency.samples).toBe(0);
  delete f.state.jobs[0]!.executionHostId;
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]!.latency).toMatchObject({
    samples: 0, medianMs: null,
  });
  f.state.jobs[0]!.state = 'running';
  f.state.nodes[0]!.capacity = undefined; f.add('other');
  expect(projectFleetAwareness(f.state, f.now()).hosts.every(h => h.freeSlots === null)).toBe(true);
});

test('a completion without a recorded execution host does not follow a worker to a new host', () => {
  const f = fixture();
  const worker = f.add('worker', { hostId: 'old-mac' });
  f.enqueue();
  const nodes = new DriveNodes(f.store, { now: f.now });
  const { claim } = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(claim, 'done')).toBe(true);
  delete f.state.jobs[0]!.executionHostId;
  f.beat('worker', { hostId: 'new-mac' });
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]).toMatchObject({
    hostId: 'new-mac', latency: { samples: 0, medianMs: null },
  });
});

test('pool placement omits legacy latency after a node ID is reused by a new session', () => {
  const f = fixture();
  const worker = f.add('z-worker', { hostId: 'old-mac', slots: 1 });
  const nodes = new DriveNodes(f.store, { now: f.now });
  f.enqueue('legacy');
  const legacy = nodes.pull(worker)!;
  f.advance(100);
  expect(nodes.complete(legacy.claim, 'done')).toBe(true);
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]?.latency.medianMs).toBe(100);
  delete f.state.jobs[0]!.executionHostId;
  expect(projectFleetAwareness(f.state, f.now()).hosts[0]?.latency.medianMs).toBeNull();

  expect(nodes.leave(worker)).toBe(true);
  const peer = f.add('a-peer', { slots: 1 });
  f.enqueue('baseline');
  const baseline = nodes.pull(peer)!;
  f.advance(1000);
  expect(nodes.complete(baseline.claim, 'done')).toBe(true);
  f.add('z-worker', { hostId: 'new-mac', slots: 1 });
  f.enqueue('next');

  const host = projectFleetAwareness(f.state, f.now()).hosts.find(h => h.hostId === 'new-mac');
  expect(host?.latency).toMatchObject({ samples: 0, medianMs: null });
  expect(f.plan()).toEqual([expect.objectContaining({ jobId: 'next', nodeId: 'a-peer' })]);
});
test('bounded projection reads actual fixture mirrors and rejects symlinks, oversized files and stale lanes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fleet-aware-')); const f = fixture(); f.add('mac');
  try {
    await mkdir(join(root, 'node-pool')); await mkdir(join(root, 'queue'));
    await writeFile(join(root, 'node-pool/primary-mirror.json'), JSON.stringify(f.state));
    await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: new Date(f.now() - 60_001).toISOString(),
      lanes: { codex: { running: 0, target: 20, queued: 4 } } }));
    const options = { home: root, runsDir: root, now: f.now() };
    const report = await readFleetAwareness(options);
    expect(report.hosts[0]?.freeSlots).toBe(22); expect(report.lanes[0]?.available).toBeNull();
    expect(report.queue.laneQueued).toBeNull();
    await rm(join(root, 'node-pool/primary-mirror.json'));
    await writeFile(join(root, 'outside'), JSON.stringify(f.state));
    await symlink(join(root, 'outside'), join(root, 'node-pool/primary-mirror.json'));
    expect((await readFleetAwareness(options)).hosts).toEqual([]);
    await rm(join(root, 'node-pool/primary-mirror.json'));
    await writeFile(join(root, 'node-pool/primary-mirror.json'), ' '.repeat(2 * 1024 * 1024 + 1));
    expect((await readFleetAwareness(options)).phases.find(p => p.name === 'mirror')?.status).toBe('unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('hung reads abort at their phase deadlines, remain unknown and cannot mutate a returned snapshot', async () => {
  vi.useFakeTimers();
  try {
    const signals: AbortSignal[] = []; let finish: ((v: unknown) => void) | undefined;
    const pending = readFleetAwareness({ now: 100_000, deadlineMs: 10, read: (_path, signal) => {
      signals.push(signal); return new Promise(resolve => { finish = resolve; });
    } });
    await vi.advanceTimersByTimeAsync(10); const report = await pending;
    expect(report.phases.every(p => p.status === 'timeout')).toBe(true);
    expect(signals.every(s => s.aborted)).toBe(true); expect(report.queue.nodePending).toBeNull();
    const before = JSON.stringify(report); finish?.({ lanes: {} }); await Promise.resolve();
    expect(JSON.stringify(report)).toBe(before);
  } finally { vi.useRealTimers(); }
});

test('failed and cancelled reads are independent, and a pool snapshot outranks an unrelated newer registry', async () => {
  const f = fixture(); f.add('pool-node');
  const local = { ...emptyState(), observedAt: f.now() + 1 };
  const report = await readFleetAwareness({ now: f.now() + 1, read: async path => {
    if (path.endsWith('primary-mirror.json')) return f.state;
    if (path.endsWith('/nodes/nodes.json')) return local;
    throw new Error('unavailable');
  } });
  expect(report.hosts[0]?.hostId).toBe('pool-node'); expect(report.phases.filter(p => p.status === 'unavailable')).toHaveLength(2);
  const controller = new AbortController(); controller.abort();
  const stopped = await readFleetAwareness({ signal: controller.signal, read: async (_path, signal) => { signal.throwIfAborted(); return f.state; } });
  expect(stopped.phases.every(p => p.status === 'timeout')).toBe(true);
  expect(stopped.hosts).toEqual([]);
});
