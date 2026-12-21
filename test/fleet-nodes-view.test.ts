/**
 * `phm nodes`: the read-only join of the tailnet read and the node registry.
 * Every source is injected; no real tailscale, home directory or registry is read.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_COMMANDS } from '../src/cli/help.js';
import { cmdNodes, type NodesCliDeps } from '../src/cli/nodes.js';
import type { HostStats, NodeRecord, NodesState } from '../src/core/drive/nodes/state.js';
import { createFleetRuntimeIdentityApi } from '../src/core/verse/fleet-runtime-identity-api.js';
import { VERSE_FLEET_NODES_PATH, createFleetHostReachApi } from '../src/core/verse/fleet-host-reach-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';
import { narrowComputers } from '../src/web-ui/routes/verse/fleet-host/computers-model.js';
import { chooseNodeForLane, NODES_SCHEMA, nodesThatCanTake, readNodesView, selfUnverifiedCaps, type NodeRow, type NodesRegistry, type NodesView, type NodesViewDeps } from '../src/core/fleet/nodes-view.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const GIB = 1024 ** 3;
const stats = (usedGib: number, load: number): HostStats => ({
  sampledAtMs: NOW, uptimeSeconds: 60, load: [load, load, load], ramTotal: 32 * GIB, ramUsed: usedGib * GIB, diskFree: null,
  cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })),
});
const node = (nodeId: string, extra: Partial<NodeRecord> = {}): NodeRecord => ({
  nodeId, session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['claude', 'codex'], slots: 2, ...extra,
});
const POOL = { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' };
const JOIN = 'phm node join --owner acme --primary primary-mac --backup backup-mac';
const registry = (nodes: NodeRecord[], jobs: NodesState['jobs'] = [], extra: Partial<NodesRegistry> = {}): NodesRegistry => ({
  source: 'pool-witness', selfNode: 'node-a', pool: POOL, state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000, nodes, leader: null, jobs }, ...extra,
});
const tailnet = (peers: Record<string, unknown>[], backend = 'Running') => JSON.stringify({
  BackendState: backend, Self: { HostName: 'node-a' }, Peer: Object.fromEntries(peers.map((peer, i) => [`key-${i}`, peer])),
});
const peer = (name: string, online: boolean, lastSeen = '2026-11-17T10:42:00Z') => ({ HostName: name, OS: 'macOS', Online: online, LastSeen: lastSeen });
function deps(status: string | null, read: NodesRegistry | Error): NodesViewDeps {
  return {
    peers: { now: () => new Date(NOW), homeDir: () => '/fake-home', exec: () => { if (status === null) throw new Error('ENOENT'); return status; } },
    readRegistry: () => { if (read instanceof Error) throw read; return read; },
    localStats: () => stats(20, 2), hostName: () => 'node-a.fake.example', timeZone: 'UTC',
  };
}
const NO_POOL: NodesRegistry = { source: 'none', state: null, selfNode: null, pool: null };

afterEach(() => { vi.restoreAllMocks(); });

describe('readNodesView', () => {
  it('projects current app observations while leaving stale or absent samples unmeasured', () => {
    const apps = [{ id: 'ollama', launchedByPhantom: true, idleSeconds: 90 }];
    const d = deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry([
      node('node-b', { hostStats: { ...stats(8, 4), apps } }),
      node('node-c', { hostStats: { ...stats(8, 4), apps, sampledAtMs: NOW - 10 * 60_000 } }),
    ]));
    d.localStats = () => ({ ...stats(20, 2), sampledAtMs: NOW + 1, apps: [] });
    const view = readNodesView(d);
    expect(view.nodes.map(row => [row.name, row.apps])).toEqual([['node-a', []], ['node-b', apps], ['node-c', undefined]]);
  });

  it('local only: one row for this computer, measured here, told how to join', () => {
    const view = readNodesView(deps(tailnet([]), NO_POOL));
    expect(view).toEqual({
      schema: 'phantom.nodes-view.v1', readOnly: true, schemaVersion: 1, asOf: '2026-11-17T12:00:00.000Z', self: 'node-a', registry: 'none',
      nodes: [{
        name: 'node-a', isSelf: true, reachable: true, lastSeen: '2026-11-17T12:00:00.000Z', phantom: 'not-running',
        heartbeatAgeSeconds: 'unknown', freeMemoryBytes: 12 * GIB, freeMemoryPercent: 38, diskFreeBytes: 'unknown', load: 2, cpuHeadroomPercent: 75, lanes: 'unknown', auth: 'unknown', jobsRunning: 'unknown', openJobs: 'unknown', fencedJobs: 'unknown', freeSlots: 'unknown',
        stateCode: 'not-running', state: 'reachable but Phantom not running: run `phm node join --owner <scope> --watch` here',
        joined: true, joinCommand: null,
      }],
      reasons: ['no node pool on this computer: other computers cannot join its list (docs/NODES.md)'],
    });
  });

  it('two reachable nodes: ready and busy, with reported memory, CPU, lanes and jobs', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true), { HostName: 'fake-phone', OS: 'iOS', Online: true }]), registry(
      [node('node-a'), node('node-b', { hostStats: stats(8, 4), slots: 1 }), node('worker-3', { capacity: { hostId: 'node-c', sampledAtMs: NOW, ramBytes: 32 * GIB, slots: 0, held: 'memory-pressure' }, slots: 0 })],
      [{ id: 'job-1', state: 'running', claim: { jobId: 'job-1', nodeId: 'node-b', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } }, { id: 'job-2', state: 'pending' }],
    )));
    expect(view.reasons).toEqual([]);
    expect(view.nodes.map(row => [row.name, row.stateCode, row.state])).toEqual([
      ['node-a', 'ready', 'ready for work'],
      ['node-b', 'busy', 'busy: 1 job running, no free slots'],
      ['node-c', 'held', 'holding: low memory'],
    ]);
    expect(view.nodes[1]).toMatchObject({
      reachable: true, phantom: 'running', freeMemoryBytes: 24 * GIB, cpuHeadroomPercent: 50,
      lanes: ['claude', 'codex'], jobsRunning: ['job-1'], freeSlots: 0,
    });
    expect(view.nodes[2]).toMatchObject({ freeMemoryBytes: 'unknown', cpuHeadroomPercent: 'unknown', diskFreeBytes: 'unknown', jobsRunning: [] });
    expect(nodesThatCanTake(view, 'claude').map(row => row.name)).toEqual(['node-a']);
    expect(nodesThatCanTake(view, 'gemini')).toEqual([]);
  });

  it('carries the host-stats disk reading onto the row — measured bytes or unknown, never zero', () => {
    // The same beat sample that reports memory and load also measures free
    // disk (sampleHostStats -> --host-stats); the overview surfaces it so a
    // disk-pressure hold reads as a number, like doctor and pool already show.
    const d = deps(tailnet([peer('node-b', true)]), registry([
      node('node-a'), node('node-b', { hostStats: { ...stats(8, 4), diskFree: 40 * GIB } }),
    ]));
    d.localStats = () => ({ ...stats(20, 2), diskFree: 80 * GIB });
    const view = readNodesView(d);
    expect(view.nodes.find(row => row.isSelf)).toMatchObject({ diskFreeBytes: 80 * GIB });
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({ diskFreeBytes: 40 * GIB });
    // A sample whose statfs failed (diskFree: null) stays unknown — never a
    // verified zero — and so does a machine with no sample at all.
    expect(readNodesView(deps(tailnet([]), NO_POOL)).nodes[0]).toMatchObject({ diskFreeBytes: 'unknown' });
  });

  it('reports the gh verdict the live sessions stamped: ok wins, missing beats unknown, expired sessions never report', () => {
    // The gh fence routing applies is per live session. One session that
    // probed ok keeps the cap honest even when a sibling never probed;
    // 'missing' means a check ran and refused on every live session; with
    // nothing live reporting, the row stays unknown — never a guessed ok.
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true), peer('node-d', true)]), registry(
      [node('node-a'),
       node('node-b', { caps: ['claude', 'gh'], auth: 'ok' }),
       node('node-c', { session: 2, caps: ['gh'], auth: 'missing' }),
       node('node-d', { session: 3, caps: ['gh'], auth: 'ok', expiresAt: NOW - 1 })],
    )));
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({ auth: 'ok' });
    expect(view.nodes.find(row => row.name === 'node-c')).toMatchObject({ auth: 'missing' });
    // node-d's only record is expired: its stale 'ok' is history, not a live
    // report, so the row reports unknown.
    expect(view.nodes.find(row => row.name === 'node-d')).toMatchObject({ auth: 'unknown' });
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({ auth: 'unknown' });
  });

  it('does not count a gh-advertising computer whose login verdict is not ok for gh work', () => {
    // The router's jobBlockers refuses gh jobs unless the node's live session
    // reported auth 'ok', so --can-take gh and the placement advice must apply
    // the same fence: a computer advertising the cap with a missing or
    // unverified login can never take the job the query asks about.
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true), peer('node-d', true)]), registry(
      [node('node-a'),
       node('node-b', { caps: ['claude', 'gh'], auth: 'ok' }),
       node('node-c', { session: 2, caps: ['claude', 'gh'], auth: 'missing' }),
       node('node-d', { session: 3, caps: ['claude', 'gh'], auth: 'unknown' })],
    )));
    expect(view.nodes.map(row => [row.name, row.auth])).toEqual([
      ['node-a', 'unknown'], ['node-b', 'ok'], ['node-c', 'missing'], ['node-d', 'unknown'],
    ]);
    expect(nodesThatCanTake(view, 'gh').map(row => row.name)).toEqual(['node-b']);
    expect(chooseNodeForLane(view, 'gh')).toMatchObject({ node: 'node-b', target: 'remote', reason: 'remote-ready' });
    // Other caps are unaffected: the same computers still serve non-gh lanes.
    expect(nodesThatCanTake(view, 'claude').map(row => row.name)).toEqual(['node-a', 'node-b', 'node-c', 'node-d']);
  });

  it('frees slots for claims no live session can still act on', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry(
      [node('node-a', { slots: 1 }), node('node-b', { session: 2, slots: 1 })],
      [
        { id: 'held', state: 'running', claim: { jobId: 'held', nodeId: 'node-a', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } },
        { id: 'lapsed', state: 'running', claim: { jobId: 'lapsed', nodeId: 'node-b', session: 2, token: 3, leaderToken: 1, expiresAt: NOW - 1 } },
        { id: 'fenced', state: 'running', claim: { jobId: 'fenced', nodeId: 'node-b', session: 1, token: 4, leaderToken: 1, expiresAt: NOW + 5_000 } },
        { id: 'queued', state: 'pending' },
      ],
    )));
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({ jobsRunning: ['held'], freeSlots: 0, stateCode: 'busy' });
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({ jobsRunning: [], freeSlots: 1, stateCode: 'ready' });
    expect(nodesThatCanTake(view, 'codex').map(row => row.name)).toEqual(['node-b']);
  });

  it('reports open work a computer\'s live sessions could claim, deduplicated across them', () => {
    // openJobs is the machine-level join of the per-node eligibility `phm node
    // status` and an empty `pull` report: routable jobs in the union of the
    // computer's live records' owner scopes that at least one live record has
    // no cap, auth or decline fence on. A job two sessions could both take
    // counts once; fenced, out-of-scope, unowned and already-claimed work
    // stays out.
    const capacity = { hostId: 'node-b', sampledAtMs: NOW, ramBytes: 32 * GIB, slots: 4, held: null };
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry(
      [
        node('node-a', { owners: ['acme'], caps: ['claude'] }),
        node('w1', { owners: ['acme'], caps: ['claude'], capacity }),
        node('w2', { session: 2, owners: ['acme'], caps: ['claude'], capacity }),
        node('node-c', { session: 3, owners: ['acme'], caps: ['claude'], expiresAt: NOW - 1 }),
      ],
      [
        { id: 'open-1', state: 'pending', owner: 'acme', requires: ['claude'] },
        { id: 'open-2', state: 'pending', owner: 'acme' },
        { id: 'fenced', state: 'pending', owner: 'acme', requires: ['gemini'] },
        { id: 'other-scope', state: 'pending', owner: 'globex', requires: ['claude'] },
        { id: 'unowned', state: 'pending', requires: ['claude'] },
        { id: 'claimed', state: 'running', owner: 'acme', requires: ['claude'], claim: { jobId: 'claimed', nodeId: 'node-a', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } },
        { id: 'lapsed-claim', state: 'running', owner: 'acme', requires: ['claude'], claim: { jobId: 'lapsed-claim', nodeId: 'node-a', session: 1, token: 3, leaderToken: 1, expiresAt: NOW - 1 } },
      ],
    )));
    // node-a and node-b's two sessions all cover acme+claude unfenced: open-1,
    // open-2 and the lapsed-claim rerun are open to each — counted once per
    // machine, not once per session. fenced (caps), other-scope (owner) and
    // unowned (no scope) never count; claimed is held, not routable.
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({ openJobs: 3 });
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({ openJobs: 3 });
    // node-c's only record is expired: no live session exists to evaluate
    // fences against, so the row reports unknown — never a claimed zero.
    expect(view.nodes.find(row => row.name === 'node-c')).toMatchObject({ openJobs: 'unknown' });
  });

  it('openJobs stays unknown where the registry cannot see the machine\'s jobs', () => {
    // The standalone store is single-host: only this computer's records can
    // hold claims or scopes there, so a tailnet peer's open work is unknown —
    // the same coverage rule jobsRunning applies — while self reports the
    // real count.
    const local = (nodes: NodeRecord[], jobs: NodesState['jobs']): NodesRegistry => ({ source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes, leader: null, jobs } });
    const view = readNodesView(deps(tailnet([peer('studio-mac', true)]), local(
      [node('laptop', { owners: ['acme'], caps: ['claude'] })],
      [{ id: 'job-1', state: 'pending', owner: 'acme', requires: ['claude'] }],
    )));
    expect(view.nodes.find(row => row.isSelf)).toMatchObject({ openJobs: 1 });
    expect(view.nodes.find(row => row.name === 'studio-mac')).toMatchObject({ openJobs: 'unknown' });
  });

  it('reports the fenced complement of open work per machine, with fence kinds and needed caps', () => {
    // fencedJobs is openJobs' complement at machine level: a routable job in
    // a live record's owner scope that EVERY covering live session has at
    // least one cap, auth or decline fence on — the reason "open 0" can read
    // a fenced queue rather than an empty one. The breakdown names each
    // job's best-positioned covering session and capsNeeded unions the caps
    // a --caps rejoin could advertise, version-report caps excluded.
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry(
      [
        node('node-a', { owners: ['acme'], caps: ['claude'], auth: 'missing' }),
        node('node-b', { owners: ['acme'], caps: ['claude', 'gh'], auth: 'ok' }),
      ],
      [
        { id: 'open-1', state: 'pending', owner: 'acme', requires: ['claude'] },
        { id: 'fenced-both', state: 'pending', owner: 'acme', requires: ['gemini'] },
        { id: 'fenced-gh', state: 'pending', owner: 'acme', requires: ['gh'] },
        { id: 'versioned', state: 'pending', owner: 'acme', requires: ['phm-9.9.9'] },
        { id: 'other-scope', state: 'pending', owner: 'globex', requires: ['gemini'] },
      ],
    )));
    // node-a's only session lacks gemini, gh and the phm-9.9.9 build cap, and
    // its gh auth is missing: all three fence it — caps:gemini, caps:gh+auth
    // and caps:phm-9.9.9 (a version cap a rejoin cannot advertise, so it
    // never joins capsNeeded — capsVersion names the build instead).
    // open-1 is its only open work; other-scope is outside its owners.
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({
      openJobs: 1,
      fencedJobs: { jobs: 3, caps: 3, auth: 1, declined: 0, capsNeeded: ['gemini', 'gh'], capsVersion: ['phm-9.9.9'] },
    });
    // node-b advertises gh with auth ok, so fenced-gh is open to it; only
    // fenced-both and versioned fence it — caps:gemini and caps:phm-9.9.9.
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({
      openJobs: 2,
      fencedJobs: { jobs: 2, caps: 2, auth: 0, declined: 0, capsNeeded: ['gemini'], capsVersion: ['phm-9.9.9'] },
    });
  });

  it('capsNeeded never lists a local-model cap — the lane plan owns it', () => {
    const view = readNodesView(deps(tailnet([]), registry(
      [node('node-a', { owners: ['acme'], caps: ['claude'] })],
      [
        { id: 'needs-omlx', state: 'pending', owner: 'acme', requires: ['omlx'] },
        { id: 'needs-gemini', state: 'pending', owner: 'acme', requires: ['gemini'] },
      ],
    )));
    // Both jobs fence node-a on caps; capsNeeded names only gemini — omlx is
    // join-managed lane-plan state no --caps rejoin can honestly advertise,
    // the same rule the version-report cap follows. capsLanePlan names the
    // plan-owned half so the fence never reads unexplained.
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({
      fencedJobs: { jobs: 2, caps: 2, auth: 0, declined: 0, capsNeeded: ['gemini'], capsLanePlan: ['omlx'] },
    });
  });

  it('breaks a multi-session fenced job down by the covering session closest to taking it', () => {
    // Two live sessions on one computer cover the same scope. A job fenced
    // for both counts once, under the session with fewest blockers — the
    // machine's best shot — so capsNeeded names a rejoin that could really
    // take it, never a union across sessions whose fences cannot combine
    // into one claim.
    const view = readNodesView(deps(tailnet([]), registry(
      [
        node('node-a', { owners: ['acme'], caps: ['claude'], auth: 'missing', session: 1 }),
        node('node-a', { session: 2, owners: ['acme'], caps: ['claude', 'gh'], auth: 'ok' }),
      ],
      [
        // Session 1 fences caps+auth (2 blockers); session 2 fences caps only
        // (1) — the row reports session 2's fence even though session 1 sorts
        // first, and capsNeeded names only gemini: session 2 already has gh.
        { id: 'best-session', state: 'pending', owner: 'acme', requires: ['gh', 'gemini'] },
        // Declined by both live sessions: fenced with no cap or auth fence.
        { id: 'declined-both', state: 'pending', owner: 'acme', requires: ['claude'], declined: [1, 2] },
        // Open to session 2 (gh cap, auth ok): never fenced for the machine.
        { id: 'open-one', state: 'pending', owner: 'acme', requires: ['gh'] },
      ],
    )));
    expect(view.nodes.find(row => row.name === 'node-a')).toMatchObject({
      openJobs: 1,
      fencedJobs: { jobs: 2, caps: 1, auth: 0, declined: 1, capsNeeded: ['gemini'] },
    });
  });

  it('fencedJobs stays unknown under the same coverage rule as openJobs', () => {
    // The standalone store is single-host: the peer machine's fenced work is
    // unknown exactly where its open work is — never a claimed zero.
    const local = (nodes: NodeRecord[], jobs: NodesState['jobs']): NodesRegistry => ({ source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes, leader: null, jobs } });
    const view = readNodesView(deps(tailnet([peer('studio-mac', true)]), local(
      [node('laptop', { owners: ['acme'], caps: ['claude'] })],
      [
        { id: 'job-1', state: 'pending', owner: 'acme', requires: ['claude'] },
        { id: 'job-2', state: 'pending', owner: 'acme', requires: ['gemini'] },
      ],
    )));
    expect(view.nodes.find(row => row.isSelf)).toMatchObject({
      openJobs: 1, fencedJobs: { jobs: 1, caps: 1, auth: 0, declined: 0, capsNeeded: ['gemini'] } });
    expect(view.nodes.find(row => row.name === 'studio-mac')).toMatchObject({ openJobs: 'unknown', fencedJobs: 'unknown' });
  });

  it('pool workers sharing one measured host count its free slots once, not per session', () => {
    // Two worker sessions on node-b each advertise slots=4 derived from the same
    // shared host budget; the machine's free slots are the host's, not their sum.
    const capacity = { hostId: 'node-b', sampledAtMs: NOW, ramBytes: 32 * GIB, slots: 4, held: null };
    const records = [
      node('w1', { capacity, slots: 4 }),
      node('w2', { session: 2, capacity, slots: 4 }),
    ];
    const jobs: NodesState['jobs'] = [{ id: 'job-1', state: 'running', claim: { jobId: 'job-1', nodeId: 'w1', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } }];
    const pooled = registry(records, jobs);
    pooled.state!.pool = { primary: 'primary-mac', backup: 'backup-mac', active: 'primary', epoch: 1, heartbeatAt: NOW - 2_000 };
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), pooled));
    // w1: 4 slots - 1 claim = 3; w2: 4 - 0 = 4; shared host reports the tighter 3.
    expect(view.nodes.find(row => row.name === 'node-b')).toMatchObject({ jobsRunning: ['job-1'], freeSlots: 3 });
    // The same records in a non-pool store keep per-session bounds: 4+4-1 = 7.
    const standalone = readNodesView(deps(tailnet([peer('node-b', true)]), registry(records, jobs)));
    expect(standalone.nodes.find(row => row.name === 'node-b')).toMatchObject({ freeSlots: 7 });
  });

  it('standalone registry: sessions on this computer share one slot budget', () => {
    // The standalone store is single-host authority, so two joined node ids
    // are sessions on the same computer: their advertised bounds are one
    // physical budget — the tightest per-session remainder (4-1=3, 4-0=4),
    // never the sum a non-pool store keeps for hosts it cannot prove shared.
    const local = (nodes: NodeRecord[], jobs: NodesState['jobs']): NodesRegistry => ({ source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes, leader: null, jobs } });
    const records = [node('w1', { slots: 4 }), node('w2', { session: 2, slots: 4 })];
    const jobs: NodesState['jobs'] = [{ id: 'job-1', state: 'running', claim: { jobId: 'job-1', nodeId: 'w1', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } }];
    const view = readNodesView(deps(tailnet([]), local(records, jobs)));
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ isSelf: true, jobsRunning: ['job-1'], freeSlots: 3, stateCode: 'ready' });
  });

  it('one offline: says since when, today and on an earlier day', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', false), peer('node-c', false, '2026-11-14T08:05:00Z'), peer('node-d', false, '0001-01-01T00:00:00Z')]),
      registry([node('node-a'), node('node-b', { expiresAt: NOW - 60_000 })])));
    expect(view.nodes.map(row => [row.name, row.reachable, row.state])).toEqual([
      ['node-a', true, 'ready for work'],
      ['node-b', false, 'offline since 10:42'],
      ['node-c', false, 'offline since Nov 14 08:05'],
      ['node-d', false, 'offline'],
    ]);
    expect(view.nodes[1]).toMatchObject({ lastSeen: '2026-11-17T10:42:00.000Z', phantom: 'not-running', lanes: ['claude', 'codex'] });
    expect(nodesThatCanTake(view, 'codex').map(row => row.name)).toEqual(['node-a']);
  });

  it('Phantom not running: a reachable computer is told the command that actually joins it', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry([node('node-a'), node('node-c', { expiresAt: NOW - 1 })])));
    // node-b was never enrolled: it needs the full pool command. node-c holds an
    // expired session: a configured Mac re-enrolls with bare `phm node join`.
    expect(view.nodes[1]).toMatchObject({ name: 'node-b', reachable: true, phantom: 'not-running', stateCode: 'not-running', joined: false,
      state: `reachable but Phantom not running: run \`${JOIN}\` there`, joinCommand: JOIN });
    expect(view.nodes[2]).toMatchObject({ name: 'node-c', reachable: true, phantom: 'not-running', stateCode: 'not-running', joined: true,
      state: 'reachable but Phantom not running: run `phm node join` there', joinCommand: null });
    expect(nodesThatCanTake(view, 'claude').map(row => row.name)).toEqual(['node-a']);
  });

  it('standalone registry: records are this computer whatever id they joined under', () => {
    const local = (nodes: NodeRecord[]): NodesRegistry => ({ source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes, leader: null, jobs: [] } });
    // The documented join (`phm node join --node laptop --owner acme --caps
    // build,gh`) leaves a record whose id is not this computer's tailnet name.
    // The standalone store is single-host, so the record is this computer:
    // the self row reports Phantom running and the peer named laptop stays
    // not joined instead of inheriting the local heartbeat. With no node pool
    // the peer cannot join this computer's list at all, so no command is
    // shown — and the single-host registry cannot see whether the peer runs
    // its own Phantom, so its status is unknown, never a claimed
    // "not running".
    const view = readNodesView(deps(tailnet([peer('laptop', true)]), local([node('laptop', { caps: ['build', 'gh'], slots: undefined })])));
    expect(view.nodes.map(row => [row.name, row.isSelf, row.phantom, row.state])).toEqual([
      ['node-a', true, 'running', 'Phantom running; free slots unknown'],
      ['laptop', false, 'unknown', 'reachable; Phantom status unknown'],
    ]);
    expect(view.nodes[0]).toMatchObject({ joined: true, joinCommand: null, lanes: ['build', 'gh'], jobsRunning: [], freeSlots: 'unknown' });
    expect(view.nodes[1]).toMatchObject({ joined: false, joinCommand: null, reachable: true, lanes: 'unknown', jobsRunning: 'unknown' });
  });

  it('standalone registry: an all-unbounded live node takes work the router would route', () => {
    // A join with no --slots and no measured beat yet leaves every live
    // record's `slots` undefined — the unbounded routing `phm node status`
    // reports as `slots=unbounded`. planRoutes treats `slots === undefined`
    // as eligible, so `phm node plan`/`pull` hand this node work while the
    // free-slot COUNT stays unknown; --can-take and placement must answer
    // the same or a first-run contributor reads "no computer can take" on a
    // node that would take the job. The row keeps freeSlots 'unknown' — the
    // count is genuinely unmeasured — and carries slotsUnbounded as the
    // eligibility verdict instead.
    const local: NodesRegistry = { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('laptop', { caps: ['build'], slots: undefined })], leader: null, jobs: [] } };
    const view = readNodesView(deps(tailnet([]), local));
    const self = view.nodes.find(row => row.isSelf)!;
    expect(self).toMatchObject({ phantom: 'running', stateCode: 'unknown', freeSlots: 'unknown',
      slotsUnbounded: true, lanes: ['build'], state: 'Phantom running; free slots unknown' });
    expect(nodesThatCanTake(view, 'build').map(row => row.name)).toEqual(['node-a']);
    expect(nodesThatCanTake(view, 'claude')).toEqual([]);
    expect(chooseNodeForLane(view, 'build')).toMatchObject({ node: 'node-a', target: 'local', reason: 'local-only' });
  });

  it('standalone registry: bounded or mixed sessions never claim unbounded eligibility', () => {
    // slotsUnbounded needs EVERY live record unbounded: a bounded sibling's
    // claims share the host budget, so a mixed set keeps the conservative
    // unknown answer even though an unbounded record exists — the same
    // under-claim direction every other unmeasured slot count takes. A
    // measured beat writing slots also ends the state: the record is bounded
    // evidence then, not unbounded routing.
    const local = (nodes: NodeRecord[]): NodesRegistry => ({ source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes, leader: null, jobs: [] } });
    const mixed = readNodesView(deps(tailnet([]), local([
      node('laptop', { caps: ['build'], slots: undefined }),
      node('studio', { caps: ['build'], slots: 1 }),
    ])));
    expect(mixed.nodes.find(row => row.isSelf)).not.toHaveProperty('slotsUnbounded');
    expect(nodesThatCanTake(mixed, 'build')).toEqual([]);
    const measured = readNodesView(deps(tailnet([]), local([
      node('laptop', { caps: ['build'], slots: 2,
        capacity: { hostId: 'laptop', sampledAtMs: NOW - 2_000, ramBytes: 8 * GIB, slots: 2, held: null } }),
    ])));
    expect(measured.nodes.find(row => row.isSelf)).not.toHaveProperty('slotsUnbounded');
    expect(nodesThatCanTake(measured, 'build').map(row => row.name)).toEqual(['node-a']);
  });

  it('a session-live node whose heartbeat is stale cannot take new work', () => {
    // renewClaim extends expiresAt without refreshing heartbeatAt, so a node
    // working one claim under `renew --watch` alone stays session-live while
    // planRoutes offers it nothing — the same heartbeatStale verdict `phm
    // node status` prints as `live (heartbeat stale)`. The row must not read
    // 'ready for work', and --can-take/placement must not name it: the
    // router would never assign it the job.
    const stale = node('node-b', { heartbeatAt: NOW - 400_000, expiresAt: NOW + 30_000, slots: 1 });
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry(
      [node('node-a'), stale],
      [{ id: 'job-1', state: 'running', claim: { jobId: 'job-1', nodeId: 'node-b', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } }],
    )));
    const row = view.nodes.find(r => r.name === 'node-b')!;
    // The claim is real: jobsRunning and freeSlots keep reporting it — one
    // advertised slot is spoken for, so the row reads busy, not ready.
    expect(row).toMatchObject({ phantom: 'running', heartbeatStale: true, jobsRunning: ['job-1'], freeSlots: 0,
      stateCode: 'busy', state: 'busy: 1 job running, no free slots; heartbeat stale' });
    expect(nodesThatCanTake(view, 'codex').map(r => r.name)).toEqual(['node-a']);
    expect(chooseNodeForLane(view, 'codex')).toMatchObject({ node: 'node-a' });
    // With no claim holding its only slot the same stale node would
    // otherwise read 'ready for work' — the demoted verdict names why.
    const idle = readNodesView(deps(tailnet([peer('node-b', true)]), registry(
      [node('node-a'), { ...stale, slots: 2 }])));
    expect(idle.nodes.find(r => r.name === 'node-b')).toMatchObject({ phantom: 'running', heartbeatStale: true,
      stateCode: 'unknown', state: 'Phantom running; heartbeat stale — the router offers it no new work until it beats again' });
  });

  it('one fresh session on a machine clears the stale verdict for all of them', () => {
    // heartbeatStale needs EVERY live record stale: a sibling session still
    // beating means the router can offer the machine work, so the row keeps
    // its ordinary ready verdict — the same any-live-session rule `auth`
    // already follows.
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry([
      node('node-a'),
      node('node-b', { session: 1, heartbeatAt: NOW - 400_000, expiresAt: NOW + 30_000, slots: 1 }),
      node('node-b', { session: 2, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, slots: 1 }),
    ])));
    const row = view.nodes.find(r => r.name === 'node-b')!;
    expect(row).not.toHaveProperty('heartbeatStale');
    expect(row.stateCode).toBe('ready');
    expect(nodesThatCanTake(view, 'codex').map(r => r.name)).toEqual(['node-a', 'node-b']);
  });

  it('standalone unbounded routing does not admit a stale heartbeat either', () => {
    // slotsUnbounded says the router's slot check treats the node as
    // eligible — but only while its heartbeat is fresh. A stale beat makes
    // the same node routing-dead, so the unbounded exception must not
    // resurrect it in --can-take: this is the first-run contributor case —
    // joined --watch, then only renew --watch ran.
    const local: NodesRegistry = { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('laptop', { caps: ['build'], slots: undefined, heartbeatAt: NOW - 400_000 })], leader: null, jobs: [] } };
    const view = readNodesView(deps(tailnet([]), local));
    const self = view.nodes.find(row => row.isSelf)!;
    expect(self).toMatchObject({ phantom: 'running', heartbeatStale: true, slotsUnbounded: true, freeSlots: 'unknown',
      stateCode: 'unknown', state: 'Phantom running; free slots unknown; heartbeat stale' });
    expect(nodesThatCanTake(view, 'build')).toEqual([]);
    expect(chooseNodeForLane(view, 'build')).toMatchObject({ node: null, reason: 'no-ready-node' });
  });

  it('chooseNodeForLane ranks a measured ready node ahead of a slot-unbounded one', () => {
    // A slotsUnbounded row's freeSlots is 'unknown', so the throughput score
    // has no number to rank it by — the sort must stay total and honest:
    // measured candidates always precede unbounded ones, and unbounded ones
    // keep name order among themselves, instead of feeding NaN into the
    // comparator. readNodesView cannot mix the two classes (localRegistry
    // puts every live record on the self row), so the view is built by hand.
    const row = (name: string, extra: Partial<NodeRow>): NodeRow => ({
      name, isSelf: false, reachable: true, lastSeen: 'seen', heartbeatAgeSeconds: 1, phantom: 'running',
      freeMemoryBytes: 'unknown', freeMemoryPercent: 'unknown', diskFreeBytes: 'unknown', load: 'unknown',
      cpuHeadroomPercent: 'unknown', lanes: ['build'], auth: 'unknown', jobsRunning: [], openJobs: 0,
      fencedJobs: 'unknown', freeSlots: 1, stateCode: 'ready', state: 'ready for work', joined: true, joinCommand: null,
      ...extra,
    });
    const unbounded = { freeSlots: 'unknown' as const, slotsUnbounded: true as const, stateCode: 'unknown' as const, state: 'Phantom running; free slots unknown' };
    const view = (nodes: NodeRow[]): NodesView => ({ schema: NODES_SCHEMA, readOnly: true, schemaVersion: 1, asOf: 'now', self: 'self', registry: 'local', nodes, reasons: [] });
    // Input order puts the unbounded row first on purpose: the measured
    // candidate must still win the remote pick.
    const mixed = view([row('aaa', unbounded), row('zzz', {})]);
    expect(nodesThatCanTake(mixed, 'build').map(r => r.name)).toEqual(['aaa', 'zzz']);
    expect(chooseNodeForLane(mixed, 'build')).toMatchObject({ node: 'zzz', target: 'remote', reason: 'remote-ready' });
    const onlyUnbounded = view([row('bbb', unbounded), row('aaa', unbounded)]);
    expect(chooseNodeForLane(onlyUnbounded, 'build')).toMatchObject({ node: 'aaa', target: 'remote', reason: 'remote-ready' });
  });

  it('standalone registry: a peer\'s running-job count is unknown, never a claimed zero', () => {
    // The standalone store is single-host: its job list can only hold claims
    // this computer's sessions took, so a tailnet peer's running jobs live in
    // the peer's own registry — invisible here. The row reports unknown, the
    // same answer its Phantom status, lanes and slots give, instead of "0"
    // jobs it cannot know. This computer's own count stays a real list.
    const local: NodesRegistry = { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('node-a', { caps: ['claude'] })], leader: null,
      jobs: [{ id: 'job-1', state: 'running', claim: { jobId: 'job-1', nodeId: 'node-a', session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 } }] } };
    const view = readNodesView(deps(tailnet([peer('studio-mac', true)]), local));
    expect(view.nodes.find(row => row.isSelf)).toMatchObject({ jobsRunning: ['job-1'] });
    expect(view.nodes.find(row => row.name === 'studio-mac')).toMatchObject({ isSelf: false, phantom: 'unknown', jobsRunning: 'unknown' });
  });

  it('standalone registry: a peer\'s Phantom status is unknown, never a claimed not-running', () => {
    // The standalone store is single-host: it holds only this computer's
    // sessions, so a tailnet peer's silence proves nothing about whether the
    // peer runs its own Phantom — reachable or not. 'none' and 'elsewhere'
    // already answer unknown for the same reason; joining locally must not
    // make other computers' status more known. Offline still wins on
    // reachability alone.
    const local: NodesRegistry = { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes: [], leader: null, jobs: [] } };
    const view = readNodesView(deps(tailnet([peer('studio-mac', true), peer('old-mini', false)]), local));
    expect(view.nodes.map(row => [row.name, row.phantom, row.stateCode, row.state])).toEqual([
      ['node-a', 'not-running', 'not-running', 'reachable but Phantom not running: run `phm node join --owner <scope> --watch` here'],
      ['old-mini', 'unknown', 'offline', 'offline since 10:42'],
      ['studio-mac', 'unknown', 'unknown', 'reachable; Phantom status unknown'],
    ]);
  });

  it('standalone registry: an expired local session is told the rejoin its record proves', () => {
    const view = readNodesView(deps(tailnet([]), { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('laptop', { expiresAt: NOW - 1, owners: ['acme'], slotsBound: 2 })], leader: null, jobs: [] } }));
    expect(view.nodes).toHaveLength(1);
    // The hint restores the last advertised profile — owners, caps and the
    // durable --slots bound — the same command a session-expired fix prints,
    // so the suggested rejoin never silently downgrades the node's capabilities.
    expect(view.nodes[0]).toMatchObject({ isSelf: true, phantom: 'not-running', stateCode: 'not-running',
      state: 'reachable but Phantom not running: run `phm node join --node laptop --owner acme --caps claude,codex --slots 2 --watch` here' });
  });

  it('standalone registry: a measured slot sample is never pinned into the rejoin', () => {
    // The record's effective `slots` is what accepted capacity beats wrote —
    // 0 under a hold, a measured count otherwise — while slotsBound is the
    // --slots the join advertised. An unbounded join carries only the sample:
    // the rejoin must omit --slots rather than make checkedProfile write the
    // measurement back as the durable bound. A bounded join keeps its bound
    // even while a hold zeroes the effective slots. The standalone registry
    // is single-host, so each record gets its own view.
    const rejoinFor = (record: Partial<NodeRecord>) => readNodesView(deps(tailnet([]), { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('laptop', { expiresAt: NOW - 1, owners: ['acme'], ...record })], leader: null, jobs: [] } })).nodes[0]?.state;
    const held = { slots: 0, slotsBound: undefined,
      capacity: { hostId: 'laptop', sampledAtMs: NOW - 2_000, ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure' as const } };
    expect(rejoinFor(held)).toBe('reachable but Phantom not running: run `phm node join --node laptop --owner acme --caps claude,codex --watch` here');
    expect(rejoinFor({ ...held, slotsBound: 4 })).toBe('reachable but Phantom not running: run `phm node join --node laptop --owner acme --caps claude,codex --slots 4 --watch` here');
  });

  it('standalone registry: a record with no advertised profile gets placeholders, not invented flags', () => {
    const view = readNodesView(deps(tailnet([]), { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [node('laptop', { expiresAt: NOW - 1, owners: undefined, caps: undefined, slots: undefined })], leader: null, jobs: [] } }));
    expect(view.nodes[0]).toMatchObject({ isSelf: true, stateCode: 'not-running',
      state: 'reachable but Phantom not running: run `phm node join --node laptop --owner <scope> --watch` here' });
  });

  it('standalone registry: every expired record\'s rejoin is named, not just the newest', () => {
    // The standalone store is single-host: a machine that joined under several
    // node ids carries one advertised profile per record, and the row's lanes
    // union covers them all. Naming only the newest record's rejoin would
    // silently drop the other records' owners, caps and slot bounds — the same
    // per-record restore `phm node status` already prints, newest first.
    const view = readNodesView(deps(tailnet([]), { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000,
      nodes: [
        node('old-node', { expiresAt: NOW - 1, heartbeatAt: NOW - 9_000, owners: ['acme'], caps: ['gkemini'], slotsBound: 2 }),
        node('new-node', { expiresAt: NOW - 1, heartbeatAt: NOW - 2_000, owners: ['acme'], caps: ['cursor', 'gemini'] }),
      ], leader: null, jobs: [] } }));
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]).toMatchObject({ isSelf: true, stateCode: 'not-running',
      state: 'reachable but Phantom not running: run `phm node join --node new-node --owner acme --caps cursor,gemini --watch`, `phm node join --node old-node --owner acme --caps gkemini --slots 2 --watch` here' });
  });

  it('standalone registry: rejoins past the shown count point at phm node status', () => {
    // Past a few records the state words would become a script, so the row
    // names the newest few and counts the rest — `phm node status` prints
    // every node's rejoin on its own line.
    const records = ['n1', 'n2', 'n3', 'n4'].map((id, i) =>
      node(id, { expiresAt: NOW - 1, heartbeatAt: NOW - (i + 1) * 1_000, owners: ['acme'], caps: [] }));
    const view = readNodesView(deps(tailnet([]), { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 3, observedAt: NOW - 1_000, nodes: records, leader: null, jobs: [] } }));
    expect(view.nodes[0]).toMatchObject({ isSelf: true, stateCode: 'not-running',
      state: 'reachable but Phantom not running: run `phm node join --node n1 --owner acme --watch`, `phm node join --node n2 --owner acme --watch`, `phm node join --node n3 --owner acme --watch` +1 more here — `phm node status` names each node\'s rejoin' });
  });

  it('missing tailscale: reachability is unknown with the reason, registry facts still shown', () => {
    const view = readNodesView(deps(null, registry([node('node-a'), node('node-b')])));
    expect(view.reasons).toEqual(['tailscale unavailable or status unreadable']);
    expect(view.self).toBe('node-a');
    expect(view.nodes.map(row => [row.name, row.reachable, row.state])).toEqual([['node-a', true, 'ready for work'], ['node-b', 'unknown', 'Phantom running; reachability unknown']]);
    expect(view.nodes[1]?.lastSeen).toBe('2026-11-17T11:59:58.000Z');
  });

  it('never guesses: stopped tailscale, unreadable or remote registry and a stale mirror stay unknown', () => {
    const stopped = readNodesView(deps(tailnet([peer('node-b', true)], 'Stopped'), new Error('/fake-home/.ashlr/nodes boom')));
    expect(stopped.registry).toBe('unknown');
    expect(stopped.reasons).toEqual(['tailscale backend not running: Stopped', 'node list unreadable; Phantom status unknown']);
    expect(stopped.nodes).toMatchObject([{ name: 'node-a', phantom: 'unknown', state: 'reachable; Phantom status unknown' }]);
    expect(JSON.stringify(stopped)).not.toContain('boom');

    const worker = readNodesView(deps(tailnet([peer('node-b', true)]), { source: 'elsewhere', state: null, selfNode: 'node-a', pool: POOL }));
    expect(worker.nodes.map(row => row.phantom)).toEqual(['unknown', 'unknown']);
    expect(worker.reasons).toEqual(['the node list lives on the pool primary: run `phm nodes` there']);

    const mirror = registry([node('node-a'), node('node-b', { heartbeatAt: NOW - 600_000, expiresAt: NOW - 590_000 })], [], { source: 'pool-mirror' });
    mirror.state!.observedAt = NOW - 600_000;
    const stale = readNodesView(deps(tailnet([peer('node-b', true)]), mirror));
    expect(stale.nodes[1]).toMatchObject({ phantom: 'unknown', stateCode: 'unknown', jobsRunning: 'unknown' });
    expect(stale.reasons).toEqual(['pool mirror last updated 11:50; newer node state unknown']);
  });

  it('reports each computer\'s advertised phm build and its drift from this machine\'s running build', () => {
    // The join stamps a `phm-<version>` cap the fleet view used to filter out
    // of `lanes` as build metadata; surfacing it (and the same behind/ahead
    // verdict node status and self-update compute) lets an operator see which
    // computers run a stale or newer build. Only a confirmed different build
    // marks drift — a matching, unreported or unmeasurable build stays silent.
    const d = deps(tailnet([peer('node-b', true), peer('node-c', true), peer('node-d', true)]), registry(
      [node('node-a'),
       node('node-b', { caps: ['claude', 'phm-3.30.40'] }),
       node('node-c', { session: 2, caps: ['claude', 'phm-3.31.0'] }),
       node('node-d', { session: 3, caps: ['claude'] })],
    ));
    d.phmVersion = () => '3.30.106';
    const view = readNodesView(d);
    const byName = new Map(view.nodes.map(row => [row.name, row]));
    // node-a advertises no version cap: neither field is present — absent
    // means unreported, never a guessed build or drift.
    expect(byName.get('node-a')).not.toHaveProperty('phmVersion');
    expect(byName.get('node-a')).not.toHaveProperty('drift');
    expect(byName.get('node-b')).toMatchObject({ phmVersion: '3.30.40', drift: 'behind' });
    expect(byName.get('node-c')).toMatchObject({ phmVersion: '3.31.0', drift: 'ahead' });
    expect(byName.get('node-d')).not.toHaveProperty('phmVersion');
    expect(byName.get('node-d')).not.toHaveProperty('drift');
    // A matching build reports the version but no drift — 'current' is the
    // unremarkable match the per-node rule also leaves unmarked.
    const same = deps(tailnet([]), registry([node('node-a', { caps: ['claude', 'phm-3.30.106'] })]));
    same.phmVersion = () => '3.30.106';
    const sameRow = readNodesView(same).nodes[0]!;
    expect(sameRow).toMatchObject({ phmVersion: '3.30.106' });
    expect(sameRow).not.toHaveProperty('drift');
    // No running target (the dep absent, as in every injected test double)
    // leaves drift unmeasured while the advertised build still reports —
    // never a fabricated verdict either way.
    const untargeted = readNodesView(deps(tailnet([]), registry([node('node-a', { caps: ['claude', 'phm-3.30.40'] })]))).nodes[0]!;
    expect(untargeted).toMatchObject({ phmVersion: '3.30.40' });
    expect(untargeted).not.toHaveProperty('drift');
  });
});

describe('chooseNodeForLane', () => {
  it('keeps a local-only pool local and honors an explicit local restriction', () => {
    const local = readNodesView(deps(tailnet([]), registry([node('node-a')])));
    expect(chooseNodeForLane(local, 'codex')).toMatchObject({ node: 'node-a', target: 'local', reason: 'local-only' });
    const pool = readNodesView(deps(tailnet([peer('node-b', true)]), registry([node('node-a'), node('node-b')])));
    expect(chooseNodeForLane(pool, 'codex', { localOnly: true })).toMatchObject({ node: 'node-a', reason: 'local-only' });
    expect(chooseNodeForLane({ ...pool, nodes: pool.nodes.slice(1) }, 'codex', { localOnly: true }))
      .toMatchObject({ node: null, target: 'none', reason: 'no-ready-node' });
  });

  it('prefers a ready remote computer and ranks remotes by free slots', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]),
      registry([node('node-a', { slots: 10 }), node('node-b'), node('node-c', { slots: 3 })])));
    expect(chooseNodeForLane(view, 'codex')).toEqual({ lane: 'codex', node: 'node-c', target: 'remote', reason: 'remote-ready',
      explanation: 'Ready remote computer; most free slots first, then name.' });
  });

  it('reports each machine\'s measured execution latency and ranks placement by it', () => {
    // node-b holds one free slot but its completed jobs measure 1 s; node-c
    // holds five but measures 60 s. The same score planRoutes applies to pool
    // jobs — free slots per median execution ms — picks node-b, exactly as
    // the claim bridge now does when the router reports hostLatency.
    const completed = (id: string, host: string, startedAt: number, completedAt: number) => ({
      id, state: 'completed' as const,
      claim: { jobId: id, nodeId: host, session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 },
      executionHostId: host, startedAt, completedAt,
    });
    const jobs = [
      completed('fast-1', 'node-b', NOW - 3_700_000, NOW - 3_699_000), completed('fast-2', 'node-b', NOW - 3_600_000, NOW - 3_599_000),
      completed('slow-1', 'node-c', NOW - 7_300_000, NOW - 7_240_000), completed('slow-2', 'node-c', NOW - 7_200_000, NOW - 7_140_000),
    ];
    const peers = tailnet([peer('node-b', true), peer('node-c', true)]);
    const machines = [node('node-a'), node('node-b', { slots: 1 }), node('node-c', { slots: 5 })];
    const view = readNodesView(deps(peers, registry(machines, jobs)));
    expect(view.nodes.find(row => row.name === 'node-b')?.latency).toEqual({ samples: 2, medianMs: 1000, windowMs: 86_400_000 });
    expect(view.nodes.find(row => row.name === 'node-c')?.latency).toEqual({ samples: 2, medianMs: 60_000, windowMs: 86_400_000 });
    expect(view.nodes.find(row => row.name === 'node-a')).not.toHaveProperty('latency');
    expect(chooseNodeForLane(view, 'codex')).toMatchObject({ node: 'node-b', target: 'remote', reason: 'remote-ready',
      explanation: 'Ready remote computer; best measured speed first (free slots per median job ms), then free slots, then name.' });
    // The same computers with no measured completions keep the free-slots order.
    const unmeasured = readNodesView(deps(peers, registry(machines)));
    expect(chooseNodeForLane(unmeasured, 'codex')).toMatchObject({ node: 'node-c', target: 'remote', reason: 'remote-ready',
      explanation: 'Ready remote computer; most free slots first, then name.' });
  });

  it.each([
    ['offline', false, {}], ['expired heartbeat', true, { expiresAt: NOW }],
    ['full', true, { slots: 0 }], ['unmeasured slots', true, { slots: undefined }],
    ['wrong lane', true, { caps: ['claude'] }],
    ['held', true, { capacity: { hostId: 'node-b', sampledAtMs: NOW, ramBytes: 32 * GIB, slots: 2, held: 'memory-pressure' } }],
  ] satisfies [string, boolean, Partial<NodeRecord>][])('falls back locally when the remote is %s', (_reason, online, extra) => {
    const view = readNodesView(deps(tailnet([peer('node-b', online)]), registry([node('node-a'), node('node-b', extra)])));
    expect(nodesThatCanTake(view, 'codex').map(row => row.name)).toEqual(['node-a']);
    expect(chooseNodeForLane(view, 'codex')).toMatchObject({ node: 'node-a', target: 'local', reason: 'local-fallback' });
  });

  it('breaks remote ties by name regardless of input order without mutating the snapshot', () => {
    const view = readNodesView(deps(tailnet([peer('node-c', true), peer('node-b', true)]),
      registry([node('node-c'), node('node-a'), node('node-b')])));
    const before = JSON.stringify(view);
    const choice = chooseNodeForLane(view, 'codex');
    expect(choice.node).toBe('node-b');
    expect(chooseNodeForLane({ ...view, nodes: [...view.nodes].reverse() }, 'codex')).toEqual(choice);
    expect(JSON.stringify(view)).toBe(before);
  });

  it('does not place on unknown reachability or fabricate a ready local fallback', () => {
    const view = readNodesView(deps(null, registry([node('node-a'), node('node-b')])));
    expect(chooseNodeForLane(view, 'codex')).toMatchObject({ node: 'node-a', reason: 'local-fallback' });
    for (const empty of [readNodesView(deps(tailnet([]), NO_POOL)), { ...view, nodes: view.nodes.slice(1) }]) {
      expect(chooseNodeForLane(empty, 'codex')).toMatchObject({ node: null, target: 'none', reason: 'no-ready-node' });
    }
  });

  it('rejects stale mirror evidence even when copied node leases have not expired', () => {
    const mirror = registry([node('node-a'), node('node-b')], [], { source: 'pool-mirror' });
    mirror.state!.observedAt = NOW - 600_000;
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), mirror));
    expect(nodesThatCanTake(view, 'codex')).toEqual([]);
    expect(chooseNodeForLane(view, 'codex')).toMatchObject({ node: null, reason: 'no-ready-node' });
  });

  it('does not inherit a lane from an expired record on an otherwise ready computer', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry([
      node('node-a'), node('node-b'), node('old-worker', { expiresAt: NOW, caps: ['gemini'],
        capacity: { hostId: 'node-b', sampledAtMs: NOW, ramBytes: 32 * GIB, slots: 2, held: null } }),
    ])));
    expect(view.nodes[1]?.lanes).toEqual(['claude', 'codex']);
    expect(chooseNodeForLane(view, 'gemini')).toMatchObject({ node: null, reason: 'no-ready-node' });
  });

  it('keeps the phm-<version> build marker out of lanes while caps keep it', () => {
    // Every join advertises `phm-<version>` for self-update drift; it is build
    // metadata, not a lane a job can name, so the lanes projection drops it —
    // `--can-take` and the plain-words row must not offer it as work.
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['claude', 'phm-3.30.77', 'pack:codex-file'] }),
      node('node-b', { caps: ['phm-3.30.40'] }),
    ])));
    expect(view.nodes[0]?.lanes).toEqual(['claude', 'pack:codex-file']);
    expect(view.nodes[1]?.lanes).toEqual([]);
    expect(nodesThatCanTake(view, 'claude').map(row => row.name)).toEqual(['node-a']);
    expect(nodesThatCanTake(view, 'phm-3.30.77')).toEqual([]);
    expect(chooseNodeForLane(view, 'phm-3.30.77')).toMatchObject({ node: null, reason: 'no-ready-node' });
  });

  it('local-model is the oMLX cap family: omlx caps serve it, pack caps do not', () => {
    // Workers advertise `omlx`/`omlx-<tier>` and the queue routes lane `omlx`;
    // `local-model` is only the report name. A `pack:omlx-chat` runner cap is
    // not a model lane and must not count.
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry([
      node('node-a'),
      node('node-b', { caps: ['omlx', 'omlx-work', 'pack:omlx-chat'] }),
      node('node-c', { caps: ['pack:omlx-chat'] }),
    ])));
    expect(nodesThatCanTake(view, 'local-model').map(row => row.name)).toEqual(['node-b']);
    expect(nodesThatCanTake(view, 'omlx').map(row => row.name)).toEqual(['node-b']);
    expect(nodesThatCanTake(view, 'omlx-work').map(row => row.name)).toEqual(['node-b']);
    expect(chooseNodeForLane(view, 'local-model')).toMatchObject({ node: 'node-b', target: 'remote', reason: 'remote-ready' });
  });

  it('local-model ignores omlx-* caps outside the advertised family', () => {
    // `phm node join --caps` accepts any well-formed cap name, so a typo or a
    // pack-style name can land in the registry. LOCAL_MODEL_CAPS is the
    // catalog's whitelist — "anything else named omlx-* is not ours" — and a
    // node advertising `omlx-typo` must not read as local-model ready.
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry([
      node('node-a'),
      node('node-b', { caps: ['omlx-typo', 'omlx-chat'] }),
      node('node-c', { caps: ['omlx-frontier'] }),
    ])));
    expect(nodesThatCanTake(view, 'local-model').map(row => row.name)).toEqual(['node-c']);
    expect(chooseNodeForLane(view, 'local-model')).toMatchObject({ node: 'node-c', target: 'remote', reason: 'remote-ready' });
  });

  it('market lane names resolve to the remote caps the claim bridge requires', () => {
    // `codex-personal`/`claude-max` are queue lanes, not advertised caps: the
    // claim bridge, `phm nodes plan` and the fleet resource plan all resolve
    // them through remoteLaneCap to the `codex`/`claude` caps a node must
    // advertise. --can-take must name the same computers or it contradicts
    // the plan that would assign those jobs.
    const view = readNodesView(deps(tailnet([peer('node-b', true), peer('node-c', true)]), registry([
      node('node-a', { caps: ['claude'] }),
      node('node-b', { caps: ['codex'] }),
      node('node-c', { caps: ['claude', 'codex'] }),
    ])));
    expect(nodesThatCanTake(view, 'codex-personal').map(row => row.name)).toEqual(['node-b', 'node-c']);
    expect(nodesThatCanTake(view, 'claude-max').map(row => row.name)).toEqual(['node-a', 'node-c']);
    // The remote pick follows the same most-free-slots rule plan uses: node-c
    // advertises both caps but holds the same slots, so name order breaks the tie.
    expect(chooseNodeForLane(view, 'codex-personal')).toMatchObject({ node: 'node-b', target: 'remote', reason: 'remote-ready' });
    // Lanes that never leave this host or ride an API key resolve to no remote
    // cap: they keep the direct advertised-cap match only, so a provider cap
    // cannot stand in for them.
    expect(nodesThatCanTake(view, 'claude-api')).toEqual([]);
    expect(nodesThatCanTake(view, 'codex-local')).toEqual([]);
  });
});

describe('machines: one, two with one offline, none', () => {
  it('two machines, one silent for over 5 minutes: offline, with heartbeat age; stale stats stay unknown', () => {
    const view = readNodesView(deps(tailnet([]), registry([
      node('node-a'), node('mac-two', { heartbeatAt: NOW - 6 * 60_000, expiresAt: NOW - 5 * 60_000, hostStats: stats(8, 1.5) }),
    ])));
    expect(view.schema).toBe('phantom.nodes-view.v1');
    expect(view.nodes.map(row => [row.name, row.stateCode, row.heartbeatAgeSeconds])).toEqual([['node-a', 'ready', 2], ['mac-two', 'offline', 360]]);
    expect(view.nodes[1]).toMatchObject({ reachable: false, freeSlots: 'unknown', freeMemoryPercent: 'unknown', load: 'unknown' });
    expect(view.nodes[0]).toMatchObject({ freeMemoryPercent: 38, load: 2, freeSlots: 2 });
  });

  it('a fresh heartbeat is not offline', () => {
    const view = readNodesView(deps(tailnet([]), registry([node('node-a'), node('mac-two', { heartbeatAt: NOW - 60_000 })])));
    expect(view.nodes[1]?.stateCode).not.toBe('offline');
  });

  it('none: the view lists only this computer', () => {
    const view = readNodesView(deps(tailnet([]), NO_POOL));
    expect(view.nodes).toHaveLength(1);
    expect(view.nodes[0]?.isSelf).toBe(true);
  });
});

describe('selfUnverifiedCaps', () => {
  it('checks only this computer\'s advertised lanes, live', () => {
    const view = readNodesView(deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['aider', 'build'] }),
      node('node-b', { caps: ['gemini'] }),
    ])));
    // The probe sees only the self row's lanes — node-b's gemini is checked on
    // node-b (its own doctor probe), never against this filesystem.
    const seen: string[][] = [];
    const check = (caps: readonly string[]) => { seen.push([...caps]); return caps.filter(cap => cap === 'aider'); };
    expect([...selfUnverifiedCaps(view, check)]).toEqual([['node-a', ['aider']]]);
    expect(seen).toEqual([['aider', 'build']]);
    // A probe finding nothing leaves the map empty, so callers omit the tag.
    expect(selfUnverifiedCaps(view, () => []).size).toBe(0);
  });

  it('skips a self row whose lanes are unknown without probing', () => {
    const view = readNodesView(deps(tailnet([]), NO_POOL));
    expect(selfUnverifiedCaps(view, () => { throw new Error('must not probe'); }).size).toBe(0);
  });
});

describe('phm nodes', () => {
  const run = async (args: string[], d: NodesCliDeps = deps(tailnet([peer('node-b', true)]), registry([node('node-a'), node('node-b', { caps: ['codex'] })]))) => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Hermetic binary presence: the self-row unverified-caps check must never
    // consult this host's real filesystem, so every agent CLI reads installed
    // unless a test substitutes cliBinaryDeps.
    const code = await cmdNodes(args, { ...d, cliBinaryDeps: d.cliBinaryDeps ?? { executable: () => true } });
    return { code, out: out.mock.calls.map(call => String(call[0])).join('\n'), err: err.mock.calls.length };
  };

  it('prints stable JSON with a fixed key order', async () => {
    const first = await run(['--json']);
    vi.restoreAllMocks();
    expect((await run(['--json'])).out).toBe(first.out);
    const view = JSON.parse(first.out);
    expect(Object.keys(view)).toEqual(['schema', 'readOnly', 'schemaVersion', 'asOf', 'self', 'registry', 'nodes', 'reasons']);
    expect(Object.keys(view.nodes[0])).toEqual(['name', 'isSelf', 'reachable', 'lastSeen', 'heartbeatAgeSeconds', 'phantom', 'freeMemoryBytes', 'freeMemoryPercent',
      'diskFreeBytes', 'load', 'cpuHeadroomPercent', 'lanes', 'auth', 'jobsRunning', 'openJobs', 'fencedJobs', 'freeSlots', 'stateCode', 'state', 'joined', 'joinCommand']);
  });

  it('the agent-docs shape names every field the --json rows carry', async () => {
    const doc = AGENT_COMMANDS.find(c => c.usage === 'phm nodes [--json] [--discover] [--can-take <lane>]');
    const shape = doc?.jsonShape ?? '';
    const completed = (id: string, host: string, startedAt: number, completedAt: number) => ({
      id, state: 'completed' as const,
      claim: { jobId: id, nodeId: host, session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 },
      executionHostId: host, startedAt, completedAt,
    });
    const d = deps(tailnet([peer('node-b', true)]), registry(
      [node('node-a'), node('node-b', { caps: ['codex', 'phm-3.31.0'] })],
      [completed('done-1', 'node-b', NOW - 3_700_000, NOW - 3_699_000), completed('done-2', 'node-b', NOW - 3_600_000, NOW - 3_599_000)],
    ));
    d.phmVersion = () => '3.30.106';
    const view = JSON.parse((await run(['--json'], d)).out);
    const keys = new Set<string>(view.nodes.flatMap((row: Record<string, unknown>) => Object.keys(row)));
    // The fixture must emit the conditional fields, or the shape check below
    // cannot see whether the docs name them.
    for (const key of ['fencedJobs', 'phmVersion', 'drift', 'latency']) expect(keys.has(key)).toBe(true);
    for (const key of keys) expect([key, shape.includes(key)]).toEqual([key, true]);
  });

  it('--can-take lists only computers ready for that lane', async () => {
    const json = JSON.parse((await run(['--can-take', 'claude', '--json'])).out);
    expect([json.canTake, json.nodes.map((row: { name: string }) => row.name)]).toEqual(['claude', ['node-a']]);
    expect(json.placement).toMatchObject({ node: 'node-a', reason: 'local-fallback' });
    vi.restoreAllMocks();
    expect((await run(['--can-take', 'gemini'])).out).toBe('No computer can take a gemini job now. Run `phm nodes` to see why.');
  });

  it('exposes the same remote choice in JSON and plain words, and null when no lane is ready', async () => {
    const json = JSON.parse((await run(['--can-take', 'codex', '--json'])).out);
    expect(json.placement).toMatchObject({ lane: 'codex', node: 'node-b', target: 'remote', reason: 'remote-ready' });
    vi.restoreAllMocks();
    expect((await run(['--can-take', 'codex'])).out).toContain(`Suggested computer: node-b. ${json.placement.explanation}`);
    vi.restoreAllMocks();
    expect(JSON.parse((await run(['--can-take', 'gemini', '--json'])).out).placement)
      .toMatchObject({ node: null, target: 'none', reason: 'no-ready-node' });
  });

  it('--can-take resolves a queue lane to the caps its jobs need', async () => {
    // codex-personal is a market lane, not an advertised cap: both computers
    // here advertise `codex`, the cap the claim bridge requires for it, so the
    // answer names them and still prefers the ready remote one.
    const json = JSON.parse((await run(['--can-take', 'codex-personal', '--json'])).out);
    expect([json.canTake, json.nodes.map((row: { name: string }) => row.name)]).toEqual(['codex-personal', ['node-a', 'node-b']]);
    expect(json.placement).toMatchObject({ lane: 'codex-personal', node: 'node-b', target: 'remote', reason: 'remote-ready' });
    vi.restoreAllMocks();
    expect((await run(['--can-take', 'codex-personal'])).out).toContain('Suggested computer: node-b.');
  });

  it('--can-take=<lane> spells the same flag as --can-take <lane>', async () => {
    const json = JSON.parse((await run(['--can-take=codex', '--json'])).out);
    expect(json.canTake).toBe('codex');
    expect(json.nodes.map((row: { name: string }) => row.name)).toEqual(['node-a', 'node-b']);
    expect(json.placement).toMatchObject({ lane: 'codex', node: 'node-b', target: 'remote' });
    vi.restoreAllMocks();
    expect((await run(['--can-take=gemini'])).out).toBe('No computer can take a gemini job now. Run `phm nodes` to see why.');
  });

  it('says "Only this computer." when no other computer is known', async () => {
    const solo = await run([], deps(tailnet([]), NO_POOL));
    expect(solo.out.split('\n')).toContain('Only this computer.');
    expect((await run([])).out).not.toContain('Only this computer.');
    expect(JSON.parse((await run(['--json'], deps(tailnet([]), NO_POOL))).out).schema).toBe('phantom.nodes-view.v1');
  });

  it('the overview always lists this computer — no lane-less empty state exists', async () => {
    // buildNodesView seeds self into every view, so `phm nodes` without a
    // --can-take filter can never render an empty list; only the lane filter
    // leaves `nodes` empty. Pin that invariant: the self row is always
    // present and the removed "No computers known." line never prints.
    const solo = await run([], deps(tailnet([]), NO_POOL));
    expect(solo.out).not.toContain('No computers known.');
    expect(solo.out).toContain('(this computer)');
  });

  it('prints one plain row per computer and refuses bad flags', async () => {
    expect((await run([])).out).toBe([
      'node-a (this computer): ready for work | memory free 12.0 GB | disk free unknown | CPU free 75% | lanes claude,codex | free slots 2 | jobs 0 | open 0',
      'node-b: ready for work | memory free unknown | disk free unknown | CPU free unknown | lanes codex | free slots 2 | jobs 0 | open 0',
    ].join('\n'));
    vi.restoreAllMocks();
    // A gh-advertising computer also names the login verdict its live sessions
    // last reported — the same fence routing applies to gh jobs.
    const gh = await run([], deps(tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { caps: ['gh'], auth: 'missing' })])));
    expect(gh.out.split('\n')[1]).toBe('node-b: ready for work | memory free unknown | disk free unknown | CPU free unknown | lanes gh | gh auth missing | free slots 2 | jobs 0 | open 0');
    vi.restoreAllMocks();
    for (const bad of [['--nope'], ['--can-take'], ['--can-take', 'Bad Lane'], ['--can-take='], ['--can-take==codex'],
      ['--can-take=codex', '--can-take', 'codex'], ['--json=x'], ['--discover=x']]) {
      expect(await run(bad)).toMatchObject({ code: 2, err: 1 });
      vi.restoreAllMocks();
    }
    // A refused flag under --json answers with the parseable envelope on stdout.
    const refused = await run(['--json', '--json']);
    expect(refused).toMatchObject({ code: 2, err: 0 });
    expect(JSON.parse(refused.out)).toMatchObject({ schemaVersion: 1, command: 'nodes', error: { code: 'usage' } });
    expect(await run(['--help'])).toMatchObject({ code: 0, err: 0 });
  });

  it('tags this computer\'s advertised agent-CLI caps that have no binary — never a peer\'s', async () => {
    // join/status/list re-check advertised caps live; the fleet overview was
    // the one documented surface where a cap installed nowhere still read as
    // ready. The check is this machine's filesystem only: node-b advertises
    // the same caps but its binaries live on that computer — its own doctor
    // probe owns that evidence — so its row stays untagged.
    const d: NodesCliDeps = { ...deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['aider', 'build', 'gemini'] }),
      node('node-b', { caps: ['aider', 'build', 'gemini'] }),
    ])), cliBinaryDeps: { executable: () => false } };
    const { out } = await run([], d);
    const [self, peerRow] = out.split('\n');
    expect(self).toContain('lanes aider,build,gemini | unverified caps aider,gemini');
    expect(peerRow).toContain('lanes aider,build,gemini');
    expect(peerRow).not.toContain('unverified caps');
  });

  it('tags advertised caps that look like misspellings — on peer rows too', async () => {
    // The join's capSuggestions warning is a one-shot reply and caps are
    // frozen at join, so the fleet overview re-runs the same pure vocabulary
    // check on every row's advertised lanes. It reads only the advertised
    // names — no machine probe — so unlike the self-only checks it is exact
    // for peers: node-b's `gkemini` claims a lane no job requires on THAT
    // computer, evidence this machine's binary probes could never see.
    const d: NodesCliDeps = { ...deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['claudee', 'build'] }),
      node('node-b', { caps: ['gkemini', 'codex'] }),
    ])) };
    const { out } = await run([], d);
    const [self, peerRow] = out.split('\n');
    expect(self).toContain('lanes build,claudee | cap suggestions claudee->claude');
    expect(peerRow).toContain('lanes codex,gkemini | cap suggestions gkemini->gemini');
    vi.restoreAllMocks();
    // --json stays the pure projection: the tag is a text annotation.
    const json = await run(['--json'], d);
    expect(json.out).not.toContain('cap suggestions');
  });

  it('carries the tag into --can-take rows and keeps --json the pure projection', async () => {
    const d: NodesCliDeps = { ...deps(tailnet([]), registry([node('node-a', { caps: ['aider'] })])), cliBinaryDeps: { executable: () => false } };
    expect((await run(['--can-take', 'aider'], d)).out).toContain('unverified caps aider');
    vi.restoreAllMocks();
    const { out } = await run(['--json'], d);
    const body = JSON.parse(out) as { nodes: Record<string, unknown>[] };
    expect(body.nodes[0]).not.toHaveProperty('unverifiedCaps');
    expect(out).not.toContain('unverified caps');
  });

  it('tags this computer\'s advertised local-model caps when the oMLX endpoint refuses — never a peer\'s', async () => {
    // Caps are join-time state and `omlx serve` can stop long after the
    // join: without the re-check a node claiming omlx compute nothing can
    // serve reads ready on the fleet overview forever — the same
    // dishonest-capacity verdict `phm node status`/`list` and contributor
    // status name. The endpoint is loopback on THIS machine: node-b
    // advertises the same caps but its server answers on node-b, which no
    // read here can reach — its own status/doctor owns that evidence — so
    // its row stays untagged and the probe runs once for self only.
    const refusedFetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'),
        { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
    });
    const d: NodesCliDeps = { ...deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['omlx', 'build'] }),
      node('node-b', { caps: ['omlx'] }),
    ])), omlxEndpoint: { fetch: refusedFetch as unknown as typeof fetch } };
    const { out } = await run([], d);
    const [self, peerRow] = out.split('\n');
    expect(self).toContain('lanes build,omlx | omlx endpoint down');
    expect(peerRow).toContain('lanes omlx');
    expect(peerRow).not.toContain('omlx endpoint down');
    expect(refusedFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps --json the pure projection with no probe paid, and an answering or unjudgeable endpoint adds no tag', async () => {
    const refusedFetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'),
        { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
    });
    const d: NodesCliDeps = { ...deps(tailnet([]), registry([node('node-a', { caps: ['omlx'] })])),
      omlxEndpoint: { fetch: refusedFetch as unknown as typeof fetch } };
    const { out } = await run(['--json'], d);
    expect(out).not.toContain('omlx endpoint down');
    expect(refusedFetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    // 'up' serves and 'unknown' is a check that could not complete — neither
    // is a proven dead lane, so the tag stays off for both.
    const upFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
    const up = await run([], { ...d, omlxEndpoint: { fetch: upFetch as unknown as typeof fetch } });
    expect(up.out).not.toContain('omlx endpoint down');
    vi.restoreAllMocks();
    const unknownFetch = vi.fn(async () => new Response('nope', { status: 503 }));
    const unknown = await run([], { ...d, omlxEndpoint: { fetch: unknownFetch as unknown as typeof fetch } });
    expect(unknown.out).not.toContain('omlx endpoint down');
  });

  it('annotates a drifted build on the row and carries phmVersion/drift into --json', async () => {
    // A node that joined under an older build keeps advertising it — beats
    // never re-stamp caps — so the fleet row names the build and its drift
    // verdict the same way node status does, and --json exposes both fields.
    const d: NodesCliDeps = { ...deps(tailnet([peer('node-b', true)]), registry([
      node('node-a'), node('node-b', { caps: ['codex', 'phm-3.30.40'] }),
    ])), phmVersion: () => '3.30.106' };
    const { out } = await run([], d);
    const [self, peerRow] = out.split('\n');
    // node-a advertises no version cap: its row stays quiet. node-b's stale
    // build earns the `phm <version> <drift>` tag beside its lanes.
    expect(self).not.toMatch(/phm \S+ (behind|ahead)/);
    expect(peerRow).toContain('lanes codex | phm 3.30.40 behind');
    vi.restoreAllMocks();
    const { out: json } = await run(['--json'], d);
    const body = JSON.parse(json) as { nodes: { name: string; phmVersion?: string; drift?: string }[] };
    const drifted = body.nodes.find(row => row.name === 'node-b')!;
    expect(drifted).toMatchObject({ phmVersion: '3.30.40', drift: 'behind' });
    expect(body.nodes.find(row => row.name === 'node-a')).not.toHaveProperty('phmVersion');
  });

  it('a join that advertises only the phm build marker reports lanes [] — "none", never "unknown"', async () => {
    // A fresh `phm node join` with no provider sign-in and no --caps stores
    // only the phm-<version> build stamp; laneCaps filters it out as build
    // metadata, so the row reports an empty lane list — a real "no work
    // lanes" verdict, distinct from 'unknown' (no record at all). The text
    // row reads "lanes none", the same honesty `phm node status` gives as
    // "no work lanes: only jobs with no --requires route here" — never a
    // leaked version cap and never a blank field.
    const d: NodesCliDeps = { ...deps(tailnet([peer('node-b', true)]), registry([
      node('node-a', { caps: ['phm-3.30.42'] }), node('node-b', { caps: ['codex'] }),
    ])) };
    const { out } = await run([], d);
    const [self, peerRow] = out.split('\n');
    expect(self).toContain('lanes none');
    expect(self).not.toContain('phm-3.30.42');
    expect(peerRow).toContain('lanes codex');
    vi.restoreAllMocks();
    const { out: json } = await run(['--json'], d);
    const body = JSON.parse(json) as { nodes: { name: string; lanes: string[] | 'unknown'; phmVersion?: string }[] };
    expect(body.nodes.find(row => row.name === 'node-a')).toMatchObject({ lanes: [], phmVersion: '3.30.42' });
    expect(body.nodes.find(row => row.name === 'node-b')).toMatchObject({ lanes: ['codex'] });
  });
});

describe('GET /api/verse/fleet/runtime-identity/nodes', () => {
  const call = async (nodesDeps: NodesViewDeps, method = 'GET') => {
    let status = 0, text = '';
    const res = { writeHead(code: number) { status = code; return this; }, end(body: string) { text = body; } } as unknown as ServerResponse;
    const api = createFleetRuntimeIdentityApi({ hostReach: createFleetHostReachApi({ nodesDeps, now: () => new Date(NOW) }) });
    const handled = await api({ cfg: {}, allowDispatch: true } as VerseApiContext, {} as IncomingMessage, res, VERSE_FLEET_NODES_PATH, method);
    return { handled, status, body: JSON.parse(text) };
  };

  it('serves the same rows as the CLI, in the shape the Computers panel reads', async () => {
    const d = deps(tailnet([peer('node-b', false)]), registry([node('node-a')]));
    const { handled, status, body } = await call(d);
    expect([handled, status]).toEqual([true, 200]);
    expect(body).toEqual({ v: 1, generatedAt: '2026-11-17T12:00:00.000Z', ...readNodesView(d) });
    expect(narrowComputers(body)?.computers.map(card => [card.name, card.stateCode, card.state, card.jobsRunning])).toEqual([
      ['node-a', 'ready', 'ready for work', 0], ['node-b', 'offline', 'offline since 10:42', 0],
    ]);
    expect((await call(d, 'POST')).status).toBe(405);
  });

  it('a throwing reader is unknown, never the thrown text', async () => {
    const broken = { ...deps(null, NO_POOL), peers: { now: () => { throw new Error('boom'); }, homeDir: () => '', exec: () => '' } };
    const { body } = await call(broken);
    expect(body.nodes).toHaveLength(1);
    expect(body.asOf).toBe('unknown');
    expect(JSON.stringify(body)).not.toContain('boom');
  });
});
