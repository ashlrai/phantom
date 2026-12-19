import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriveNodes, LocalNodesStore, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { sessionClaims } from '../src/core/drive/nodes/router.js';
import { initializePool } from '../src/core/drive/nodes/pool.js';
import { probeGhAuth, probeGhAuthScopes, probeGhScopes, probeLocalAuth } from '../src/core/drive/nodes/auth-probe.js';
import { emptyState, parseState } from '../src/core/drive/nodes/state.js';
import { localPhmVersion, versionCap } from '../src/core/drive/nodes/phm-version.js';
import { cmdNode } from '../src/cli/node.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

// A bare `phm node beat` now measures this machine's capacity and host stats
// the way `beat --watch` does each pass. These suites assert routing and
// envelopes, not the measured sample, so the beatSample seam returns one fixed
// honest sample — deterministic, and it keeps the real sysctl/vm_stat/df
// probes out of the suite.
const BEAT_SAMPLE = {
  measure: () => ({ ramBytes: 16 * 1024 ** 3, slots: 4, held: null }),
  hostStats: () => ({ sampledAtMs: 1_000, uptimeSeconds: 1, load: [1, 1, 1],
    ramTotal: 16 * 1024 ** 3, ramUsed: 8 * 1024 ** 3, diskFree: 100 * 1024 ** 3, cores: [] }),
  now: () => 1_000_000,
  host: () => 'test-host',
};

function fixture() {
  let now = 1_000;
  const store = new MemoryStore();
  const options = { now: () => now, nodeTtlMs: 100, leaderTtlMs: 20, claimTtlMs: 40 };
  // Separate instances over one store model separate processes on one host.
  const box = new DriveNodes(store, options);
  const mac = new DriveNodes(store, options);
  return { box, mac, store, advance: (ms: number) => { now += ms; } };
}

describe('node router', () => {
  it('routes by caps and live usage, deterministically, with the box as one more node', () => {
    const f = fixture();
    f.box.join('box-coordinator', { owners: ['acme'], caps: ['gh', 'build'] });
    f.mac.join('mac-1', { owners: ['acme'], caps: ['build'] });
    f.box.heartbeat({ nodeId: 'box-coordinator', session: 1 }, { usage: 800, auth: 'ok' });
    f.mac.heartbeat({ nodeId: 'mac-1', session: 2 }, { usage: 100 });
    f.box.enqueue('j-build', { owner: 'acme', requires: ['build'] });
    f.box.enqueue('j-gh', { owner: 'acme', requires: ['gh'] });
    f.box.enqueue('j-gpu', { owner: 'acme', requires: ['gpu'] });
    const plan = f.box.plan();
    expect(plan.map(r => [r.jobId, r.nodeId])).toEqual([['j-build', 'mac-1'], ['j-gh', 'box-coordinator'], ['j-gpu', null]]);
    expect(plan[2]!.fix).toContain('--caps');
    expect(f.mac.plan()).toEqual(plan); // same state, same answer
  });

  it('spreads equal-load jobs instead of piling on one node', () => {
    const f = fixture();
    f.box.join('a', { owners: ['o'] });
    f.mac.join('b', { owners: ['o'] });
    for (const id of ['j1', 'j2', 'j3', 'j4']) f.box.enqueue(id, { owner: 'o' });
    const nodes = f.box.plan().map(r => r.nodeId);
    expect(nodes).toEqual(['a', 'b', 'a', 'b']);
  });

  it('sessionClaims counts one record\'s live claims — null only when no record carries the session', () => {
    const f = fixture();
    const a = f.box.join('n1', { owners: ['o'] })!;
    f.box.enqueue('j1', { owner: 'o' });
    f.box.enqueue('j2', { owner: 'o' });
    expect(f.box.pull(a)).not.toBeNull();
    expect(f.box.pull(a)).not.toBeNull();
    // The count planRoutes charges as load, for the beat's self-reported
    // --usage: two live claims on this exact (nodeId, session) record.
    expect(sessionClaims(f.store.state, 'n1', a.session, 1_000)).toBe(2);
    // A stale session, an unknown node and a claim-expired record all read
    // honestly: no record is null (unknown), a live record with lapsed
    // claims is a real zero — never a guessed load either way.
    expect(sessionClaims(f.store.state, 'n1', a.session + 1, 1_000)).toBeNull();
    expect(sessionClaims(f.store.state, 'ghost', a.session, 1_000)).toBeNull();
    f.advance(50);
    expect(sessionClaims(f.store.state, 'n1', a.session, 1_050)).toBe(0);
  });

  it('requires a live local gh-auth heartbeat for gh jobs and explains the fix', () => {
    const f = fixture();
    const s = f.box.join('n', { owners: ['o'], caps: ['gh'] })!;
    f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
    expect(f.box.plan()[0]).toMatchObject({ nodeId: null, fix: expect.stringContaining('gh auth login') });
    f.box.heartbeat(s, { auth: 'missing' });
    expect(f.box.plan()[0]!.nodeId).toBeNull();
    f.box.heartbeat(s, { auth: 'ok' });
    expect(f.box.plan()[0]!.nodeId).toBe('n');
  });

  it('the gh-auth fix prints a runnable beat command naming the blocked node', () => {
    const f = fixture();
    const s = f.box.join('n', { owners: ['o'], caps: ['gh'] })!;
    f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
    // `phm node beat --probe-auth` alone is a missing-flag error: the fix must
    // carry the node id and live session so a first-run operator or agent can
    // run it verbatim. One --probe-auth beat sticks — later beats only
    // overwrite auth when they carry it.
    const fix = f.box.plan()[0]!.fix!;
    expect(fix).toContain('gh auth login');
    expect(fix).toContain(`phm node beat --node n --session ${s.session} --probe-auth`);
    // The printed command is the real fix: running that beat routes the job.
    f.box.heartbeat(s, { auth: 'ok' });
    expect(f.box.plan()[0]).toMatchObject({ jobId: 'j', nodeId: 'n' });
  });

  it('skips expired nodes and tells the operator how to add one', () => {
    const f = fixture();
    f.box.join('n', { owners: ['o'] });
    f.box.enqueue('j', { owner: 'o' });
    f.advance(100);
    expect(f.box.plan()[0]).toMatchObject({ nodeId: null,
      fix: "No live node belongs to owner 'o'. On n, rejoin with: phm node join --node n --owner o" });
  });

  it('the no-node fix prints the shortest runnable join, naming the caps the job needs', () => {
    const f = fixture();
    f.box.enqueue('j-caps', { owner: 'o', requires: ['build', 'gh'] });
    f.box.enqueue('j-plain', { owner: 'o' });
    const plan = f.box.plan();
    expect(plan.find(r => r.jobId === 'j-caps')).toMatchObject({ nodeId: null,
      fix: "No live node belongs to owner 'o'. gh jobs also need a working gh login on that machine — run 'gh auth login' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok. Run: phm node join --owner o --caps build,gh" });
    expect(plan.find(r => r.jobId === 'j-plain')).toMatchObject({ nodeId: null,
      fix: "No live node belongs to owner 'o'. Run: phm node join --owner o" });
  });

  it('an expired record gets its profile-preserving rejoin, not a first join that drops it', () => {
    const f = fixture();
    // The dead record advertised two owner scopes, three caps and a slot
    // bound; a bare `join --owner o --caps gh` would silently drop all of it.
    f.box.join('old-box', { owners: ['o', 'ops'], caps: ['build', 'codex'], slots: 2 });
    f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
    f.advance(100);
    const route = f.box.plan()[0]!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toBe("No live node belongs to owner 'o'. gh jobs also need a working gh login on that machine — run 'gh auth login' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok. On old-box, rejoin with: phm node join --node old-box --owner o,ops --caps build,codex,gh --slots 2");
    // The named rejoin is the real fix: it runs on the dead record and the
    // job then routes — caps merged, every owner scope kept.
    const rejoined = f.box.join('old-box', { owners: ['o', 'ops'], caps: ['build', 'codex', 'gh'], slots: 2 })!;
    f.box.heartbeat(rejoined, { auth: 'ok' });
    expect(f.box.plan()[0]).toMatchObject({ jobId: 'j', nodeId: 'old-box' });
  });

  it('picks the expired record missing the fewest required caps, ties by node id', () => {
    const f = fixture();
    f.box.join('zeta', { owners: ['o'], caps: ['build'] });
    f.box.join('alpha', { owners: ['o'], caps: ['build', 'gh'] });
    f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
    f.advance(100);
    // alpha already advertises gh; zeta needs it merged in — alpha wins on
    // missing-cap count even though its id sorts first anyway.
    expect(f.box.plan()[0]!.fix).toContain('On alpha, rejoin with: phm node join --node alpha --owner o --caps build,gh');
    // With alpha gone, the remaining record still gets the merged rejoin.
    f.box.leave({ nodeId: 'alpha', session: 2 });
    expect(f.box.plan()[0]!.fix).toContain('On zeta, rejoin with: phm node join --node zeta --owner o --caps build,gh');
  });

  it('an expired record under a different owner scope does not answer for this one', () => {
    const f = fixture();
    f.box.join('old-box', { owners: ['ops'], caps: ['build'] });
    f.box.enqueue('j', { owner: 'o' });
    f.advance(100);
    // 'ops' is a scope the store knows, so the first-join fix names it — the
    // same "this store knows" correction plan's empty note and join's
    // knownScopes print for a possibly mistyped owner.
    expect(f.box.plan()[0]).toMatchObject({ nodeId: null,
      fix: "No live node belongs to owner 'o'. This store knows: ops. Run: phm node join --owner o" });
  });

  it('keeps the bare first join on a pool store — workers rejoin themselves', () => {
    const f = fixture();
    initializePool(f.store, 'primary-mac', 'backup-mac', 1_000);
    f.box.join('old-box', { owners: ['o'], caps: ['build'] });
    f.box.enqueue('j', { owner: 'o' });
    f.advance(100);
    expect(f.box.plan()[0]).toMatchObject({ nodeId: null,
      fix: "No live node belongs to owner 'o'. Run: phm node join --owner o" });
  });

  it('a version-report cap stays out of the rejoin caps and keeps its caveat', () => {
    const f = fixture();
    f.box.join('old-box', { owners: ['o'], caps: ['build', 'phm-9.9.9'] });
    f.box.enqueue('j', { owner: 'o', requires: ['phm-1.2.3'] });
    f.advance(100);
    const fix = f.box.plan()[0]!.fix!;
    expect(fix).toContain('phm-1.2.3 names a phm build, not a --caps choice');
    expect(fix).toContain('phm node join --node old-box --owner o --caps build');
    expect(fix).not.toContain('phm-9.9.9');
    expect(fix).not.toContain('--caps phm-1.2.3');
  });

  it('names the gh-auth fix when a node advertises the cap but is unauthed', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['gh', 'build'] })!;
    f.box.heartbeat(a, { auth: 'missing' });
    f.mac.join('node-b', { owners: ['acme'], caps: ['build'] });
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // node-a does advertise gh: the fix is its missing auth, not a caps gap.
    expect(route.fix).toContain('gh auth login');
    expect(route.fix).toContain(`phm node beat --node node-a --session ${a.session} --probe-auth`);
    expect(route.fix).not.toContain('advertises gh');
  });

  it('names the runnable auth fix over a capacity wait when nodes block differently', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['gh'] })!;
    f.box.heartbeat(a, { auth: 'missing' });
    const b = f.box.join('node-b', { owners: ['acme'], caps: ['gh'], slots: 1 })!;
    const leader = f.box.heartbeat(b, { auth: 'ok' })!.leader!;
    // node-b's only slot is busy; node-a passed every fence but auth and its
    // room was never measured — it can sit idle with free slots, so the
    // runnable auth fix outranks the "wait for work to finish" capacity fix.
    f.box.enqueue('job-0', { owner: 'acme' });
    expect(f.box.claim(leader, b, 'job-0')).not.toBeNull();
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toContain('gh auth login');
    expect(route.fix).toContain(`phm node beat --node node-a --session ${a.session} --probe-auth`);
    expect(route.fix).not.toContain('no free job slots');
    // The printed fix is the real one: that beat routes the job to node-a.
    f.box.heartbeat(a, { auth: 'ok' });
    expect(f.box.plan().find(r => r.jobId === 'job-1')!.nodeId).toBe('node-a');
  });

  it('names the all-declined fix when the cap-ready node released the job unrun', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['gh'] })!;
    const leader = f.box.heartbeat(a, { auth: 'ok' })!.leader!;
    f.mac.join('node-b', { owners: ['acme'], caps: ['build'] });
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const claim = f.box.claim(leader, a, 'job-1')!;
    expect(f.box.release(claim, true)).toBe(true);
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // node-a advertises gh and declined: every eligible node released it unrun.
    expect(route.fix).toContain('unrun');
    expect(route.fix).not.toContain('advertises gh');
    // Job ids are single-use, so the fix must say a NEW id — re-enqueueing
    // this one is refused as a spec diff.
    expect(route.fix).toContain('new job id');
  });

  it('keeps the caps fix when the declined node never advertised the required cap', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['build'] })!;
    f.box.heartbeat(a);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    // A decline recorded against a session that also lacks the cap: no node is
    // eligible, so the honest fix names the missing advertisement, not a release.
    f.store.state.jobs[0]!.declined = [a.session];
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toContain("advertises every required cap (gh)");
    // The fix is runnable: it names the node and the rejoin that adds the cap
    // while keeping the profile the node already advertised.
    expect(route.fix).toContain('phm node join --node node-a --owner acme --caps build,gh');
  });

  it('the caps fix picks the in-scope node missing the fewest caps and keeps its profile', () => {
    const f = fixture();
    // node-a misses both required caps; node-b already has gh and is closer.
    // Router order is node-id order, so node-a would win a plain first-match.
    const a = f.box.join('node-a', { owners: ['acme', 'ops'], caps: ['build'], slots: 2 })!;
    const b = f.mac.join('node-b', { owners: ['acme'], caps: ['gh', 'claude', versionCap('1.2.3')!] })!;
    f.box.heartbeat(a);
    f.mac.heartbeat(b);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh', 'aider'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // node-b is missing only aider, so the rejoin targets it — and carries its
    // owners, non-version caps plus the job's caps (state keeps both lists
    // sorted), and its slot bound. The join-managed phm-<version> marker stays
    // out, as joinHintCommand rules. The live node must be left before the
    // rejoin join runs — the fix names that leave ahead of the join.
    expect(route.fix).toContain('On node-b, leave and rejoin — phm node leave --node node-b --session 2; then rejoin with: phm node join --node node-b --owner acme --caps claude,gh,aider');
    expect(route.fix).not.toContain(versionCap('1.2.3')!);
    expect(route.fix).not.toContain('node-a');
    // node-a's wider profile would have been the worse pick: two missing caps.
    expect(route.fix).not.toContain('--slots');
  });

  it('the caps fix names a required phm-<version> cap as a build, not a --caps choice', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['build'] })!;
    f.box.heartbeat(a);
    // A job can require the build marker like any cap, but join re-derives it:
    // no --caps list can advertise a version the node does not run, so the fix
    // must say so instead of printing a command that cannot deliver it.
    f.box.enqueue('job-1', { owner: 'acme', requires: [versionCap('2.0.0')!] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toContain('names a phm build, not a --caps choice');
    expect(route.fix).toContain('phm node self-update');
    // The rejoin still closes the fix — the shape that earns --watch — and
    // keeps only the caps join can actually advertise.
    expect(route.fix).toContain('rejoin with: phm node join --node node-a --owner acme --caps build');
    expect(route.fix).not.toContain(`--caps build,${versionCap('2.0.0')!}`);
  });

  it('the no-node join fix drops required phm-<version> caps the same way', () => {
    const f = fixture();
    // With no in-scope node at all the fix is a first join, but join re-derives
    // the build marker: --caps phm-2.0.0 could never advertise that version, so
    // the command must not promise it — same rule the caps fix follows. The
    // note still names the required build (it is what the job asks for); the
    // assertions anchor on the join command the fix ends with.
    f.box.enqueue('job-1', { owner: 'acme', requires: ['build', versionCap('2.0.0')!] });
    f.box.enqueue('job-2', { owner: 'acme', requires: [versionCap('2.0.0')!] });
    const plan = f.box.plan();
    const mixed = plan.find(r => r.jobId === 'job-1')!;
    expect(mixed.nodeId).toBeNull();
    expect(mixed.fix).toContain('names a phm build, not a --caps choice');
    expect(mixed.fix).toContain('phm node self-update');
    expect(mixed.fix).toMatch(/Run: phm node join --owner acme --caps build$/);
    // A version cap alone leaves nothing --caps can advertise: the bare join
    // (auto-detect plus the node's own build marker) is the honest command.
    const only = plan.find(r => r.jobId === 'job-2')!;
    expect(only.nodeId).toBeNull();
    expect(only.fix).toContain('names a phm build, not a --caps choice');
    expect(only.fix).toMatch(/Run: phm node join --owner acme$/);
  });

  it('every fix that bakes requires into --caps names the likely spelling of a near-miss', () => {
    const f = fixture();
    // --requires is the same open cap namespace --caps advertises: a near-miss
    // queues a job that routes only to a node advertising the misspelling, and
    // the enqueue reply's capSuggestions note is one-shot — plan, status,
    // result and a later pull print these fixes long after it. Each fix that
    // would bake the requires into a suggested --caps carries the same
    // advice-only clause, naming withdraw plus a new id as the remedy; the
    // job still stands as typed and the command still ends in the join.
    f.box.enqueue('j1', { owner: 'o', requires: ['gkemini'] });
    const firstJoin = f.box.plan().find(r => r.jobId === 'j1')!;
    expect(firstJoin.nodeId).toBeNull();
    expect(firstJoin.fix).toContain("No live node belongs to owner 'o'.");
    expect(firstJoin.fix).toContain("'gkemini' looks like 'gemini'");
    expect(firstJoin.fix).toContain('jobs route on exact cap names');
    expect(firstJoin.fix).toContain('phm node withdraw --job j1 --owner o');
    expect(firstJoin.fix).toMatch(/Run: phm node join --owner o --caps gkemini$/);
    // A live in-scope node that lacks the cap gets the leave-and-rejoin fix —
    // the same clause rides it, ahead of the command that would teach the
    // misspelling as an advertised lane.
    const a = f.box.join('node-a', { owners: ['o'], caps: ['build'] })!;
    f.box.heartbeat(a);
    const capsFix = f.box.plan().find(r => r.jobId === 'j1')!;
    expect(capsFix.nodeId).toBeNull();
    expect(capsFix.fix).toContain("advertises every required cap (gkemini)");
    expect(capsFix.fix).toContain("'gkemini' looks like 'gemini'");
    expect(capsFix.fix).toContain('phm node withdraw --job j1 --owner o');
    expect(capsFix.fix).toMatch(/then rejoin with: phm node join --node node-a --owner o --caps build,gkemini$/);
    // Once the record expires the profile-preserving rejoin carries the note
    // too — same helper, same advice, --caps still merged as typed.
    f.advance(100);
    const expiredFix = f.box.plan().find(r => r.jobId === 'j1')!;
    expect(expiredFix.nodeId).toBeNull();
    expect(expiredFix.fix).toContain("'gkemini' looks like 'gemini'");
    expect(expiredFix.fix).toMatch(/rejoin with: phm node join --node node-a --owner o --caps build,gkemini$/);
    // Exact known spellings and custom names earn no clause — the same
    // silence the join and enqueue checks keep for non-suspect caps.
    f.box.enqueue('j2', { owner: 'o', requires: ['gemini', 'build'] });
    expect(f.box.plan().find(r => r.jobId === 'j2')!.fix).toBe(
      "No live node belongs to owner 'o'. On node-a, rejoin with: phm node join --node node-a --owner o --caps build,gemini");
  });

  it('a local-model cap stays out of the expired-record rejoin — the lane plan re-derives it', () => {
    const f = fixture();
    // The record's omlx caps are join-time lane-plan state, not profile the
    // operator typed: the rejoin's --caps must not pin them — join re-derives
    // the plan's current set — the same rule joinHintCommand applies.
    f.box.join('old-box', { owners: ['o'], caps: ['build', 'omlx', 'phm-9.9.9'] });
    f.box.enqueue('j', { owner: 'o' });
    f.advance(100);
    expect(f.box.plan()[0]!.fix).toBe(
      "No live node belongs to owner 'o'. On old-box, rejoin with: phm node join --node old-box --owner o --caps build");
  });

  it('a required local-model cap gets the lane-plan caveat, not a --caps entry', () => {
    const f = fixture();
    f.box.join('old-box', { owners: ['o'], caps: ['build', 'omlx'] });
    // omlx-work is lane-plan state like the record's omlx: --caps cannot serve
    // it honestly, so the fix names the plan caveat and keeps only the caps
    // join can advertise — the record's omlx drops the same way.
    f.box.enqueue('j', { owner: 'o', requires: ['aider', 'omlx-work'] });
    f.advance(100);
    const fix = f.box.plan()[0]!.fix!;
    expect(fix).toContain('omlx-work names local-model lane caps the lane plan owns');
    expect(fix).toContain('phm node lanes');
    expect(fix).toMatch(/rejoin with: phm node join --node old-box --owner o --caps build,aider$/);
  });

  it('the caps fix leaves join-managed local-model caps out of the standalone rejoin', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['build', 'omlx'] })!;
    f.box.heartbeat(a);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // node-a's omlx cap is lane-plan state: the rejoin --caps keeps the
    // operator caps and the job's, never the plan-owned one.
    expect(route.fix).toContain('rejoin with: phm node join --node node-a --owner acme --caps build,gh');
    expect(route.fix).not.toContain('omlx');
  });

  it('the caps fix keeps local-model caps in a pool rejoin — --caps is verbatim there', () => {
    const f = fixture();
    initializePool(f.store, 'primary-mac', 'backup-mac', 1_000);
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['build', 'omlx'] })!;
    f.box.heartbeat(a);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // A pool join takes --caps verbatim and re-derives nothing, so the hint
    // keeps the local-model cap — dropping it would narrow the advertisement.
    expect(route.fix).toContain('rejoin with: phm node join --node node-a --owner acme --caps build,omlx,gh');
  });

  it('the first-join fix leaves a required local-model cap to the lane plan', () => {
    const f = fixture();
    f.box.enqueue('job-1', { owner: 'acme', requires: ['omlx', 'build'] });
    f.box.enqueue('job-2', { owner: 'acme', requires: ['omlx'] });
    const plan = f.box.plan();
    const mixed = plan.find(r => r.jobId === 'job-1')!;
    expect(mixed.nodeId).toBeNull();
    expect(mixed.fix).toContain('omlx names local-model lane caps the lane plan owns');
    expect(mixed.fix).toContain('phm node lanes');
    expect(mixed.fix).toMatch(/Run: phm node join --owner acme --caps build$/);
    // A local-model cap alone leaves nothing --caps can serve: the bare join
    // is the command, with the plan caveat still named.
    const only = plan.find(r => r.jobId === 'job-2')!;
    expect(only.nodeId).toBeNull();
    expect(only.fix).toContain('omlx names local-model lane caps the lane plan owns');
    expect(only.fix).toMatch(/Run: phm node join --owner acme$/);
  });

  it('the first-join fix keeps a required local-model cap in --caps on a pool', () => {
    const f = fixture();
    initializePool(f.store, 'primary-mac', 'backup-mac', 1_000);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['omlx', 'build'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toMatch(/Run: phm node join --owner acme --caps build,omlx$/);
    expect(route.fix).not.toContain('lane plan owns');
  });

  it('the caps fix for a gh job names the gh-login follow-up the rejoin cannot supply', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['build'] })!;
    f.box.heartbeat(a);
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // Advertising gh is only half the unblock: routing still fences on the
    // machine's own gh login, so the fix names 'gh auth login' and the
    // --probe-auth beat up front rather than after a rejoin that changes
    // nothing. The fix still ends in the rejoin — the --watch shape.
    expect(route.fix).toContain('gh jobs also need a working gh login');
    expect(route.fix).toContain("'gh auth login'");
    expect(route.fix).toContain('--probe-auth');
    expect(route.fix).toMatch(/rejoin with: phm node join --node node-a --owner acme --caps build,gh$/);
  });

  it('the first-join fix for a gh job names the same gh-login follow-up', () => {
    const f = fixture();
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toContain('gh jobs also need a working gh login');
    expect(route.fix).toContain('--probe-auth');
    expect(route.fix).toMatch(/Run: phm node join --owner acme --caps gh$/);
    // A job needing no gh carries no caveat — the join alone is the fix.
    f.box.enqueue('job-2', { owner: 'acme', requires: ['build'] });
    const plain = f.box.plan().find(r => r.jobId === 'job-2')!;
    expect(plain.fix).not.toContain('gh auth login');
    expect(plain.fix).toMatch(/Run: phm node join --owner acme --caps build$/);
  });

  it('prefers the auth fix over all-declined when another node merely lacks gh auth', () => {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['acme'], caps: ['gh'] })!;
    f.box.heartbeat(a, { auth: 'missing' });
    const b = f.mac.join('node-b', { owners: ['acme'], caps: ['gh'] })!;
    const leader = f.box.heartbeat(b, { auth: 'ok' })!.leader!;
    f.box.enqueue('job-1', { owner: 'acme', requires: ['gh'] });
    const claim = f.box.claim(leader, b, 'job-1')!;
    expect(f.box.release(claim, true)).toBe(true);
    const route = f.box.plan().find(r => r.jobId === 'job-1')!;
    expect(route.nodeId).toBeNull();
    // node-b declined but node-a never declined — it only lacks gh auth.
    expect(route.fix).toContain('gh auth login');
    expect(route.fix).not.toContain('unrun');
  });
});

describe('job leases: no job runs twice', () => {
  it('two nodes racing the same job get exactly one claim', () => {
    const f = fixture();
    const a = f.box.join('a', { owners: ['o'] })!;
    const b = f.mac.join('b', { owners: ['o'] })!;
    f.box.enqueue('only', { owner: 'o' });
    // Make both nodes equally entitled: whichever the router prefers, the other pulls nothing.
    const results = [f.box.pull(a), f.mac.pull(b)];
    expect(results.filter(Boolean)).toHaveLength(1);
    // Even forced through the plain claim path the loser is refused.
    const leader = f.box.heartbeat(a)!.leader!;
    expect(f.box.claim(leader, a, 'only')).toBeNull();
  });

  it('expiry hands the job to the other node with a higher fencing token; the stale holder is fenced', () => {
    const f = fixture();
    const a = f.box.join('a', { owners: ['o'] })!;
    const b = f.mac.join('b', { owners: ['o'] })!;
    f.box.enqueue('job', { owner: 'o' });
    const first = f.box.pull(a)!;
    expect(first).not.toBeNull();
    expect(f.mac.pull(b)).toBeNull(); // lease live: nobody else may take it
    f.advance(40); // lease lapses
    f.mac.heartbeat(b); f.box.heartbeat(a);
    f.advance(1);
    f.mac.heartbeat(b); f.box.heartbeat(a);
    const second = f.mac.pull(b) ?? f.box.pull(a)!;
    expect(second.claim.token).toBeGreaterThan(first.claim.token);
    expect(f.box.complete(first.claim, 'late')).toBe(false); // old holder cannot commit
    expect(f.box.renewClaim(first.claim)).toBeNull();
    expect(f.mac.complete(second.claim, 'ok')).toBe(true);
    expect(f.mac.complete(second.claim, 'ok')).toBe(false);
    expect(f.box.pull(a)).toBeNull(); // completed jobs never run again
    expect(f.mac.pull(b)).toBeNull();
  });

  it('works across real store instances sharing a directory', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-router-')));
    try {
      const priv = join(dir, 'n');
      mkdirSync(priv, { mode: 0o700 });
      const x = new DriveNodes(new LocalNodesStore(priv));
      const y = new DriveNodes(new LocalNodesStore(priv));
      const sx = x.join('x', { owners: ['o'] })!;
      const sy = y.join('y', { owners: ['o'] })!;
      x.enqueue('race', { owner: 'o' });
      expect([x.pull(sx), y.pull(sy)].filter(Boolean)).toHaveLength(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('names corrupt registry content instead of flag-validation state', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-router-')));
    try {
      const priv = join(dir, 'n');
      mkdirSync(priv, { mode: 0o700 });
      const file = join(priv, 'nodes.json');
      const x = new DriveNodes(new LocalNodesStore(priv));
      // Valid JSON with the wrong schema and unparseable bytes are both a
      // corrupt file — never the 'Invalid drive ...' flag refusals.
      for (const bytes of ['{"version":"drive.nodes.v1","sequence":0}', 'not json{']) {
        writeFileSync(file, bytes);
        chmodSync(file, 0o600);
        expect(() => x.snapshot()).toThrow('Drive nodes state file is corrupt');
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('owner scope isolation', () => {
  it('accounts for other owners competing for a shared slot in scoped plans', () => {
    const f = fixture();
    const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
    f.box.enqueue('job-b', { owner: 'B' });
    f.box.enqueue('job-a', { owner: 'A' });

    const scoped = f.box.plan('A');
    expect(scoped).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: null,
      fix: expect.stringContaining('no free job slots') }]);
    expect(f.box.view(['A']).routes).toEqual(scoped);
    const first = f.box.pull(shared)!;
    expect(first.job.id).toBe('job-b');
    expect(f.box.complete(first.claim, 'done')).toBe(true);
    expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
    expect(f.box.pull(shared)?.job.id).toBe('job-a');
  });

  it('preserves shared slot reservations in an owner-scoped plan', () => {
    const f = fixture();
    const shared = f.box.join('a-shared', { owners: ['acme', 'other'], slots: 1 })!;
    const dedicated = f.mac.join('b-dedicated', { owners: ['acme'], slots: 1 })!;
    f.box.enqueue('other-first', { owner: 'other' });
    f.box.enqueue('acme-next', { owner: 'acme' });
    f.box.enqueue('acme-waiting', { owner: 'acme' });

    expect(f.box.plan('acme')).toEqual([
      { jobId: 'acme-next', owner: 'acme', nodeId: dedicated.nodeId },
      { jobId: 'acme-waiting', owner: 'acme', nodeId: null, fix: expect.stringContaining('no free job slots') },
    ]);
    expect(f.mac.pull(dedicated)?.job.id).toBe('acme-next');
    expect(f.box.pull(shared)?.job.id).toBe('other-first');
  });

  function two() {
    const f = fixture();
    const a = f.box.join('node-a', { owners: ['A'], caps: ['gh'] })!;
    const b = f.mac.join('node-b', { owners: ['B'], caps: ['gh'] })!;
    f.box.heartbeat(a, { auth: 'ok' }); f.mac.heartbeat(b, { auth: 'ok' });
    f.box.enqueue('job-a', { owner: 'A', pack: 'pack-a', secrets: ['A_API_KEY'] });
    f.box.enqueue('job-b', { owner: 'B', pack: 'pack-b', secrets: ['B_API_KEY'], requires: ['gh'] });
    return { ...f, a, b };
  }

  it('a node owned by A never sees B\'s jobs, packs, secrets or nodes', () => {
    const f = two();
    const view = JSON.stringify(f.box.view(['A']));
    for (const leak of ['job-b', 'pack-b', 'B_API_KEY', 'node-b']) expect(view).not.toContain(leak);
    expect(view).toContain('job-a');
    expect(view).toContain('pack-a');
    const pulled = JSON.stringify(f.box.pull(f.a));
    for (const leak of ['job-b', 'pack-b', 'B_API_KEY']) expect(pulled).not.toContain(leak);
    expect(f.box.plan('A').map(r => r.jobId)).toEqual([]); // job-a already claimed above
    expect(JSON.stringify(f.mac.view(['B']))).not.toContain('pack-a');
    expect(JSON.stringify(f.mac.view(['B']))).not.toContain('A_API_KEY');
  });

  it('view reports execution latency only for hosts inside the caller\'s scope', () => {
    const f = two();
    // node-b's session measures its host so its completions attribute latency;
    // node-a stays unmeasured. The scoped read names only hosts it already
    // shows as nodes — another owner's host and execution stats stay out.
    f.mac.heartbeat(f.b, { capacity: { hostId: 'mac-host', ramBytes: 16 * 1024 ** 3, slots: 2, held: null, sampledAtMs: 1_000 } });
    const pulled = f.mac.pull(f.b)!;
    expect(pulled.job.id).toBe('job-b');
    f.advance(10);
    expect(f.mac.complete(pulled.claim, 'done')).toBe(true);
    const scopedA = f.box.view(['A']);
    expect(Object.keys(scopedA.hostLatency)).toEqual(['node-a']);
    expect(scopedA.hostLatency['node-a']).toEqual({ samples: 0, medianMs: null, windowMs: 86_400_000 });
    const scopedB = f.mac.view(['B']);
    expect(scopedB.hostLatency['mac-host']).toEqual({ samples: 1, medianMs: 10, windowMs: 86_400_000 });
  });

  it('A cannot pull B\'s job even when B has no live node', () => {
    const f = two();
    f.mac.leave(f.b);
    expect(f.box.pull(f.a)!.job.id).toBe('job-a');
    expect(f.box.pull(f.a)).toBeNull();
    expect(f.box.snapshot().jobs.find(j => j.id === 'job-b')!.state).toBe('pending');
    expect(f.box.plan()[0]!.fix).toContain("owner 'B'");
  });

  it('never routes a job that has no owner scope', () => {
    const f = fixture();
    const s = f.box.join('n', { owners: ['o'] })!;
    f.box.enqueue('legacy');
    expect(f.box.plan()).toEqual([]);
    expect(f.box.pull(s)).toBeNull();
  });

  it('rejects secret values and malformed scopes at the door', () => {
    const f = fixture();
    expect(() => f.box.enqueue('j', { owner: 'o', secrets: ['sk-live-abc123'] })).toThrow(/secret name/);
    expect(() => f.box.enqueue('j', { owner: 'bad owner' })).toThrow(/owner/);
    expect(() => f.box.join('n', { owners: [] })).toThrow(/owner/);
    expect(() => f.box.join('n', { owners: ['o'], caps: ['Has Space'] })).toThrow(/capability/);
    expect(() => parseState({ ...emptyState(), jobs: [{ id: 'j', state: 'pending', secrets: ['sk-live-1'] }] })).toThrow();
  });
});

describe('phm node CLI', () => {
  let dir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = '';
    }
  });

  // Pin every host-probe seam so bare joins/status/beats stay hermetic and
  // never spawn real claude/codex/gh/vm_stat/sysctl subprocesses inside the
  // unit lane's 5 s timeout.
  const CLI_DEPS = {
    beatSample: BEAT_SAMPLE,
    providerLanes: () => [] as string[],
    probeAuth: () => 'missing' as const,
    installedClis: () => [] as string[],
    diskFree: () => 100 * 1024 ** 3,
    memoryHeadroom: () => ({ freePercent: 50, swapGb: 0, pressureLevel: 1 as const }),
    joinCapacity: () => ({ ramBytes: 16 * 1024 ** 3, slots: 4, held: null }),
    localLanes: {
      headroom: () => ({ freePercent: 50, swapGb: 0, pressureLevel: 1 as const }),
      totalBytes: () => 16 * 1024 ** 3,
    },
  };

  async function cli(...args: string[]) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await cmdNode(args, CLI_DEPS);
    const out = log.mock.calls.map(c => String(c[0])).join('\n');
    const err = error.mock.calls.map(c => String(c[0])).join('\n');
    log.mockRestore(); error.mockRestore();
    return { code, out, err };
  }

  it('runs the documented copy-paste flow end to end with --json', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const joined = JSON.parse((await cli('join', '--node', 'box', '--owner', 'acme', '--caps', 'build', '--json')).out);
    expect(joined).toMatchObject({ schemaVersion: 1, command: 'join', nodeId: 'box', owners: ['acme'] });
    // A standalone join also advertises this build as a phm-<version> cap.
    expect(joined.caps).toEqual(['build', versionCap(localPhmVersion())!]);
    const s = String(joined.session);
    expect((await cli('enqueue', '--job', 'j1', '--owner', 'acme', '--requires', 'build', '--pack', 'pack-1', '--secrets', 'DEPLOY_KEY', '--json')).code).toBe(0);
    expect(JSON.parse((await cli('plan', '--json')).out).routes).toEqual([{ jobId: 'j1', owner: 'acme', nodeId: 'box', pull: `phm node pull --node box --session ${s}`, secrets: ['DEPLOY_KEY'] }]);
    const pulled = JSON.parse((await cli('pull', '--node', 'box', '--session', s, '--json')).out);
    expect(pulled.job).toMatchObject({ id: 'j1', pack: 'pack-1', secrets: ['DEPLOY_KEY'] });
    const lease = ['--job', 'j1', '--node', 'box', '--session', s, '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
    expect((await cli('renew', ...lease, '--json')).code).toBe(0);
    expect((await cli('complete', ...lease, '--result', 'done', '--json')).code).toBe(0);
    const again = await cli('complete', ...lease, '--json');
    expect(again.code).toBe(1);
    expect(JSON.parse(again.out).error).toMatchObject({ code: 'lease-lost', fix: expect.any(String) });
    const status = await cli('status', '--owner', 'other', '--json');
    expect(JSON.parse(status.out)).toMatchObject({ nodes: [], jobs: [], routes: [] });
    expect(status.out).not.toContain('j1');
  });

  it('rejoin hints drop the join-managed phm-<version> cap', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const marker = versionCap(localPhmVersion())!;
    const store = new MemoryStore();
    let now = 1_000_000;
    const fleet = async (verb: string, args: string[]) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      // installedClis pins the machine probe this test does not exercise —
      // status's installed-clis clause would otherwise widen the rejoin
      // hints asserted below on any host with community CLIs installed.
      // providerLanes and probeAuth pin the bare join's sign-in lanes the same
      // way: unstubbed, it runs the host's provider probes and real
      // `gh auth status`, and a signed-in host would add lanes to `bare.caps`.
      const code = await cmdNodeFleet(verb, args, { store, now: () => now, beatSample: BEAT_SAMPLE,
        installedClis: () => [] as string[], providerLanes: () => [] as string[],
        probeAuth: () => 'missing' as const });
      const out = log.mock.calls.map(c => String(c[0])).join('\n');
      log.mockRestore();
      return { code, out };
    };
    // Every standalone join stores the build marker beside the operator's caps:
    // --caps build advertises [build, phm-<this build>], a bare join advertises
    // only the marker. The marker is join-managed — join re-derives it from the
    // running build and discards any version cap passed in --caps — so the
    // paste-ready rejoin must not carry it back as a cap the operator chose.
    const boxed = JSON.parse((await fleet('join', ['--node', 'boxed', '--owner', 'acme', '--caps', 'build', '--json'])).out);
    expect(boxed.caps).toEqual(['build', marker]);
    const bare = JSON.parse((await fleet('join', ['--node', 'bare', '--owner', 'acme', '--json'])).out);
    expect(bare.caps).toEqual([marker]);
    now += 31_000; // both 30-second sessions lapse; the records keep their profiles
    const boxedBeat = JSON.parse((await fleet('beat', ['--node', 'boxed', '--session', String(boxed.session), '--json'])).out);
    expect(boxedBeat.error).toMatchObject({ code: 'session-expired' });
    expect(boxedBeat.error.fix).toContain('phm node join --node boxed --owner acme --caps build --watch');
    expect(boxedBeat.error.fix).not.toContain(marker);
    const bareBeat = JSON.parse((await fleet('beat', ['--node', 'bare', '--session', String(bare.session), '--json'])).out);
    expect(bareBeat.error.fix).toContain('phm node join --node bare --owner acme --watch');
    expect(bareBeat.error.fix).not.toContain('--caps');
    expect(bareBeat.error.fix).not.toContain(marker);
    // status/list print the same hint per expired node; it drops the marker too
    // (the node line still reports the advertised caps, marker included — the
    // exact rejoin strings above cannot match if the marker leaked back in).
    const status = await fleet('status', ['--owner', 'acme']);
    expect(status.out).toContain('rejoin: phm node join --node boxed --owner acme --caps build --watch');
    expect(status.out).toContain('rejoin: phm node join --node bare --owner acme --watch');
  });

  it('join prints its keep-alive beat and session refusals name the live session', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const joined = JSON.parse((await cli('join', '--node', 'laptop', '--owner', 'acme', '--json')).out);
    // next is the --watch keep-alive: a one-shot beat would expire 30 s later.
    expect(joined.next).toBe(`phm node beat --node laptop --session ${joined.session} --watch`);
    const text = await cli('join', '--node', 'desktop', '--owner', 'acme');
    // Text mode answers in plain words: the join fact, the 30 s session expiry
    // and the keep-alive command — not the key:value dump --json uses.
    expect(text.out).toContain('Joined desktop as session ');
    expect(text.out).toContain('for owner acme');
    expect(text.out).toContain('expires 30 seconds after the last beat');
    expect(text.out).toContain('phm node beat --node desktop --session ');
    const again = await cli('join', '--node', 'laptop', '--owner', 'acme', '--json');
    expect(again.code).toBe(1);
    const liveError = JSON.parse(again.out).error;
    expect(liveError).toMatchObject({ code: 'node-live',
      fix: expect.stringContaining(`phm node leave --node laptop --session ${joined.session}`) });
    // The printed recovery is leave-then-rejoin, and the rejoin carries --watch
    // so the restored session holds like the join that created it.
    expect(liveError.fix).toContain('then rejoin with: phm node join --node laptop --owner acme --watch');
    const stale = await cli('beat', '--node', 'laptop', '--session', '999', '--json');
    expect(stale.code).toBe(1);
    const error = JSON.parse(stale.out).error;
    expect(error.code).toBe('session-expired');
    expect(error.fix).toContain(`live as session ${joined.session}`);
    const left = await cli('leave', '--node', 'laptop', '--session', '999', '--json');
    expect(left.code).toBe(0);
    expect(JSON.parse(left.out)).toMatchObject({ left: false, liveSession: joined.session,
      next: `phm node leave --node laptop --session ${joined.session}` });
  });

  it('join next probes gh auth only when the node advertised the gh cap', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    // Routing refuses gh jobs until a heartbeat reports auth ok, so a node that
    // advertised gh gets --probe-auth in its keep-alive; other caps do not.
    const gh = JSON.parse((await cli('join', '--node', 'ghbox', '--owner', 'acme', '--caps', 'build,gh', '--json')).out);
    expect(gh.next).toBe(`phm node beat --node ghbox --session ${gh.session} --probe-auth --watch`);
    const build = JSON.parse((await cli('join', '--node', 'buildbox', '--owner', 'acme', '--caps', 'build', '--json')).out);
    expect(build.next).toBe(`phm node beat --node buildbox --session ${build.session} --watch`);
    expect(build.next).not.toContain('--probe-auth');
  });

  it('join names the local registry boundary in JSON and text', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    // A standalone join reaches only this machine's private store, so the
    // reply itself must say so — an outside contributor's first command is
    // where the "I joined the fleet" misunderstanding starts.
    const joined = JSON.parse((await cli('join', '--node', 'laptop', '--owner', 'acme', '--json')).out);
    expect(joined.registry).toBe('local');
    // The --json reply carries the walkthrough pointer text mode prints below:
    // an agent driving the documented --json join is exactly the audience
    // add-a-computer.md addresses, so the guide must not be prose-only — and
    // `guideUrl` carries the path's fetchable URL, since a scripted join can
    // run on a machine with no clone where the repo-relative path cannot
    // resolve (the same guide/guideUrl pairing fleet.supply-contributor.v1
    // uses).
    expect(joined.guide).toBe('docs/add-a-computer.md');
    expect(joined.guideUrl).toBe('https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md');
    // The boundary line's only shared-work pointer is the SSH pool —
    // computers the operator controls. An outside machine asking about shared
    // public work gets the planned contributor fleet named with its honest
    // status, not a dead end: `phm node contributor` prints the plan and the
    // paths that work today while the broker stays not-deployed.
    // `workDiscovery` rides the object like every other contributor surface:
    // the join reply is the first one an outside machine's agent sees, so the
    // read-only command that lists the pickable work is a field here too.
    // `guide`/`guideUrl` ride it for the same parity the plan and verb answers
    // carry: the contribution-flow walkthrough's path and fetchable URL, so a
    // --json consumer resolves it without a second command — the same
    // guide/guideUrl pairing, naming CONTRIBUTE-WITH-AN-AGENT.md rather than
    // this reply's own top-level join-walkthrough guide. `nodeJoin` rides it
    // too: the plan, every verb answer and the contributor supply report all
    // carry the works-today compute join, and this reply — produced by that
    // command — names its canonical keep-alive form the same way `status`
    // names itself under `readiness`.
    expect(joined.contributorFleet).toEqual({ command: 'phm node contributor', broker: 'not-deployed',
      workDiscovery: 'phm fleet supply --contributor --json',
      readiness: 'phm node contributor status --json',
      nodeJoin: 'phm node join --owner <scope> --watch',
      guide: 'docs/CONTRIBUTE-WITH-AN-AGENT.md',
      guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md' });
    const text = await cli('join', '--node', 'desktop', '--owner', 'acme');
    expect(text.out).toContain('local to this machine');
    expect(text.out).toContain('docs/NODES.md');
    // The shared-queue pointer names the doc that carries the join commands,
    // not only the design doc — a first-run node must see how to enroll.
    expect(text.out).toContain('docs/AGENT-NETWORK.md');
    // The standalone path also points at the guided first-run walkthrough —
    // add-a-computer.md is the doc this join output was written from and the
    // one a new contributor needs next; it is the only guide the reply did
    // not already name.
    expect(text.out).toContain('docs/add-a-computer.md');
    // And at the planned public fleet: the SSH pool is computers you control,
    // so a community machine's shared-work question needs the contributor
    // answer named in plain words too, status included — and the line names
    // the work-discovery command the --json reply carries as
    // contributorFleet.workDiscovery, not only where the plan lives.
    expect(text.out).toContain('phm node contributor');
    expect(text.out).toContain('not deployed');
    expect(text.out).toContain('phm fleet supply --contributor');
    // And the readiness read the --json reply carries as
    // contributorFleet.readiness: `status` is the deployed "can this machine
    // contribute" check the plan's not-deployed verbs cannot name.
    expect(text.out).toContain('phm node contributor status');
    // The beat keep-alive hint is unchanged; the boundary line follows it.
    expect(text.out.indexOf('phm node beat --node desktop')).toBeLessThan(text.out.indexOf('local to this machine'));
  });

  it('reports unmeasured load as unknown, never a fabricated 0', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const joined = JSON.parse((await cli('join', '--node', 'laptop', '--owner', 'acme', '--json')).out);
    const s = String(joined.session);
    const before = JSON.parse((await cli('status', '--owner', 'acme', '--json')).out);
    expect(before.nodes).toEqual([expect.objectContaining({ nodeId: 'laptop', usage: null })]);
    // Text mode renders the node view, not the plan's routes array.
    expect((await cli('status', '--owner', 'acme')).out).toContain(`node laptop live session=${s} usage=unknown`);
    expect((await cli('list', '--owner', 'acme')).out).toContain(`node laptop live session=${s} usage=unknown`);
    expect((await cli('plan', '--owner', 'acme')).out).toBe("No jobs queued in owner 'acme'. Enqueue one: phm node enqueue --job <id> --owner acme");
    expect((await cli('beat', '--node', 'laptop', '--session', s, '--usage', '250', '--json')).code).toBe(0);
    const after = JSON.parse((await cli('status', '--owner', 'acme', '--json')).out);
    expect(after.nodes[0].usage).toBe(250);
    // A bare beat self-reports the derived load — this session's live claims
    // (none) over the measured slot budget — the same refresh contract
    // --capacity follows: each beat reports what it measures, so the manual
    // 250 is replaced by the honest current reading rather than frozen stale.
    expect((await cli('beat', '--node', 'laptop', '--session', s, '--json')).code).toBe(0);
    expect(JSON.parse((await cli('status', '--owner', 'acme', '--json')).out).nodes[0].usage).toBe(0);
  });

  it('plan names the next step on an empty queue and counts jobs that cannot route', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    // First run: nothing queued and no node joined — plan names the join a
    // node-less scope needs before the enqueue step, the same join-first
    // next step status and the session-expired fix already give.
    expect((await cli('plan', '--owner', 'acme')).out)
      .toBe("No jobs queued in owner 'acme'. No node belongs to owner 'acme' yet — join this computer first: phm node join --owner acme --watch. Enqueue one: phm node enqueue --job <id> --owner acme");
    // A job in another scope stays out of the count: the note is scope-exact.
    expect((await cli('enqueue', '--job', 'j-b', '--owner', 'beta', '--json')).code).toBe(0);
    expect((await cli('plan', '--owner', 'acme')).out).toContain("No jobs queued in owner 'acme'");
    // The whole-store plan still routes beta's pending job, so no empty note.
    expect((await cli('plan')).out).toContain('j-b ->');
    // Claimed or completed work is not routable; the note says what the
    // scope holds instead of implying an empty queue.
    const joined = JSON.parse((await cli('join', '--node', 'n1', '--owner', 'acme', '--json')).out);
    const s = String(joined.session);
    expect((await cli('enqueue', '--job', 'j1', '--owner', 'acme', '--json')).code).toBe(0);
    const pulled = JSON.parse((await cli('pull', '--node', 'n1', '--session', s, '--json')).out);
    const lease = ['--job', 'j1', '--node', 'n1', '--session', s, '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
    const running = await cli('plan', '--owner', 'acme');
    expect(running.out).toContain('No routable jobs');
    expect(running.out).toContain('1 running');
    expect((await cli('complete', ...lease, '--result', 'done', '--json')).code).toBe(0);
    const done = await cli('plan', '--owner', 'acme');
    expect(done.out).toContain('No routable jobs');
    expect(done.out).toContain('1 completed');
    // --json keeps the routes array alone; the note is text-only.
    expect(JSON.parse((await cli('plan', '--owner', 'acme', '--json')).out).routes).toEqual([]);
  });

  it('plan counts producer-withdrawn jobs apart from completed work', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    // A withdrawal stores state 'completed' with producerWithdrawn set — the
    // same signature status ("completed (withdrawn by the producer)"), result
    // and the withdraw verb already project. The empty-queue tally must name
    // it withdrawn, not inflate "completed" with jobs that never ran.
    expect((await cli('enqueue', '--job', 'w1', '--owner', 'acme', '--json')).code).toBe(0);
    expect((await cli('withdraw', '--job', 'w1', '--owner', 'acme', '--json')).code).toBe(0);
    expect((await cli('enqueue', '--job', 'w2', '--owner', 'acme', '--json')).code).toBe(0);
    expect((await cli('withdraw', '--job', 'w2', '--owner', 'acme', '--json')).code).toBe(0);
    const withdrawn = await cli('plan', '--owner', 'acme');
    expect(withdrawn.out).toContain('No routable jobs');
    expect(withdrawn.out).toContain('0 completed');
    expect(withdrawn.out).toContain('2 withdrawn');
    expect(withdrawn.out).not.toContain('2 completed');
    // A real completion still counts as completed beside the withdrawn tally.
    const joined = JSON.parse((await cli('join', '--node', 'n1', '--owner', 'acme', '--json')).out);
    const s = String(joined.session);
    expect((await cli('enqueue', '--job', 'j1', '--owner', 'acme', '--json')).code).toBe(0);
    const pulled = JSON.parse((await cli('pull', '--node', 'n1', '--session', s, '--json')).out);
    const lease = ['--job', 'j1', '--node', 'n1', '--session', s, '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
    expect((await cli('complete', ...lease, '--result', 'done', '--json')).code).toBe(0);
    const mixed = await cli('plan', '--owner', 'acme');
    expect(mixed.out).toContain('1 completed');
    expect(mixed.out).toContain('2 withdrawn');
    // Scope-exact: another owner's withdrawn job stays out of this tally.
    expect((await cli('enqueue', '--job', 'wb', '--owner', 'beta', '--json')).code).toBe(0);
    expect((await cli('withdraw', '--job', 'wb', '--owner', 'beta', '--json')).code).toBe(0);
    expect((await cli('plan', '--owner', 'acme')).out).toContain('2 withdrawn');
    expect((await cli('plan', '--owner', 'acme')).out).not.toContain('3 withdrawn');
  });

  it('runs the documented flow through a symlinked ASHLR_HOME (scratch homes under macOS $TMPDIR)', async () => {
    // /var -> /private/var on macOS makes every mkdtemp home "symlinked"; the
    // store must canonicalize before its private-directory checks.
    if (process.platform === 'win32') return;
    const real = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-real-')));
    const link = join(realpathSync(tmpdir()), `node-cli-link-${process.pid}-${Date.now()}`);
    symlinkSync(real, link, 'dir');
    dir = real;
    vi.stubEnv('ASHLR_HOME', join(link, '.ashlr'));
    try {
      const joined = JSON.parse((await cli('join', '--node', 'scratch', '--owner', 'acme', '--caps', 'build', '--json')).out);
      expect(joined).toMatchObject({ schemaVersion: 1, command: 'join', nodeId: 'scratch', owners: ['acme'] });
      expect(joined.caps).toEqual(['build', versionCap(localPhmVersion())!]);
      const s = String(joined.session);
      expect((await cli('beat', '--node', 'scratch', '--session', s, '--json')).code).toBe(0);
      const status = JSON.parse((await cli('status', '--owner', 'acme', '--json')).out);
      expect(status.nodes.map((n: { nodeId: string }) => n.nodeId)).toEqual(['scratch']);
      expect(JSON.parse((await cli('leave', '--node', 'scratch', '--session', s, '--json')).out)).toMatchObject({ left: true });
    } finally { rmSync(link, { recursive: true, force: true }); }
  });

  it('surfaces the real store error instead of a generic store failure', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-err-')));
    mkdirSync(join(dir, '.ashlr'), { recursive: true });
    writeFileSync(join(dir, '.ashlr', 'nodes'), 'not a directory');
    vi.stubEnv('ASHLR_HOME', join(dir, '.ashlr'));
    const res = await cli('join', '--node', 'x', '--owner', 'o', '--json');
    expect(res.code).toBe(1);
    expect(JSON.parse(res.out).error).toMatchObject({ code: 'rejected', message: expect.stringContaining('private directory') });
  });

  it('errors say how to fix themselves and never echo argument values', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const missing = await cli('join', '--node', 'x');
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('--owner is required');
    expect(missing.err).toContain('Fix:');
    const secret = await cli('enqueue', '--job', 'j', '--owner', 'o', '--secrets', 'sk-live-supersecret');
    expect(secret.code).toBe(2);
    expect(secret.err).not.toContain('supersecret');
    expect(secret.err).toContain('NAME');
    const secretJson = await cli('enqueue', '--job', 'j', '--owner', 'o', '--secrets', 'sk-live-supersecret', '--json');
    expect(JSON.parse(secretJson.out).error).toMatchObject({ code: 'bad-secrets' });
    expect(secretJson.out).not.toContain('supersecret');
    const bad = await cli('join', '--node', 'x', '--owner', 'o', '--token=supersecret');
    expect(bad.code).toBe(2);
    expect(bad.err).not.toContain('supersecret');
    const stale = await cli('beat', '--node', 'ghost', '--session', '9', '--json');
    expect(stale.code).toBe(1);
    expect(JSON.parse(stale.out).error.fix).toContain('phm node join');
  });

  it('reports flag parse errors through the documented JSON error envelope with --json', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const cases: [string[], string][] = [
      [['join', '--node', 'x', '--owner', 'o', '--bogus', '--json'], 'unknown-flag'],
      [['join', '--node', 'x', '--owner', 'o', '--caps', '--json'], 'missing-value'],
      [['join', '--node', 'a', '--node', 'b', '--owner', 'o', '--json'], 'duplicate-flag'],
      [['plan', '--owner', '--json'], 'missing-value'],
      // A switch given '=value' is a supported flag used wrongly, not an
      // unknown one — --json and beat's --probe-auth take no value. The bare
      // --json keeps the reply in the JSON envelope (--json=x alone is not
      // the --json flag).
      [['join', '--node', 'x', '--owner', 'o', '--json=x', '--json'], 'unexpected-value'],
      [['beat', '--node', 'x', '--session', '1', '--probe-auth=x', '--json'], 'unexpected-value'],
    ];
    for (const [args, code] of cases) {
      const res = await cli(...args);
      expect(res.code).toBe(2);
      expect(res.err).toBe('');
      expect(JSON.parse(res.out)).toMatchObject({ schemaVersion: 1, command: args[0],
        error: { code, message: expect.any(String), fix: expect.any(String) } });
    }
    // Without --json the same failures stay human text on stderr.
    const text = await cli('join', '--node', 'x', '--owner', 'o', '--bogus');
    expect(text.code).toBe(2);
    expect(text.out).toBe('');
    expect(text.err).toContain("Unknown flag '--bogus'");
    // A rejected flag's value is never echoed into the JSON error either.
    const secret = await cli('join', '--node', 'x', '--owner', 'o', '--token=supersecret', '--json');
    expect(secret.code).toBe(2);
    expect(secret.out).not.toContain('supersecret');
    expect(JSON.parse(secret.out).error.code).toBe('unknown-flag');
    // A bare word is a stray positional, not a flag: `--owner my scope` typed
    // unquoted leaves `scope` behind as its own argument, and the error must
    // say so instead of claiming an unsupported flag. The word itself is
    // never echoed — it may be a value the operator meant for a flag.
    const stray = await cli('join', '--node', 'x', '--owner', 'my', 'scope', '--json');
    expect(stray.code).toBe(2);
    expect(stray.out).not.toContain('scope');
    expect(JSON.parse(stray.out)).toMatchObject({ command: 'join',
      error: { code: 'unexpected-argument', message: expect.stringContaining('only --flags'), fix: expect.any(String) } });
    const strayText = await cli('join', '--node', 'x', '--owner', 'my', 'scope');
    expect(strayText.code).toBe(2);
    expect(strayText.err).toContain('Unexpected argument');
    expect(strayText.err).not.toContain('scope');
    // Every flag-only verb classifies a positional the same way.
    const planStray = await cli('plan', '--owner', 'o', 'extra', '--json');
    expect(planStray.code).toBe(2);
    expect(JSON.parse(planStray.out).error.code).toBe('unexpected-argument');
  });

  it('reports out-of-range measured flags as usage errors, not store failures', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const joined = JSON.parse((await cli('join', '--node', 'laptop', '--owner', 'acme', '--json')).out);
    const s = String(joined.session);
    // The store bounds --usage at 0-1000 permille and --slots at 0-64; a value
    // past them is bad usage (exit 2, code naming the flag), never the masked
    // "Invalid drive ..." store error with the ids/caps fix.
    const cases: [string[], string, string][] = [
      [['beat', '--node', 'laptop', '--session', s, '--usage', '1001', '--json'], 'bad-usage', '--usage must be an integer from 0 to 1000.'],
      [['beat', '--node', 'laptop', '--session', s, '--slots', '65', '--json'], 'bad-slots', '--slots must be an integer from 0 to 64.'],
      [['join', '--node', 'other', '--owner', 'acme', '--slots', '65', '--json'], 'bad-slots', '--slots must be an integer from 0 to 64.'],
    ];
    for (const [args, code, message] of cases) {
      const res = await cli(...args);
      expect(res.code).toBe(2);
      expect(res.err).toBe('');
      expect(JSON.parse(res.out)).toMatchObject({ schemaVersion: 1, command: args[0],
        error: { code, message, fix: expect.stringContaining('phm node --help') } });
    }
    // The documented ceilings themselves still pass, and text mode keeps the
    // same usage classification on stderr.
    expect((await cli('beat', '--node', 'laptop', '--session', s, '--usage', '1000', '--slots', '64', '--json')).code).toBe(0);
    expect((await cli('join', '--node', 'edge', '--owner', 'acme', '--slots', '0', '--json')).code).toBe(0);
    const text = await cli('beat', '--node', 'laptop', '--session', s, '--usage', '1001');
    expect(text.code).toBe(2);
    expect(text.out).toBe('');
    expect(text.err).toContain('--usage must be an integer from 0 to 1000.');
  });

  it('names each self-reported flag\'s own code, range and fix on a bad value', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const joined = JSON.parse((await cli('join', '--node', 'laptop', '--owner', 'acme', '--json')).out);
    const s = String(joined.session);
    // --slots and --usage are bounds the operator chooses; join and pull never
    // print them, so their fix must describe the flag itself. A bounded flag
    // reports its own code and full range for a wrong shape just as it does
    // for an out-of-range integer — "non-negative integer" would let 999 pass
    // the message yet fail the store. Lease numbers (--session, --token) are
    // unbounded and do come from join/pull, so they keep bad-number and that
    // pointer.
    const cases: [string[], string, string, string][] = [
      [['join', '--node', 'other', '--owner', 'acme', '--slots', 'lots', '--json'], 'bad-slots', '--slots must be an integer from 0 to 64.', 'concurrent job slots'],
      [['beat', '--node', 'laptop', '--session', s, '--slots', 'lots', '--json'], 'bad-slots', '--slots must be an integer from 0 to 64.', 'concurrent job slots'],
      [['beat', '--node', 'laptop', '--session', s, '--usage', 'busy', '--json'], 'bad-usage', '--usage must be an integer from 0 to 1000.', 'self-reported load in permille'],
      [['beat', '--node', 'laptop', '--session', 'many', '--json'], 'bad-number', '--session must be a non-negative integer.', 'printed by phm node join or pull'],
    ];
    for (const [args, code, message, fixPart] of cases) {
      const res = await cli(...args);
      expect(res.code).toBe(2);
      expect(res.err).toBe('');
      expect(JSON.parse(res.out)).toMatchObject({ schemaVersion: 1, command: args[0],
        error: { code, message, fix: expect.stringContaining(fixPart) } });
    }
  });

  it('sends bare and --json-only join to the standalone registry error, not the pool', async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    // No pool config exists here: argument-free join must reach the standalone
    // parser's missing-flag error, never the multi-Mac pool's SSH-alias error.
    const bare = await cli('join');
    expect(bare.code).toBe(2);
    expect(bare.err).toContain('--owner is required');
    expect(bare.err).not.toContain('--primary');
    const json = await cli('join', '--json');
    expect(json.code).toBe(2);
    expect(JSON.parse(json.out).error).toMatchObject({ code: 'missing-flag' });
  });

  it('reports usage for bare and unknown node verbs instead of the bootstrap error', async () => {
    const bare = await cli();
    expect(bare.code).toBe(2);
    expect(bare.err).toContain('phm node --help');
    expect(bare.err).not.toContain('bootstrap');
    const bogus = await cli('frobnicate');
    expect(bogus.code).toBe(2);
    expect(bogus.err).toContain("Unknown node command 'frobnicate'");
  });

  it('keeps bootstrap and help working', async () => {
    expect((await cli('--help')).out).toContain('Usage: phm node bootstrap --dry-run');
    expect((await cli('--help')).out).toContain('phm node pull');
  });

  it('scopes --help to the verb asked instead of leading with bootstrap', async () => {
    // A first-run user typing `phm node join --help` (or any verb's --help)
    // must land on that verb's usage, not the whole command list led by the
    // bootstrap stub. Unknown and bare verbs keep the full list.
    const join = await cli('join', '--help');
    expect(join.code).toBe(0);
    expect(join.out).toContain('Usage: phm node join [--node <id>] --owner <scope[,scope]>');
    expect(join.out).toContain('All node commands: phm node --help');
    expect(join.out).not.toContain('Usage: phm node bootstrap');

    const beat = await cli('beat', '--help');
    expect(beat.out).toContain('Usage: phm node beat --node <id> --session <n>');
    expect(beat.out).toContain('--watch');

    const status = await cli('status', '--help');
    expect(status.out).toContain('Usage: phm node list|status --owner');

    const capacity = await cli('capacity', '--help');
    expect(capacity.out).toContain('Usage: phm node capacity');
    expect(capacity.out).toContain('--outcomes-ledger');

    const route = await cli('route', '--help');
    expect(route.out).toContain('phm node route (--capacity <file> | --capacity-dir <dir>)');

    const measure = await cli('measure', '--help');
    expect(measure.out).toContain('Usage: phm node measure');

    const pool = await cli('pool', '--help');
    expect(pool.out).toContain('phm node pool --role primary|backup');
    expect(pool.out).toContain('phm node worker');
    expect(pool.out).not.toContain('phm node capacity');

    const light = await cli('light', '--help');
    expect(light.out).toContain('phm node light restock');
    expect(light.out).toContain('phm node light run');
    expect(light.out).not.toContain('phm node pool --role');

    const lanes = await cli('lanes', '--help');
    expect(lanes.out).toContain('phm node lanes [--init] [--json]');

    // `replica` rides the pool dispatch but needs no pool enrollment, so its
    // help is its own two usage lines — not the pool cluster or the full list.
    const replica = await cli('replica', '--help');
    expect(replica.code).toBe(0);
    expect(replica.out).toContain('Usage: phm node replica status [--json]');
    expect(replica.out).toContain('phm node replica sync [--leader <alias>]');
    expect(replica.out).toContain('All node commands: phm node --help');
    expect(replica.out).not.toContain('Usage: phm node bootstrap');
    expect(replica.out).not.toContain('phm node pool --role');

    // Pool enrollment is `join --primary`, not the standalone fleet join.
    const joinPrimary = await cli('join', '--primary', 'mbp', '--help');
    expect(joinPrimary.out).toContain('phm node pool --role primary|backup');

    const bridge = await cli('bridge', '--help');
    expect(bridge.out).toContain('Usage: phm node bridge');
    expect(bridge.out).toContain('Dry run by default');

    // Bare and unknown verbs still print the full command list; bootstrap's
    // own scoped help keeps its usage line without the rest of the list.
    for (const args of [['--help'], ['-h'], ['frobnicate', '--help']]) {
      const res = await cli(...args);
      expect(res.code).toBe(0);
      expect(res.out).toContain('Usage: phm node bootstrap --dry-run');
      expect(res.out).toContain('phm node bridge [--owner');
    }
    const bootstrapHelp = await cli('bootstrap', '--execute', '--help');
    expect(bootstrapHelp.code).toBe(0);
    expect(bootstrapHelp.out).toContain('Usage: phm node bootstrap --dry-run');
    expect(bootstrapHelp.out).not.toContain('phm node bridge [--owner');
  });

  it('replica sync with no configured leader names the missing precondition', async () => {
    // `replica` needs no pool enrollment, so a machine that never ran join or
    // pool can reach sync. With nothing configured every status field stays
    // null; the reply must say why it failed and how to fix it like every
    // other node refusal, not exit 1 on a silent all-null object.
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'node-cli-')));
    vi.stubEnv('ASHLR_HOME', dir);
    const synced = await cli('replica', 'sync', '--json');
    expect(synced.code).toBe(1);
    const out = JSON.parse(synced.out);
    expect(out).toMatchObject({ schema: 'fleet.replica.status.v1', leader: null, lastAttemptAt: null });
    expect(out.error).toMatchObject({ code: 'no-leader', fix: expect.stringContaining('--leader') });

    // `status` stays a plain read: the same all-null view, exit 0, no error.
    const status = await cli('replica', 'status', '--json');
    expect(status.code).toBe(0);
    const view = JSON.parse(status.out);
    expect(view).toMatchObject({ leader: null });
    expect(view.error).toBeUndefined();
  });

  it('help advertises the embedded-task enqueue flags a producer needs', async () => {
    // The codex-file task path is how a job carries real work to a node; it
    // must be discoverable from `phm node --help`, not only from source.
    const help = (await cli('--help')).out;
    expect(help).toContain('--task-part');
    expect(help).toContain('--task-sha256');
    expect(help).toContain('codex-file');
  });
});

describe('local auth probe', () => {
  const hostsJson = (hosts: Record<string, unknown>) => JSON.stringify({ hosts });
  const successBody = hostsJson({ 'github.com': [{ state: 'success', active: true, host: 'github.com', login: 'octocat' }] });

  it('reads the --json hosts body and captures only stdout', () => {
    const run = vi.fn().mockReturnValue({ status: 0, error: undefined, stdout: successBody });
    // executable: () => false leaves no allowlisted gh, so the probe falls back
    // to the bare name — the PATH-only behavior this machine's real gh would
    // otherwise resolve past.
    expect(probeLocalAuth(run as never, { executable: () => false })).toBe('ok');
    expect(run).toHaveBeenCalledWith('gh', ['auth', 'status', '--json', 'hosts'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] }));
    // A non-zero exit is a fatal gh error (or a gh too old for --json), never
    // an auth state — and a spawn failure is a check that could not complete.
    expect(probeLocalAuth((() => ({ status: 1, stdout: '' })) as never)).toBe('unknown');
    expect(probeLocalAuth((() => ({ error: new Error('ENOENT') })) as never)).toBe('unknown');
  });

  it('spawns the allowlisted gh binary when one is installed, without a PATH lookup', () => {
    // A sanitized environment (sandboxed agent, launchd) can strip PATH while gh
    // still sits at a standard install path; the probe must find it there and
    // report the real verdict instead of 'unknown'.
    const run = vi.fn().mockReturnValue({ status: 0, error: undefined, stdout: successBody });
    const deps = { home: '/nonexistent-home', execPath: '/nonexistent-node',
      executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    expect(probeLocalAuth(run as never, deps)).toBe('ok');
    expect(run).toHaveBeenCalledWith('/opt/homebrew/bin/gh', ['auth', 'status', '--json', 'hosts'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] }));
  });
});

describe('gh auth probe with absence', () => {
  const enoent = () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const hostsJson = (hosts: Record<string, unknown>) => JSON.stringify({ hosts });
  const ghRun = (stdout: string) => (() => ({ status: 0, error: undefined, stdout })) as never;

  it('reports absent only when no allowlisted binary resolved and PATH found no gh', () => {
    // executable: () => false leaves the allowlist empty, so the probe falls
    // back to the bare name; an ENOENT there means PATH found nothing either —
    // the one case 'absent' is provable, the state providerSignIn reports.
    expect(probeGhAuth((() => ({ error: enoent() })) as never, { executable: () => false })).toBe('absent');
    // probeLocalAuth keeps NodeAuth's three states for node records: the same
    // provable absence collapses to 'unknown' on the join/beat vocabulary.
    expect(probeLocalAuth((() => ({ error: enoent() })) as never, { executable: () => false })).toBe('unknown');
  });

  it('keeps unknown when an allowlisted gh resolved but its spawn failed', () => {
    // A binary at an allowlisted path proves gh is installed; an ENOENT against
    // it (a race, a broken symlink target) is a failed check, not an absent CLI.
    const deps = { home: '/nonexistent-home', execPath: '/nonexistent-node',
      executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    expect(probeGhAuth((() => ({ error: enoent() })) as never, deps)).toBe('unknown');
  });

  it('keeps unknown for a PATH gh that failed for any non-ENOENT reason', () => {
    // EACCES, a timeout kill or any other spawn failure leaves presence or the
    // check unproven — never a guessed 'absent' or 'missing'.
    expect(probeGhAuth((() => ({ error: Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' }) })) as never,
      { executable: () => false })).toBe('unknown');
    expect(probeGhAuth((() => ({ status: null, signal: 'SIGTERM' })) as never,
      { executable: () => false })).toBe('unknown');
  });

  it('reports the sign-in verdicts the --json hosts body proves', () => {
    const deps = { executable: () => false };
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'success' }] })), deps)).toBe('ok');
    // gh's own "not logged into any GitHub hosts" body — the one shape that
    // proves signed-out outright.
    expect(probeGhAuth(ghRun('{"hosts":{}}'), deps)).toBe('missing');
    // A dead credential still reads missing: HTTP 401 and gh's removed-
    // credential state are the only failures that prove sign-out.
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'error', error: 'HTTP 401: Bad credentials (https://api.github.com/user)' }] })), deps)).toBe('missing');
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'refresh_expired', error: 'refresh token for github.com was rejected' }] })), deps)).toBe('missing');
    // The misdiagnosis this probe exists to fix: gh's human report calls a
    // transport failure "token is invalid" too (cli/cli#12891), but --json
    // keeps the real error on the entry — a failed api.github.com read proves
    // nothing about the sign-in, so it is 'unknown', never 'missing'.
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'error', error: 'lookup api.github.com: no such host' }] })), deps)).toBe('unknown');
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'timeout', error: 'net/http: request canceled' }] })), deps)).toBe('unknown');
    expect(probeGhAuth(ghRun(hostsJson({ 'github.com': [{ state: 'error', error: 'HTTP 403: API rate limit exceeded for user ID 1.' }] })), deps)).toBe('unknown');
    // One dead credential beside one unproven failure keeps the whole check
    // unknown — the transport failure means the sign-in state is not proven.
    expect(probeGhAuth(ghRun(hostsJson({
      'github.com': [{ state: 'error', error: 'HTTP 401: Bad credentials' }],
      'ghe.example.com': [{ state: 'error', error: 'dial tcp: i/o timeout' }],
    })), deps)).toBe('unknown');
    // Garbage bodies and fatal exits never guess a verdict.
    expect(probeGhAuth(ghRun('not json'), deps)).toBe('unknown');
    expect(probeGhAuth((() => ({ status: 1, stdout: '' })) as never, deps)).toBe('unknown');
  });
});

describe('gh scopes probe', () => {
  const hostsJson = (hosts: Record<string, unknown>) => JSON.stringify({ hosts });
  const ghRun = (stdout: string) => (() => ({ status: 0, error: undefined, stdout })) as never;
  const deps = { executable: () => false };

  it('reports ok when the deciding credential carries repo or public_repo', () => {
    // repo implies public_repo; public_repo alone covers fork and
    // pull-request writes on this public repository.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'repo, gist, workflow' }] })), deps)).toBe('ok');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'public_repo, gist' }] })), deps)).toBe('ok');
    // Scope matching is exact and case-insensitive: 'Repo:status' style
    // granular subsets and unrelated names never satisfy the write scope.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: ' Repo , gist' }] })), deps)).toBe('ok');
    // A single entry with no active marker is still the one credential —
    // the fallback for a gh too old to mark `active`.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', scopes: 'gist, repo' }] })), deps)).toBe('ok');
  });

  it('reads the active entry — an environment token shadows the stored login', () => {
    // GH_TOKEN set: gh marks the env credential active and the stored login
    // inactive, so the env token's scopes are what `gh repo fork` sends —
    // the stored login's repo scope cannot vouch for it.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [
      { state: 'success', active: true, tokenSource: 'GH_TOKEN', scopes: 'gist, read:org' },
      { state: 'success', active: false, tokenSource: 'hosts.yml', scopes: 'repo, workflow' },
    ] })), deps)).toBe('missing');
    // And the reverse: a scopeless stored login cannot mask an env token
    // that does carry the write scope.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [
      { state: 'success', active: true, tokenSource: 'GITHUB_TOKEN', scopes: 'repo' },
      { state: 'success', active: false, tokenSource: 'hosts.yml', scopes: 'gist' },
    ] })), deps)).toBe('ok');
  });

  it('reports missing only on a proven scope list without a write scope', () => {
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'gist, read:org' }] })), deps)).toBe('missing');
    // Granular subsets are not the write scope: repo:status grants
    // commit-status access, never fork or pull-request writes.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'repo:status, gist' }] })), deps)).toBe('missing');
  });

  it('keeps unknown when the scopes cannot be proven', () => {
    // A fine-grained PAT reports no OAuth scopes — permissions unproven,
    // never a guessed 'missing'.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true }] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: '' }] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: '  ' }] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 42 }] })), deps)).toBe('unknown');
    // No github.com host — the contribution path writes nowhere else.
    expect(probeGhScopes(ghRun(hostsJson({ 'ghe.example.com': [{ state: 'success', active: true, scopes: 'repo' }] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun('{"hosts":{}}'), deps)).toBe('unknown');
    // Several credentials and none marked active cannot prove which one
    // commands resolve; several marked is malformed the same way.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [
      { state: 'success', scopes: 'repo' }, { state: 'success', scopes: 'gist' },
    ] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [
      { state: 'success', active: true, scopes: 'repo' }, { state: 'success', active: true, scopes: 'gist' },
    ] })), deps)).toBe('unknown');
    // A dead deciding entry, a non-object entry, a malformed body, a
    // fatal exit and a spawn failure all stay unproven.
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [{ state: 'error', active: true, scopes: 'repo' }] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun(hostsJson({ 'github.com': [null] })), deps)).toBe('unknown');
    expect(probeGhScopes(ghRun('not json'), deps)).toBe('unknown');
    expect(probeGhScopes((() => ({ status: 1, stdout: '' })) as never, deps)).toBe('unknown');
    expect(probeGhScopes((() => ({ status: null, signal: 'SIGTERM' })) as never, deps)).toBe('unknown');
    expect(probeGhScopes((() => ({ error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })) as never, deps)).toBe('unknown');
  });

  it('spawns the same allowlisted gh auth status command', () => {
    const run = vi.fn().mockReturnValue({ status: 0, error: undefined,
      stdout: hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'repo' }] }) });
    const d = { home: '/nonexistent-home', execPath: '/nonexistent-node',
      executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    expect(probeGhScopes(run as never, d)).toBe('ok');
    expect(run).toHaveBeenCalledWith('/opt/homebrew/bin/gh', ['auth', 'status', '--json', 'hosts'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] }));
  });
});

describe('combined gh auth+scopes probe', () => {
  const enoent = () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const hostsJson = (hosts: Record<string, unknown>) => JSON.stringify({ hosts });
  const ghRun = (stdout: string) => (() => ({ status: 0, error: undefined, stdout })) as never;
  const deps = { executable: () => false };

  it('answers both verdicts from ONE gh auth status spawn', () => {
    // `gh auth status` validates the credential against GitHub's API on
    // every call, so status pays it once: the sign-in verdict and the
    // credential's scope verdict classify the same --json hosts body.
    const run = vi.fn().mockReturnValue({ status: 0, error: undefined,
      stdout: hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'repo, gist' }] }) });
    expect(probeGhAuthScopes(run as never, deps)).toEqual({ auth: 'ok', scopes: 'ok' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('gh', ['auth', 'status', '--json', 'hosts'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] }));
  });

  it('keeps each classifier\'s own verdict on the shared body', () => {
    // Signed in but scopeless: auth 'ok', scopes 'missing' — the same
    // pair the per-verdict probes would each have read.
    expect(probeGhAuthScopes(ghRun(hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'gist' }] })), deps))
      .toEqual({ auth: 'ok', scopes: 'missing' });
    // A proven-dead credential reads missing on the auth half while the
    // scopes half stays 'unknown' — its deciding entry never succeeded.
    expect(probeGhAuthScopes(ghRun(hostsJson({ 'github.com': [{ state: 'error', error: 'HTTP 401: Bad credentials' }] })), deps))
      .toEqual({ auth: 'missing', scopes: 'unknown' });
    // gh's empty-hosts body proves signed-out; scopes has no deciding
    // credential to prove anything about, so it stays 'unknown'.
    expect(probeGhAuthScopes(ghRun('{"hosts":{}}'), deps)).toEqual({ auth: 'missing', scopes: 'unknown' });
    // A transport failure proves nothing about sign-in or scopes.
    expect(probeGhAuthScopes(ghRun(hostsJson({ 'github.com': [{ state: 'error', error: 'lookup api.github.com: no such host' }] })), deps))
      .toEqual({ auth: 'unknown', scopes: 'unknown' });
  });

  it('keeps the absent/unknown split on spawn failures exactly like probeGhAuth', () => {
    // No allowlisted binary and a PATH ENOENT: absence is provable on the
    // auth half; the scopes half has no gh to ask, 'unknown' like
    // probeGhScopes' every-failure rule.
    expect(probeGhAuthScopes((() => ({ error: enoent() })) as never, { executable: () => false }))
      .toEqual({ auth: 'absent', scopes: 'unknown' });
    // A resolved allowlisted binary whose spawn failed is a check that
    // could not complete, never a guessed absence.
    const installed = { home: '/nonexistent-home', execPath: '/nonexistent-node',
      executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    expect(probeGhAuthScopes((() => ({ error: enoent() })) as never, installed))
      .toEqual({ auth: 'unknown', scopes: 'unknown' });
    // A fatal exit or a killed probe leaves both halves unproven.
    expect(probeGhAuthScopes((() => ({ status: 1, stdout: '' })) as never, deps))
      .toEqual({ auth: 'unknown', scopes: 'unknown' });
    expect(probeGhAuthScopes((() => ({ status: null, signal: 'SIGTERM' })) as never, deps))
      .toEqual({ auth: 'unknown', scopes: 'unknown' });
  });

  it('spawns the same allowlisted gh binary the per-verdict probes resolve', () => {
    const run = vi.fn().mockReturnValue({ status: 0, error: undefined,
      stdout: hostsJson({ 'github.com': [{ state: 'success', active: true, scopes: 'repo' }] }) });
    const d = { home: '/nonexistent-home', execPath: '/nonexistent-node',
      executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    expect(probeGhAuthScopes(run as never, d)).toEqual({ auth: 'ok', scopes: 'ok' });
    expect(run).toHaveBeenCalledWith('/opt/homebrew/bin/gh', ['auth', 'status', '--json', 'hosts'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] }));
  });
});

describe('carried G02 plan behavior', () => {
  it('keeps shared slot reservations in an owner-scoped plan', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots'),
      }]);
      expect(f.box.view(['A']).routes).toEqual(scoped);
      expect(f.box.pull(worker)?.job.id).toBe('job-b');
    });
  it('scopes the preview after reserving shared slots in pull order', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      const other = f.mac.join('z-b-only', { owners: ['B'] })!;
      f.box.enqueue('job-a', { owner: 'A' });
      f.box.enqueue('job-b', { owner: 'B' });

      const expected = [{ jobId: 'job-b', owner: 'B', nodeId: 'z-b-only' }];
      expect(f.box.plan('B')).toEqual(expected);
      expect(f.box.view(['B']).routes).toEqual(expected);
      expect(f.box.pull(shared)?.job.id).toBe('job-a');
      expect(f.mac.pull(other)?.job.id).toBe('job-b');
    });
  it('reserves slots for earlier work in an owner-scoped preview', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-a', { owner: 'A' });
      f.box.enqueue('job-b', { owner: 'B' });

      expect(f.box.plan('B')).toEqual([
        { jobId: 'job-b', owner: 'B', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      const first = f.box.pull(worker)!;
      expect(first.job.id).toBe('job-a');
      expect(f.box.plan('B')[0]!.nodeId).toBeNull();
      expect(f.box.pull(worker)).toBeNull();
    });
  it('keeps a scoped preview consistent with pull when owners share a worker slot', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'B' });
      f.box.enqueue('second', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([
        { jobId: 'second', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(f.box.view(['A']).routes).toEqual(scoped);
      const pulled = f.box.pull(worker)!;
      expect(pulled.job.id).toBe('first');
      expect(f.box.plan('A')).toEqual(scoped);

      expect(f.box.complete(pulled.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'second', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(worker)?.job.id).toBe('second');
    });
  it('accounts for earlier work from other owners in a scoped plan', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['first', 'second'], slots: 1 })!;
      f.box.enqueue('first-job', { owner: 'first' });
      f.box.enqueue('second-job', { owner: 'second' });

      const scoped = f.box.plan('second');
      expect(scoped).toEqual([{ jobId: 'second-job', owner: 'second', nodeId: null,
        fix: expect.stringContaining('no free job slots') }]);
      expect(f.box.view(['second']).routes).toEqual(scoped);
      expect(f.box.pull(shared)?.job.id).toBe('first-job');
    });
  it('keeps a scoped preview consistent with pulls on a shared worker', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      expect(f.box.plan('A')).toEqual(f.box.view(['A']).routes);
      expect(f.box.plan('A')).toEqual([
        { jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      const first = f.box.pull(worker)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.plan('A')[0]?.nodeId).toBeNull();
      expect(f.box.complete(first.claim, 'ok')).toBe(true);
      expect(f.box.plan('A')[0]?.nodeId).toBe('shared');
      expect(f.box.pull(worker)?.job.id).toBe('job-a');
    });
  it('scopes plan output after reserving shared slots in queue order', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const preview = f.box.plan('A');
      expect(preview).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots'),
      }]);
      expect(preview).toEqual(f.box.view(['A']).routes);
      expect(f.box.pull(worker)?.job.id).toBe('job-b');
      expect(f.box.plan('A')).toEqual(preview);
      expect(f.box.pull(worker)).toBeNull();
    });
  it('accounts for earlier jobs from other owners when previewing a shared slot', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots'),
      }]);
      expect(scoped).toEqual(f.box.view(['A']).routes);
      const pulled = f.box.pull(shared)!;
      expect(pulled.job.id).toBe('job-b');
      expect(f.box.complete(pulled.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
    });
  it('scopes the preview without skipping earlier reservations on a shared node', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['a', 'b'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'a' });
      f.box.enqueue('second', { owner: 'b' });

      const scoped = f.box.plan('b');
      expect(scoped).toEqual([expect.objectContaining({ jobId: 'second', owner: 'b', nodeId: null })]);
      expect(scoped).toEqual(f.box.view(['b']).routes);
      const pulled = f.box.pull(shared)!;
      expect(pulled.job.id).toBe('first');
      expect(f.box.complete(pulled.claim, 'done')).toBe(true);
      expect(f.box.plan('b')).toEqual([{ jobId: 'second', owner: 'b', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('second');
    });
  it('previews shared slot reservations in the owner-scoped plan without exposing other jobs', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      expect(f.box.plan('A')).toEqual([
        { jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(f.box.plan('A')).toEqual(f.box.view(['A']).routes);
      const pulled = f.box.pull(worker)!;
      expect(pulled.job.id).toBe('job-b');
      expect(f.box.complete(pulled.claim, 'ok')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(worker)?.job.id).toBe('job-a');
    });
  it('previews the same shared-slot assignments as pull without exposing other jobs', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'B' });
      f.box.enqueue('second', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{ jobId: 'second', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') }]);
      expect(scoped).toEqual(f.box.view(['A']).routes);
      const pulled = f.box.pull(shared)!;
      expect(pulled.job.id).toBe('first');
      expect(f.box.pull(shared)).toBeNull();

      expect(f.box.complete(pulled.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'second', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('second');
    });
  it('previews the same shared-slot reservations as pull without showing other owners’ jobs', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual(f.box.view(['A']).routes);
      expect(scoped).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: null,
        fix: expect.stringContaining('no free job slots') }]);

      const first = f.box.pull(worker)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.complete(first.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(worker)?.job.id).toBe('job-a');
    });
  it('counts claims from other owners against a slot only for the live session', () => {
      const f = fixture();
      const a = f.box.join('a', { owners: ['alpha', 'beta'], slots: 1 })!;
      f.mac.join('b', { owners: ['beta'] });
      f.box.enqueue('alpha-job', { owner: 'alpha' });
      expect(f.box.pull(a)?.job.id).toBe('alpha-job');
      f.box.enqueue('beta-job', { owner: 'beta' });
      expect(f.box.plan('beta')).toMatchObject([{ jobId: 'beta-job', nodeId: 'b' }]);

      expect(f.box.leave(a)).toBe(true);
      const replacement = f.box.join('a', { owners: ['alpha', 'beta'], slots: 1 })!;
      expect(f.box.plan('beta')).toMatchObject([{ jobId: 'beta-job', nodeId: 'a' }]);
      expect(f.box.pull(replacement)?.job.id).toBe('beta-job');
    });
  it('scopes the preview after allocating shared slots across owners', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'B' });
      f.box.enqueue('second', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual(f.box.view(['A']).routes);
      expect(scoped).toEqual([{
        jobId: 'second', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots'),
      }]);
      expect(f.box.pull(shared)?.job.id).toBe('first');
      expect(f.box.pull(shared)).toBeNull();
    });
  it('reserves shared slots across owners before filtering the plan', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      expect(f.box.plan('A')).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null,
        fix: expect.stringContaining('no free job slots'),
      }]);
      const backup = f.mac.join('z-backup', { owners: ['A'], slots: 1 })!;
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'z-backup' }]);
      expect(f.mac.pull(backup)?.job.id).toBe('job-a');
      expect(f.box.pull(shared)?.job.id).toBe('job-b');
    });
  it('keeps shared slot reservations in the owner-scoped plan', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([
        { jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(scoped).toEqual(f.box.view(['A']).routes);
      const first = f.box.pull(shared)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.complete(first.claim, 'ok')).toBe(true);

      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('job-a');
    });
  it('scopes plan output while honoring earlier reservations from another owner', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') }]);
      expect(scoped).toEqual(f.box.view(['A']).routes);

      const first = f.box.pull(shared)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.complete(first.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('job-a');
    });
  it('keeps scoped plans consistent with pull when owners share a slot', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'A' });
      f.box.enqueue('second', { owner: 'B' });

      const scoped = f.box.plan('B');
      expect(scoped).toEqual([{ jobId: 'second', owner: 'B', nodeId: null,
        fix: expect.stringContaining('no free job slots') }]);
      expect(scoped).toEqual(f.box.view(['B']).routes);
      expect(f.box.pull(worker)?.job.id).toBe('first');
    });
  it('reserves shared slots in queue order before filtering a plan by owner', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null,
        fix: expect.stringContaining('no free job slots'),
      }]);
      expect(scoped).toEqual(f.box.plan().filter(route => route.owner === 'A'));
      expect(f.box.pull(shared)?.job.id).toBe('job-b');
    });
  it('accounts for other owners competing for a shared slot in scoped plans', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: null,
        fix: expect.stringContaining('no free job slots') }]);
      expect(f.box.view(['A']).routes).toEqual(scoped);
      const first = f.box.pull(shared)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.complete(first.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('job-a');
    });
  it('the gh fix follows the auth state the blocked nodes actually reported', () => {
      // 'missing' proves gh is installed but signed out: login is the step.
      let f = fixture();
      const signedOut = f.box.join('signed-out', { owners: ['o'], caps: ['gh'] })!;
      f.box.heartbeat(signedOut, { auth: 'missing' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      expect(f.box.plan()[0]!.fix).toContain('gh auth login');

      // Never reported: the node's own --probe-auth beat is the discovery step —
      // it may already be signed in, so login is only the follow-up.
      f = fixture();
      f.box.join('unprobed', { owners: ['o'], caps: ['gh'] });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const unprobed = f.box.plan()[0]!.fix;
      expect(unprobed).toContain('--probe-auth');
      expect(unprobed).toContain('gh auth login');

      // 'unknown' means the probe found no usable gh: install the CLI first —
      // 'gh auth login' alone cannot fix a machine without gh.
      f = fixture();
      const noGh = f.box.join('no-gh', { owners: ['o'], caps: ['gh'] })!;
      f.box.heartbeat(noGh, { auth: 'unknown' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const unknown = f.box.plan()[0]!.fix;
      expect(unknown).toContain('Install gh');
      expect(unknown).toContain('cli.github.com');
      expect(unknown).not.toBe(unprobed);
    });
  it('keeps shared slot reservations in owner-scoped previews', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['a', 'b'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'a' });
      f.mac.enqueue('second', { owner: 'b' });

      const scoped = f.mac.plan('b');
      expect(scoped).toEqual([
        { jobId: 'second', owner: 'b', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(scoped).toEqual(f.mac.view(['b']).routes);
      expect(f.box.pull(worker)?.job.id).toBe('first');
    });
  it('previews the same shared slot reservations as status and pull', () => {
      const f = fixture();
      const worker = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'B' });
      f.box.enqueue('second', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual(f.box.view(['A']).routes);
      expect(scoped).toEqual([{ jobId: 'second', owner: 'A', nodeId: null,
        fix: expect.stringContaining('no free job slots') }]);

      const first = f.box.pull(worker)!;
      expect(first.job.id).toBe('first');
      expect(f.box.complete(first.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'second', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(worker)?.job.id).toBe('second');
    });
  it('names gh auth, not missing caps, when one node advertises them and another lacks them', () => {
      const f = fixture();
      // node-a advertises gh but its local gh login is missing; node-b lacks the
      // cap entirely. "No node advertises gh" would be false — node-a does, and
      // `gh auth login` plus --probe-auth is the nearer unblock.
      const a = f.box.join('node-a', { owners: ['o'], caps: ['gh'] })!;
      f.box.join('node-b', { owners: ['o'], caps: ['build'] });
      f.box.heartbeat(a, { auth: 'missing' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      expect(f.box.plan()[0]).toMatchObject({ nodeId: null, fix: expect.stringContaining('gh auth login') });
      expect(f.box.plan()[0]!.fix).not.toContain('No node owned by');
    });

    it('keeps the all-declined fix when a declined node still advertises the caps another node lacks', () => {
      const f = fixture();
      const a = f.box.join('node-a', { owners: ['o'], caps: ['gh'] })!;
      f.box.join('node-b', { owners: ['o'], caps: ['build'] });
      f.box.heartbeat(a, { auth: 'ok' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const claim = f.box.pull(a)!;
      f.box.release(claim.claim, true);
      // node-a declined (it had every cap when it pulled); node-b lacks gh. The
      // caps fix's "no node advertises" claim is false, so the declined fix —
      // whose advice also unblocks node-b — is the honest one.
      const plan = f.box.plan()[0]!;
      expect(plan.nodeId).toBeNull();
      expect(plan.fix).toContain('unrun');
      expect(plan.fix).not.toContain('No node owned by');
    });
  it('accounts for shared slots before filtering the routing preview by owner', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('first', { owner: 'A' });
      f.box.enqueue('second', { owner: 'B' });

      expect(f.box.plan('B')).toEqual([
        { jobId: 'second', owner: 'B', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(f.box.plan('B')).toEqual(f.box.view(['B']).routes);
      const first = f.box.pull(shared)!;
      expect(first.job.id).toBe('first');
      expect(f.box.complete(first.claim, 'done')).toBe(true);

      expect(f.box.plan('B')).toEqual([{ jobId: 'second', owner: 'B', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('second');
    });
  it('keeps reservations from hidden jobs in an owner-scoped plan', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const preview = f.box.plan('A');
      expect(preview).toEqual([
        { jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots') },
      ]);
      expect(preview).toEqual(f.box.view(['A']).routes);
      const pulled = f.box.pull(shared)!;
      expect(pulled.job.id).toBe('job-b');
      expect(f.box.plan('A')).toEqual(preview);
      expect(f.box.complete(pulled.claim, 'done')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
    });
  it('preserves queue competition for a shared slot in an owner-scoped plan', () => {
      const f = fixture();
      const shared = f.box.join('shared', { owners: ['A', 'B'], slots: 1 })!;
      f.box.enqueue('job-b', { owner: 'B' });
      f.box.enqueue('job-a', { owner: 'A' });

      const scoped = f.box.plan('A');
      expect(scoped).toEqual(f.box.view(['A']).routes);
      expect(scoped).toEqual([{
        jobId: 'job-a', owner: 'A', nodeId: null, fix: expect.stringContaining('no free job slots'),
      }]);
      const first = f.box.pull(shared)!;
      expect(first.job.id).toBe('job-b');
      expect(f.box.complete(first.claim, 'ok')).toBe(true);
      expect(f.box.plan('A')).toEqual([{ jobId: 'job-a', owner: 'A', nodeId: 'shared' }]);
      expect(f.box.pull(shared)?.job.id).toBe('job-a');
    });
    it('the caps fix names a live node and prints its rejoin command', () => {
      const f = fixture();
      f.box.join('mac-1', { owners: ['o', 'ops'], caps: ['build'], slots: 2 });
      f.box.enqueue('j', { owner: 'o', requires: ['gh', 'build'] });
      const route = f.box.plan('o')[0]!;
      expect(route.nodeId).toBeNull();
      // The rejoin names the live node and keeps every advertised owner, cap and
      // slot. The node is live, so the fix leads with its leave — the join a
      // live node refuses — and still closes on the join so the standalone path
      // can append --watch.
      expect(route.fix).toContain('On mac-1, leave and rejoin — phm node leave --node mac-1 --session 1; then rejoin with: phm node join --node mac-1 --owner o,ops --caps build,gh --slots 2');
    });

    it('the caps fix restores the declared bound, never a beat-zeroed effective one', () => {
      const f = fixture();
      // slotsBound 4 is the join's durable bound; a beat-level --slots 0 (the
      // keep-alive's unreportable-hold zero or a manual beat) zeroed only the
      // effective slots. The rejoin must carry --slots 4 — printing the live
      // zero would pin --slots 0 as the new durable bound and hold the node
      // at zero even after the hold clears.
      const s = f.box.join('mac-1', { owners: ['o'], caps: ['build'], slots: 4 })!;
      f.box.heartbeat(s, { slots: 0 });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const route = f.box.plan('o')[0]!;
      expect(route.nodeId).toBeNull();
      expect(route.fix).toContain('rejoin with: phm node join --node mac-1 --owner o --caps build,gh --slots 4');
      expect(route.fix).not.toContain('--slots 0');
    });

    it('the caps fix omits --slots when no bound was ever declared', () => {
      const f = fixture();
      // Join without --slots leaves slotsBound undefined; beats — a manual
      // --slots 0 or a measured sample's count — only move the effective
      // slots. The rejoin must not invent a durable bound from either.
      const s = f.box.join('mac-1', { owners: ['o'], caps: ['build'] })!;
      f.box.heartbeat(s, { slots: 0 });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const route = f.box.plan('o')[0]!;
      expect(route.nodeId).toBeNull();
      expect(route.fix).toContain('rejoin with: phm node join --node mac-1 --owner o --caps build,gh');
      expect(route.fix).not.toContain('--slots');
    });

    it('the caps fix prefers a caps-only node over one that would still refuse on auth', () => {
      const f = fixture();
      const blocked = f.box.join('auth-blocked', { owners: ['o'], caps: ['build'] })!;
      f.box.heartbeat(blocked, { auth: 'missing' });
      const clean = f.box.join('caps-only', { owners: ['o'], caps: ['build', 'gh'], slots: 1 })!;
      f.box.heartbeat(clean, { auth: 'ok' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh', 'build', 'codex'] });
      const route = f.box.plan('o')[0]!;
      // caps-only misses codex alone and its gh auth is ok; auth-blocked misses
      // gh and codex and would still refuse on auth after a rejoin.
      expect(route.fix).toContain('On caps-only, leave and rejoin —');
      expect(route.fix).not.toContain('auth-blocked');

      // Equal missing-cap counts: id order would name auth-blocked, but the
      // rejoin would leave that node refused on auth.
      const g = fixture();
      const still = g.box.join('auth-blocked', { owners: ['o'], caps: ['build'] })!;
      g.box.heartbeat(still, { auth: 'missing' });
      const ready = g.box.join('caps-only', { owners: ['o'], caps: ['other'] })!;
      g.box.heartbeat(ready, { auth: 'ok' });
      g.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const tie = g.box.plan('o')[0]!;
      expect(tie.fix).toContain('On caps-only, leave and rejoin —');
      expect(tie.fix).not.toContain('auth-blocked');
    });

    it('the auth fix names the node and prints a runnable probe beat', () => {
      const f = fixture();
      const s = f.box.join('gh-box', { owners: ['o'], caps: ['gh'] })!;
      f.box.heartbeat(s, { auth: 'missing' });
      f.box.enqueue('j', { owner: 'o', requires: ['gh'] });
      const route = f.box.plan('o')[0]!;
      expect(route.nodeId).toBeNull();
      expect(route.fix).toContain('gh auth login');
      expect(route.fix).toContain(`phm node beat --node gh-box --session ${s.session} --probe-auth`);
    });

    it('a pool witness does not print a probe beat for another machine', () => {
      const f = fixture();
      initializePool(f.store, 'primary-mac', 'backup-mac', 1_000);
      f.box.join('mac-1', { owners: ['o1'], caps: ['build'] });
      const gh = f.box.join('gh-box', { owners: ['o2'], caps: ['gh'] })!;
      f.box.heartbeat(gh, { auth: 'missing' });
      f.box.enqueue('j-caps', { owner: 'o1', requires: ['gh'] });
      f.box.enqueue('j-auth', { owner: 'o2', requires: ['gh'] });
      const plan = f.box.plan();
      const caps = plan.find(r => r.jobId === 'j-caps')!;
      const auth = plan.find(r => r.jobId === 'j-auth')!;
      expect(caps.nodeId).toBeNull();
      expect(caps.fix).toContain('On mac-1, rejoin with: phm node join --node mac-1');
      // The caps fix names the gh-login prerequisite too — but on a pool
      // witness no --probe-auth beat is runnable from here, so the caveat
      // stays guidance, the same boundary the auth fix draws.
      expect(caps.fix).toContain('gh auth login');
      expect(caps.fix).not.toContain('--probe-auth');
      expect(auth.nodeId).toBeNull();
      expect(auth.fix).toContain('gh auth login');
      // A witness must not probe auth: that beat would read this machine, not the node's.
      expect(auth.fix).not.toContain('phm node beat');
    });
});
