import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, LocalNodesStore, type NodeProfile, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet, joinHintCommand } from '../src/core/drive/nodes/commands.js';
import { emptyState, parseState } from '../src/core/drive/nodes/state.js';
import { nodeCapacityView } from '../src/core/drive/nodes/router.js';
import { versionFromCaps } from '../src/core/drive/nodes/phm-version.js';
import { cmdNodeFleet, type NodeFleetDeps } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function fixture() {
  let now = 1_000;
  const store = new MemoryStore();
  const options = { now: () => now, nodeTtlMs: 100, leaderTtlMs: 20, claimTtlMs: 40 };
  const a = new DriveNodes(store, options);
  const b = new DriveNodes(store, options);
  const alice = a.join('alice')!;
  const bob = b.join('bob')!;
  return { a, b, store, alice, bob, clock: options.now, advance: (ms: number) => { now += ms; } };
}

describe('owner-scoped routing preview', () => {
  it('honors earlier reservations on a shared worker without returning other owners’ routes', () => {
    const f = fixture();
    const worker = f.a.join('shared-worker', { owners: ['alpha', 'beta'], slots: 1 })!;
    f.a.enqueue('earlier-job', { owner: 'alpha' });
    f.a.enqueue('later-job', { owner: 'beta' });

    const preview = executeNodeFleet('plan', ['--owner', 'beta'], f.a);
    expect(preview.routes).toEqual([
      expect.objectContaining({ jobId: 'later-job', owner: 'beta', nodeId: null, fix: expect.stringContaining('no free job slots') }),
    ]);
    expect(preview.routes).toEqual(f.a.view(['beta']).routes);
    const pulled = f.a.pull(worker)!;
    expect(pulled.job.id).toBe('earlier-job');
    expect(f.a.complete(pulled.claim, 'done')).toBe(true);
    expect(f.a.plan('beta')).toEqual([{ jobId: 'later-job', owner: 'beta', nodeId: worker.nodeId }]);
    expect(f.a.pull(worker)?.job.id).toBe('later-job');
  });

  it('matches status and pull when owners share a node slot', () => {
    const f = fixture();
    const worker = f.a.join('shared', { owners: ['acme', 'ops'], slots: 1 })!;
    f.a.enqueue('ops-first', { owner: 'ops' });
    f.a.enqueue('acme-next', { owner: 'acme' });

    const { routes } = executeNodeFleet('plan', ['--owner', 'acme'], f.a);
    expect(routes).toEqual([expect.objectContaining({ jobId: 'acme-next', owner: 'acme', nodeId: null })]);
    expect(routes).toEqual(f.a.view(['acme']).routes);
    const first = f.a.pull(worker)!;
    expect(first.job.id).toBe('ops-first');
    expect(f.a.complete(first.claim, 'done')).toBe(true);
    expect(f.a.plan('acme')).toEqual([{ jobId: 'acme-next', owner: 'acme', nodeId: 'shared' }]);
    expect(f.a.pull(worker)?.job.id).toBe('acme-next');
  });

  it('scopes the plan preview to a comma-separated owner list like status and list', () => {
    const f = fixture();
    f.a.join('shared', { owners: ['acme', 'beta', 'ops'], slots: 2 })!;
    f.a.enqueue('acme-job', { owner: 'acme' });
    f.a.enqueue('beta-job', { owner: 'beta' });
    f.a.enqueue('ops-job', { owner: 'ops' });

    const { routes } = executeNodeFleet('plan', ['--owner', 'acme,beta'], f.a);
    expect(routes).toEqual([
      expect.objectContaining({ jobId: 'acme-job', owner: 'acme', nodeId: 'shared' }),
      expect.objectContaining({ jobId: 'beta-job', owner: 'beta', nodeId: 'shared' }),
    ]);
    expect(routes).toEqual(f.a.view(['acme', 'beta']).routes);
    expect(f.a.plan(['acme', 'beta'])).toEqual(f.a.view(['acme', 'beta']).routes);
    // A repeated scope collapses to the same preview, matching view's dedupe.
    expect(executeNodeFleet('plan', ['--owner', 'acme,acme'], f.a).routes)
      .toEqual(executeNodeFleet('plan', ['--owner', 'acme'], f.a).routes);
  });

  it('keeps shared-slot competition inside a multi-owner plan preview', () => {
    const f = fixture();
    const worker = f.a.join('shared', { owners: ['acme', 'beta'], slots: 1 })!;
    f.a.enqueue('acme-first', { owner: 'acme' });
    f.a.enqueue('beta-next', { owner: 'beta' });

    const { routes } = executeNodeFleet('plan', ['--owner', 'acme,beta'], f.a);
    expect(routes).toEqual([
      expect.objectContaining({ jobId: 'acme-first', owner: 'acme', nodeId: worker.nodeId }),
      expect.objectContaining({ jobId: 'beta-next', owner: 'beta', nodeId: null, fix: expect.stringContaining('no free job slots') }),
    ]);
    expect(routes).toEqual(f.a.view(['acme', 'beta']).routes);
  });

  it('refuses a malformed plan --owner list as usage, never a widened preview', () => {
    const f = fixture();
    f.a.enqueue('acme-job', { owner: 'acme' });
    for (const args of [
      ['--owner', ''],
      ['--owner', 'acme,'],
      ['--owner', ',acme'],
      ['--owner', 'acme,,beta'],
      ['--owner', 'bad scope'],
      ['--owner', 'acme,bad scope'],
    ]) {
      expect(() => executeNodeFleet('plan', args, f.a)).toThrowError(
        expect.objectContaining({ code: 'bad-owner', exit: 2 }));
    }
  });

  it('inlines each job\'s route verdict on the status JobView', () => {
    const f = fixture();
    const worker = f.a.join('box', { owners: ['acme'], caps: ['build'], slots: 2 })!;
    f.a.enqueue('routed-job', { owner: 'acme' });
    f.a.enqueue('needs-aider', { owner: 'acme', requires: ['aider'] });

    const view = f.a.view(['acme']);
    const byId = new Map(view.jobs.map(j => [j.id, j]));
    // A job the plan assigned carries its node inline; one no live node can
    // take carries nodeId null plus the same fix routes[] reports.
    expect(byId.get('routed-job')?.route).toEqual({ nodeId: 'box' });
    expect(byId.get('needs-aider')?.route?.nodeId).toBeNull();
    expect(byId.get('needs-aider')?.route?.fix).toEqual(expect.stringContaining('aider'));
    // routes[] stays the authoritative per-owner list the inline field mirrors.
    expect(view.routes).toEqual([
      expect.objectContaining({ jobId: 'routed-job', nodeId: 'box' }),
      expect.objectContaining({ jobId: 'needs-aider', nodeId: null }),
    ]);

    // A completed job is no longer routable, so the field stays absent rather
    // than claiming an "unrouted" verdict the plan never produced.
    const pulled = f.a.pull(worker)!;
    expect(pulled.job.id).toBe('routed-job');
    expect(f.a.complete(pulled.claim, 'done')).toBe(true);
    const after = f.a.view(['acme']);
    expect(after.jobs.find(j => j.id === 'routed-job')?.route).toBeUndefined();
    // pull's job payload never carries the status-only route field.
    expect(pulled.job).not.toHaveProperty('route');
  });
});

describe('drive node leases', () => {
  it('preserves live lease deadlines when renewed by an instance with shorter TTLs', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const claim = f.a.claim(leader, f.alice, 'job')!;
    const nodeExpiry = f.a.snapshot().nodes.find(n => n.nodeId === 'alice')!.expiresAt;
    const short = new DriveNodes(f.store, { now: f.clock, nodeTtlMs: 5, leaderTtlMs: 5, claimTtlMs: 5 });

    f.advance(1);
    expect(short.heartbeat(f.alice)!.leader).toEqual(leader);
    expect(short.renewClaim(claim)).toEqual(claim);
    expect(short.snapshot().nodes.find(n => n.nodeId === 'alice')).toMatchObject({
      heartbeatAt: 1001, expiresAt: nodeExpiry,
    });

    f.advance(19);
    const next = f.b.heartbeat(f.bob)!.leader!;
    expect(next.nodeId).toBe('bob');
    expect(short.renewClaim(claim)).toBeNull();
  });

  it.each([10_000, 25_000])('preserves a running claim across %i ms watch intervals with scheduling delay', interval => {
    let now = 1_000;
    const nodes = new DriveNodes(new MemoryStore(), { now: () => now });
    const worker = nodes.join('watcher', { owners: ['o'] })!;
    const leader = nodes.heartbeat(worker)!.leader!;
    nodes.enqueue('job', { owner: 'o' });
    const claim = nodes.pull(worker)!.claim;

    for (let beat = 0; beat < 3; beat++) {
      now += interval + 250;
      expect(nodes.heartbeat(worker)?.leader?.token).toBe(leader.token);
      expect(nodes.renewClaim(claim)?.expiresAt).toBe(now + 30_000);
    }
    expect(nodes.complete(claim, 'done')).toBe(true);
  });
  it('acquires one leader and renews without changing its fencing token', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    expect(f.b.heartbeat(f.bob)!.leader).toEqual(leader);
    f.advance(10);
    const renewed = f.a.heartbeat(f.alice)!.leader!;
    expect(renewed.token).toBe(leader.token);
    expect(renewed.expiresAt).toBe(leader.expiresAt + 10);
    expect(leader.expiresAt).toBe(1020); // returned values cannot mutate authority
    expect(f.a.snapshot().nodes.find(n => n.nodeId === 'alice')!.heartbeatAt).toBe(1010);
  });

  it('fails over at the exact expiry boundary and refuses the old leader', () => {
    const f = fixture();
    const old = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    f.advance(20);
    const next = f.b.heartbeat(f.bob)!.leader!;
    expect(next.nodeId).toBe('bob');
    expect(next.token).toBeGreaterThan(old.token);
    expect(f.a.claim(old, f.alice, 'job')).toBeNull();
    expect(f.a.heartbeat(f.alice)!.leader).toEqual(next);
  });

  it('rejoins with a new session and rejects every old session operation', () => {
    const f = fixture();
    f.a.heartbeat(f.alice);
    expect(f.a.join('alice')).toBeNull();
    f.advance(100);
    expect(f.a.heartbeat(f.alice)).toBeNull();
    const rejoined = f.a.join('alice')!;
    expect(rejoined.session).toBeGreaterThan(f.alice.session);
    expect(f.a.heartbeat(f.alice)).toBeNull();
    expect(f.a.leave(f.alice)).toBe(false);
    expect(f.a.heartbeat(rejoined)!.leader!.nodeId).toBe('alice');
    expect(f.a.snapshot().nodes.filter(n => n.nodeId === 'alice')).toHaveLength(1);
  });

  it('graceful leave permits immediate failover without resetting tokens', () => {
    const f = fixture();
    const old = f.a.heartbeat(f.alice)!.leader!;
    expect(f.a.leave(f.alice)).toBe(true);
    const next = f.b.heartbeat(f.bob)!.leader!;
    expect(next.token).toBeGreaterThan(old.token);
    expect(f.a.join('alice')!.session).toBeGreaterThan(next.token);
  });

  it('renews claims and rejects expired claims at the exact boundary', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const claim = f.a.claim(leader, f.bob, 'job')!;
    expect(f.b.claim(leader, f.alice, 'job')).toBeNull();
    f.advance(10);
    f.a.heartbeat(f.alice);
    const renewed = f.b.renewClaim(claim)!;
    expect(renewed.token).toBe(claim.token);
    expect(renewed.expiresAt).toBe(claim.expiresAt + 10);
    for (let i = 0; i < 4; i++) {
      f.advance(10);
      f.a.heartbeat(f.alice);
    }
    expect(f.b.renewClaim(renewed)).toBeNull();
    expect(f.b.complete(renewed, 'late')).toBe(false);
    const next = f.a.claim(leader, f.alice, 'job')!;
    expect(next.token).toBeGreaterThan(claim.token);
    expect(f.a.complete(next, 'ok')).toBe(true);
  });

  it('release returns the job to pending, kills the token and cannot double-complete', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    const claim = f.a.claim(leader, f.bob, 'job')!;
    expect(f.a.release({ ...claim, token: claim.token + 1 })).toBe(false); // forged token
    expect(f.a.release(claim)).toBe(true);
    expect(f.a.snapshot().jobs[0]).toMatchObject({ state: 'pending' });
    expect(f.a.snapshot().jobs[0].declined).toBeUndefined(); // default release is retryable
    expect(f.a.snapshot().jobs[0].claim).toBeUndefined();
    expect(f.b.renewClaim(claim)).toBeNull();
    expect(f.b.complete(claim, 'late')).toBe(false);
    expect(f.b.release(claim)).toBe(false);
    const next = f.a.claim(leader, f.alice, 'job')!;
    expect(next.token).toBeGreaterThan(claim.token);
    expect(f.b.release(claim)).toBe(false); // stale holder cannot release the newer claim
    expect(f.a.complete(next, 'ok')).toBe(true);
    expect(f.a.release(next)).toBe(false);
    expect(parseState(f.store.state).jobs[0].state).toBe('completed');
  });

  it('a plain release stays retryable by the same session and plans no all-declined fix', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    const claim = f.a.claim(leader, f.bob, 'job')!;
    expect(f.a.release(claim)).toBe(true);
    expect(f.a.claim(leader, f.bob, 'job')!.token).toBeGreaterThan(claim.token);
  });

  it('a declining release fences that session out of claim; another session still can', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    const c1 = f.a.claim(leader, f.bob, 'job')!;
    expect(f.a.release(c1, true)).toBe(true);
    expect(f.a.snapshot().jobs[0]).toMatchObject({ state: 'pending', declined: [f.bob.session] });
    // claim applies the same fence pull does: the declined session is never re-offered the job.
    expect(f.a.claim(leader, f.bob, 'job')).toBeNull();
    // A different session still can; its own decline appends, keyed by session.
    const c2 = f.a.claim(leader, f.alice, 'job')!;
    expect(f.a.release(c2, true)).toBe(true);
    expect(f.a.snapshot().jobs[0].declined).toEqual([f.bob.session, f.alice.session]);
  });

  it('claim applies the routing capability fences: caps and gh auth', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('needs-codex', { owner: 'o', requires: ['codex'] });
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    // alice and bob advertise no caps and report no auth.
    expect(f.a.claim(leader, f.bob, 'needs-codex')).toBeNull();
    expect(f.a.claim(leader, f.bob, 'needs-gh')).toBeNull();
    const worker = f.b.join('worker', { owners: ['o'], caps: ['codex', 'gh'] })!;
    f.b.heartbeat(worker, { auth: 'ok' });
    expect(f.a.claim(leader, worker, 'needs-codex')!.jobId).toBe('needs-codex');
    // gh work also needs the auth heartbeat; the cap alone is not enough.
    const noauth = f.a.join('noauth', { owners: ['o'], caps: ['gh'] })!;
    f.a.heartbeat(noauth);
    expect(f.a.claim(leader, noauth, 'needs-gh')).toBeNull();
    f.a.heartbeat(noauth, { auth: 'ok' });
    expect(f.a.claim(leader, noauth, 'needs-gh')!.jobId).toBe('needs-gh');
  });

  it('join can carry the probed auth verdict so gh work routes without a beat', () => {
    const f = fixture();
    // A join that already measured this machine's gh login records it: the
    // auth fence lifts at once — no --probe-auth beat has to report it first.
    const box = f.a.join('box', { owners: ['o'], caps: ['gh'], auth: 'ok' })!;
    // A join that measured no working login records that verdict too, and the
    // fence stays up exactly like an unreported auth.
    f.a.join('nologin', { owners: ['o'], caps: ['gh'], auth: 'missing' });
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    expect(f.a.plan('o')).toEqual([{ jobId: 'needs-gh', owner: 'o', nodeId: 'box' }]);
    const leader = f.a.heartbeat(f.alice)!.leader!;
    expect(f.a.claim(leader, box, 'needs-gh')!.jobId).toBe('needs-gh');
  });

  it('join refuses an auth verdict outside ok/missing/unknown', () => {
    const f = fixture();
    // An invalid verdict must never reach the record: parseState rejects the
    // whole store on it, so the join throws before writing anything.
    const bad = { owners: ['o'], auth: 'bogus' } as unknown as NodeProfile;
    expect(() => f.a.join('bad', bad)).toThrow('Invalid drive auth');
    expect(f.store.state.nodes.map(n => n.nodeId)).toEqual(['alice', 'bob']);
  });

  it('does not re-route a released job to the session that declined it', () => {
    const f = fixture();
    const alice = f.a.join('alice2', { owners: ['o'] })!, bob = f.b.join('bob2', { owners: ['o'] })!;
    f.a.heartbeat(alice); f.b.heartbeat(bob);
    f.a.enqueue('job', { owner: 'o', requires: [], secrets: [] });
    const claim = (f.b.pull(bob) ?? f.a.pull(alice))!.claim;
    const [holder, other, otherNode] = claim.nodeId === 'bob2' ? [f.b, f.a, alice] : [f.a, f.b, bob];
    const self = claim.nodeId === 'bob2' ? bob : alice;
    expect(holder.release(claim, true)).toBe(true);
    expect(holder.pull(self)).toBeNull();
    expect(other.plan('o')[0]!.nodeId).toBe(otherNode.nodeId);
    expect(other.pull(otherNode)!.claim.jobId).toBe('job');
  });

  it('split brain: only the higher fencing token can complete the same job', () => {
    const f = fixture();
    const oldLeader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const oldClaim = f.a.claim(oldLeader, f.alice, 'job')!;
    f.advance(20); // old worker still believes it leads, and its claim has not expired
    const newLeader = f.b.heartbeat(f.bob)!.leader!;
    expect(f.a.complete(oldClaim, 'before replacement claim')).toBe(false);
    // The new epoch fences the old claim at once, but the job itself stays
    // fenced until the claim lease lapses — claim waits it out, like pull.
    expect(f.b.claim(newLeader, f.bob, 'job')).toBeNull();
    f.advance(19);
    const renewedLeader = f.b.heartbeat(f.bob)!.leader!;
    f.advance(1);
    const newClaim = f.b.claim(renewedLeader, f.bob, 'job')!;
    expect(newClaim.token).toBeGreaterThan(oldClaim.token);
    expect(f.a.renewClaim(oldClaim)).toBeNull();
    expect(f.a.complete(oldClaim, 'stale')).toBe(false);
    expect(f.b.complete(newClaim, 'winner')).toBe(true);
    expect(f.a.complete(oldClaim, 'overwrite')).toBe(false);
    expect(f.b.complete(newClaim, 'duplicate')).toBe(false);
    expect(f.b.claim(renewedLeader, f.bob, 'job')).toBeNull();
    expect(f.b.enqueue('job')).toBe(false);
    expect(f.a.snapshot().jobs[0].result).toBe('winner');
  });

  it('does not trust caller expiry, owner, epoch or a fabricated higher token', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const claim = f.a.claim(leader, f.bob, 'job')!;
    for (const patch of [{ token: claim.token + 100 }, { nodeId: 'alice' },
      { session: f.alice.session }, { leaderToken: leader.token + 1 }, { jobId: 'other' }]) {
      expect(f.a.complete({ ...claim, ...patch }, 'forged')).toBe(false);
    }
    f.advance(45);
    expect(f.a.complete({ ...claim, expiresAt: 999999 }, 'late')).toBe(false);
  });

  it('invalidates a departed worker claim and allows reassignment', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const old = f.a.claim(leader, f.bob, 'job')!;
    f.b.leave(f.bob);
    expect(f.a.complete(old, 'stale')).toBe(false);
    // Departure fences the claim at once, but the job stays fenced until the
    // claim lease lapses — reassignment waits it out like a lapsed claim.
    expect(f.a.claim(leader, f.alice, 'job')).toBeNull();
    f.advance(40);
    const renewed = f.a.heartbeat(f.alice)!.leader!;
    const next = f.a.claim(renewed, f.alice, 'job')!;
    expect(next.token).toBeGreaterThan(old.token);
  });

  it('fails closed on clock regression and token exhaustion', () => {
    const f = fixture();
    f.advance(-1);
    expect(() => f.a.heartbeat(f.alice)).toThrow('clock');
    f.advance(1);
    f.store.state.sequence = Number.MAX_SAFE_INTEGER;
    expect(() => f.a.heartbeat(f.alice)).toThrow('exhausted');
    expect(f.store.state.leader).toBeNull();
  });

  it('validates durations, IDs, results and persisted state', () => {
    for (const ttl of [0, -1, NaN, Infinity, 0.5]) {
      expect(() => new DriveNodes(new MemoryStore(), { nodeTtlMs: ttl })).toThrow('duration');
    }
    const f = fixture();
    expect(() => f.a.join('')).toThrow('ID');
    expect(() => f.a.enqueue('bad\njob')).toThrow('ID');
    // Job ids become node-work/<id>/ and node-results/<id>.json on the runner,
    // so enqueue refuses the '/' and stray ':' validId would store but the
    // runner rejects after routing. The bridge form ready:<key>:<n> stays
    // enqueueable; an attempt past Number.MAX_SAFE_INTEGER does not, matching
    // deriveJobDirectoryId.
    for (const id of ['feat/x', 'team/node', 'foo:bar', 'a:b:c', 'ready:feat/x:1', 'ready:RQ:9007199254740993']) {
      expect(() => f.a.enqueue(id)).toThrow('ID');
    }
    expect(() => executeNodeFleet('enqueue', ['--job', 'feat/x', '--owner', 'acme'], f.a)).toThrow('runnable job id');
    expect(f.a.enqueue('feat-x.1')).toBe(true);
    expect(f.a.enqueue('a'.repeat(120))).toBe(true);
    expect(() => f.a.enqueue('a'.repeat(121))).toThrow('ID');
    expect(f.a.enqueue('ready:RQ-NODE-1:2')).toBe(true);
    expect(f.a.enqueue(`ready:${'a'.repeat(192)}:1`)).toBe(true);
    expect(() => f.a.enqueue(`ready:${'a'.repeat(193)}:1`)).toThrow('ID');
    expect(executeNodeFleet('enqueue', ['--job', 'ready:RQ-CLI:1', '--owner', 'acme'], f.a)).toMatchObject({ enqueued: true });
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job');
    const claim = f.a.claim(leader, f.alice, 'job')!;
    expect(() => f.a.complete(claim, 'x'.repeat(65537))).toThrow('result');
    expect(parseState(f.a.snapshot())).toEqual(f.a.snapshot());
    // parseState keeps the wider validId for stored jobs: a legacy id the
    // narrower enqueue rule would refuse must still read so it can be
    // withdrawn rather than wedging the whole store unreadable.
    expect(parseState({ ...emptyState(), jobs: [{ id: 'legacy/x', state: 'pending' }] }).jobs[0]!.id).toBe('legacy/x');
    for (const value of [null, {}, { ...emptyState(), sequence: -1 },
      { ...emptyState(), leader: {} }, { ...emptyState(), jobs: [{ id: 'j', state: 'running' }] }]) {
      expect(() => parseState(value)).toThrow('Invalid');
    }
  });

  it('persists an explicit marker for producer withdrawals', () => {
    const f = fixture();
    f.a.enqueue('withdrawn-job', { owner: 'o' });
    expect(f.a.withdraw('withdrawn-job', 'o')).toEqual({ state: 'withdrawn' });
    expect(parseState(f.store.state).jobs[0]).toMatchObject({
      state: 'completed',
      result: 'withdrawn',
      producerWithdrawn: true,
    });
  });

  it('withdraw holds a claim its lapsed leader lease still backs', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    const claim = f.a.claim(leader, f.bob, 'job')!;
    // Past the 20 ms leader TTL but inside the 40 ms claim and 100 ms session
    // TTLs: the recorded lease is pending renewal, not a fence — renew and
    // complete still honor it, so withdraw must report held, not fence it.
    f.advance(25);
    const renewed = f.b.renewClaim(claim);
    expect(renewed).not.toBeNull();
    expect(f.a.withdraw('job', 'o')).toEqual({ state: 'held', claimedBy: 'bob', expiresAt: renewed!.expiresAt });
    expect(f.b.complete(claim, 'done')).toBe(true);
  });

  it('withdraw names the live claim holder and its lease expiry on held', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    const claim = f.a.claim(leader, f.bob, 'job')!;
    // A held withdraw is the only lifecycle answer that leaves the owner
    // guessing: who owns the claim and when its lease lapses — the retry-after
    // the withdraw text promises — now ride the outcome in machine-readable
    // form, the same claimedBy/expiresAt pair heldClaims and leave's fenced
    // list already report.
    expect(f.a.withdraw('job', 'o')).toEqual({ state: 'held', claimedBy: 'bob', expiresAt: claim.expiresAt });
  });

  it('withdraw fences a claim once a new election rotates the leader token', () => {
    const f = fixture();
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.enqueue('job', { owner: 'o' });
    f.a.claim(leader, f.bob, 'job');
    f.advance(25); // alice's leader lease lapsed; the claim is still live
    // Bob's heartbeat elects him: the new token fences alice's claims, so the
    // same withdraw that read held a moment ago now fences.
    const next = f.b.heartbeat(f.bob)!.leader!;
    expect(next.token).not.toBe(leader.token);
    expect(f.a.withdraw('job', 'o')).toEqual({ state: 'withdrawn' });
  });

  it('a rejoined session frees the slot its fenced claim held, while the job stays fenced', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    const leader = f.a.heartbeat(worker)!.leader!;
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    const first = f.a.claim(leader, worker, 'job1')!;
    expect(first.jobId).toBe('job1');
    expect(f.a.claim(leader, worker, 'job2')).toBeNull();
    f.a.leave(worker);
    const again = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    const leader2 = f.a.heartbeat(again)!.leader!;
    const second = f.a.claim(leader2, again, 'job2')!;
    expect(second.jobId).toBe('job2');
    expect(f.a.renewClaim(first)).toBeNull();
    expect(f.a.snapshot().jobs.find(j => j.id === 'job1')!.state).toBe('running');
  });

  it.each(['pull', 'claim'] as const)('frees worker and host slots after a new leader epoch for %s', method => {
    const f = fixture();
    f.store.state.pool = { primary: 'primary', backup: 'backup', active: 'primary', epoch: 1, heartbeatAt: 1_000 };
    const worker = f.a.join('worker', { owners: ['o'] })!;
    f.a.heartbeat(f.alice);
    f.a.heartbeat(worker, { capacity: { hostId: 'mac', ramBytes: 8 * 1024 ** 3,
      slots: 1, held: null, sampledAtMs: 1_000 } });
    f.a.enqueue('first', { owner: 'o' });
    f.a.enqueue('next', { owner: 'o' });
    const first = f.a.pull(worker)!.claim;

    expect(nodeCapacityView(f.store.state, 1_019)).toContainEqual(expect.objectContaining({
      hostId: 'mac', running: 1, freeSlots: 0,
    }));
    expect(f.a.jobOutcome('first', 'o')).toMatchObject({ state: 'running', claimedBy: 'worker' });
    expect(f.a.plan('o')[0]).toMatchObject({ jobId: 'next', nodeId: null });

    // Past the leader TTL, inside the claim TTL: pending renewal still holds the slot.
    f.advance(20);
    expect(f.a.jobOutcome('first', 'o')).toMatchObject({ state: 'running', claimedBy: 'worker' });
    expect(f.a.renewClaim(first)).not.toBeNull();
    const leader = f.b.heartbeat(f.bob)!.leader!;
    expect(f.a.renewClaim(first)).toBeNull();
    expect(f.a.complete(first, 'stale')).toBe(false);
    expect(nodeCapacityView(f.store.state, f.store.state.observedAt)).toContainEqual(expect.objectContaining({
      hostId: 'mac', running: 0, freeSlots: 1,
    }));
    expect(f.a.plan('o')).toEqual([{ jobId: 'next', owner: 'o', nodeId: 'worker' }]);
    const next = method === 'pull' ? f.a.pull(worker)?.claim : f.a.claim(leader, worker, 'next');
    expect(next).toMatchObject({ jobId: 'next', leaderToken: leader.token });
  });

  it.each(['pull', 'claim'] as const)('%s reuses capacity fenced by a leader change', method => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    const leader = f.a.heartbeat(f.alice)!.leader!;
    f.a.heartbeat(worker, { capacity: {
      hostId: 'worker-host', ramBytes: 1_000_000, slots: 1, held: null, sampledAtMs: 1_000,
    } });
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    const first = f.a.pull(worker)!.claim;
    const host = () => nodeCapacityView(f.store.state, 1_000)
      .find(h => h.hostId === 'worker-host');
    expect(first.leaderToken).toBe(leader.token);
    expect(host()).toMatchObject({ running: 1, freeSlots: 0 });
    expect(f.a.plan('o')).toMatchObject([{ jobId: 'job2', nodeId: null }]);

    f.advance(20);
    const next = f.b.heartbeat(f.bob)!.leader!;
    expect(next.token).toBeGreaterThan(leader.token);
    const after = () => nodeCapacityView(f.store.state, 1_020).find(h => h.hostId === 'worker-host');
    expect(after()).toMatchObject({ running: 0, freeSlots: 1 });
    expect(f.a.plan('o')).toEqual([{ jobId: 'job2', owner: 'o', nodeId: 'worker' }]);
    const second = method === 'pull' ? f.a.pull(worker)?.claim : f.a.claim(next, worker, 'job2');
    expect(second).toMatchObject({ jobId: 'job2', leaderToken: next.token });
    expect(nodeCapacityView(f.store.state, 1_020).find(h => h.hostId === 'worker-host'))
      .toMatchObject({ running: 1, freeSlots: 0 });
    expect(f.a.renewClaim(first)).toBeNull();
    expect(f.a.complete(first, 'stale')).toBe(false);
    expect(f.a.complete(second!, 'finished')).toBe(true);
  });

  it('pull plans past a claim fenced by a rejoined session', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    expect(f.a.pull(worker)!.claim.jobId).toBe('job1');
    f.a.leave(worker);
    const again = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.heartbeat(again);
    expect(f.a.pull(again)!.claim.jobId).toBe('job2');
  });

  it('refuses an oversize --result as usage, naming the flag and limit', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'] })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job', { owner: 'o' });
    const claim = f.a.pull(worker)!.claim;
    const lease = ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
    // One byte over the completion bound: the flag parser must refuse it as
    // usage (naming --result and 64 KiB) rather than let the store answer its
    // masked 'Invalid drive job result'.
    let err: { code?: string; message?: string; fix?: string; exit?: number } | undefined;
    try {
      executeNodeFleet('complete', [...lease, '--result', 'x'.repeat(64 * 1024 + 1)], f.a);
    } catch (e) { err = e as typeof err; }
    expect(err).toMatchObject({ code: 'bad-result', exit: 2 });
    expect(err!.message).toContain('64 KiB');
    expect(err!.fix).toContain('phm node --help');
    expect(f.a.snapshot().jobs.find(j => j.id === 'job')!.state).toBe('running');
    expect(executeNodeFleet('complete', [...lease, '--result', 'x'.repeat(64 * 1024)], f.a))
      .toMatchObject({ completed: true });
  });
});

describe('node view capability lanes', () => {
  it('reports every advertised capability as a lane, version stamp aside', () => {
    const f = fixture();
    // A community node advertising only non-model caps must not read lanes: []
    // — the view reports the same capability set `phm nodes` does, minus the
    // phm-<version> build stamp. caps stays the raw advertisement.
    f.a.join('helper', { owners: ['o'], caps: ['aider', 'build', 'phm-9.9.9'] });
    const node = f.a.view(['o']).nodes.find(n => n.nodeId === 'helper')!;
    expect(node.caps).toEqual(['aider', 'build', 'phm-9.9.9']);
    expect(node.lanes).toEqual(['aider', 'build']);
  });
});

describe('release: decline versus retry (CLI + router)', () => {
  const lease = (c: { nodeId: string; session: number; jobId: string; token: number; leaderToken: number }) =>
    ['--job', c.jobId, '--node', c.nodeId, '--session', String(c.session), '--token', String(c.token), '--leader-token', String(c.leaderToken)];
  function one() {
    const f = fixture();
    const node = f.a.join('solo', { owners: ['o'] })!;
    f.a.heartbeat(node);
    f.a.enqueue('job', { owner: 'o', requires: [], secrets: [] });
    return { f, node, claim: f.a.pull(node)!.claim };
  }
  it('plain release over the CLI is retryable: the same node is planned the job again', () => {
    const { f, node, claim } = one();
    expect(executeNodeFleet('release', lease(claim), f.a)).toMatchObject({ released: true, declined: false });
    expect(f.a.snapshot().jobs[0].declined).toBeUndefined();
    expect(f.a.plan('o')[0]).toMatchObject({ nodeId: node.nodeId });
  });
  it('--decline over the CLI is permanent for that session and plans the genuine all-declined fix', () => {
    const { f, claim } = one();
    expect(executeNodeFleet('release', [...lease(claim), '--decline'], f.a)).toMatchObject({ released: true, declined: true });
    const plan = f.a.plan('o')[0]!;
    expect(plan.nodeId).toBeNull();
    expect(plan.fix).toContain('released');
    expect(plan.fix).toContain('unrun');
  });
  it('rejects --decline on other verbs and a stale release', () => {
    const { f, claim } = one();
    expect(() => executeNodeFleet('complete', [...lease(claim), '--result', 'x', '--decline'], f.a)).toThrow();
    expect(executeNodeFleet('release', lease(claim), f.a)).toMatchObject({ released: true });
    expect(() => executeNodeFleet('release', lease(claim), f.a)).toThrow();
  });
});

describe('pull session honesty', () => {
  const pullArgs = (nodeId: string, session: number) => ['--node', nodeId, '--session', String(session)];
  it('answers no-job only to a live session; a dead one gets session-expired', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    // Live session, empty route: the honest "nothing for you" answer, with
    // this node's advertised slot bound so held capacity is never silent.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1 });
    // Past the node TTL the same pull must not read as "no job": the session
    // is gone and the node has to rejoin before it can hear about work.
    f.advance(100);
    expect(() => executeNodeFleet('pull', pullArgs('worker', worker.session), f.a)).toThrowError(
      expect.objectContaining({ code: 'session-expired', exit: 1 }));
    // A rejoined node gets a new session; the replaced one stays refused.
    const again = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    expect(again.session).not.toBe(worker.session);
    expect(() => executeNodeFleet('pull', pullArgs('worker', worker.session), f.a)).toThrowError(
      expect.objectContaining({ code: 'session-expired' }));
    expect(executeNodeFleet('pull', pullArgs('worker', again.session), f.a))
      .toEqual({ pulled: false, slots: 1 });
  });
  it('names this node\'s own admission hold on an empty pull', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'] })!;
    // No slots and no capacity sample: the bare "nothing for you" answer.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a)).toEqual({ pulled: false });
    // An advertised zero bound is reported even without a capacity sample.
    f.a.heartbeat(worker, { slots: 0 });
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a)).toEqual({ pulled: false, slots: 0 });
    // A measured hold reports both the bound and the reason, exactly as status does.
    f.a.heartbeat(worker, { capacity: { hostId: 'worker-host', ramBytes: 8 * 1024 ** 3,
      slots: 0, held: 'memory-pressure', sampledAtMs: 1_000 } });
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 0, held: 'memory-pressure' });
  });
  it('names the claims a session still holds on an empty pull, never their tokens', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 2 })!;
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    const first = f.a.pull(worker)!.claim;
    const second = f.a.pull(worker)!.claim;
    expect(second.jobId).not.toBe(first.jobId);
    // Both claims are live and unroutable, so the third pull is empty — but the
    // node is busy, not idle: heldClaims names each job and its lease expiry.
    const empty = executeNodeFleet('pull', pullArgs('worker', worker.session), f.a) as
      { pulled: boolean; slots?: number; heldClaims?: { jobId: string; expiresAt: number }[] };
    expect(empty.pulled).toBe(false);
    expect(empty.heldClaims).toEqual([
      { jobId: first.jobId, expiresAt: first.expiresAt },
      { jobId: second.jobId, expiresAt: second.expiresAt },
    ]);
    // Fencing tokens are delivered once at pull: the held report never re-issues them.
    const wire = JSON.stringify(empty);
    for (const claim of [first, second]) {
      expect(wire).not.toContain(`"token":${claim.token}`);
      expect(wire).not.toContain(`"leaderToken":${claim.leaderToken}`);
    }
    // Once both jobs complete the same pull is the bare idle answer again.
    for (const claim of [first, second]) {
      executeNodeFleet('complete', ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--result', 'ok'], f.a);
    }
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 2 });
  });
  it('names a stale heartbeat on an empty pull kept alive only by claim renewals', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'box', '--session', String(session.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'box', '--session', String(session.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      // Renew the claim every 25 s: the node session and claim (30 s TTLs)
      // stay live, but heartbeatAt stays at the join — renewals are not
      // beats — so past NODE_OFFLINE_MS the router offers the node nothing.
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        expect(executeNodeFleet('renew', lease, nodes())['expiresAt']).toEqual(expect.any(Number));
      }
      // ~325 s since the join heartbeat: session and claim live, heartbeat stale.
      expect(store.state.nodes.find(n => n.nodeId === 'box')!.heartbeatAt).toBe(1_000_000);
      const empty = executeNodeFleet('pull', ['--node', 'box', '--session', String(session.session)], nodes());
      expect(empty).toMatchObject({ pulled: false, nodeId: 'box', session: session.session, heartbeatStale: true });
      expect(empty['heldClaims']).toEqual([{ jobId: 'j1', expiresAt: expect.any(Number) }]);
      // Text mode names the stale heartbeat and the beat that restores routing
      // instead of reading the held job's silence as work routed elsewhere.
      await cmdNodeFleet('pull', ['--node', 'box', '--session', String(session.session)], deps);
      const text = lines.at(-1)!;
      expect(text).toContain('heartbeat is stale');
      expect(text).toContain(`phm node beat --node box --session ${session.session} --watch`);
    } finally { vi.restoreAllMocks(); }
  });
  it('names a --probe-auth beat for a stale-heartbeat gh node, so gh jobs are not left fenced', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // A gh-advertising node kept alive only by claim renewals goes
      // heartbeat-stale the same way; its restoring beat must re-check the
      // login verdict every pass — a bare `beat --watch` refreshes the
      // heartbeat but leaves gh jobs fenced on a stale auth verdict, the same
      // --probe-auth join's `next` keep-alive and status/list's staleBeats add.
      const session = executeNodeFleet('join', ['--node', 'ghbox', '--owner', 'acme', '--caps', 'build,gh'], nodes()) as { session: number };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'ghbox', '--session', String(session.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'ghbox', '--session', String(session.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        expect(executeNodeFleet('renew', lease, nodes())['expiresAt']).toEqual(expect.any(Number));
      }
      // caps ride the stale reply so the beat fix can carry --probe-auth.
      const empty = executeNodeFleet('pull', ['--node', 'ghbox', '--session', String(session.session)], nodes());
      expect(empty).toMatchObject({ pulled: false, nodeId: 'ghbox', session: session.session, heartbeatStale: true });
      expect(empty['caps']).toEqual(expect.arrayContaining(['gh']));
      await cmdNodeFleet('pull', ['--node', 'ghbox', '--session', String(session.session)], deps);
      const text = lines.at(-1)!;
      expect(text).toContain('heartbeat is stale');
      expect(text).toContain(`phm node beat --node ghbox --session ${session.session} --probe-auth --watch`);
      expect(text).not.toContain(`--session ${session.session} --watch`);
    } finally { vi.restoreAllMocks(); }
  });
  it('does not report a replaced session\'s claim as held by the new one', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('job', { owner: 'o' });
    // Claim late in the node TTL's life so the claim outlives the session:
    // the node goes quiet after its join heartbeat and the claim lands just
    // before the session lapses.
    f.advance(90);
    f.a.pull(worker);
    f.advance(20); // node session dead (100 ms TTL), claim still live (made at +90, 40 ms TTL)
    const again = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    expect(again.session).not.toBe(worker.session);
    // The old claim belongs to the dead session: the new session's empty pull
    // must not call it held — it cannot act on those tokens' session.
    expect(executeNodeFleet('pull', pullArgs('worker', again.session), f.a))
      .toEqual({ pulled: false, slots: 1 });
  });
  it('does not report a leader-fenced claim as held on an empty pull', () => {
    const f = fixture();
    const leader = f.a.join('leader', { owners: ['o'] })!;
    const worker = f.b.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    const other = f.b.join('other', { owners: ['o'] })!;
    f.a.heartbeat(leader); // the first heartbeat wins the election
    f.a.enqueue('job', { owner: 'o', requires: ['build'] });
    const claim = f.b.pull(worker)!.claim;
    expect(claim.jobId).toBe('job');
    // Control: while the issuing leader's epoch still stands, the empty pull
    // names the claim this session holds.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toMatchObject({ pulled: false, heldClaims: [{ jobId: 'job', expiresAt: claim.expiresAt }] });
    // The leader lease lapses (leaderTtl 20) while the claim (40) and node
    // sessions (100) still live; another node's heartbeat elects a new
    // leader, fencing the claim's leaderToken — renew already refuses it.
    f.advance(25);
    f.b.heartbeat(other);
    expect(f.a.snapshot().leader!.token).not.toBe(claim.leaderToken);
    expect(f.a.renewClaim(claim)).toBeNull();
    // "Finish what you hold" would name work this session cannot act on: the
    // fenced claim frees this node's slot at once, so the empty pull must not
    // call it held even though its own lease has not expired yet.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1 });
  });
});

describe('pull open-work count', () => {
  const pullArgs = (nodeId: string, session: number) => ['--node', nodeId, '--session', String(session)];
  it('counts open work that fit this node but routed to other nodes', () => {
    const f = fixture();
    f.a.join('aaa', { owners: ['o'], slots: 1 });
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('job', { owner: 'o' });
    // 'aaa' sorts first and ties on load, so the router gives it the job; the
    // empty pull must say work exists rather than read as an empty queue.
    expect(f.a.plan('o')[0]).toMatchObject({ jobId: 'job', nodeId: 'aaa' });
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1, open: 1 });
  });
  it('counts every open job that fit, however many routed elsewhere', () => {
    const f = fixture();
    f.a.join('aaa', { owners: ['o'], slots: 1 });
    f.a.join('aab', { owners: ['o'], slots: 1 });
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    expect(f.a.plan('o').map(r => r.nodeId)).toEqual(['aaa', 'aab']);
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1, open: 2 });
  });
  it('does not count work behind a capability fence', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    // Open to the scope but 'gh' is not advertised here: not work this node can
    // run — yet the empty pull names the fence instead of reading as an empty
    // queue. The job hits both fences jobBlockers reports: the missing cap and,
    // because it names gh, the unproven auth.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 1, caps: 1, auth: 1, declined: 0, capsNeeded: ['gh'] } });
  });
  it('does not count gh work behind an auth fence the node advertised past', () => {
    const f = fixture();
    // The cap is advertised but this machine's gh login is not ok: routing
    // refuses the job, so an empty pull must not read it as open work here —
    // the fenced count names the auth fence that still excludes it.
    const worker = f.a.join('worker', { owners: ['o'], caps: ['gh'], auth: 'missing', slots: 1 })!;
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 1, caps: 0, auth: 1, declined: 0 } });
  });
  it('does not count a job this session declined', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job', { owner: 'o', requires: [], secrets: [] });
    const claim = f.a.pull(worker)!.claim;
    executeNodeFleet('release', ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--decline'], f.a);
    // Pending again but fenced for this session: not work it can run — the
    // fenced count names the decline so "no job" is not an empty queue.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 1, caps: 0, auth: 0, declined: 1 } });
  });
  it('breaks fenced work down per fence kind and unions the caps a rejoin could add', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    f.a.enqueue('needs-aider', { owner: 'o', requires: ['aider', 'build'] });
    f.a.enqueue('fits', { owner: 'o', requires: ['build'] });
    // 'fits' is open work that routes to this only node — the pull takes it,
    // so pull once to drain it before the fenced counts are observable.
    const taken = executeNodeFleet('pull', pullArgs('worker', worker.session), f.a) as { pulled: boolean; job?: { id: string } };
    expect(taken.pulled).toBe(true);
    // Both remaining jobs are fenced: needs-gh misses the gh cap (and its
    // auth fence), needs-aider misses aider but already holds build. The
    // capsNeeded union names exactly what a --caps rejoin could advertise.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 2, caps: 2, auth: 1, declined: 0, capsNeeded: ['aider', 'gh'] },
        heldClaims: [{ jobId: 'fits', expiresAt: expect.any(Number) }] });
  });
  it('never lists a required phm-<version> build marker as an addable cap', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('needs-build', { owner: 'o', requires: ['phm-99.0.0'] });
    // The job is fenced on the missing build marker, but capsNeeded stays
    // empty: no --caps choice serves a version cap — self-update does — so
    // capsNeeded is omitted rather than teach an unadvertisable cap.
    // capsVersion names the build the fence actually waits on, so an empty
    // capsNeeded never reads as an unexplained fence.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 1, caps: 1, auth: 0, declined: 0, capsVersion: ['phm-99.0.0'] } });
  });
  it('never lists a required local-model cap as an addable --caps either', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('needs-omlx', { owner: 'o', requires: ['omlx'] });
    // The job is fenced on the missing lane cap, but capsNeeded stays empty:
    // the join's lane plan owns omlx — --caps omlx-* would pin a tier the
    // plan re-derives (joinHintCommand's rule) — so the field is omitted
    // rather than teach a cap the rejoin cannot honestly serve. capsLanePlan
    // names the plan-owned cap the fence actually waits on, so an empty
    // capsNeeded never reads as an unexplained fence.
    expect(executeNodeFleet('pull', pullArgs('worker', worker.session), f.a))
      .toEqual({ pulled: false, slots: 1,
        fenced: { jobs: 1, caps: 1, auth: 0, declined: 0, capsLanePlan: ['omlx'] } });
  });
});

describe('beat open-work count', () => {
  const beatArgs = (nodeId: string, session: number) => ['--node', nodeId, '--session', String(session)];
  it('reports the open jobs that fit this node so a keep-alive pass is not silent', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('job1', { owner: 'o' });
    f.a.enqueue('job2', { owner: 'o' });
    // Both jobs fit the node's scope and caps; the beat carries the same `open`
    // count an empty pull reports, so `beat --watch` names waiting work without
    // a separate plan or a speculative pull.
    expect(executeNodeFleet('beat', beatArgs('worker', worker.session), f.a))
      .toMatchObject({ nodeId: 'worker', open: 2 });
  });
  it('omits open when nothing fits: fenced, out-of-scope and claimed work stay out', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    f.a.enqueue('other-owner', { owner: 'other' });
    f.a.enqueue('fits', { owner: 'o', requires: ['build'] });
    // Only 'fits' clears every fence and sits in scope; the gh job is fenced on
    // caps+auth and 'other-owner' is outside the node's owners — neither counts.
    expect(executeNodeFleet('beat', beatArgs('worker', worker.session), f.a))
      .toMatchObject({ nodeId: 'worker', open: 1 });
    // Once 'fits' is claimed it is no longer routable, so the next beat drops
    // the field rather than report work this node already holds.
    const claim = f.a.pull(worker)!.claim;
    expect(claim.jobId).toBe('fits');
    const reply = executeNodeFleet('beat', beatArgs('worker', worker.session), f.a) as Record<string, unknown>;
    expect(reply).not.toHaveProperty('open');
  });
  it('reports the fenced complement so a keep-alive reads a fenced queue apart from an empty one', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    f.a.enqueue('needs-gh', { owner: 'o', requires: ['gh'] });
    f.a.enqueue('needs-aider', { owner: 'o', requires: ['aider', 'build'] });
    // No job fits — both wait behind fences this node does not satisfy — so
    // the beat carries `fenced` and omits `open`: a keep-alive pass names the
    // caps/auth fence instead of reading an empty queue, in the same shape an
    // empty pull reports (capsNeeded the sorted union a --caps rejoin could
    // advertise, never a phm-<version> build marker).
    const reply = executeNodeFleet('beat', beatArgs('worker', worker.session), f.a) as Record<string, unknown>;
    expect(reply).toMatchObject({ nodeId: 'worker',
      fenced: { jobs: 2, caps: 2, auth: 1, declined: 0, capsNeeded: ['aider', 'gh'] } });
    expect(reply).not.toHaveProperty('open');
  });
  it('omits fenced when no scoped work waits behind a fence', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    f.a.enqueue('fits', { owner: 'o', requires: ['build'] });
    f.a.enqueue('other-owner', { owner: 'other', requires: ['aider'] });
    // 'fits' is open work the beat counts; 'other-owner' sits outside this
    // node's owner scopes and is never fenced-counted — so no fenced work
    // exists and the field stays off the reply rather than report a zero.
    const reply = executeNodeFleet('beat', beatArgs('worker', worker.session), f.a) as Record<string, unknown>;
    expect(reply).toMatchObject({ nodeId: 'worker', open: 1 });
    expect(reply).not.toHaveProperty('fenced');
  });
  it('carries no open count on a pool witness — its jobs claim through the pool worker', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], slots: 1 })!;
    f.a.enqueue('job', { owner: 'o' });
    // A pool witness routes claims through `phm node worker`, not `phm node
    // pull`, so the owner-scope open count would name work the beat cannot act
    // on — the field stays off the reply.
    f.store.state.pool = { primary: 'primary', backup: 'backup', active: 'primary', epoch: 1, heartbeatAt: 1_000 };
    const reply = executeNodeFleet('beat', beatArgs('worker', worker.session), f.a) as Record<string, unknown>;
    expect(reply).toMatchObject({ nodeId: 'worker' });
    expect(reply).not.toHaveProperty('open');
    expect(reply).not.toHaveProperty('fenced');
  });
});

describe('session-expired rejoin hint', () => {
  const args = (nodeId: string, session: number) => ['--node', nodeId, '--session', String(session)];
  function failure(fn: () => unknown): { code?: string; message?: string; fix?: string } {
    try { fn(); } catch (e) { return e as { code?: string; message?: string; fix?: string }; }
    throw new Error('expected the verb to refuse');
  }
  it('prints the last advertised join command for an expired session', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme', 'ops'], caps: ['build', 'gh'], slots: 2 })!;
    f.advance(100);
    const err = failure(() => executeNodeFleet('pull', args('laptop', worker.session), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.message).toContain('laptop');
    expect(err.fix).toBe('Rejoin with: phm node join --node laptop --owner acme,ops --caps build,gh --slots 2; then use the new session.');
  });
  it('keeps the node id but placeholders for owner and caps once the record is gone', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], caps: ['build'] })!;
    expect(f.a.leave(worker)).toBe(true);
    const err = failure(() => executeNodeFleet('pull', args('laptop', worker.session), f.a));
    // leave() removed the record, so the refusal cannot claim the session
    // expired — it names the missing record and a plain join, not a rejoin.
    expect(err.message).toContain('no record');
    expect(err.fix).toBe('Join with: phm node join --node laptop --owner <scope>; then use the new session.');
  });
  it('names the scopes the store knows when the node id never joined', () => {
    const f = fixture();
    f.a.join('other', { owners: ['acme', 'ops'] });
    // 'laptop' has no record, so the hint keeps --owner <scope> — but names the
    // scopes this store already holds, the same hint the missing-flag fix gives,
    // so the join does not invent a scope label that splits the registry.
    const err = failure(() => executeNodeFleet('pull', args('laptop', 1), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.message).toContain('never joined');
    expect(err.fix).toContain('Join with: phm node join --node laptop --owner <scope>');
    expect(err.fix).toContain('this store knows: acme, ops');
    expect(err.fix).not.toContain('Rejoin');
  });
  it('names known scopes after leave, including scopes only jobs still carry', () => {
    const f = fixture();
    f.a.join('other', { owners: ['beta'] });
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    f.a.enqueue('job1', { owner: 'acme' });
    expect(f.a.leave(worker)).toBe(true);
    // 'acme' survives only as the enqueued job's owner — still a scope this
    // store knows, so the join hint names it alongside 'beta'.
    const err = failure(() => executeNodeFleet('beat', args('laptop', worker.session), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.fix).toContain('Join with:');
    expect(err.fix).toContain('--owner <scope>');
    expect(err.fix).toContain('this store knows: acme, beta');
  });
  it('refuses an id-invalid node id as usage before any session lookup', () => {
    const f = fixture();
    // An id-invalid --node can never name a session (join refuses it), so the
    // verb fails as bad usage and the rejoin hint is never reached with it.
    const err = failure(() => executeNodeFleet('pull', args('bad;id', 1), f.a));
    expect(err).toMatchObject({ code: 'bad-node', exit: 2 });
    expect(err.fix).not.toContain('bad;id');
  });
  it('beat reports the same rejoin hint', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], caps: ['build'] })!;
    f.advance(100);
    const err = failure(() => executeNodeFleet('beat', args('laptop', worker.session), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.fix).toContain('phm node join --node laptop --owner acme --caps build');
  });
  it('a node id with no record hears join, not rejoin — it never joined or already left', () => {
    const f = fixture();
    for (const verb of ['beat', 'pull'] as const) {
      const err = failure(() => executeNodeFleet(verb, args('ghost', 1), f.a));
      expect(err.code, verb).toBe('session-expired');
      expect(err.message, verb).toContain('no record');
      expect(err.message, verb).toContain('never joined');
      expect(err.fix, verb).toBe('Join with: phm node join --node ghost --owner <scope>; then use the new session.');
    }
  });
  it('names the canonical spelling when --node differs from a live record only by case', () => {
    const f = fixture();
    const worker = f.a.join('MacBook-Pro', { owners: ['acme'], caps: ['build'] })!;
    for (const verb of ['beat', 'pull'] as const) {
      const err = failure(() => executeNodeFleet(verb, args('macbook-pro', worker.session), f.a));
      expect(err.code, verb).toBe('session-expired');
      expect(err.message, verb).toContain('macbook-pro');
      expect(err.message, verb).toContain('MacBook-Pro');
      // The live variant's session is named with its id — the same both-flags
      // handoff the missing --node fix prints — instead of a join that would
      // fragment the node under the mistyped spelling.
      expect(err.fix, verb).toContain('case-sensitive');
      expect(err.fix, verb).toContain(`retry with --node MacBook-Pro --session ${worker.session}`);
      expect(err.fix, verb).not.toContain('phm node join');
    }
  });
  it('a dead case-variant gets the profile-preserving rejoin under the canonical id', () => {
    const f = fixture();
    const worker = f.a.join('MacBook-Pro', { owners: ['acme'], caps: ['build'], slots: 2 })!;
    f.advance(200); // past the 100 ms node TTL: the record stays, expired
    const err = failure(() => executeNodeFleet('beat', args('macbook-pro', worker.session), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.message).toContain('MacBook-Pro');
    expect(err.fix).toContain('case-sensitive');
    expect(err.fix).toContain('phm node join --node MacBook-Pro --owner acme --caps build --slots 2');
    expect(err.fix).not.toContain('macbook-pro --owner');
  });
  it('two case variants stay unnamed — the fix never guesses a canonical id', () => {
    const f = fixture();
    f.a.join('Foo', { owners: ['acme'] });
    f.a.join('FOO', { owners: ['acme'] });
    const err = failure(() => executeNodeFleet('beat', args('foo', 1), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.message).toContain('never joined');
    expect(err.fix).toContain('Join with: phm node join --node foo --owner <scope>');
    expect(err.fix).not.toContain('case-sensitive');
  });
  it('the standalone CLI envelope carries --watch on the case-variant rejoin', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now,
        // A bare beat self-measures capacity and host stats; the stub keeps
        // those samples deterministic and off the real probes.
        beatSample: {
          measure: () => ({ ramBytes: 16 * 1024 ** 3, slots: 4, held: null }),
          hostStats: () => ({ sampledAtMs: now, uptimeSeconds: 1, load: [1, 1, 1],
            ramTotal: 16 * 1024 ** 3, ramUsed: 8 * 1024 ** 3, diskFree: 100 * 1024 ** 3, cores: [] }),
          now: () => now,
          host: () => 'box',
        } };
      const nodes = () => new DriveNodes(store, { now: () => now });
      executeNodeFleet('join', ['--node', 'MacBook-Pro', '--owner', 'acme', '--caps', 'build'], nodes());
      now += 31_000; // past the 30 s node TTL — the record stays, expired
      expect(await cmdNodeFleet('beat', ['--node', 'macbook-pro', '--session', '1', '--json'], deps)).toBe(1);
      const err = JSON.parse(lines.at(-1)!) as { error: { code: string; message: string; fix: string } };
      expect(err.error.code).toBe('session-expired');
      expect(err.error.message).toContain('MacBook-Pro');
      expect(err.error.fix).toContain('phm node join --node MacBook-Pro --owner acme --caps build --watch');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('live-session recovery hints', () => {
  const args = (nodeId: string, session: number) => ['--node', nodeId, '--session', String(session)];
  const joinArgs = (nodeId: string) => ['--node', nodeId, '--owner', 'acme'];
  const sessionOf = (out: Record<string, unknown>): number => out['session'] as number;
  function failure(fn: () => unknown): { code?: string; message?: string; fix?: string } {
    try { fn(); } catch (e) { return e as { code?: string; message?: string; fix?: string }; }
    throw new Error('expected the verb to refuse');
  }
  it('join refusal names the live session and the exact leave command', () => {
    const f = fixture();
    const worker = executeNodeFleet('join', joinArgs('laptop'), f.a);
    const session = sessionOf(worker);
    const err = failure(() => executeNodeFleet('join', joinArgs('laptop'), f.a));
    expect(err.code).toBe('node-live');
    expect(err.fix).toContain(`session ${session}`);
    expect(err.fix).toContain(`phm node leave --node laptop --session ${session}`);
    expect(err.fix).toContain('then rejoin with: phm node join --node laptop --owner acme');
  });
  it('join refusal\'s rejoin keeps the live profile the refused join would drop', () => {
    const f = fixture();
    executeNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,ops', '--caps', 'build,codex', '--slots', '4'], f.a);
    const err = failure(() => executeNodeFleet('join', joinArgs('laptop'), f.a));
    expect(err.code).toBe('node-live');
    // The refused join asked for owner acme alone; the printed rejoin unions
    // it with the live record so ops, build, codex and the slot bound survive.
    expect(err.fix).toContain('then rejoin with: phm node join --node laptop --owner acme,ops --caps build,codex --slots 4');
  });
  it('beat and pull under a replaced session name the live one', () => {
    const f = fixture();
    const first = executeNodeFleet('join', joinArgs('laptop'), f.a);
    f.advance(100);
    const second = executeNodeFleet('join', joinArgs('laptop'), f.a);
    const live = sessionOf(second);
    expect(live).not.toBe(sessionOf(first));
    for (const verb of ['beat', 'pull']) {
      const err = failure(() => executeNodeFleet(verb, args('laptop', sessionOf(first)), f.a));
      expect(err.code).toBe('session-expired');
      expect(err.fix).toContain(`live as session ${live}`);
      expect(err.fix).toContain(`phm node leave --node laptop --session ${live}`);
    }
  });
  it('a node with no live record still gets the rejoin hint', () => {
    const f = fixture();
    executeNodeFleet('join', joinArgs('laptop'), f.a);
    f.advance(200);
    const err = failure(() => executeNodeFleet('beat', args('laptop', 999), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.fix).toContain('Rejoin with: phm node join --node laptop --owner acme');
    expect(err.fix).not.toContain('live as session');
  });
  it('leave under a replaced session reports the live session instead of a bare false', () => {
    const f = fixture();
    const first = executeNodeFleet('join', joinArgs('laptop'), f.a);
    f.advance(100);
    const second = executeNodeFleet('join', joinArgs('laptop'), f.a);
    const live = sessionOf(second);
    const out = executeNodeFleet('leave', args('laptop', sessionOf(first)), f.a);
    expect(out).toMatchObject({ nodeId: 'laptop', left: false, liveSession: live,
      next: `phm node leave --node laptop --session ${live}` });
    expect(executeNodeFleet('leave', args('laptop', live), f.a)).toMatchObject({ left: true });
  });
  it('leave of an unknown node marks the reply noRecord', () => {
    const f = fixture();
    // The store holds no record for the id — it never joined or already left —
    // the same distinction beat and pull draw, so the reply never implies a
    // session the store cannot prove.
    expect(executeNodeFleet('leave', args('ghost', 1), f.a))
      .toEqual({ nodeId: 'ghost', left: false, noRecord: true });
  });
  it('leave under a wrong session on an expired record names the dead session and its leave', () => {
    const f = fixture();
    const first = executeNodeFleet('join', joinArgs('laptop'), f.a);
    const dead = sessionOf(first);
    f.advance(200); // past the 100 ms node TTL: the record stays, expired
    // A wrong session number on a node whose only record is dead used to
    // answer a bare left:false — the same dead end every sibling verb's
    // session-expired fix covers. The reply now names the expired session
    // and the leave command that matches it (leave checks no liveness).
    const out = executeNodeFleet('leave', args('laptop', dead + 1000), f.a);
    expect(out).toMatchObject({ nodeId: 'laptop', left: false, expiredSession: dead,
      next: `phm node leave --node laptop --session ${dead}` });
    expect(out['liveSession']).toBeUndefined();
    // The named session is the one leave actually matches.
    expect(executeNodeFleet('leave', args('laptop', dead), f.a)).toMatchObject({ left: true });
  });
  it('leave of a node that already left marks the reply noRecord', () => {
    const f = fixture();
    const worker = executeNodeFleet('join', joinArgs('laptop'), f.a);
    expect(executeNodeFleet('leave', args('laptop', sessionOf(worker)), f.a)).toMatchObject({ left: true });
    // The record is gone entirely: no live session, nothing expired to name,
    // and noRecord says the store holds nothing for the id.
    expect(executeNodeFleet('leave', args('laptop', sessionOf(worker) + 1000), f.a))
      .toEqual({ nodeId: 'laptop', left: false, noRecord: true });
  });
  it('leave names the running claims it fences, and only the still-leased ones', () => {
    const f = fixture();
    const worker = executeNodeFleet('join', joinArgs('laptop'), f.a);
    const session = sessionOf(worker);
    executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], f.a);
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], f.a);
    // The unbounded session pulls both jobs; each claim carries its own lease.
    expect(executeNodeFleet('pull', args('laptop', session), f.a)['pulled']).toBe(true);
    expect(executeNodeFleet('pull', args('laptop', session), f.a)['pulled']).toBe(true);
    const out = executeNodeFleet('leave', args('laptop', session), f.a);
    expect(out).toMatchObject({ nodeId: 'laptop', left: true });
    const fenced = out['fenced'] as { jobId: string; expiresAt: number }[];
    expect(fenced.map(c => c.jobId)).toEqual(['j1', 'j2']);
    // The named expiry is each claim's own lease deadline.
    const expiries = f.store.state.jobs.map(j => j.claim!.expiresAt).sort((a, b) => a - b);
    expect(fenced.map(c => c.expiresAt)).toEqual(expiries);
    // A claim already past its lease was re-routable before the leave, so a
    // later departure names nothing — the node record is gone by then, so
    // rejoin first and leave the fresh session instead.
    const again = executeNodeFleet('join', joinArgs('laptop'), f.a);
    f.advance(50); // past the 40 ms claim TTL; the node session (100 ms) still lives
    const bare = executeNodeFleet('leave', args('laptop', sessionOf(again)), f.a);
    expect(bare).toMatchObject({ nodeId: 'laptop', left: true });
    expect(bare['fenced']).toBeUndefined();
  });
  it('leave does not report a leader-fenced claim as fenced by the departure', () => {
    const f = fixture();
    const leader = f.a.join('leader', { owners: ['o'] })!;
    const worker = f.b.join('worker', { owners: ['o'], caps: ['build'], slots: 1 })!;
    const other = f.b.join('other', { owners: ['o'] })!;
    f.a.heartbeat(leader); // the first heartbeat wins the election
    f.a.enqueue('job', { owner: 'o', requires: ['build'] });
    const claim = f.b.pull(worker)!.claim;
    expect(claim.jobId).toBe('job');
    // The leader lease lapses while the claim (40) and node sessions (100)
    // still live; another node's heartbeat elects a new leader, fencing the
    // claim's leaderToken — renew already refuses it, so the claim is dead
    // work before the worker ever leaves.
    f.advance(25);
    f.b.heartbeat(other);
    expect(f.a.snapshot().leader!.token).not.toBe(claim.leaderToken);
    expect(f.a.renewClaim(claim)).toBeNull();
    // The departure did not strand this claim — an older epoch fenced it —
    // so the reply names nothing, the same dead-work rule pull's heldClaims
    // applies.
    const out = executeNodeFleet('leave', args('worker', worker.session), f.a);
    expect(out).toMatchObject({ nodeId: 'worker', left: true });
    expect(out['fenced']).toBeUndefined();
  });
});

describe('rejoin: session-expired watch recovery', () => {
  const profile = { owners: ['acme'], caps: ['build'], slots: 2 };
  it('replaces an expired record under the refreshed profile and kills the old session', () => {
    const f = fixture();
    const worker = f.a.join('laptop', profile)!;
    f.advance(100);
    const session = f.a.rejoin('laptop', { owners: ['acme'], caps: ['build', 'gh'], slots: 4 });
    expect(session).not.toBeNull();
    expect(session).not.toBe(worker.session);
    // The lapsed session stays dead; only the rejoin's session beats.
    expect(f.a.heartbeat(worker)).toBeNull();
    expect(f.a.heartbeat({ nodeId: 'laptop', session: session! })).not.toBeNull();
    expect(f.a.nodeProfile('laptop')).toMatchObject({ owners: ['acme'], caps: ['build', 'gh'], slots: 4 });
  });
  it('adopts the live record session without touching its profile', () => {
    const f = fixture();
    const worker = f.a.join('laptop', profile)!;
    f.advance(100);
    // A newer join already holds the live record; rejoin must hand its session
    // back, never replace the profile the newer join advertised.
    const newer = f.a.join('laptop', { owners: ['ops'], caps: ['review'] })!;
    expect(f.a.rejoin('laptop', { owners: ['acme'], caps: ['build'], slots: 2 })).toBe(newer.session);
    expect(f.a.nodeProfile('laptop')).toMatchObject({ owners: ['ops'], caps: ['review'] });
    expect(f.a.rejoin('laptop', profile)).toBe(newer.session);
    expect(worker.session).not.toBe(newer.session);
  });
  it('answers null for a node that left or never joined — a watch never resurrects it', () => {
    const f = fixture();
    const worker = f.a.join('laptop', profile)!;
    f.advance(100);
    expect(f.a.leave(worker)).toBe(true);
    expect(f.a.rejoin('laptop', profile)).toBeNull();
    expect(f.a.nodeProfile('laptop')).toBeNull();
    expect(f.a.rejoin('ghost', profile)).toBeNull();
  });
  it('nodeProfile reports the stored auth verdict — from join probe and beats alike', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], caps: ['gh'], auth: 'ok' })!;
    expect(f.a.nodeProfile('laptop')).toMatchObject({ auth: 'ok' });
    // A beat's --auth/--probe-auth refresh lands on the same field the profile
    // read returns, so a session-expired rejoin carries the freshest verdict.
    f.a.heartbeat(worker, { auth: 'missing' });
    expect(f.a.nodeProfile('laptop')).toMatchObject({ auth: 'missing' });
  });
  it('refuses an invalid profile or node id like join does', () => {
    const f = fixture();
    f.a.join('laptop', profile);
    expect(() => f.a.rejoin('laptop', { owners: [], caps: ['build'] })).toThrow('Invalid drive owner scope');
    expect(() => f.a.rejoin('bad;id', profile)).toThrow('Invalid drive node ID');
    expect(() => f.a.rejoin('laptop', { owners: ['acme'], caps: ['Build'] })).toThrow('Invalid drive capability');
    expect(() => f.a.rejoin('laptop', { owners: ['acme'], caps: ['build'], slots: 65 })).toThrow('Invalid drive slots');
  });
});

describe('claim verbs on a lapsed session', () => {
  const leaseArgs = (claim: { jobId: string; nodeId: string; session: number; token: number; leaderToken: number },
    extra: string[] = []) =>
    ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken), ...extra];
  function failure(fn: () => unknown): { code?: string; message?: string; fix?: string; exit?: number } {
    try { fn(); } catch (e) { return e as { code?: string; message?: string; fix?: string; exit?: number }; }
    throw new Error('expected the verb to refuse');
  }
  function claimed(f: ReturnType<typeof fixture>) {
    const worker = f.a.join('worker', { owners: ['o'] })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job', { owner: 'o' });
    return { worker, claim: f.a.pull(worker)!.claim };
  }
  it('renew, complete and release report session-expired — not lease-lost — once the session lapses', () => {
    const f = fixture();
    const { claim } = claimed(f);
    // Past the node TTL the session, its leader and the claim are all gone:
    // every claim verb must name the dead session and end at rejoin + re-pull,
    // never "pull again" under a session that cannot act.
    f.advance(101);
    for (const verb of ['renew', 'complete', 'release'] as const) {
      const extra = verb === 'complete' ? ['--result', 'done'] : [];
      const err = failure(() => executeNodeFleet(verb, leaseArgs(claim, extra), f.a));
      expect(err).toMatchObject({ code: 'session-expired', exit: 1 });
      expect(err.message).toContain('worker');
      expect(err.fix).toContain('phm node join --node worker --owner o');
      expect(err.fix).toContain('pull the job again');
      expect(err.fix).not.toContain('live as session');
    }
  });
  it('a claim under a node id with no record hears join and a bare re-pull', () => {
    const f = fixture();
    const err = failure(() => executeNodeFleet('complete',
      ['--job', 'j1', '--node', 'ghost', '--session', '1', '--token', '1',
        '--leader-token', '1', '--result', 'done'], f.a));
    expect(err).toMatchObject({ code: 'session-expired', exit: 1 });
    expect(err.message).toContain('no record');
    expect(err.fix).toBe('Join with: phm node join --node ghost --owner <scope>; then pull the job again.');
  });
  it('names the newer live session for the re-pull, and the job pulls fresh under it', () => {
    const f = fixture();
    const { claim } = claimed(f);
    f.advance(101);
    const again = f.a.join('worker', { owners: ['o'] })!;
    const err = failure(() => executeNodeFleet('complete', leaseArgs(claim, ['--result', 'done']), f.a));
    expect(err.code).toBe('session-expired');
    expect(err.fix).toContain(`live as session ${again.session}`);
    expect(err.fix).toContain(`pull the job again under session ${again.session}`);
    // The old tokens are dead with their session; the new session takes the job.
    const pulled = f.a.pull(again);
    expect(pulled?.claim.jobId).toBe('job');
    expect(pulled?.claim.session).toBe(again.session);
  });
  it('a live session whose claim lapsed still hears lease-lost', () => {
    const f = fixture();
    const { claim } = claimed(f);
    // The claim TTL (40) lapses while the node session (100) still lives: the
    // refusal is about the lease, so it keeps the lease-lost wording.
    f.advance(45);
    const err = failure(() => executeNodeFleet('renew', leaseArgs(claim), f.a));
    expect(err).toMatchObject({ code: 'lease-lost', exit: 1 });
  });
  it('the standalone CLI envelope carries session-expired with the --watch rejoin', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const claim = (executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { jobId: string; nodeId: string; session: number; token: number; leaderToken: number });
      const lease = ['--job', 'j1', '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      // 31 s idle: past the 30 s node, leader and claim TTLs — the session is gone.
      now += 31_000;
      expect(await cmdNodeFleet('renew', [...lease, '--json'], deps)).toBe(1);
      const err = JSON.parse(lines.at(-1)!) as { error: { code: string; fix: string } };
      expect(err.error.code).toBe('session-expired');
      expect(err.error.fix).toContain('phm node join --node box --owner acme --watch');
      expect(err.error.fix).toContain('pull the job again');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('standalone join version reporting', () => {
  it('advertises the running build as a phm-<version> cap so self-update reads it', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const node = store.state.nodes.find(n => n.nodeId === 'laptop')!;
      expect(node.caps).toEqual(['build', 'phm-9.9.9']);
      // The scoped view self-update reads reports the advertised build, not 'unreported'.
      expect(versionFromCaps(new DriveNodes(store).view(['acme']).nodes[0]!.caps)).toBe('9.9.9');
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join',
        caps: expect.arrayContaining(['build', 'phm-9.9.9']) });
    } finally { vi.restoreAllMocks(); }
  });
  it('replaces a stale version cap copied into --caps with the build actually joining', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-0.0.1-stale'],
        { store, phmVersion: () => '9.9.9' });
      expect(code).toBe(0);
      const node = store.state.nodes.find(n => n.nodeId === 'laptop')!;
      expect(node.caps).toEqual(['build', 'phm-9.9.9']);
      expect(versionFromCaps(node.caps!)).toBe('9.9.9');
    } finally { vi.restoreAllMocks(); }
  });
  it('leaves --caps untouched when this build version cannot be determined', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-custom'],
        { store, phmVersion: () => null });
      expect(code).toBe(0);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'phm-custom']);
    } finally { vi.restoreAllMocks(); }
  });
  it('the SSH endpoint join does not stamp this host version onto a worker', () => {
    const f = fixture();
    const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o', '--caps', 'build'], f.a);
    expect(joined['caps']).toEqual(['build']);
  });
  it('the SSH endpoint join leaves auth unreported — a worker reports it on its own beats', () => {
    const f = fixture();
    executeNodeFleet('join', ['--node', 'worker', '--owner', 'o', '--caps', 'gh'], f.a);
    // joinAuth is a standalone-CLI channel only; the endpoint cannot probe the
    // worker's gh login, so the record stays unreported until a beat says so.
    expect(f.store.state.nodes.find(n => n.nodeId === 'worker')!.auth).toBeUndefined();
  });
});

describe('standalone join sign-in lanes', () => {
  it('a bare join advertises the lanes this machine\'s sign-ins support', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['gh', 'claude', 'codex'], probeAuth: () => 'ok' as const });
      expect(code).toBe(0);
      const node = store.state.nodes.find(n => n.nodeId === 'laptop')!;
      expect(node.caps).toEqual(['claude', 'codex', 'gh', 'phm-9.9.9']);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', autoCaps: ['claude', 'codex', 'gh'] });
      // gh was auto-detected, so the keep-alive beat probes auth like an explicit gh cap.
      expect(out['next']).toContain('--probe-auth');
    } finally { vi.restoreAllMocks(); }
  });
  it('an explicit --caps stays the complete advertisement and skips the sign-in probe', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => '9.9.9',
          providerLanes: () => { throw new Error('the sign-in probe must not run'); } });
      expect(code).toBe(0);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'phm-9.9.9']);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('autoCaps');
    } finally { vi.restoreAllMocks(); }
  });
  it('names the auto-detected caps in text mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => ['codex'] });
      expect(code).toBe(0);
      expect(lines.join('\n')).toContain('Caps auto-detected from this machine\'s sign-ins: codex. Pass --caps to advertise a different set.');
    } finally { vi.restoreAllMocks(); }
  });
  it('a bare join that detects no sign-ins reports the empty probe instead of staying silent', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      // autoCaps: [] is the "probed, found nothing" signal — distinct from an
      // explicit --caps, which carries no autoCaps key at all. The node still
      // joins and advertises the version cap; it just has no sign-in lanes.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [] })).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', caps: ['phm-9.9.9'], autoCaps: [] });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['phm-9.9.9']);
      // Text mode names the empty detection and the two ways to give the node lanes.
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [] })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('caps: none');
      expect(text).toContain('No codex, claude or gh sign-ins detected on this machine');
      expect(text).toContain('pass --caps');
      // The empty probe must still point at --caps for CLIs auto-detect never
      // probes (aider, gemini, ...): --caps takes any capability name.
      expect(text).toContain('accepts any capability name');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('standalone join gh auth report', () => {
  it('names this machine\'s gh login state when the advertised caps include gh', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      // An explicit --caps skips the sign-in lane probe but still pays the
      // one gh login check the reply reports: routing refuses gh jobs until a
      // --probe-auth beat reports ok, so the join names the mismatch here.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh', '--json'],
        { store, phmVersion: () => '9.9.9', probeAuth: () => 'missing' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', ghAuth: 'missing', caps: ['build', 'gh', 'phm-9.9.9'] });
      expect(out['next']).toContain('--probe-auth');
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'gh', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });
  it('warns in text mode when the advertised gh cap has no working login', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: () => null };
      // 'missing' means gh ran and reported no login: the fix is gh auth login.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh'],
        { ...deps, probeAuth: () => 'missing' })).toBe(0);
      const missing = lines.at(-1)!;
      expect(missing).toContain('gh is advertised but gh reports no login on this machine');
      expect(missing).toContain('gh auth login');
      // 'unknown' means gh could not be run at all: the fix names install too.
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--caps', 'gh'],
        { ...deps, probeAuth: () => 'unknown' })).toBe(0);
      expect(lines.at(-1)!).toContain('could not check its gh login');
      expect(lines.at(-1)!).toContain('install gh');
      // A verified login stays quiet — the caps line already carries the fact.
      expect(await cmdNodeFleet('join', ['--node', 'tablet', '--owner', 'acme', '--caps', 'gh'],
        { ...deps, probeAuth: () => 'ok' })).toBe(0);
      expect(lines.at(-1)!).not.toContain('gh auth login');
      expect(lines.at(-1)!).not.toContain('could not check its gh login');
    } finally { vi.restoreAllMocks(); }
  });
  it('reports ghAuth ok and never probes when gh is not advertised', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const probeAuth = vi.fn((): 'ok' | 'missing' | 'unknown' => 'ok');
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh', '--json'],
        { store, phmVersion: () => null, probeAuth })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ghAuth: 'ok' });
      // No gh cap: the auth probe must not run at all and no ghAuth rides out.
      probeAuth.mockClear();
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => null, probeAuth })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('ghAuth');
      expect(probeAuth).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
  it('a bare join whose lanes name gh probes the login once for the reply', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const probeAuth = vi.fn((): 'ok' | 'missing' | 'unknown' => 'missing');
      // providerLanes stands in for the sign-in lane probe; with it injected
      // the gh verdict is not already known, so the reply pays the one check.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['gh'], probeAuth });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ ghAuth: 'missing', autoCaps: ['gh'] });
      expect(out['caps']).toEqual(['gh', 'phm-9.9.9']);
      expect(probeAuth).toHaveBeenCalledTimes(1);
    } finally { vi.restoreAllMocks(); }
  });
  it('a probe seam that throws reports ghAuth unknown instead of failing the join', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'gh', '--json'],
        { store, phmVersion: () => null, probeAuth: () => { throw new Error('probe seam failed'); } });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ghAuth: 'unknown' });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toContain('gh');
    } finally { vi.restoreAllMocks(); }
  });
  it('folds an absent gh binary to unknown wherever the verdict is stored or routed', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      // probeGhAuth's 'absent' — no gh binary resolved — is a read verdict the
      // bare join's ghSignIn carries; the node record and ghAuth validate
      // NodeAuth's three states, so the same probe folds 'absent' into
      // 'unknown' here exactly as probeLocalAuth does on a --probe-auth beat.
      const deps = { store, phmVersion: () => null, probeAuth: () => 'absent' as const };
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'gh', '--json'], deps)).toBe(0);
      const joined = JSON.parse(lines.at(-1)!) as { session: number; ghAuth: string };
      expect(joined).toMatchObject({ ghAuth: 'unknown' });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('unknown');
      // beat --probe-auth runs the same fold: 'absent' is not a bad-auth
      // refusal and never lands on the record — NodeAuth has no state for it.
      expect(await cmdNodeFleet('beat', ['--node', 'laptop', '--session', String(joined.session), '--probe-auth', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)['auth']).toBe('unknown');
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('unknown');
    } finally { vi.restoreAllMocks(); }
  });
  it('records the probed login on the node so a gh job routes at join, no beat needed', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => null, probeAuth: () => 'ok' as const };
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'gh', '--json'], deps)).toBe(0);
      const joined = JSON.parse(lines.at(-1)!) as { session: number; ghAuth: string };
      expect(joined).toMatchObject({ ghAuth: 'ok' });
      // The join's own probe is the node's auth report: status sees ok at once
      // and plan routes the gh job to this node instead of answering nobody.
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('ok');
      expect(await cmdNodeFleet('enqueue', ['--job', 'gh-1', '--owner', 'acme', '--requires', 'gh', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const routes = (JSON.parse(lines.at(-1)!) as { routes: { jobId: string; nodeId: string | null; fix?: string }[] }).routes;
      expect(routes.find(r => r.jobId === 'gh-1')).toMatchObject({ nodeId: 'laptop' });
      // The node pulls the job under its join session — no --probe-auth beat ran.
      expect(await cmdNodeFleet('pull', ['--node', 'laptop', '--session', String(joined.session), '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ pulled: true, job: { id: 'gh-1' } });
    } finally { vi.restoreAllMocks(); }
  });
  it('a missing gh login is stamped as missing, so plan keeps naming the real fix', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => null, probeAuth: () => 'missing' as const };
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'gh', '--json'], deps)).toBe(0);
      const joined = JSON.parse(lines.at(-1)!) as { session: number };
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('missing');
      expect(await cmdNodeFleet('enqueue', ['--job', 'gh-1', '--owner', 'acme', '--requires', 'gh', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const routes = (JSON.parse(lines.at(-1)!) as { routes: { jobId: string; nodeId: string | null; fix?: string }[] }).routes;
      const route = routes.find(r => r.jobId === 'gh-1')!;
      expect(route.nodeId).toBeNull();
      // The verdict was measured, not guessed: the fix still names gh auth
      // login and the --probe-auth beat that re-reports it.
      expect(route.fix).toContain('gh auth login');
      expect(route.fix).toContain(`phm node beat --node laptop --session ${joined.session} --probe-auth`);
    } finally { vi.restoreAllMocks(); }
  });
  it('a join that does not advertise gh records no auth verdict', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const probeAuth = vi.fn((): 'ok' | 'missing' | 'unknown' => 'ok');
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => null, probeAuth })).toBe(0);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBeUndefined();
      expect(probeAuth).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
  it('a bare join that auto-detects gh stamps the sign-in probe\'s verdict', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      // providerLanes stands in for the lane probe, so the gh verdict still
      // comes from the one probeAuth check the reply reports — and now also
      // from the record the join writes.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => ['gh'], probeAuth: () => 'ok' as const })).toBe(0);
      const out = JSON.parse(lines.at(-1)!) as { ghAuth: string; autoCaps: string[] };
      expect(out).toMatchObject({ ghAuth: 'ok', autoCaps: ['gh'] });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.auth).toBe('ok');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('standalone join node id default', () => {
  it('defaults --node to the sanitized hostname so the shortest join works', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--owner', 'acme', '--caps', 'build', '--json'],
        { store, hostname: () => 'My MacBook Pro' });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', nodeId: 'My-MacBook-Pro', owners: ['acme'] });
      expect(store.state.nodes.map(n => n.nodeId)).toEqual(['My-MacBook-Pro']);
      // The keep-alive hint names the same default-derived id.
      expect(out['next']).toBe(`phm node beat --node My-MacBook-Pro --session ${out['session']} --watch`);
    } finally { vi.restoreAllMocks(); }
  });
  it('an explicit --node still wins over the hostname default', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, hostname: () => 'My-MacBook-Pro', providerLanes: () => [] });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ nodeId: 'laptop' });
      expect(store.state.nodes.map(n => n.nodeId)).toEqual(['laptop']);
    } finally { vi.restoreAllMocks(); }
  });
  it('a hostname that cannot form a valid id names the cause and the --node fix', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      // '_hidden' sanitizes to itself but fails validId's leading-alphanumeric rule.
      const code = await cmdNodeFleet('join', ['--owner', 'acme', '--json'],
        { store, hostname: () => '_hidden', providerLanes: () => [] });
      expect(code).toBe(2);
      // The refusal names why --node is needed — the hostname default failed —
      // the same cause the pool join's refusal prints, not a bare "add --node".
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join',
        error: { code: 'missing-flag',
          message: expect.stringContaining('hostname cannot form a node id'),
          fix: expect.stringContaining('--node') } });
      expect(store.state.nodes).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });
  it('the SSH endpoint join still requires the worker to name its own node id', () => {
    const f = fixture();
    expect(() => executeNodeFleet('join', ['--owner', 'o'], f.a)).toThrowError(
      expect.objectContaining({ code: 'missing-flag' }));
  });
});

describe('standalone join guide pointer', () => {
  it('the --json join reply names the first-run walkthrough text mode prints', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => null })).toBe(0);
      // `guide` carries the same docs/add-a-computer.md pointer the text
      // answer's closing line prints — a --json consumer, the audience that
      // doc addresses, previously had no field naming it — and `guideUrl`
      // carries that path's fetchable URL, since a scripted join can run on
      // a machine with no clone where the repo-relative path cannot resolve
      // (the same guide/guideUrl pairing fleet.supply-contributor.v1 uses).
      // `contributorFleet` names the planned public enrollment the boundary
      // line's SSH-pool pointer cannot answer for an outside machine — and it
      // carries the same guide/guideUrl pairing every contributor --json
      // surface does, naming the contribution-flow walkthrough
      // (CONTRIBUTE-WITH-AN-AGENT.md) distinct from this reply's own
      // top-level join-walkthrough guide.
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join',
        registry: 'local', guide: 'docs/add-a-computer.md',
        guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md',
        contributorFleet: { command: 'phm node contributor', broker: 'not-deployed',
          workDiscovery: 'phm fleet supply --contributor --json',
          readiness: 'phm node contributor status --json',
          nodeJoin: 'phm node join --owner <scope> --watch',
          guide: 'docs/CONTRIBUTE-WITH-AN-AGENT.md',
          guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md' } });
    } finally { vi.restoreAllMocks(); }
  });
  it('the SSH endpoint join carries no standalone guide — its worker follows the pool docs', () => {
    const f = fixture();
    const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o', '--caps', 'build'], f.a);
    // `guide` is a cmdNodeFleet reply field like `next`/`registry`: the
    // endpoint's join reply goes to a pool worker following AGENT-NETWORK.md,
    // not the standalone add-a-computer.md walkthrough.
    expect(joined).not.toHaveProperty('guide');
    // `contributorFleet` is the same kind of standalone-only annotation: a
    // pool worker already reached shared work through the pool, so the
    // planned public enrollment is not its next step.
    expect(joined).not.toHaveProperty('contributorFleet');
  });
});

describe('join dropped-profile report', () => {
  it('names the owners, caps and slot bound a re-join stops advertising', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', probeAuth: () => 'ok' as const };
      // First join: nothing to drop, so the reply carries no `dropped` key.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,beta',
        '--caps', 'build,gh', '--slots', '2', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('dropped');
      // Past the 30 s node TTL the record is expired; a narrower re-join
      // replaces it wholesale, and the reply names what it dropped plus the
      // re-join that keeps this join's profile and adds the drops back.
      now += 31_000;
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'build', '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ owners: ['acme'], caps: ['build', 'phm-9.9.9'] });
      expect(out).not.toHaveProperty('slots');
      expect(out['dropped']).toEqual({
        owners: ['beta'], caps: ['gh'], slots: 2,
        restore: 'phm node join --node laptop --owner acme,beta --caps build,gh --slots 2 --watch',
      });
      // The stored profile really is the narrower one — the report is honest.
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')).toMatchObject({ owners: ['acme'], caps: ['build', 'phm-9.9.9'] });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.slots).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
  it('prints restore caps in the same sorted order the join reply and stored profile use', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9' };
      // The stored profile sorts caps, so a narrower re-join's new caps would
      // concatenate in front of the dropped ones unsorted (mango,apple,zebra)
      // if the restore did not sort like the owners list and the join reply do.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'zebra,apple', '--json'], deps)).toBe(0);
      now += 31_000;
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'mango', '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['dropped']).toMatchObject({ caps: ['apple', 'zebra'] });
      expect(out['dropped']['restore']).toBe(
        'phm node join --node laptop --owner acme --caps apple,mango,zebra --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('stays silent when nothing was dropped: first join, leave, and identical re-join', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9' };
      const join = (extra: string[] = []) => cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'build', ...extra, '--json'], deps);
      await join(['--slots', '2']);
      // Same profile re-joined after expiry drops nothing.
      now += 31_000;
      await join(['--slots', '2']);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('dropped');
      // A leave removes the record entirely, so the next join has no prior.
      const session = String(JSON.parse(lines.at(-1)!)['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      await join();
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('dropped');
    } finally { vi.restoreAllMocks(); }
  });
  it('never counts the join-managed phm-<version> cap as dropped', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      let version = '1.0.0';
      const deps = { store, now: () => now, phmVersion: () => version };
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'], deps);
      now += 31_000;
      // The build marker rolls over on its own; only real caps count as drops.
      version = '2.0.0';
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'], deps);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['caps']).toEqual(['build', 'phm-2.0.0']);
      expect(out).not.toHaveProperty('dropped');
    } finally { vi.restoreAllMocks(); }
  });
  it('never counts the plan-owned omlx lane caps as dropped or restorable', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const dir = mkdtempSync(join(tmpdir(), 'phm-join-drops-lanes-'));
    const configPath = join(dir, 'local-lanes.json');
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      // An enabled 16 GB arm64 plan advertises omlx + omlx-work; the join merges
      // them exactly like a real `phm node join` on a configured Mac.
      const localLanes = { configPath, totalBytes: () => 16 * 1024 ** 3, platform: 'darwin', arch: 'arm64',
        headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 1 as const }),
        // The cli seam keeps a proven-down endpoint's fix deterministic —
        // no real `omlx --version` spawn on whatever host runs the suite.
        cli: { executable: () => false } };
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', localLanes };
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: true }));
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,mango', '--json'], deps);
      expect(JSON.parse(lines.at(-1)!)['caps']).toEqual(['build', 'mango', 'omlx', 'omlx-work', 'phm-9.9.9']);
      // Past the TTL the lanes config is disabled, so the re-join's plan merges
      // no omlx caps. The dropped report names only the operator cap 'mango' —
      // the plan-owned omlx tiers are re-derived at join, never a --caps restore.
      now += 31_000;
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, enabled: false }));
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'], deps);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['caps']).toEqual(['build', 'phm-9.9.9']);
      expect(out['dropped']).toEqual({ caps: ['mango'],
        restore: 'phm node join --node laptop --owner acme --caps build,mango --watch' });
    } finally { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('joinHintCommand leaves plan-owned omlx lane caps out of the rejoin --caps', () => {
    // The lane plan re-derives omlx caps at every join — standalone merges the
    // plan's set, a pool worker sends its own — so a rejoin hint must not teach
    // carrying them via --caps, the same rule the version marker already follows.
    expect(joinHintCommand('laptop', { owners: ['acme'], caps: ['build', 'omlx', 'omlx-work', 'phm-9.9.9'] }, { watch: true }))
      .toBe('phm node join --node laptop --owner acme --caps build --watch');
  });
  it('prints the drop note and restore command in text mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', probeAuth: () => 'ok' as const };
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,beta', '--caps', 'build,gh', '--json'], deps);
      now += 31_000;
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('drops owner scopes beta; caps gh');
      expect(text).toContain('phm node join --node laptop --owner acme,beta --caps build,gh --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('the SSH endpoint reports the same drops with a pool-shaped restore (no --watch)', () => {
    const f = fixture();
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme,beta', '--caps', 'build,gh', '--slots', '2'], f.a);
    f.advance(101); // past the fixture's 100 ms node TTL
    const out = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], f.a);
    expect(out['dropped']).toEqual({
      owners: ['beta'], caps: ['gh'], slots: 2,
      restore: 'phm node join --node box --owner acme,beta --caps build,gh --slots 2',
    });
  });
  it('a tightened --slots bound is not a drop, and restore keeps the new bound', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', probeAuth: () => 'ok' as const };
      // First join advertises a --slots 4 bound; the expired re-join tightens
      // it to 2 while dropping an owner and a cap. A bound that changed is not
      // a bound that was lost — only an omitted --slots drops the bound — so
      // `dropped` names owners/caps but carries no `slots`, and `restore`
      // re-joins at the NEW bound 2 rather than restoring the old 4.
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,beta',
        '--caps', 'build,gh', '--slots', '4', '--json'], deps);
      now += 31_000;
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'build', '--slots', '2', '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ owners: ['acme'], caps: ['build', 'phm-9.9.9'], slots: 2 });
      expect(out['dropped']).toEqual({
        owners: ['beta'], caps: ['gh'],
        restore: 'phm node join --node laptop --owner acme,beta --caps build,gh --slots 2 --watch',
      });
      // The stored profile really is the tighter one — the report is honest.
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')).toMatchObject({ owners: ['acme'], slots: 2 });
    } finally { vi.restoreAllMocks(); }
  });
});

describe('leave departed-profile report', () => {
  it('names the advertised profile a leave carries away plus the re-join that restores it', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      // providerLanes keeps the closing bare re-join's sign-in probe hermetic.
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', probeAuth: () => 'ok' as const,
        providerLanes: () => [] as string[] };
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,beta',
        '--caps', 'build,gh', '--slots', '2', '--json'], deps);
      const session = String(JSON.parse(lines.at(-1)!)['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ nodeId: 'laptop', left: true });
      // leave removes the record, so joinDrops can never fire on the re-join —
      // the reply names the whole departed profile instead, with the version
      // cap excluded for the same reason dropped.caps excludes it.
      expect(out['departed']).toEqual({
        owners: ['acme', 'beta'], caps: ['build', 'gh'], slots: 2,
        restore: 'phm node join --node laptop --owner acme,beta --caps build,gh --slots 2 --watch',
      });
      // The narrower re-join that follows really has no prior: no dropped report.
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'], deps);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('dropped');
    } finally { vi.restoreAllMocks(); }
  });
  it('prints the departed profile and restore command in text mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', probeAuth: () => 'ok' as const };
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme,beta',
        '--caps', 'build,gh', '--slots', '2'], deps);
      // Text join replies are prose, not JSON — read the session from the store.
      const session = String(store.state.nodes.find(n => n.nodeId === 'laptop')!.session);
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Node laptop left the registry.');
      expect(text).toContain('owner scopes acme, beta');
      expect(text).toContain('caps build, gh');
      expect(text).toContain('the --slots 2 bound');
      expect(text).toContain('phm node join --node laptop --owner acme,beta --caps build,gh --slots 2 --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('reports the departed profile when leave removes an expired record', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9' };
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--caps', 'build', '--json'], deps);
      const session = String(JSON.parse(lines.at(-1)!)['session']);
      now += 31_000; // past the 30 s node TTL — the record is expired but still held
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['left']).toBe(true);
      expect(out['departed']).toMatchObject({ owners: ['acme'], caps: ['build'] });
    } finally { vi.restoreAllMocks(); }
  });
  it('omits caps the version marker alone filled and stays silent on a refused leave', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      // providerLanes stubs the sign-in probe empty so the bare join's
      // advertisement is deterministic on any machine — only the version cap.
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', providerLanes: () => [] as string[] };
      // A bare join in a sign-in-empty store advertises only the version cap:
      // departed names owners and the restore but no caps field at all.
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'], deps);
      const session = String(JSON.parse(lines.at(-1)!)['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['departed']).toEqual({
        owners: ['acme'],
        restore: 'phm node join --node laptop --owner acme --watch',
      });
      // A second leave finds no record: refused, so no departed either.
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      const refused = JSON.parse(lines.at(-1)!);
      expect(refused['left']).toBe(false);
      expect(refused).not.toHaveProperty('departed');
    } finally { vi.restoreAllMocks(); }
  });
  it('omits join-managed local-model caps from the departed profile', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: () => '9.9.9', providerLanes: () => [] as string[] };
      // --caps omlx is honored verbatim at join, but the cap is lane-plan
      // state join re-derives: departed names only what the restore's --caps
      // carries — the same rule dropped.caps follows for joinDrops.
      await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme',
        '--caps', 'build,omlx', '--json'], deps);
      const session = String(JSON.parse(lines.at(-1)!)['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'laptop', '--session', session, '--json'], deps)).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['departed']).toEqual({
        owners: ['acme'], caps: ['build'],
        restore: 'phm node join --node laptop --owner acme --caps build --watch',
      });
    } finally { vi.restoreAllMocks(); }
  });
  it('the SSH endpoint leave reply carries no departed profile — a pool rejoin is not phm node join', () => {
    const f = fixture();
    const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme,beta',
      '--caps', 'build,gh', '--slots', '2'], f.a);
    const out = executeNodeFleet('leave', ['--node', 'box', '--session', String(joined['session'])], f.a);
    expect(out['left']).toBe(true);
    expect(out).not.toHaveProperty('departed');
  });
});

describe('result: read-only owner-scoped outcome', () => {
  const resultArgs = (jobId: string, owner: string) => ['--job', jobId, '--owner', owner];
  const leaseArgs = (claim: { nodeId: string; session: number; jobId: string; token: number; leaderToken: number }, result?: string) =>
    ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken),
      ...(result === undefined ? [] : ['--result', result])];
  function fixtureWithJob() {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'] })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job', { owner: 'o' });
    return { f, worker, claim: f.a.pull(worker)!.claim };
  }
  it('returns a completed job\'s result, executor and completion time without mutating', () => {
    const { f, claim } = fixtureWithJob();
    expect(executeNodeFleet('complete', leaseArgs(claim, 'the answer'), f.a)).toMatchObject({ completed: true });
    const before = f.a.snapshot();
    const out = executeNodeFleet('result', resultArgs('job', 'o'), f.a);
    expect(out).toMatchObject({ jobId: 'job', state: 'completed', result: 'the answer', completedBy: 'worker' });
    expect(out['completedAt']).toBe(before.jobs[0]!.completedAt);
    expect(f.a.snapshot()).toEqual(before);
  });
  it('reports pending and running states, claimedBy for a live claim, and absent honestly', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'] })!;
    f.a.heartbeat(worker);
    f.a.enqueue('waiting', { owner: 'o' });
    f.a.enqueue('foreign', { owner: 'other' });
    expect(executeNodeFleet('result', resultArgs('waiting', 'o'), f.a))
      .toEqual({ jobId: 'waiting', state: 'pending', asOf: 1000, enqueuedAt: 1000 });
    expect(executeNodeFleet('result', resultArgs('ghost', 'o'), f.a)).toEqual({ jobId: 'ghost', state: 'absent', asOf: 1000 });
    // Another owner's job is absent inside this scope and pending inside its
    // own — where no live node serves 'other', the pending read names the fix.
    expect(executeNodeFleet('result', resultArgs('foreign', 'o'), f.a)).toEqual({ jobId: 'foreign', state: 'absent', asOf: 1000 });
    expect(executeNodeFleet('result', resultArgs('foreign', 'other'), f.a))
      .toEqual({ jobId: 'foreign', state: 'pending', asOf: 1000, enqueuedAt: 1000,
        fix: "No live node belongs to owner 'other'. This store knows: o. Run: phm node join --owner other" });
    // Pull the one routable job: running names the node whose live claim can act.
    const claim = f.a.pull(worker)!.claim;
    expect(claim.jobId).toBe('waiting');
    expect(executeNodeFleet('result', resultArgs('waiting', 'o'), f.a))
      .toEqual({ jobId: 'waiting', state: 'running', claimedBy: 'worker', expiresAt: claim.expiresAt, asOf: 1000, enqueuedAt: 1000 });
    // A lapsed claim is fenced: still running, but no live claimant is named.
    // The claim's expiry also makes the job routable again — and with every
    // node expired too, the read names the rejoin that restores the dead
    // record's profile as a taker, not a first join that would drop it.
    f.advance(100);
    expect(executeNodeFleet('result', resultArgs('waiting', 'o'), f.a))
      .toEqual({ jobId: 'waiting', state: 'running', asOf: 1100, enqueuedAt: 1000,
        fix: "No live node belongs to owner 'o'. On worker, rejoin with: phm node join --node worker --owner o" });
  });
  it('names the routing fix only while the job has no taker', () => {
    const f = fixture();
    const worker = f.a.join('worker', { owners: ['o'], caps: ['build'] })!;
    f.a.heartbeat(worker);
    // A cap the live node lacks: the pending read carries the same caps
    // rejoin fix plan and status print.
    f.a.enqueue('stuck', { owner: 'o', requires: ['gh'] });
    expect(executeNodeFleet('result', resultArgs('stuck', 'o'), f.a))
      .toEqual({ jobId: 'stuck', state: 'pending', asOf: 1000, enqueuedAt: 1000,
        fix: "No node owned by 'o' advertises every required cap (gh). gh jobs also need a working gh login on that machine — run 'gh auth login' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok. On worker, leave and rejoin — phm node leave --node worker --session 3; then rejoin with: phm node join --node worker --owner o --caps build,gh" });
    // A job the node can take stays bare — its node will pull it.
    f.a.enqueue('ready', { owner: 'o' });
    expect(executeNodeFleet('result', resultArgs('ready', 'o'), f.a))
      .toEqual({ jobId: 'ready', state: 'pending', asOf: 1000, enqueuedAt: 1000 });
    // Once claimed the read is the claim, not a route.
    const claim = f.a.pull(worker)!.claim;
    expect(claim.jobId).toBe('ready');
    expect(executeNodeFleet('result', resultArgs('ready', 'o'), f.a))
      .toEqual({ jobId: 'ready', state: 'running', claimedBy: 'worker', expiresAt: claim.expiresAt, asOf: 1000, enqueuedAt: 1000 });
    // And a finished job never carries one.
    f.a.complete(claim, 'done');
    const done = executeNodeFleet('result', resultArgs('ready', 'o'), f.a);
    expect(done).toMatchObject({ jobId: 'ready', state: 'completed', result: 'done' });
    expect(done['fix']).toBeUndefined();
  });
  it('marks a producer withdrawal instead of passing it off as node work', () => {
    const f = fixture();
    f.a.enqueue('doomed', { owner: 'o' });
    expect(f.a.withdraw('doomed', 'o')).toEqual({ state: 'withdrawn' });
    expect(executeNodeFleet('result', resultArgs('doomed', 'o'), f.a))
      .toMatchObject({ jobId: 'doomed', state: 'completed', result: 'withdrawn', producerWithdrawn: true });
  });
  it('requires both --job and --owner and refuses nothing else', () => {
    const f = fixture();
    expect(() => executeNodeFleet('result', ['--job', 'j'], f.a)).toThrowError(
      expect.objectContaining({ code: 'missing-flag' }));
    expect(() => executeNodeFleet('result', ['--owner', 'o'], f.a)).toThrowError(
      expect.objectContaining({ code: 'missing-flag' }));
    expect(() => executeNodeFleet('result', ['--job', 'j', '--owner', 'o', '--node', 'x'], f.a)).toThrowError(
      expect.objectContaining({ code: 'unknown-flag' }));
  });
  it('keeps the --json envelope through cmdNodeFleet', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      executeNodeFleet('enqueue', ['--job', 'job', '--owner', 'o'], nodes);
      const pulled = executeNodeFleet('pull', ['--node', 'worker', '--session', String(joined['session'])], nodes);
      const claim = pulled['claim'] as { jobId: string; nodeId: string; session: number; token: number; leaderToken: number };
      executeNodeFleet('complete', ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--result', 'done'], nodes);
      const code = await cmdNodeFleet('result', ['--job', 'job', '--owner', 'o', '--json'], { store });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'result',
        jobId: 'job', state: 'completed', result: 'done', completedBy: 'worker' });
    } finally { vi.restoreAllMocks(); }
  });
  it('prints the lease, task and ready commands on a text pull', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o', '--caps', 'build'], nodes);
      const session = String(joined['session']);
      const taskText = 'Summarize the README in one line.';
      const digest = createHash('sha256').update(taskText).digest('hex');
      executeNodeFleet('enqueue', ['--job', 'task-job', '--owner', 'o', '--pack', 'codex-file',
        '--requires', 'build', '--secrets', 'DEPLOY_KEY',
        '--task-part', taskText, '--task-sha256', `sha256:${digest}`], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', session], { store })).toBe(0);
      const out = lines.at(-1)!;
      const claim = store.state.jobs[0]!.claim!;
      expect(out).toContain('Claimed task-job (owner o; requires build; pack codex-file; secrets DEPLOY_KEY).');
      // A pack is jargon a first-time node has not met: the pull names what an
      // automated runner executes and that this manual node completes with its
      // own result text, so "pack codex-file" never reads as a missing runner.
      expect(out).toContain('Pack codex-file is what an automated runner executes; this node works the job itself — complete --result takes your own text.');
      expect(out).toContain(`Lease token ${claim.token}, leader-token ${claim.leaderToken};`);
      expect(out).toContain('Task:');
      expect(out).toContain(taskText);
      // A job carrying work never reads as a connectivity ping.
      expect(out).not.toContain('connectivity ping');
      const lease = `--job task-job --node worker --session ${session} --token ${claim.token} --leader-token ${claim.leaderToken}`;
      expect(out).toContain('The claim lapses 30 seconds after the last renew');
      expect(out).toContain(`Run: phm node renew ${lease}`);
      // The lease line names the keep-alive form: a job longer than the
      // 30-second claim needs `renew --watch`, which also carries the session.
      expect(out).toContain('add --watch to the renew command below');
      expect(out).toContain(`Done? Run: phm node complete ${lease} --result <text>`);
      // The hand-back verb is named too: a runner that cannot do the job must
      // not have to discover `release` in the guide while the lease ticks down.
      expect(out).toContain(`Cannot run it? Run: phm node release ${lease} (add --decline if this node can never run it)`);
      // Secret names are custody hints, not payloads: the pull says values
      // never transit and the node resolves them locally or declines.
      expect(out).toContain('Secret names only');
      expect(out).toContain('DEPLOY_KEY');
      expect(out).toContain('own custody');
      // Real work outlives the 30-second lease, so the pull names the
      // keep-alive renew form — a one-shot renew alone loses the claim mid-run.
      expect(out).toContain(`Work taking over 30 seconds? Keep the lease and this session alive in a spare terminal: phm node renew ${lease} --watch`);
      // A second pull finds no new job but names the claim this session still
      // holds — "no job" must not read as an idle node.
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', session], { store })).toBe(0);
      expect(lines.at(-1)).toContain('No new job for this node; this node already holds job task-job (lease expires ');
      expect(lines.at(-1)).toContain('Run: phm node plan');
    } finally { vi.restoreAllMocks(); }
  });
  it('names a bare job a connectivity ping on a text pull', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      // A bare enqueue is the documented connectivity ping: no task, no pack.
      executeNodeFleet('enqueue', ['--job', 'ping', '--owner', 'o'], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', String(joined['session'])], { store })).toBe(0);
      const out = lines.at(-1)!;
      expect(out).toContain('Claimed ping (owner o).');
      expect(out).toContain('connectivity ping');
      expect(out).not.toContain('declares secrets');
      expect(out).not.toContain('Task:');
      // The ping still completes through the same lease verbs as real work.
      expect(out).toContain('Done? Run: phm node complete');
      expect(out).toContain('Cannot run it? Run: phm node release');
      // A connectivity ping finishes inside the lease window, so the
      // keep-alive renew hint does not apply to it.
      expect(out).not.toContain('--watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('names a pack job without task text on a text pull', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      // A pack job carries its work in the runner contract, not the record:
      // only codex-file jobs embed task text, so a taskless pack pull must
      // say where the instructions are not instead of implying they exist.
      executeNodeFleet('enqueue', ['--job', 'pack-job', '--owner', 'o', '--pack', 'shell-check'], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', String(joined['session'])], { store })).toBe(0);
      const out = lines.at(-1)!;
      expect(out).toContain('Claimed pack-job (owner o; pack shell-check).');
      expect(out).toContain('carries no task text');
      expect(out).toContain('only codex-file jobs embed instructions');
      expect(out).not.toContain('Task:');
      expect(out).not.toContain('connectivity ping');
      // The way out is the same release hint every pull prints.
      expect(out).toContain('Cannot run it? Run: phm node release');
    } finally { vi.restoreAllMocks(); }
  });
  it('names a pack-only job\'s missing instructions on a text pull', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      // A pack reference carries its name only — no task text crosses the
      // queue — so the pull must say there is nothing to run without the
      // pack's runner instead of leaving the operator guessing.
      executeNodeFleet('enqueue', ['--job', 'pack-job', '--owner', 'o', '--pack', 'pack-fix-1'], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', String(joined['session'])], { store })).toBe(0);
      const out = lines.at(-1)!;
      expect(out).toContain('Claimed pack-job (owner o; pack pack-fix-1).');
      expect(out).toContain('names pack pack-fix-1');
      expect(out).toContain('runner contract outside the job record');
      expect(out).not.toContain('connectivity ping');
      expect(out).not.toContain('Task:');
    } finally { vi.restoreAllMocks(); }
  });
  it('a json pull names the renew --watch keep-alive as next, and an empty pull does not', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      const session = String(joined['session']);
      // A pack makes this real work, so pull's `next` is the renew --watch
      // keep-alive; a connectivity ping (no pack, no task) gets the plain
      // renew instead — node-pull-next.test.ts pins both spellings.
      executeNodeFleet('enqueue', ['--job', 'job', '--owner', 'o', '--pack', 'pack-1'], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', session, '--json'], { store })).toBe(0);
      const pulled = JSON.parse(lines.at(-1)!) as { pulled: boolean; claim: { jobId: string; token: number; leaderToken: number }; next?: string };
      expect(pulled.pulled).toBe(true);
      expect(pulled.next).toBe(`phm node renew --job job --node worker --session ${session}`
        + ` --token ${pulled.claim.token} --leader-token ${pulled.claim.leaderToken} --watch`);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', session, '--json'], { store })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).next).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
  it('names a pack job without task text on a text pull (2)', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'worker', '--owner', 'o'], nodes);
      executeNodeFleet('enqueue', ['--job', 'pack-job', '--owner', 'o', '--pack', 'shell-check'], nodes);
      expect(await cmdNodeFleet('pull', ['--node', 'worker', '--session', String(joined['session'])], { store })).toBe(0);
      const out = lines.at(-1)!;
      expect(out).toContain('Claimed pack-job (owner o; pack shell-check).');
      expect(out).toContain('carries no task text');
      expect(out).toContain('only codex-file jobs embed instructions');
      expect(out).not.toContain('Task:');
      expect(out).not.toContain('connectivity ping');
      expect(out).toContain('Cannot run it? Run: phm node release');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('text output names outcomes in plain words', () => {
  function harness() {
    const store = new MemoryStore();
    let now = 1_000_000;
    const deps = { store, now: () => now,
      // A bare beat self-measures capacity and host stats on this machine; the
      // stub keeps those samples deterministic and off the real probes. The
      // installed-CLI list is the same class: status's installed-clis clause
      // reads it, and these tests assert the rejoin hints it would widen.
      installedClis: () => [] as string[],
      beatSample: {
        measure: () => ({ ramBytes: 16 * 1024 ** 3, slots: 4, held: null }),
        hostStats: () => ({ sampledAtMs: now, uptimeSeconds: 1, load: [1, 1, 1],
          ramTotal: 16 * 1024 ** 3, ramUsed: 8 * 1024 ** 3, diskFree: 100 * 1024 ** 3, cores: [] }),
        now: () => now,
        host: () => 'box',
      } };
    const nodes = () => new DriveNodes(store, { now: () => now });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    return { deps, nodes, lines, advance: (ms: number) => { now += ms; } };
  }
  const last = (lines: string[]) => lines.at(-1)!;
  it('status, enqueue, withdraw, renew, complete and leave say what happened', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // An empty scope says so and prints the join command — the first-run case.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe([
        'Owner scope: acme',
        'No nodes joined in this scope.',
        'No jobs queued in this scope.',
        'Join this computer: phm node join --owner acme --watch',
      ].join('\n'));
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // enqueue names the id and the node the plan routes it to; a duplicate
      // id is a fact, not a failure.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe(`Enqueued j1. Routes to box — pull: phm node pull --node box --session ${session}.`);
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j1 already exists; nothing changed.');
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      // A routed pending job names the node plan assigned it, the same
      // destination the enqueue reply and `phm node plan` report.
      expect(last(lines)).toContain('job j1 pending -> box');
      // Once pulled, status names the node holding the claim.
      const claim = (executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { jobId: string; token: number; leaderToken: number; expiresAt: number });
      const lease = ['--job', 'j1', '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 running (claimed by box)');
      // withdraw on a live claim names who holds it and when that lease lapses.
      expect(await cmdNodeFleet('withdraw', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe(`Job j1 is held by node box (claim lease until ${new Date(claim.expiresAt).toISOString()}); withdraw again once the claim lapses or completes.`);
      // renew prints the expiry as a time; complete a sentence.
      expect(await cmdNodeFleet('renew', lease, deps)).toBe(0);
      expect(last(lines)).toMatch(/^Renewed j1; the lease expires \d{4}-\d{2}-\d{2}T/);
      expect(await cmdNodeFleet('complete', [...lease, '--result', 'done'], deps)).toBe(0);
      expect(last(lines)).toBe(`Completed j1. Run: phm node pull --node box --session ${session} for the next job.`);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 completed by box');
      expect(await cmdNodeFleet('withdraw', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j1 already completed.');
      expect(await cmdNodeFleet('withdraw', ['--job', 'j2', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe("Job j2 is absent in this owner scope (unknown id or another owner's job).");
      // A producer withdrawal reads back marked, never as node work.
      executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('withdraw', ['--job', 'j3', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j3 withdrawn: it is terminal and can never run again.');
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j3 completed (withdrawn by the producer)');
      // A lapsed claim drops the claimant from the status line.
      executeNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme'], nodes());
      const j4Claim = executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as { expiresAt: number };
      // result names the live claimant and that claim's lease expiry — the
      // same "retry after T" withdraw's held reports — while status keeps its
      // one-word claimant.
      expect(await cmdNodeFleet('result', ['--job', 'j4', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe(`job j4: running (claimed by box, lease until ${new Date(j4Claim.expiresAt).toISOString()})`);
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j4 running (no live claim)');
      // A lapsed claim reads the same on result: still running, but no live
      // claimant is named — and with the node's session expired too, the read
      // names the rejoin that restores the dead record's profile, --watch
      // included, rather than a first join that would silently narrow it.
      expect(await cmdNodeFleet('result', ['--job', 'j4', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe("job j4: running (no live claim) — No live node belongs to owner 'acme'. On box, rejoin with: phm node join --node box --owner acme --watch");
      // leave names the live session on a refusal, then succeeds.
      const live = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe(`Node box was not left; it is live as session ${live}. Run: phm node leave --node box --session ${live}`);
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', live], deps)).toBe(0);
      expect(last(lines)).toBe('Node box left the registry. Its advertised profile (owner scopes acme) left with it — re-join with the same advertisement:\n  phm node join --node box --owner acme --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('status names a multi-scope --owner as scopes, not one literal "a,b" scope', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // An empty multi-scope read pluralizes the header and the empty lines,
      // while the rejoin hint keeps the canonical comma-joined --owner value.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme,beta'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme,beta'], deps)).toBe(0);
      expect(last(lines).split('\n')[0]).toBe('Owner scopes: acme, beta');
      // Scopes the store does not know still pluralize; the known-scope
      // correction and the rejoin hint are unchanged.
      expect(await cmdNodeFleet('status', ['--owner', 'x,y'], deps)).toBe(0);
      expect(last(lines)).toBe([
        'Owner scopes: x, y',
        'No nodes joined in these scopes.',
        'No jobs queued in these scopes.',
        'This store knows: acme, beta — none of the requested scopes have nodes or jobs here.',
        'Join this computer: phm node join --owner x,y --watch',
      ].join('\n'));
    } finally { vi.restoreAllMocks(); }
  });
  it('complete names the pull that asks for the next job', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const claim = executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { token: number; leaderToken: number };
      const lease = ['--job', 'j1', '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      // The --json reply carries the same next command the text line prints, so
      // an agent driving the loop reads it without parsing prose.
      expect(await cmdNodeFleet('complete', [...lease, '--result', 'done', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'complete', jobId: 'j1', completed: true,
        next: `phm node pull --node box --session ${session}` });
    } finally { vi.restoreAllMocks(); }
  });
  it('a declined release names the pull for the next job; a plain release does not', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      for (const id of ['j1', 'j2', 'j3', 'j4']) executeNodeFleet('enqueue', ['--job', id, '--owner', 'acme'], nodes());
      const claim = () => executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { jobId: string; token: number; leaderToken: number };
      const lease = (c: { jobId: string; token: number; leaderToken: number }) =>
        ['--job', c.jobId, '--node', 'box', '--session', session,
          '--token', String(c.token), '--leader-token', String(c.leaderToken)];
      // A declined release fences this session from the job, so the pull it
      // names can only return different work — the same guarantee complete's
      // next relies on. The --json reply carries it like complete's does.
      const declinedJson = claim();
      expect(await cmdNodeFleet('release', [...lease(declinedJson), '--decline', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'release', jobId: declinedJson.jobId,
        released: true, declined: true, next: `phm node pull --node box --session ${session}` });
      // The text line names the same pull.
      const declinedText = claim();
      expect(await cmdNodeFleet('release', [...lease(declinedText), '--decline'], deps)).toBe(0);
      expect(last(lines)).toBe(`Released ${declinedText.jobId}; it is pending again and this session will not be offered it. Run: phm node pull --node box --session ${session} for the next job.`);
      // A plain release leaves its job routable to this session — a pull could
      // hand the same job straight back — so it names no next, json or text.
      const plainJson = claim();
      expect(await cmdNodeFleet('release', [...lease(plainJson), '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!).next).toBeUndefined();
      const plainText = claim();
      expect(await cmdNodeFleet('release', lease(plainText), deps)).toBe(0);
      expect(last(lines)).toBe(`Released ${plainText.jobId}; it is pending again.`);
    } finally { vi.restoreAllMocks(); }
  });
  it('withdraw --json names the live claim holder and lease expiry on held', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const claim = executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { expiresAt: number };
      // held is the one withdraw answer an owner acts on — it must say who
      // holds the claim and when that lease lapses, not just that it is held.
      expect(await cmdNodeFleet('withdraw', ['--job', 'j1', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'withdraw', jobId: 'j1', state: 'held',
        claimedBy: 'box', expiresAt: claim.expiresAt });
    } finally { vi.restoreAllMocks(); }
  });
  it('leave under a wrong session on an expired record names the dead session and its leave', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      advance(31_000); // past the 30 s node TTL: the record stays, expired
      // Every sibling verb names the rejoin on a dead session; leave names
      // the dead session itself and the leave command that matches it.
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', '999999'], deps)).toBe(0);
      expect(last(lines)).toBe(`Node box was not left; its session ${session} expired. Run: phm node leave --node box --session ${session}`);
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('Node box left the registry. Its advertised profile (owner scopes acme) left with it — re-join with the same advertisement:\n  phm node join --node box --owner acme --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('leave on an id the store never held marks the reply noRecord, text and json', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // A real leave removes the record, so the next leave for that id lands
      // in the same no-record case as an id that never joined — both must say
      // so rather than implying a session the store cannot prove.
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('Node box left the registry. Its advertised profile (owner scopes acme) left with it — re-join with the same advertisement:\n  phm node join --node box --owner acme --watch');
      for (const id of ['box', 'never-joined']) {
        expect(await cmdNodeFleet('leave', ['--node', id, '--session', '1'], deps)).toBe(0);
        expect(last(lines)).toBe(`Node ${id} was not left; this store holds no record for it (it never joined here, or it left and its record was removed).`);
        expect(await cmdNodeFleet('leave', ['--node', id, '--session', '1', '--json'], deps)).toBe(0);
        expect(JSON.parse(last(lines))).toMatchObject({ command: 'leave', nodeId: id, left: false, noRecord: true });
      }
    } finally { vi.restoreAllMocks(); }
  });
  it('status and result name how long a pending job has waited', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      // The JSON view carries the raw facts: the read's own clock and the
      // job's enqueue time, both epoch ms like every other node timestamp.
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { asOf: number; jobs: { enqueuedAt?: number }[] };
      expect(view.asOf).toBe(1_000_000);
      expect(view.jobs[0]?.enqueuedAt).toBe(1_000_000);
      // A job enqueued moments ago carries no annotation — there is no wait
      // to name yet, so the line stays bare.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 pending');
      expect(last(lines)).not.toContain('job j1 pending (enqueued');
      // Text measures the wait against that same clock — never Date.now —
      // so the annotation cannot disagree with the state it describes.
      advance(5 * 60_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 pending (enqueued 5 min ago)');
      expect(await cmdNodeFleet('result', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1: pending (enqueued 5 min ago)');
      // The read-back JSON carries the same pair.
      expect(await cmdNodeFleet('result', ['--job', 'j1', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ state: 'pending', asOf: 1_300_000, enqueuedAt: 1_000_000 });
      // Days scale past the hour boundary.
      advance(3 * 24 * 60 * 60_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 pending (enqueued 3 days ago)');
      // A job written before the field existed has no timestamp: the line
      // stays bare rather than inventing an age, and the read still parses.
      deps.store.state.jobs.push({ id: 'old1', state: 'pending', owner: 'acme' });
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job old1 pending');
      expect(last(lines)).not.toContain('job old1 pending (enqueued');
      // parseState accepts the new field and still rejects a malformed one.
      const withAge = { ...emptyState(), jobs: [{ id: 'j', state: 'pending', owner: 'o', enqueuedAt: 42 }] };
      expect(parseState(withAge).jobs[0]?.enqueuedAt).toBe(42);
      expect(() => parseState({ ...emptyState(), jobs: [{ id: 'j', state: 'pending', owner: 'o', enqueuedAt: 'soon' }] })).toThrow('Invalid');
      expect(() => parseState({ ...emptyState(), jobs: [{ id: 'j', state: 'pending', owner: 'o', enqueuedAt: -1 }] })).toThrow('Invalid');
    } finally { vi.restoreAllMocks(); }
  });
  it('enqueue names the stored spec when a retry conflicts on the job id', async () => {
    const { deps, nodes, lines } = harness();
    try {
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], nodes());
      // An identical retry is still the plain idempotent answer — and the JSON
      // now carries the stored job's state for consumers that want it.
      expect(executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], nodes()))
        .toMatchObject({ enqueued: false, existing: { state: 'pending', owner: 'acme', differs: [] } });
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j1 already exists; nothing changed.');
      // Flag order and repeats carry no meaning — the same spec, no diff.
      expect(executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build,build'], nodes()))
        .toMatchObject({ enqueued: false, existing: { differs: [] } });
      // A corrected flag is not silently swallowed: the reply names the field
      // and both sides, and text says ids are single-use.
      const conflict = executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'quantum,gh'], nodes());
      expect(conflict).toMatchObject({ enqueued: false, existing: {
        state: 'pending', owner: 'acme',
        differs: [{ field: 'requires', queued: 'build', requested: 'gh,quantum' }] } });
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'quantum'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j1 already exists — pending under owner acme — spec differs: requires (queued build; requested quantum). Job ids are single-use — pick a new id for different work.');
      // A different owner scope collides on the same global id — the stored
      // owner is named so the producer sees whose job holds the id.
      const other = executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'bob'], nodes());
      expect(other).toMatchObject({ enqueued: false, existing: { owner: 'acme',
        differs: expect.arrayContaining([{ field: 'owner', queued: 'acme', requested: 'bob' }]) } });
      // Multi-field conflicts list each field once, in canonical order.
      const multi = executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'gh',
        '--pack', 'pack-fix', '--secrets', 'DEPLOY_KEY'], nodes()) as { existing: { differs: { field: string }[] } };
      expect(multi.existing.differs.map(d => d.field)).toEqual(['requires', 'pack', 'secrets']);
      // An embedded task conflicts by digest — the reply shows prefixes, never text.
      const taskText = 'Summarize the README in one line.';
      const digest = createHash('sha256').update(taskText).digest('hex');
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--pack', 'codex-file',
        '--task-part', taskText, '--task-sha256', `sha256:${digest}`], nodes());
      const otherTask = 'Write a sonnet about queues.';
      const otherDigest = createHash('sha256').update(otherTask).digest('hex');
      const taskConflict = executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--pack', 'codex-file',
        '--task-part', otherTask, '--task-sha256', `sha256:${otherDigest}`], nodes());
      expect(taskConflict).toMatchObject({ enqueued: false, existing: { differs: [
        { field: 'task', queued: `embedded ${digest.slice(0, 12)}`, requested: `embedded ${otherDigest.slice(0, 12)}` }] } });
      expect(JSON.stringify(taskConflict)).not.toContain(taskText);
      expect(JSON.stringify(taskConflict)).not.toContain(otherTask);
      // A finished job's id stays reserved; even an identical retry says so.
      // j1 and j2 are withdrawn first so the pull below claims j3, not them.
      executeNodeFleet('withdraw', ['--job', 'j1', '--owner', 'acme'], nodes());
      executeNodeFleet('withdraw', ['--job', 'j2', '--owner', 'acme'], nodes());
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme'], nodes());
      const claim = executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
        { jobId: string; token: number; leaderToken: number };
      executeNodeFleet('complete', ['--job', 'j3', '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--result', 'done'], nodes());
      expect(executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme'], nodes()))
        .toMatchObject({ enqueued: false, existing: { state: 'completed', differs: [] } });
      expect(await cmdNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j3 already exists and is completed; job ids are single-use — pick a new id for different work.');
      // A producer withdrawal reads the same way — terminal, id still reserved.
      executeNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme'], nodes());
      executeNodeFleet('withdraw', ['--job', 'j4', '--owner', 'acme'], nodes());
      expect(executeNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme', '--requires', 'gh'], nodes()))
        .toMatchObject({ enqueued: false, existing: { state: 'completed', producerWithdrawn: true,
          differs: [{ field: 'requires', queued: '(none)', requested: 'gh' }] } });
      expect(await cmdNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme', '--requires', 'gh'], deps)).toBe(0);
      expect(last(lines)).toBe('Job j4 already exists — completed (withdrawn by the producer) under owner acme — spec differs: requires (queued (none); requested gh). Job ids are single-use — pick a new id for different work.');
    } finally { vi.restoreAllMocks(); }
  });
  it('enqueue names the node or the fix that will take the job', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // No live node in the scope: the first enqueue already prints the same
      // join fix `phm node plan` would — standalone --watch keep-alive included
      // — instead of a bare "Enqueued" that hides the dead end until a plan.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe("Enqueued j1. No live node belongs to owner 'acme'. Run: phm node join --owner acme --watch");
      // --json carries the same assignment as a route object for machine callers.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--requires', 'gh', '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'enqueue', jobId: 'j2', enqueued: true,
        route: { nodeId: null, fix: expect.stringContaining('phm node join --owner acme --caps gh --watch') } });
      // A live node that lacks the required cap gets the caps rejoin fix, not a
      // silent enqueue; a job it can take names the node it routes to.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes());
      expect(await cmdNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme', '--requires', 'gh'], deps)).toBe(0);
      expect(last(lines)).toBe("Enqueued j3. No node owned by 'acme' advertises every required cap (gh). gh jobs also need a working gh login on that machine — run 'gh auth login' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok. On box, leave and rejoin — phm node leave --node box --session 1; then rejoin with: phm node join --node box --owner acme --caps build,gh --watch");
      expect(await cmdNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme', '--requires', 'build'], deps)).toBe(0);
      expect(last(lines)).toBe('Enqueued j4. Routes to box — pull: phm node pull --node box --session 1.');
      expect(await cmdNodeFleet('enqueue', ['--job', 'j5', '--owner', 'acme', '--requires', 'build', '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'enqueue', jobId: 'j5', enqueued: true,
        route: { nodeId: 'box' } });
      // An idempotent retry is enqueued:false — no route field: the stored job
      // may already be claimed or finished, where a fresh assignment misleads.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme', '--requires', 'build', '--json'], deps)).toBe(0);
      const retry = JSON.parse(last(lines));
      expect(retry).toMatchObject({ command: 'enqueue', jobId: 'j4', enqueued: false });
      expect(retry).not.toHaveProperty('route');
    } finally { vi.restoreAllMocks(); }
  });
  it('enqueue names the likely spelling of a near-miss --requires cap', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // --requires is the same open cap namespace --caps advertises: a
      // near-miss queues a job that routes only to a node advertising the
      // misspelling, and cap names are open so the enqueue stands as typed —
      // capSuggestions is the same advice-only map the join reply carries.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme',
        '--requires', 'gkemini,codx', '--json'], deps)).toBe(0);
      const out = JSON.parse(last(lines));
      expect(out).toMatchObject({ command: 'enqueue', jobId: 'j1', enqueued: true,
        capSuggestions: { gkemini: 'gemini', codx: 'codex' } });
      // The stored spec is unchanged — the suggestion never rewrites the job
      // (requires are stored sorted, the same canonical order spec diffs use).
      expect(deps.store.state.jobs.find(j => j.id === 'j1')?.requires).toEqual(['codx', 'gkemini']);
      // Text mode names each pair and the single-use-id remedy: the stored
      // requires cannot change, so the correction is a new job id.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme',
        '--requires', 'gkemini'], deps)).toBe(0);
      const text = last(lines);
      expect(text).toContain("'gkemini' looks like 'gemini'");
      expect(text).toContain('jobs route on exact cap names');
      expect(text).toContain('job ids are single-use');
      // Exact known spellings, custom names and a missing --requires earn no
      // field — the same silence join keeps for non-suspect caps.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme',
        '--requires', 'gemini,build', '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).not.toHaveProperty('capSuggestions');
      expect(await cmdNodeFleet('enqueue', ['--job', 'j4', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).not.toHaveProperty('capSuggestions');
      // A retry is enqueued:false — the stored spec governs routing, so the
      // request's requires earn no suggestion even when they near-miss.
      executeNodeFleet('enqueue', ['--job', 'j5', '--owner', 'acme', '--requires', 'gemini'], nodes());
      expect(await cmdNodeFleet('enqueue', ['--job', 'j5', '--owner', 'acme',
        '--requires', 'gkemini', '--json'], deps)).toBe(0);
      const retry = JSON.parse(last(lines));
      expect(retry).toMatchObject({ enqueued: false });
      expect(retry).not.toHaveProperty('capSuggestions');
    } finally { vi.restoreAllMocks(); }
  });
  it('beat confirms the heartbeat in plain words, naming auth only when probed', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // A bare beat names the node and leadership; no auth was reported.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('Heartbeat recorded for box (leader).');
      // A probed beat adds the reported auth — 'ok' is what gh work routes on.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--probe-auth'],
        { ...deps, probeAuth: () => 'ok' })).toBe(0);
      expect(last(lines)).toBe('Heartbeat recorded for box (leader); auth ok.');
      // --json keeps the bare envelope.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'beat', nodeId: 'box', leader: true });
    } finally { vi.restoreAllMocks(); }
  });
  it('beat names open work that fit this node and points at pull', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // No work yet: the line stays the bare heartbeat.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('Heartbeat recorded for box (leader).');
      // Two in-scope jobs this node can run: the beat names the count — the same
      // `open` an empty pull reports — and the pull that claims it, in text and
      // in the --json envelope a `beat --watch` loop prints each pass.
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe(`Heartbeat recorded for box (leader); 2 open jobs fit this node — phm node pull --node box --session ${session}.`);
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'beat', nodeId: 'box', session: Number(session), open: 2 });
    } finally { vi.restoreAllMocks(); }
  });
  it('beat names fenced work that fit no fence this node satisfies', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes())['session']);
      // Two in-scope jobs this node cannot run — one needs a cap it never
      // advertised, one needs gh auth it has not proven — so the keep-alive
      // line names the fence (and the caps a --caps rejoin could add) instead
      // of reading as an idle node on an empty queue.
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'aider'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--requires', 'gh'], nodes());
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('Heartbeat recorded for box (leader); 2 jobs fenced (caps, auth) — needs aider,gh.');
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'beat', nodeId: 'box',
        fenced: { jobs: 2, caps: 2, auth: 1, declined: 0, capsNeeded: ['aider', 'gh'] } });
    } finally { vi.restoreAllMocks(); }
  });
  it('beat --json reports the session deadline it just renewed', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // expiresAt is the session's new deadline in epoch ms — the same
      // convention renew/complete use — so a beater outside `beat --watch`
      // learns when its next beat must land instead of meeting session-expired.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      const reply = JSON.parse(last(lines));
      expect(reply).toMatchObject({ command: 'beat', nodeId: 'box', leader: true });
      expect(reply['expiresAt']).toBe(1_000_000 + 30_000);
      // A later beat reports the correspondingly later deadline.
      advance(5_000);
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(JSON.parse(last(lines))['expiresAt']).toBe(1_005_000 + 30_000);
      // The heartbeat primitive returns the same stored deadline.
      const nodeSession = nodes().join('other', { owners: ['acme'] })!;
      const beat = nodes().heartbeat(nodeSession)!;
      expect(beat.expiresAt).toBe(1_005_000 + 30_000);
      expect(nodes().snapshot().nodes.find(n => n.nodeId === 'other')!.expiresAt).toBe(beat.expiresAt);
    } finally { vi.restoreAllMocks(); }
  });
  it('leave names the running jobs it fences in plain words', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes());
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', session], deps)).toBe(0);
      // The claim's lease is still live, so the departure strands j1 until it
      // expires — the line names the job and when it routes again.
      expect(last(lines)).toMatch(/^Node box left the registry\. 1 running job\(s\) it held \(j1\) stay fenced until their leases expire \(\d{4}-\d{2}-\d{2}T/);
      expect(last(lines)).toContain('they route again after.');
      // A leave holding no claims keeps the fenced sentence bare but still
      // names the departed profile — the record is gone either way.
      const again = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      expect(await cmdNodeFleet('leave', ['--node', 'box', '--session', again], deps)).toBe(0);
      expect(last(lines)).toBe('Node box left the registry. Its advertised profile (owner scopes acme) left with it — re-join with the same advertisement:\n  phm node join --node box --owner acme --watch');
    } finally { vi.restoreAllMocks(); }
  });
  it('status names why a waiting job has no taker', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // No live node at all: the pending job carries the same fix plan prints.
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain("job j1 pending — No live node belongs to owner 'acme'. Run: phm node join --owner acme");
      // A live node that lacks the job's cap gets the caps fix; jobs the node
      // can take name it as their route — the same destination plan reports.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--requires', 'gh'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'acme', '--requires', 'build'], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const jobLines = last(lines).split('\n').filter(l => l.startsWith('job '));
      expect(jobLines).toContain('job j1 pending -> box');
      expect(jobLines).toContain("job j2 pending requires=gh — No node owned by 'acme' advertises every required cap (gh). gh jobs also need a working gh login on that machine — run 'gh auth login' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok. On box, leave and rejoin — phm node leave --node box --session 1; then rejoin with: phm node join --node box --owner acme --caps build,gh --watch");
      expect(jobLines).toContain('job j3 pending requires=build -> box');
      // list renders the same annotations.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain("job j2 pending requires=gh — No node owned by 'acme' advertises every required cap (gh)");
    } finally { vi.restoreAllMocks(); }
  });
  it('result names why a pending job has no taker', async () => {
    const { deps, nodes, lines } = harness();
    try {
      // No live node at all: the pending read carries the same fix plan prints.
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('result', ['--job', 'j1', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe("job j1: pending — No live node belongs to owner 'acme'. Run: phm node join --owner acme --watch");
      // A job a live node can take stays bare — its node will pull it.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], nodes());
      expect(await cmdNodeFleet('result', ['--job', 'j2', '--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toBe('job j2: pending');
    } finally { vi.restoreAllMocks(); }
  });
  it('status names each node\'s advertised slots and last measured hold', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // No slot report yet: unbounded, never a fabricated number.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain(`node box live session=${session} usage=unknown auth=unknown slots=unbounded`);
      // A measured capacity beat reports its slot bound; a ready sample shows no hold.
      const ready = { hostId: 'box.local', ramBytes: 17_179_869_184, slots: 4, held: null, sampledAtMs: 1_000 };
      executeNodeFleet('beat', ['--node', 'box', '--session', session, '--capacity', JSON.stringify(ready)], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('slots=4');
      expect(last(lines)).not.toContain('held=');
      // A held sample reads slots=0 with the measured reason, and list agrees.
      const held = { ...ready, slots: 0, held: 'memory-pressure' };
      executeNodeFleet('beat', ['--node', 'box', '--session', session, '--capacity', JSON.stringify(held)], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('slots=0 held=memory-pressure');
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('slots=0 held=memory-pressure');
      // Once the session dies the hold is stale measured state, the same class
      // slotsBound already drops for the expired line: the node reads its
      // advertised profile bound and no current `held=` verdict — a dead
      // session measures nothing, so `held=memory-pressure` beside
      // `slots=unbounded` would claim an admission hold the record cannot
      // prove. --json keeps the raw capacity field for consumers to date.
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const expired = last(lines).split('\n').find(l => l.startsWith('node box ')) ?? '';
      expect(expired).toContain('node box expired');
      expect(expired).toContain('slots=unbounded');
      expect(expired).not.toContain('held=');
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { nodes: { nodeId: string; live: boolean; capacity?: { held?: string | null } }[] };
      expect(view.nodes.find(n => n.nodeId === 'box')).toMatchObject({ live: false, capacity: { held: 'memory-pressure' } });
    } finally { vi.restoreAllMocks(); }
  });
  it('status names each node\'s open-work count, bounded to the read\'s scope', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // 'box' serves two scopes; 'solo' serves only acme.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme,ops'], nodes());
      executeNodeFleet('join', ['--node', 'solo', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--requires', 'gh'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j3', '--owner', 'ops'], nodes());
      // j1 fits both acme nodes; j2 is fenced on the gh cap and auth no node
      // advertised; j3 is ops work an acme read must not count. The count is
      // eligibility, not assignment — j1 routes to one node yet both fit it.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      let out = last(lines);
      expect(out).toMatch(/node box[^\n]* open=1/);
      expect(out).toMatch(/node solo[^\n]* open=1/);
      // An ops-scoped read shows only 'box' and counts only ops work — the
      // acme queue's depth never leaks across the owner boundary.
      expect(await cmdNodeFleet('status', ['--owner', 'ops'], deps)).toBe(0);
      out = last(lines);
      expect(out).not.toContain('node solo');
      expect(out).toMatch(/node box[^\n]* open=1/);
      // A read spanning both scopes counts each node's whole fit set.
      expect(await cmdNodeFleet('status', ['--owner', 'acme,ops'], deps)).toBe(0);
      out = last(lines);
      expect(out).toMatch(/node box[^\n]* open=2/);
      expect(out).toMatch(/node solo[^\n]* open=1/);
      // --json carries the same count per node.
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { nodes: { nodeId: string; openJobs?: number }[] };
      expect(view.nodes.map(n => [n.nodeId, n.openJobs])).toEqual([['box', 1], ['solo', 1]]);
      // The count is eligibility, not liveness: an expired node still reports
      // the work its profile could claim once it rejoins.
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toMatch(/node box expired[^\n]* open=1/);
      // A pool witness's jobs claim through the pool worker, not `phm node
      // pull` — the field stays absent rather than read as an all-clear.
      (deps.store as MemoryStore).state.pool = { primary: 'primary', backup: 'backup', active: 'primary', epoch: 1, heartbeatAt: 1_000 };
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const pooled = JSON.parse(last(lines)) as { nodes: { nodeId: string; openJobs?: number }[] };
      expect(pooled.nodes.length).toBeGreaterThan(0);
      for (const n of pooled.nodes) expect(n).not.toHaveProperty('openJobs');
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).not.toContain('open=');
    } finally { vi.restoreAllMocks(); }
  });
  it('status names the rejoin command for each expired node, restoring its full profile', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // A live node carries no hint; the expired one names the exact rejoin.
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes());
      executeNodeFleet('join', ['--node', 'old', '--owner', 'acme,ops', '--caps', 'gh', '--slots', '2'], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).not.toContain('rejoin:');
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      expect(out).toContain('node box expired');
      expect(out).toContain('node old expired');
      // The hint restores the last advertised profile — owners outside the
      // queried scope included — so a rejoin never silently downgrades it.
      expect(out).toContain('rejoin: phm node join --node box --owner acme --caps build');
      expect(out).toContain('rejoin: phm node join --node old --owner acme,ops --caps gh --slots 2');
      // list renders the same hints; --json stays the bare scoped view.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('rejoin: phm node join --node old --owner acme,ops');
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { nodes: { nodeId: string; live: boolean }[] };
      // --json keeps the scoped view: expired nodes stay visible via live:false,
      // and no rejoin text leaks into the envelope.
      expect(view.nodes.map(n => [n.nodeId, n.live])).toEqual([['box', false], ['old', false]]);
      expect(last(lines)).not.toContain('rejoin:');
    } finally { vi.restoreAllMocks(); }
  });
  it('status rejoin hints restore the joined --slots bound, not a measured beat sample', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // 'old' joined --slots 4; 'new' joined unbounded. A measured capacity
      // beat then advertises what each machine can really run — a memory
      // hold on 'old' (slots 0) and a 3-slot offer on 'new' — moving the
      // live `slots` away from the durable bound the rejoin must restore.
      const oldJoin = executeNodeFleet('join', ['--node', 'old', '--owner', 'acme', '--slots', '4'], nodes());
      const newJoin = executeNodeFleet('join', ['--node', 'new', '--owner', 'acme'], nodes());
      const sample = (hostId: string, slots: number, held: string | null) => JSON.stringify(
        { hostId, ramBytes: 17_179_869_184, slots, held, sampledAtMs: 1_000_000 });
      executeNodeFleet('beat', ['--node', 'old', '--session', String(oldJoin['session']),
        '--capacity', sample('old.local', 0, 'memory-pressure')], nodes());
      executeNodeFleet('beat', ['--node', 'new', '--session', String(newJoin['session']),
        '--capacity', sample('new.local', 3, null)], nodes());
      // While the sessions live, status reports each node's effective slots —
      // the hold's zero and the measured three — the admission bound in force
      // right now.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const live = last(lines);
      expect(live.split('\n').find(l => l.startsWith('node old '))).toContain('slots=0');
      expect(live.split('\n').find(l => l.startsWith('node new '))).toContain('slots=3');
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      const oldLine = out.split('\n').find(l => l.startsWith('node old ')) ?? '';
      const newLine = out.split('\n').find(l => l.startsWith('node new ')) ?? '';
      // Once the sessions expire their effective bounds are stale measured
      // state — a hold's zero and a capacity sample — so the line names the
      // advertised profile bound a rejoin restores instead: the operator's
      // --slots 4 for 'old', and unbounded for 'new' whose join declared none.
      // A sample's number must never be pinned as the node's bound once the
      // session is dead, the same rule the rejoin command already follows.
      expect(oldLine).toContain('node old expired');
      expect(oldLine).toContain('slots=4');
      expect(oldLine).not.toContain('slots=0');
      expect(oldLine).toContain('rejoin: phm node join --node old --owner acme --slots 4 --watch');
      expect(newLine).toContain('node new expired');
      expect(newLine).toContain('slots=unbounded');
      expect(newLine).not.toContain('slots=3');
      expect(newLine).toContain('rejoin: phm node join --node new --owner acme --watch');
      expect(out).not.toContain('rejoin: phm node join --node new --owner acme --slots');
      expect(out).not.toContain('rejoin: phm node join --node old --owner acme --slots 0');
    } finally { vi.restoreAllMocks(); }
  });
  it('status rejoin hints add the caps this node\'s fenced jobs need', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // 'box' advertises build only; two queued jobs need caps it lacks, so
      // they fence on caps. Once the session expires the node row reports the
      // fence beside the rejoin — the one command must carry the needed caps
      // or the operator rejoins twice (once for the session, once for caps).
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes());
      executeNodeFleet('enqueue', ['--job', 'jc', '--owner', 'acme', '--requires', 'codex'], nodes());
      executeNodeFleet('enqueue', ['--job', 'jg', '--owner', 'acme', '--requires', 'gemini'], nodes());
      advance(31_000);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      expect(out).toContain('node box expired');
      expect(out).toContain('fenced=2 (caps) needs codex,gemini');
      // The rejoin restores the advertised profile AND the caps the fenced
      // jobs need — one join --watch brings the session and the work back.
      expect(out).toContain('rejoin: phm node join --node box --owner acme --caps build,codex,gemini --watch');
      // list renders the same widened hint.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('rejoin: phm node join --node box --owner acme --caps build,codex,gemini');
      // --json stays the bare scoped view — no rejoin text leaks into it.
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      expect(last(lines)).not.toContain('rejoin:');
    } finally { vi.restoreAllMocks(); }
  });
  it('an empty pull names this node\'s own hold in plain words', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      // No bound and no hold: the plain no-job line is unchanged.
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('No job for this node. Run: phm node plan');
      // An advertised zero bound says so; a measured hold names its reason.
      executeNodeFleet('beat', ['--node', 'box', '--session', session, '--slots', '0'], nodes());
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('No job for this node; this node advertises zero job slots. Run: phm node plan');
      const held = { hostId: 'box.local', ramBytes: 17_179_869_184, slots: 0, held: 'memory-pressure', sampledAtMs: 1_000 };
      executeNodeFleet('beat', ['--node', 'box', '--session', session, '--capacity', JSON.stringify(held)], nodes());
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('No job for this node; this node is held (memory pressure). Run: phm node plan');
    } finally { vi.restoreAllMocks(); }
  });
  it('an empty pull counts open work that routed to other nodes', async () => {
    const { deps, nodes, lines } = harness();
    try {
      executeNodeFleet('join', ['--node', 'aaa', '--owner', 'acme'], nodes());
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      // 'aaa' sorts first at equal load and takes the job; 'box' hears the count.
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toBe('No job for this node; 1 open job fit this node but routed to other nodes or wait on a free slot. Run: phm node plan');
    } finally { vi.restoreAllMocks(); }
  });
  it('an empty pull names the jobs this session still holds', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes());
      // One live claim: "no job" would read as idle, so the line leads with
      // "No new job" and names the held job and its lease expiry.
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      expect(last(lines)).toMatch(/^No new job for this node; this node already holds job j1 \(lease expires \d{4}-\d{2}-\d{2}T/);
      expect(last(lines)).toContain('. Run: phm node plan');
      // A second claim joins the report; held claims never count as open work.
      executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], nodes());
      executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes());
      expect(await cmdNodeFleet('pull', ['--node', 'box', '--session', session], deps)).toBe(0);
      const out = last(lines);
      expect(out).toMatch(/^No new job for this node; this node already holds 2 jobs \(j1 until \d{4}-\d{2}-\d{2}T/);
      expect(out).toContain('j2 until ');
      expect(out).not.toContain('routed to other nodes');
    } finally { vi.restoreAllMocks(); }
  });
  it('release hands a claim back in plain words, and --decline bars this session', async () => {
    const { deps, nodes, lines } = harness();
    try {
      const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
      const pullLease = () => {
        const claim = (executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes())['claim'] as
          { jobId: string; token: number; leaderToken: number });
        return ['--job', claim.jobId, '--node', 'box', '--session', session,
          '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const first = pullLease();
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 running (claimed by box)');
      // A plain release returns the job to pending at once — no 30 s lease wait —
      // and this session may pull it again.
      expect(await cmdNodeFleet('release', first, deps)).toBe(0);
      expect(last(lines)).toBe('Released j1; it is pending again.');
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('job j1 pending');
      const second = pullLease();
      expect(second[1]).toBe('j1');
      // --decline keeps the job pending but bars this session from it again,
      // and names the pull for the next job — the declined job is fenced from
      // this session, so that pull can only return different work.
      expect(await cmdNodeFleet('release', [...second, '--decline'], deps)).toBe(0);
      expect(last(lines)).toBe(`Released j1; it is pending again and this session will not be offered it. Run: phm node pull --node box --session ${session} for the next job.`);
      expect(await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const routes = (JSON.parse(last(lines)) as { routes: { jobId: string; nodeId: string | null; fix?: string }[] }).routes;
      expect(routes.find(r => r.jobId === 'j1')).toMatchObject({ nodeId: null });
      expect(routes.find(r => r.jobId === 'j1')!.fix).toContain('released');
      // The dead claim cannot be released a second time: lease-lost, exit 1.
      expect(await cmdNodeFleet('release', [...second, '--json'], deps)).toBe(1);
      expect(JSON.parse(last(lines))).toMatchObject({ command: 'release',
        error: { code: 'lease-lost' } });
    } finally { vi.restoreAllMocks(); }
  });
  it('release keeps the --json envelope and reaches the verb through cmdNode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes);
      const session = String(joined['session']);
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes);
      const claim = (executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes)['claim'] as
        { jobId: string; token: number; leaderToken: number });
      const lease = ['--job', claim.jobId, '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      const code = await cmdNodeFleet('release', [...lease, '--decline', '--json'], { store });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'release',
        jobId: 'j1', released: true, declined: true });
      // The dispatcher lists release as a fleet verb: a bare call reaches the
      // verb's own flag check instead of the unknown-command refusal.
      const { cmdNode } = await import('../src/cli/node.js');
      expect(await cmdNode(['release', '--json'])).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'release',
        error: { code: 'missing-flag' } });
    } finally { vi.restoreAllMocks(); }
  });
  it('status names each node\'s phm-build drift and points at self-update', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const deps = { store, phmVersion: () => '9.9.9' };
      // executeNodeFleet joins bypass the CLI's version stamping, so caps carry
      // exactly the build each node claims: behind, current, ahead, unreported.
      executeNodeFleet('join', ['--node', 'old', '--owner', 'acme', '--caps', 'build,phm-1.0.0'], nodes);
      executeNodeFleet('join', ['--node', 'new', '--owner', 'acme', '--caps', 'build,phm-9.9.9'], nodes);
      executeNodeFleet('join', ['--node', 'ahead', '--owner', 'acme', '--caps', 'build,phm-99.0.0'], nodes);
      executeNodeFleet('join', ['--node', 'bare', '--owner', 'acme', '--caps', 'build'], nodes);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      const nodeLine = (id: string) => out.split('\n').find(l => l.startsWith(`node ${id} `))!;
      // Non-current builds annotate; the version itself stays in caps.
      expect(nodeLine('old')).toContain('caps=build,phm-1.0.0 phm=behind');
      expect(nodeLine('new')).toContain('caps=build,phm-9.9.9');
      expect(nodeLine('new')).not.toContain('phm=');
      expect(nodeLine('ahead')).toContain('phm=ahead');
      expect(nodeLine('bare')).toContain('phm=unreported');
      // behind and unreported are drift: the footer names the plan command.
      expect(out).toContain('phm node self-update --owner acme');
      // list renders the same annotations; --json stays the bare scoped view.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('phm=behind');
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      expect(last(lines)).not.toContain('phm=behind');
    } finally { vi.restoreAllMocks(); }
  });
  it('status names a node whose caps carry no work lane', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const deps = { store, phmVersion: () => '9.9.9' };
      // A bare community join advertises only the phm-<version> build stamp:
      // caps= keeps the raw advertisement, and the work-lane verdict — the
      // same one the join reply, `phm nodes` and contributor status give —
      // rides the line so the stamp never reads as a lane the node serves.
      executeNodeFleet('join', ['--node', 'pin', '--owner', 'acme', '--caps', 'phm-9.9.9'], nodes);
      executeNodeFleet('join', ['--node', 'worker', '--owner', 'acme', '--caps', 'codex,phm-9.9.9'], nodes);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      const nodeLine = (id: string) => out.split('\n').find(l => l.startsWith(`node ${id} `))!;
      expect(nodeLine('pin')).toContain('caps=phm-9.9.9 — no work lanes: only jobs with no --requires route here');
      expect(nodeLine('worker')).toContain('caps=codex,phm-9.9.9');
      expect(nodeLine('worker')).not.toContain('no work lanes');
      // list renders the same clause; --json stays the bare scoped view.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('no work lanes');
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      expect(last(lines)).not.toContain('no work lanes');
    } finally { vi.restoreAllMocks(); }
  });
  it('status reports each node\'s fenced complement beside openJobs', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const deps = { store, phmVersion: () => '9.9.9' };
      // worker advertises 'build' only: 'fits' is open work, 'needs-gh' is
      // fenced on the gh cap (and its auth fence), 'needs-aider' on aider and
      // 'needs-build' on a phm-<version> marker — the same fence kinds an
      // empty pull breaks down.
      executeNodeFleet('join', ['--node', 'worker', '--owner', 'acme', '--caps', 'build'], nodes);
      executeNodeFleet('enqueue', ['--job', 'fits', '--owner', 'acme', '--requires', 'build'], nodes);
      executeNodeFleet('enqueue', ['--job', 'needs-gh', '--owner', 'acme', '--requires', 'gh'], nodes);
      executeNodeFleet('enqueue', ['--job', 'needs-aider', '--owner', 'acme', '--requires', 'aider,build'], nodes);
      executeNodeFleet('enqueue', ['--job', 'needs-build', '--owner', 'acme', '--requires', 'phm-99.0.0'], nodes);
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { nodes: { nodeId: string; openJobs?: number;
        fenced?: { jobs: number; caps: number; auth: number; declined: number; capsNeeded: string[]; capsVersion?: string[] } }[] };
      const worker = view.nodes.find(n => n.nodeId === 'worker')!;
      expect(worker.openJobs).toBe(1);
      // jobs counts fenced jobs; caps/auth count fence kinds (needs-gh carries
      // both); capsNeeded unions the addable caps, drops the version marker no
      // --caps list can advertise onto capsVersion — the pull fenced rule.
      expect(worker.fenced).toEqual({ jobs: 3, caps: 3, auth: 1, declined: 0,
        capsNeeded: ['aider', 'gh'], capsVersion: ['phm-99.0.0'] });
      // Text mode names the count, the fence kinds, the caps a rejoin adds and
      // the build the version fence waits on.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('open=1 — fenced=3 (caps, auth) needs aider,gh; build caps phm-99.0.0 — `phm node self-update`');
      // --json stays the bare scoped view: the fenced block rides the node.
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('fenced=3');
    } finally { vi.restoreAllMocks(); }
  });
  it('status rolls live nodes\' routerSlots into one fleet line', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const deps = { store, phmVersion: () => '9.9.9' };
      // Two live nodes; one routable pending job reserves a slot on the node
      // that advertises its cap. running stays 0 — nothing is claimed — and
      // reserved counts the planned route, the same routerSlots the per-node
      // --json rows carry.
      executeNodeFleet('join', ['--node', 'worker', '--owner', 'acme', '--caps', 'build'], nodes);
      executeNodeFleet('join', ['--node', 'helper', '--owner', 'acme', '--caps', 'build'], nodes);
      executeNodeFleet('enqueue', ['--job', 'fits', '--owner', 'acme', '--requires', 'build'], nodes);
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('fleet: 2 live nodes, 0 running, 1 reserved');
      // --json stays the per-node view: the rollup is a text convenience, not
      // a new field a consumer must parse.
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const view = JSON.parse(last(lines)) as { nodes: { nodeId: string }[] };
      expect(view.nodes.map(n => n.nodeId)).toEqual(['helper', 'worker']);
      expect(view).not.toHaveProperty('fleet');
    } finally { vi.restoreAllMocks(); }
  });
  it('status omits the fleet line when no live node reports routerSlots', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: () => '9.9.9' };
      // An empty scope prints the join hint and no fleet line — `0 running`
      // would read as a measured idle fleet rather than the unjoined state it
      // actually is.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(last(lines)).toContain('No nodes joined in this scope.');
      expect(last(lines)).not.toContain('fleet:');
    } finally { vi.restoreAllMocks(); }
  });
  it('status fleet line counts only live nodes — an expired session adds no capacity', async () => {
    const { deps, nodes, lines, advance } = harness();
    try {
      // 'old' joins, then its session lapses; 'new' joins after and stays
      // live. The fleet rollup must count only 'new': a dead session holds no
      // claims and is no route target, so reading it as live capacity would
      // overstate how much of the fleet can work right now.
      executeNodeFleet('join', ['--node', 'old', '--owner', 'acme', '--caps', 'build'], nodes());
      advance(31_000);
      executeNodeFleet('join', ['--node', 'new', '--owner', 'acme', '--caps', 'build'], nodes());
      // A job only the live node can take reserves a slot on it; the expired
      // record is no bridge candidate, so it contributes neither a live count
      // nor a reservation.
      executeNodeFleet('enqueue', ['--job', 'fits', '--owner', 'acme', '--requires', 'build'], nodes());
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const out = last(lines);
      expect(out).toContain('node old expired');
      expect(out).toContain('node new live');
      expect(out).toContain('fleet: 1 live node, 0 running, 1 reserved');
    } finally { vi.restoreAllMocks(); }
  });
  it('status keeps the self-update owner placeholder for a multi-scope view', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      executeNodeFleet('join', ['--node', 'old', '--owner', 'acme,ops', '--caps', 'build,phm-1.0.0'], nodes);
      const deps = { store, phmVersion: () => '9.9.9' };
      expect(await cmdNodeFleet('status', ['--owner', 'acme,ops'], deps)).toBe(0);
      // self-update accepts one --owner scope, so the hint keeps the placeholder
      // rather than silently checking only the first scope.
      expect(last(lines)).toContain('phm node self-update --owner <scope>');
    } finally { vi.restoreAllMocks(); }
  });
});

describe('beat --capacity sample honesty', () => {
  const beatArgs = (session: number, capacity?: string) =>
    ['--node', 'laptop', '--session', String(session), ...(capacity === undefined ? [] : ['--capacity', capacity])];
  const sample = { hostId: 'laptop.local', ramBytes: 17_179_869_184, slots: 4, held: null, sampledAtMs: 1_000 };
  function failure(fn: () => unknown): { code?: string; message?: string; fix?: string; exit?: number } {
    try { fn(); } catch (e) { return e as { code?: string; message?: string; fix?: string; exit?: number }; }
    throw new Error('expected the verb to refuse');
  }
  it('refuses a malformed or wrong-shaped --capacity as usage, never a store failure', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    for (const bad of ['not json', 'null', '[]', '{"hostId":"x"}', JSON.stringify({ ...sample, extra: 1 })]) {
      const err = failure(() => executeNodeFleet('beat', beatArgs(worker.session, bad), f.a));
      expect(err).toMatchObject({ code: 'bad-capacity', exit: 2 });
      expect(err.fix).toContain('phm node measure');
      expect(err.fix).toContain('--slots 0');
    }
  });
  it('reads an empty --capacity as no sample — the $(phm node measure) paste when measure exits 1', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 4 })!;
    // `phm node measure` exits 1 without printing on a hold the sample cannot
    // express, so `--capacity "$(phm node measure)"` arrives as an empty value.
    // Like the optional list flags, empty means absent: the beat lands without
    // touching capacity or the advertised slot bound — never a bad-capacity
    // refusal that would drop the keep-alive beat.
    for (const args of [
      beatArgs(worker.session, ''),
      ['--node', 'laptop', '--session', String(worker.session), '--capacity='],
    ]) {
      expect(executeNodeFleet('beat', args, f.a)).toMatchObject({ nodeId: 'laptop' });
      const node = f.a.snapshot().nodes.find(n => n.nodeId === 'laptop')!;
      expect(node.capacity).toBeUndefined();
      expect(node.slots).toBe(4);
    }
    // A whitespace-only value is not the empty paste: it stays a usage error.
    const err = failure(() => executeNodeFleet('beat', beatArgs(worker.session, ' '), f.a));
    expect(err).toMatchObject({ code: 'bad-capacity', exit: 2 });
  });
  it('the --json envelope names --capacity instead of the store', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'], nodes);
      const code = await cmdNodeFleet('beat', beatArgs(joined['session'] as number, 'not json').concat('--json'),
        { store, probeAuth: () => 'unknown',
          beatSample: { hostStats: () => ({ sampledAtMs: 1_000, uptimeSeconds: 1, load: [1, 1, 1],
            ramTotal: 16 * 1024 ** 3, ramUsed: 8 * 1024 ** 3, diskFree: 100 * 1024 ** 3, cores: [] }) } });
      expect(code).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'beat',
        error: { code: 'bad-capacity', fix: expect.stringContaining('phm node measure') } });
    } finally { vi.restoreAllMocks(); }
  });
  it('records a measured sample so the node reports its slots', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    expect(executeNodeFleet('beat', beatArgs(worker.session, JSON.stringify(sample)), f.a))
      .toMatchObject({ nodeId: 'laptop', leader: true });
    const node = f.a.snapshot().nodes.find(n => n.nodeId === 'laptop')!;
    expect(node.capacity).toEqual(sample);
    expect(node.slots).toBe(4);
  });
  it('accepts the `phm node measure --json` envelope and records its sample', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    // measure --json wraps the sample in its command envelope; the documented
    // --capacity paste is the bare sample, but the --json spelling carries the
    // same object under `capacity` and must feed the beat identically.
    const envelope = JSON.stringify({ schemaVersion: 1, command: 'measure', capacity: sample });
    expect(executeNodeFleet('beat', beatArgs(worker.session, envelope), f.a))
      .toMatchObject({ nodeId: 'laptop', leader: true });
    const node = f.a.snapshot().nodes.find(n => n.nodeId === 'laptop')!;
    expect(node.capacity).toEqual(sample);
    expect(node.slots).toBe(4);
  });
  it('still refuses a measure envelope with an invalid sample, and other commands\' envelopes', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    const badSample = JSON.stringify({ schemaVersion: 1, command: 'measure', capacity: { hostId: 'x' } });
    const otherCommand = JSON.stringify({ schemaVersion: 1, command: 'status', capacity: sample });
    for (const bad of [badSample, otherCommand]) {
      const err = failure(() => executeNodeFleet('beat', beatArgs(worker.session, bad), f.a));
      expect(err).toMatchObject({ code: 'bad-capacity', exit: 2 });
      expect(err.fix).toContain('phm node measure');
      expect(err.fix).toContain('--slots 0');
    }
  });
});

describe('bare beat self-measurement', () => {
  const GIB = 1024 ** 3;
  const cap = { ramBytes: 16 * GIB, slots: 4, held: null };
  const stats = { sampledAtMs: 1_000, uptimeSeconds: 1, load: [1, 1, 1],
    ramTotal: 16 * GIB, ramUsed: 8 * GIB, diskFree: 100 * GIB, cores: [] };
  // nodeBeatCapacity over `cap` with host 'box' and now 1_000.
  const sample = { hostId: 'box', ramBytes: 16 * GIB, slots: 4, held: null, sampledAtMs: 1_000 };

  function rig(over: Partial<NonNullable<NodeFleetDeps['beatSample']>> = {}) {
    const store = new MemoryStore();
    const now = 1_000_000;
    const deps: NodeFleetDeps = { store, now: () => now,
      beatSample: { measure: () => cap, hostStats: () => stats, now: () => 1_000, host: () => 'box', ...over } };
    const nodes = () => new DriveNodes(store, { now: () => now });
    const session = String(executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes())['session']);
    const node = () => store.state.nodes.find(n => n.nodeId === 'box')!;
    const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});
    return { deps, nodes, session, node, quiet };
  }

  it('a bare beat reports this machine\'s measured capacity and host stats', async () => {
    const { deps, session, node, quiet } = rig();
    quiet();
    try {
      // No --capacity/--host-stats/--slots: the paced beat measures this machine
      // itself, the same fresh samples beat --watch sends each pass.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(node().capacity).toEqual(sample);
      expect(node().hostStats).toEqual(stats);
      expect(node().slots).toBe(4);
    } finally { vi.restoreAllMocks(); }
  });

  it('a caller-supplied --capacity or --host-stats wins and skips that probe', async () => {
    const measure = vi.fn(() => cap);
    const hostStats = vi.fn(() => stats);
    const { deps, session, node, quiet } = rig({ measure, hostStats });
    quiet();
    try {
      const pinned = { ...sample, slots: 2, hostId: 'pinned' };
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session,
        '--capacity', JSON.stringify(pinned), '--host-stats', JSON.stringify(stats), '--json'], deps)).toBe(0);
      expect(measure).not.toHaveBeenCalled();
      expect(hostStats).not.toHaveBeenCalled();
      expect(node().capacity).toEqual(pinned);
      expect(node().slots).toBe(2);
      expect(node().hostStats).toEqual(stats);
    } finally { vi.restoreAllMocks(); }
  });

  it('a failed measurement omits the flag — the node reads unknown, never a guess', async () => {
    const { deps, session, node, quiet } = rig({
      measure: () => { throw new Error('denied'); },
      hostStats: () => stats });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(node().capacity).toBeUndefined();
      expect(node().slots).toBeUndefined();
      // Host stats are independent: a failed capacity probe does not silence them.
      expect(node().hostStats).toEqual(stats);
    } finally { vi.restoreAllMocks(); }
  });

  it('an unreportable hold still advertises --slots 0 so the node holds admission', async () => {
    const { deps, session, node, quiet } = rig({
      measure: () => ({ ramBytes: 16 * GIB, slots: 0, held: 'cpu-pressure' }) });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(node().capacity).toBeUndefined();
      expect(node().slots).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('an empty --capacity/--host-stats pins no sample — the beat self-measures like a bare beat', async () => {
    // `phm node measure` exits 1 without printing on a hold the sample cannot
    // express, so `--capacity "$(phm node measure)"` arrives empty. Empty pins
    // nothing: counting it as supplied would suppress the fresh measurement
    // and leave the node reporting no capacity where a bare beat reports one.
    for (const args of [
      ['--capacity', ''],
      ['--capacity='],
      ['--host-stats', ''],
      ['--capacity', '', '--host-stats='],
    ]) {
      const { deps, session, node, quiet } = rig();
      quiet();
      try {
        expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, ...args, '--json'], deps)).toBe(0);
        expect(node().capacity).toEqual(sample);
        expect(node().hostStats).toEqual(stats);
      } finally { vi.restoreAllMocks(); }
    }
  });

  it('an empty --capacity on an unreportable hold still advertises --slots 0', async () => {
    const { deps, session, node, quiet } = rig({
      measure: () => ({ ramBytes: 16 * GIB, slots: 0, held: 'cpu-pressure' }) });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--capacity', '', '--json'], deps)).toBe(0);
      expect(node().capacity).toBeUndefined();
      expect(node().slots).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('a caller --slots still wins over the held-node zero when --capacity is the empty paste', async () => {
    const { deps, session, node, quiet } = rig({
      measure: () => ({ ramBytes: 16 * GIB, slots: 0, held: 'cpu-pressure' }) });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session,
        '--capacity', '', '--slots', '4', '--json'], deps)).toBe(0);
      expect(node().capacity).toBeUndefined();
      expect(node().slots).toBe(4);
    } finally { vi.restoreAllMocks(); }
  });

  it('a bare beat self-reports --usage as live claims over the measured slot budget', async () => {
    // The pool worker's formula: activeClaims / capacity.slots in permille.
    // cap.slots is 4, so 3 claims report 750 — planRoutes' load ranking sees
    // this standalone node's real utilization instead of usage=unknown.
    const claims = vi.fn(() => 3);
    const { deps, session, node, quiet } = rig({ claims });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(node().usage).toBe(750);
      expect(claims).toHaveBeenCalledWith('box', Number(session), 1_000);
    } finally { vi.restoreAllMocks(); }
  });

  it('caps the derived --usage at 1000 and omits it when claims read null', async () => {
    const { deps, session, node, quiet } = rig({ claims: () => 40 });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
      expect(node().usage).toBe(1000);
    } finally { vi.restoreAllMocks(); }

    const second = rig({ claims: () => null });
    second.quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', second.session, '--json'], second.deps)).toBe(0);
      expect(second.node().usage).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('an explicit --usage wins and a pinned --capacity derives nothing', async () => {
    const claims = vi.fn(() => 3);
    const { deps, session, node, quiet } = rig({ claims });
    quiet();
    try {
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session,
        '--usage', '500', '--json'], deps)).toBe(0);
      expect(claims).not.toHaveBeenCalled();
      expect(node().usage).toBe(500);

      // A pinned --capacity skips this beat's measurement, so there is no
      // fresh slot budget to divide by — the flag stays off rather than
      // guessing against a caller-supplied bound.
      expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session,
        '--capacity', JSON.stringify({ ...sample, slots: 2, hostId: 'pinned' }), '--json'], deps)).toBe(0);
      expect(claims).not.toHaveBeenCalled();
      // The earlier explicit report persists — heartbeat keeps the last
      // reported usage when a beat omits the flag, the store's contract.
      expect(node().usage).toBe(500);
    } finally { vi.restoreAllMocks(); }
  });

  it('a failed measurement or a held node derives no --usage', async () => {
    for (const measure of [
      () => { throw new Error('denied'); },
      () => ({ ramBytes: 16 * GIB, slots: 0, held: 'cpu-pressure' as const }),
    ]) {
      const claims = vi.fn(() => 3);
      const { deps, session, node, quiet } = rig({ measure, claims });
      quiet();
      try {
        expect(await cmdNodeFleet('beat', ['--node', 'box', '--session', session, '--json'], deps)).toBe(0);
        expect(claims).not.toHaveBeenCalled();
        expect(node().usage).toBeUndefined();
      } finally { vi.restoreAllMocks(); }
    }
  });
});

describe('join --slots bound persistence', () => {
  const cap = (slots: number, held: 'memory-pressure' | null = null, sampledAtMs = 1_000) =>
    ({ hostId: 'laptop', ramBytes: 16 * 1024 ** 3, slots, held, sampledAtMs });
  const stored = (f: ReturnType<typeof fixture>, id: string) =>
    f.store.state.nodes.find(n => n.nodeId === id)!;

  it('a joined --slots 0 hold is not lifted by a measured beat', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 0 })!;
    // The documented "0 holds admission" bound must survive the fresh capacity
    // sample every paced beat attaches — before the bound was durable state the
    // next measured beat silently advertised the machine's slot count instead.
    f.a.heartbeat(worker, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(0);
    expect(stored(f, 'laptop').slotsBound).toBe(0);
  });

  it('a joined --slots bound caps every measured beat, not just the first', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 2 })!;
    f.a.heartbeat(worker, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(2);
    // A later, roomier sample still cannot lift the bound.
    f.a.heartbeat(worker, { capacity: cap(6) });
    expect(stored(f, 'laptop').slots).toBe(2);
    expect(stored(f, 'laptop').slotsBound).toBe(2);
  });

  it('a joined bound above the measured offer advertises the measured ceiling', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 8 })!;
    f.a.heartbeat(worker, { capacity: cap(4) });
    // min(bound, measured): the operator cap never over-commits the host.
    expect(stored(f, 'laptop').slots).toBe(4);
    expect(stored(f, 'laptop').slotsBound).toBe(8);
  });

  it('an unbounded join still advertises the measured sample unchanged', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    f.a.heartbeat(worker, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(4);
    expect(stored(f, 'laptop').slotsBound).toBeUndefined();
  });

  it('a measured hold zeroes a bounded node and recovery returns to the bound', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 2 })!;
    f.a.heartbeat(worker, { capacity: cap(0, 'memory-pressure') });
    expect(stored(f, 'laptop').slots).toBe(0);
    // The bound itself is not consumed by the transient hold.
    expect(stored(f, 'laptop').slotsBound).toBe(2);
    f.a.heartbeat(worker, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(2);
  });

  it('a beat --slots is per-beat and never rewrites the joined bound', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 2 })!;
    f.a.heartbeat(worker, { slots: 5 });
    expect(stored(f, 'laptop').slots).toBe(5);
    expect(stored(f, 'laptop').slotsBound).toBe(2);
    // The next measured beat re-caps at the joined bound, not the transient 5.
    f.a.heartbeat(worker, { capacity: cap(9) });
    expect(stored(f, 'laptop').slots).toBe(2);
  });

  it('the --slots 0 an unreportable hold sends cannot pin an unbounded node held', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    // beat --watch sends --slots 0 (no --capacity) for cpu-*/host-slots-* holds.
    // It is measured incapacity for that beat only, never a durable bound.
    f.a.heartbeat(worker, { slots: 0 });
    expect(stored(f, 'laptop').slots).toBe(0);
    expect(stored(f, 'laptop').slotsBound).toBeUndefined();
    f.a.heartbeat(worker, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(4);
  });

  it('nodeProfile restores the joined bound, not the measured-capped slots', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'], slots: 8 })!;
    f.a.heartbeat(worker, { capacity: cap(4) });
    // slots advertises 4 (measured ceiling) but the profile bound is 8 — a
    // rejoin must restore 8, not freeze the sample's 4 as the operator bound.
    expect(stored(f, 'laptop').slots).toBe(4);
    expect(f.a.nodeProfile('laptop')).toMatchObject({ slots: 8 });
    f.advance(200);
    const session = f.a.rejoin('laptop', f.a.nodeProfile('laptop')!)!;
    expect(session).not.toBeNull();
    expect(stored(f, 'laptop').slotsBound).toBe(8);
    f.a.heartbeat({ nodeId: 'laptop', session: session! }, { capacity: cap(4) });
    expect(stored(f, 'laptop').slots).toBe(4);
  });
});

describe('fleet flag value validation', () => {
  function failure(fn: () => unknown): { code?: string; message?: string; fix?: string; exit?: number } {
    try { fn(); } catch (e) { return e as { code?: string; message?: string; fix?: string; exit?: number }; }
    throw new Error('expected the verb to refuse');
  }
  const run = (verb: string, args: string[], f = fixture()) =>
    failure(() => executeNodeFleet(verb, args, f.a));
  it('refuses malformed ids on every verb that takes one, as usage', () => {
    const f = fixture();
    const worker = f.a.join('laptop', { owners: ['acme'] })!;
    const lease = ['--job', 'j1', '--node', 'laptop', '--session', String(worker.session), '--token', '1', '--leader-token', '1'];
    for (const [verb, args] of [
      ['join', ['--node', 'bad id', '--owner', 'acme']],
      ['beat', ['--node', 'bad id', '--session', '1']],
      ['pull', ['--node', 'bad id', '--session', '1']],
      ['leave', ['--node', 'bad id', '--session', '1']],
      ['enqueue', ['--job', 'bad id', '--owner', 'acme']],
      ['withdraw', ['--job', 'j1', '--owner', 'bad id']],
      ['result', ['--job', 'j1', '--owner', 'bad id']],
      ['renew', [...lease.slice(0, 3), 'bad id', ...lease.slice(4)]],
      ['complete', [...lease.slice(0, 3), 'bad id', ...lease.slice(4), '--result', 'x']],
      ['release', [...lease.slice(0, 3), 'bad id', ...lease.slice(4)]],
    ] as const) {
      const err = run(verb, [...args], f);
      expect(err, `${verb} ${args.join(' ')}`).toMatchObject({ code: expect.stringMatching(/^bad-(node|job|owner)$/), exit: 2 });
      expect(err.fix).toContain('phm node --help');
    }
  });
  it('keeps owner scope a list on join/status/plan but a single scope on enqueue/withdraw/result', () => {
    const f = fixture();
    // join, status and plan accept a comma list of scopes — plan's is the
    // same read filter view() already takes, so a multi-scope node previews
    // exactly its scopes with one command.
    expect(executeNodeFleet('join', ['--node', 'multi', '--owner', 'acme,ops', '--caps', 'build,gh'], f.a))
      .toMatchObject({ owners: ['acme', 'ops'] });
    expect(executeNodeFleet('status', ['--owner', 'acme,ops'], f.a)).toHaveProperty('owners');
    expect(executeNodeFleet('plan', ['--owner', 'acme,ops'], f.a)).toHaveProperty('routes');
    // enqueue, withdraw and result name one job in one scope: a comma list
    // is a malformed value there, never a silent empty plan or scope.
    for (const [verb, args] of [
      ['enqueue', ['--job', 'j1', '--owner', 'acme,ops']],
      ['withdraw', ['--job', 'j1', '--owner', 'acme,ops']],
      ['result', ['--job', 'j1', '--owner', 'acme,ops']],
    ] as const) {
      expect(run(verb, [...args], f), verb).toMatchObject({ code: 'bad-owner', exit: 2 });
    }
    // An empty or all-invalid list is refused on every list verb, plan
    // included — an explicit --owner that names no scope is bad usage,
    // never a silently widened preview.
    for (const args of [['--owner', ''], ['--owner', ' , '], ['--owner', 'acme,,bad id']]) {
      expect(run('status', args, f), args.join(' ')).toMatchObject({ code: 'bad-owner', exit: 2 });
      expect(run('join', ['--node', 'n2', ...args], f), args.join(' ')).toMatchObject({ code: 'bad-owner', exit: 2 });
      expect(run('plan', args, f), args.join(' ')).toMatchObject({ code: 'bad-owner', exit: 2 });
    }
  });
  it('refuses malformed caps, packs and secret names on enqueue and join', () => {
    const f = fixture();
    for (const [verb, args, code] of [
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', 'Build'], 'bad-caps'],
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', 'ok,bad cap'], 'bad-caps'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'GH'], 'bad-requires'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--pack', 'Bad Pack'], 'bad-pack'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--secrets', 'deploy_key'], 'bad-secrets'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--secrets', 'DEPLOY_KEY,sk-live-value'], 'bad-secrets'],
    ] as const) {
      expect(run(verb, [...args], f), `${verb} ${args.join(' ')}`).toMatchObject({ code, exit: 2 });
    }
    // Nothing was recorded by the refused calls.
    expect(f.a.snapshot().nodes.map(n => n.nodeId)).not.toContain('n1');
    expect(f.a.snapshot().jobs).toEqual([]);
  });
  it('refuses a comma list with an empty entry instead of silently dropping it', () => {
    const f = fixture();
    // A trailing, leading or doubled comma used to filter down to the valid
    // entries, narrowing what the node advertised or what a job required
    // without saying so — the same stray-comma refusal org join's --lane makes.
    for (const [verb, args, code] of [
      ['join', ['--node', 'n1', '--owner', 'acme,'], 'bad-owner'],
      ['join', ['--node', 'n1', '--owner', 'acme,,ops'], 'bad-owner'],
      ['join', ['--node', 'n1', '--owner', ',acme'], 'bad-owner'],
      ['status', ['--owner', 'acme,'], 'bad-owner'],
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', 'build,'], 'bad-caps'],
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', ',build'], 'bad-caps'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build,'], 'bad-requires'],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--secrets', 'KEY_A,'], 'bad-secrets'],
    ] as const) {
      const err = run(verb, [...args], f);
      expect(err, `${verb} ${args.join(' ')}`).toMatchObject({ code, exit: 2 });
      expect(err.message).toContain('empty entry');
      expect(err.fix).toContain('phm node --help');
    }
    // Nothing was recorded by the refused calls.
    expect(f.a.snapshot().nodes.map(n => n.nodeId)).not.toContain('n1');
    expect(f.a.snapshot().jobs).toEqual([]);
    // An absent, all-blank or all-separator list value stays an empty list:
    // the ready-bridge enqueue passes `--requires ''` when a job needs no
    // capability fence, and ',' reads the same way.
    for (const empty of ['', '   ', ',']) {
      expect(executeNodeFleet('enqueue', ['--job', `j-${empty.length}`, '--owner', 'acme', '--requires', empty], f.a))
        .toEqual({ jobId: `j-${empty.length}`, enqueued: true });
    }
    expect(f.a.snapshot().jobs.map(j => j.requires)).toEqual([[], [], []]);
    // A required list still refuses the all-separator value: --owner needs
    // 1-64 ids, so ',' is the list-shape error, not an empty entry.
    expect(run('status', ['--owner', ','], f)).toMatchObject({ code: 'bad-owner', exit: 2 });
  });
  it('prints the help pointer once, at the end, on a composed list fix', () => {
    const f = fixture();
    // needIdList and optCapList each compose two fix sentences that both end
    // in the help pointer; verbatim concatenation read "Run: phm node --help
    // Separate entries …" mid-fix, as if the pointer took arguments.
    for (const [verb, args] of [
      ['join', ['--node', 'n1', '--owner', 'acme,,bad id']],
      ['status', ['--owner', 'acme,,bad id']],
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', 'Build']],
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'GH']],
    ] as const) {
      const err = run(verb, [...args], f);
      expect(err.fix, `${verb} ${args.join(' ')}`).toMatch(/Run: phm node --help$/);
      expect(err.fix!.match(/Run: phm node --help/g), `${verb} ${args.join(' ')}`).toHaveLength(1);
    }
  });
  it('names --secrets when --requires is given a secret NAME', () => {
    const f = fixture();
    // --requires is the flag a contributor reaches for when a job needs a
    // secret NAME; a SCREAMING_SNAKE entry or the fleet market's secrets:NAME
    // spelling is not a capability any node advertises, so the refusal names
    // the sibling --secrets flag instead of only the cap format. The fix keeps
    // the single trailing help pointer the composed list fix guarantees.
    for (const requires of ['AWS_KEY', 'secrets:DEPLOY_KEY', 'build,DB_PASS']) {
      const err = run('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', requires], f);
      expect(err, requires).toMatchObject({ code: 'bad-requires', exit: 2 });
      expect(err.fix, requires).toContain('go in --secrets, not --requires');
      expect(err.fix, requires).toMatch(/Run: phm node --help$/);
    }
    // A short all-caps entry is a capability typo (GH for gh), not a secret
    // name — it keeps the plain cap fix, and join's --caps has no --secrets
    // sibling so it never names one either.
    for (const [verb, args] of [
      ['enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'GH']],
      ['join', ['--node', 'n1', '--owner', 'acme', '--caps', 'AWS_KEY']],
    ] as const) {
      const err = run(verb, [...args], f);
      expect(err.fix, `${verb} ${args.join(' ')}`).not.toContain('--secrets');
    }
  });
  it('names the embedded-task failure instead of the store fix', () => {
    const f = fixture();
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const taskArgs = (pack: string, digest: string, text = 'do the thing') =>
      ['--job', 'j1', '--owner', 'acme', '--pack', pack, '--task-part', text, '--task-sha256', digest];
    const badDigest = run('enqueue', taskArgs('codex-file', 'sha256:xyz'), f);
    expect(badDigest).toMatchObject({ code: 'bad-task-sha256', exit: 2 });
    // The fix names a digest path every supported platform ships — the
    // store-free `phm node task-digest` verb plus sha256sum, not a macOS-only
    // shasum suggestion a Windows contributor cannot run.
    expect(badDigest.fix).toContain('task-digest');
    expect(badDigest.fix).toContain('sha256sum');
    expect(run('enqueue', taskArgs('codex-file', `sha256:${sha('other')}`), f)).toMatchObject({ code: 'bad-task-sha256', exit: 2 });
    expect(run('enqueue', taskArgs('codex-file', `sha256:${sha('   ')}`, '   '), f)).toMatchObject({ code: 'bad-task', exit: 2 });
    // A task without the codex-file pack is a usage error naming --pack, not a
    // masked store refusal.
    expect(run('enqueue', taskArgs('shell-check', `sha256:${sha('do the thing')}`), f)).toMatchObject({ code: 'bad-pack', exit: 2 });
    expect(run('enqueue', taskArgs('codex-file', sha('do the thing')), f)).toMatchObject({ code: 'bad-task-sha256', exit: 2 });
    // The pair is required both ways: codex-file's only input is the embedded
    // task text, so a taskless codex-file job would be claimed but never run —
    // refused as usage before anything is recorded. Other packs stay taskless.
    const taskless = run('enqueue', ['--job', 'j1', '--owner', 'acme', '--pack', 'codex-file'], f);
    expect(taskless).toMatchObject({ code: 'bad-pack', exit: 2 });
    expect(taskless.fix).toContain('--task-part');
    expect(taskless.fix).toContain('--task-file');
    expect(taskless.fix).toContain('task-digest');
    // The half-given pair is the first embedded-task dead end: --task-part
    // alone or --task-sha256 alone must point at the same store-free
    // `phm node task-digest` helper the malformed-digest refusal names, never
    // the bare "Add --task-sha256 <value>" that leaves the digest's source to
    // discover.
    const noDigest = run('enqueue', ['--job', 'j1', '--owner', 'acme', '--pack', 'codex-file', '--task-part', 'do the thing'], f);
    expect(noDigest).toMatchObject({ code: 'missing-flag', exit: 2 });
    expect(noDigest.message).toContain('--task-sha256');
    expect(noDigest.fix).toContain('task-digest');
    const noText = run('enqueue', ['--job', 'j1', '--owner', 'acme', '--pack', 'codex-file', '--task-sha256', `sha256:${sha('do the thing')}`], f);
    expect(noText).toMatchObject({ code: 'missing-flag', exit: 2 });
    expect(noText.message).toContain('--task-part');
    expect(noText.fix).toContain('task-digest');
    expect(executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--pack', 'shell-check'], f.a))
      .toEqual({ jobId: 'j2', enqueued: true });
    // The valid form still enqueues.
    expect(executeNodeFleet('enqueue', taskArgs('codex-file', `sha256:${sha('do the thing')}`), f.a))
      .toEqual({ jobId: 'j1', enqueued: true });
  });
  it('refuses an oversized --result as usage naming the flag, not the masked store failure', () => {
    const f = fixture();
    const worker = f.a.join('solo', { owners: ['o'] })!;
    f.a.heartbeat(worker);
    f.a.enqueue('job', { owner: 'o', requires: [], secrets: [] });
    const claim = f.a.pull(worker)!.claim;
    const leaseArgs = ['--job', claim.jobId, '--node', claim.nodeId, '--session', String(claim.session),
      '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
    // --result is the one free-text flag with a store bound (64 KiB of UTF-8
    // bytes). Over it used to reach DriveNodes.complete's plain
    // 'Invalid drive job result', which the dispatcher showed with the
    // ids/caps/secrets fix and exit 1 — wrong guidance for a size refusal.
    // The byte count is the store's own rule: multi-byte text over the byte
    // bound is refused even when its character count is under it.
    const err = run('complete', [...leaseArgs, '--result', 'x'.repeat(64 * 1024 + 1)], f);
    expect(err).toMatchObject({ code: 'bad-result', exit: 2 });
    expect(err.message).toContain('--result');
    expect(err.message).toContain('65536');
    expect(err.fix).toContain('phm node --help');
    expect(run('complete', [...leaseArgs, '--result', 'é'.repeat(40_000)], f)).toMatchObject({ code: 'bad-result', exit: 2 });
    // The refusal recorded nothing: the job is still claimed and completable.
    expect(f.a.snapshot().jobs[0].state).toBe('running');
    // Exactly at the bound still completes — the store's own check is `>`,
    // and the pre-check must not narrow it.
    expect(executeNodeFleet('complete', [...leaseArgs, '--result', 'x'.repeat(64 * 1024)], f.a))
      .toMatchObject({ completed: true });
  });
  it('keeps the --json envelope on the new usage refusals', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'bad id', '--owner', 'acme', '--json'], { store, providerLanes: () => [] });
      expect(code).toBe(2);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'join',
        error: { code: 'bad-node', fix: expect.stringContaining('phm node --help') } });
      const enqueue = await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme,ops', '--json'], { store });
      expect(enqueue).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error).toMatchObject({ code: 'bad-owner' });
      const taskless = await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--pack', 'codex-file', '--json'], { store });
      expect(taskless).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error).toMatchObject({ code: 'bad-pack' });
      // An oversized complete --result is the same usage refusal end to end:
      // exit 2 with bad-result, never the exit-1 'rejected' the masked store
      // error produced.
      const big = await cmdNodeFleet('complete', ['--job', 'j1', '--node', 'n', '--session', '1',
        '--token', '1', '--leader-token', '1', '--result', 'x'.repeat(70_000), '--json'], { store });
      expect(big).toBe(2);
      expect(JSON.parse(lines.at(-1)!).error).toMatchObject({ code: 'bad-result' });
    } finally { vi.restoreAllMocks(); }
  });
});

describe('standalone store-state error honesty', () => {
  function capture() {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
    return lines;
  }
  function storeDir() {
    return realpathSync(mkdtempSync(join(tmpdir(), 'node-store-state-')));
  }
  // Master names a damaged or schema-invalid file as corrupt; unsafe and
  // over-bound files get the integrity fix. Both name the file, never flags or the lock.
  const STORE_FIX = /nodes\.json (?:failed its integrity checks|is corrupt)/;

  it('names a corrupt nodes.json instead of masking it as an unavailable store', async () => {
    const dir = storeDir();
    const lines = capture();
    try {
      writeFileSync(join(dir, 'nodes.json'), '{not json', { mode: 0o600 });
      const code = await cmdNodeFleet('status', ['--owner', 'acme', '--json'], { store: new LocalNodesStore(dir) });
      expect(code).toBe(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ schemaVersion: 1, command: 'status',
        error: { code: 'rejected', message: 'Drive nodes state file is corrupt' } });
      expect(out.error.fix).toMatch(STORE_FIX);
      expect(out.error.fix).not.toContain('private (0700) directory');
      expect(out.error.fix).not.toContain('Check ids');
    } finally { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });

  it('gives schema-invalid state the file fix, not the flag fix', async () => {
    const dir = storeDir();
    const lines = capture();
    try {
      writeFileSync(join(dir, 'nodes.json'), '{"version":"bogus"}', { mode: 0o600 });
      // A bare join reads this machine's sign-in lanes before it reaches the
      // store; pin them so the case never spawns the host's provider CLIs or
      // real `gh auth status`.
      const code = await cmdNodeFleet('join', ['--owner', 'acme', '--json'], { store: new LocalNodesStore(dir),
        providerLanes: () => [] as string[], probeAuth: () => 'missing' as const });
      expect(code).toBe(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.error).toMatchObject({ code: 'rejected', message: 'Drive nodes state file is corrupt' });
      expect(out.error.fix).toMatch(STORE_FIX);
      expect(out.error.fix).not.toContain('Check ids');
    } finally { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });

  it('names an unsafe nodes.json file instead of the lock fix', async () => {
    const dir = storeDir();
    const lines = capture();
    try {
      // Over the store's 16 MiB bound: unsafe on every platform, where the
      // permission-bit check itself is POSIX-only.
      writeFileSync(join(dir, 'nodes.json'), Buffer.alloc(16 * 1024 * 1024 + 1, 0x20), { mode: 0o600 });
      const code = await cmdNodeFleet('status', ['--owner', 'acme', '--json'], { store: new LocalNodesStore(dir) });
      expect(code).toBe(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.error).toMatchObject({ code: 'rejected', message: 'Unsafe drive nodes state' });
      expect(out.error.fix).toMatch(STORE_FIX);
      expect(out.error.fix).not.toContain('no other process holds its lock');
    } finally { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });

  it('prints the same honest message and fix without --json', async () => {
    const dir = storeDir();
    const lines = capture();
    try {
      writeFileSync(join(dir, 'nodes.json'), 'garbage', { mode: 0o600 });
      const code = await cmdNodeFleet('status', ['--owner', 'acme'], { store: new LocalNodesStore(dir) });
      expect(code).toBe(1);
      expect(lines.at(-1)).toContain('Drive nodes state file is corrupt');
      expect(lines.at(-1)).toMatch(STORE_FIX);
    } finally { rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); }
  });
});
