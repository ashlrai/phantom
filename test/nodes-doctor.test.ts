/** `phm nodes doctor`: fake probe adapter, injected tailnet and registry. No real machine, home or CLI is touched. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdNodes } from '../src/cli/nodes.js';
import { NODES_DOCTOR_SCHEMA, doctorText, localProbe, readNodesDoctor, type NodeProbe, type NodeProbeReply } from '../src/core/fleet/nodes-doctor.js';
import { executableFile, providerSessionEnv } from '../src/core/drive/nodes/provider-binary.js';
import type { NodesRegistry, NodesViewDeps } from '../src/core/fleet/nodes-view.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const GB = 1e9;
const tailnet = (peers: Array<[string, boolean]>) => JSON.stringify({
  BackendState: 'Running', Self: { HostName: 'home-mac' },
  Peer: Object.fromEntries(peers.map(([name, online], i) => [`k${i}`, { HostName: name, OS: 'macOS', Online: online, LastSeen: '2026-11-17T10:00:00Z' }])),
});
const NO_POOL: NodesRegistry = { source: 'none', state: null, selfNode: null, pool: null };
const deps = (peers: Array<[string, boolean]>): NodesViewDeps => ({
  peers: { now: () => new Date(NOW), homeDir: () => '/fake-home', exec: () => tailnet(peers) },
  readRegistry: () => NO_POOL, hostName: () => 'home-mac', timeZone: 'UTC',
  localStats: () => ({ sampledAtMs: NOW, uptimeSeconds: 1, load: [1, 1, 1], ramTotal: 8, ramUsed: 4, diskFree: null, cores: [{ total: 1, idle: 1 }] }),
});
const allReady = { installed: true, signedIn: true } as const;
const healthy = (overrides: NodeProbeReply['lanes'] = {}, repos = ['phantom', 'ashlr-md']): NodeProbeReply => ({
  lanes: { claude: allReady, codex: allReady, devin: allReady, gemini: allReady, 'local-model': allReady, ...overrides }, repos, diskFreeBytes: 120 * GB,
});
/** Fake adapter: answers per computer name; unlisted names cannot be probed. */
const fake = (replies: Record<string, NodeProbeReply | null>): NodeProbe => async node => replies[node] ?? null;

afterEach(() => { vi.restoreAllMocks(); });

describe('readNodesDoctor', () => {
  it('healthy node: every lane ok, repos and disk known, no gaps', async () => {
    // studio-mac holds a live pool record, so it is a member: the probe's
    // healthy reply makes it ready. A peer with no records would instead get
    // the not-joined line — membership, not lane health, is the verdict.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 1 },
          { nodeId: 'studio-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000,
            caps: ['claude', 'codex', 'devin', 'gemini', 'omlx'], slots: 2 },
        ],
        leader: null, jobs: [] } };
    const report = await readNodesDoctor({ view: { ...deps([['studio-mac', true]]), readRegistry: () => pool },
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy() }) });
    expect(report.schema).toBe(NODES_DOCTOR_SCHEMA);
    expect(report.readOnly).toBe(true);
    const studio = report.nodes.find(n => n.name === 'studio-mac')!;
    expect(studio).toMatchObject({ reachable: true, diskFreeGb: 120, repos: ['phantom', 'ashlr-md'], missingRepos: [], gaps: [], unknowns: [], ready: true });
    expect(studio.lanes.map(l => l.status)).toEqual(['ready', 'ready', 'ready', 'ready', 'ready']);
  });

  it('a live node with a stale heartbeat is a gap, never "ready for jobs"', async () => {
    // renewClaim keeps expiresAt fresh without beating, so a node working one
    // claim under `renew --watch` alone stays session-live while the router
    // offers it no new work — the heartbeatStale verdict `phm node status`
    // prints. Every lane, disk and repo check can pass and the row must
    // still not certify readiness for jobs it cannot be assigned.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 1 },
          { nodeId: 'studio-mac', session: 1, heartbeatAt: NOW - 400_000, expiresAt: NOW + 30_000,
            caps: ['claude', 'codex', 'devin', 'gemini', 'omlx'], slots: 2 },
        ],
        leader: null, jobs: [] } };
    const report = await readNodesDoctor({ view: { ...deps([['studio-mac', true]]), readRegistry: () => pool },
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy() }) });
    const studio = report.nodes.find(n => n.name === 'studio-mac')!;
    expect(studio.gaps).toEqual(['studio-mac: Phantom is running but its heartbeat is stale — the router offers it no new work until it beats again; on that computer keep its node beat (or pool worker) alive — `phm node status` there names the session.']);
    expect(studio.ready).toBe(false);
    // The same record with a fresh heartbeat stays ready — the gap is the
    // staleness, not the membership or the lanes.
    const fresh = await readNodesDoctor({ view: { ...deps([['studio-mac', true]]), readRegistry: () => ({ ...pool, state: { ...pool.state!,
      nodes: pool.state!.nodes.map(n => n.nodeId === 'studio-mac' ? { ...n, heartbeatAt: NOW - 2_000 } : n) } }) },
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy() }) });
    expect(fresh.nodes.find(n => n.name === 'studio-mac')).toMatchObject({ gaps: [], ready: true });
  });

  it('missing CLI: one plain install line', async () => {
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]),
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy({ gemini: { installed: false, signedIn: false } }) }) }, 'studio-mac');
    expect(report.nodes).toHaveLength(1);
    expect(report.nodes[0]!.gaps).toEqual(['studio-mac: gemini is not installed. Install it on that computer.']);
    expect(report.nodes[0]!.ready).toBe(false);
  });

  it('signed-out lane: names the login command', async () => {
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]),
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy({ codex: { installed: true, signedIn: false } }) }) });
    expect(report.nodes.find(n => n.name === 'studio-mac')!.gaps).toEqual(['studio-mac: codex is not signed in. Run `codex login` on that computer.']);
  });

  it('low disk and a missing repo each get one fix line', async () => {
    const low: NodeProbeReply = { ...healthy({}, ['phantom']), diskFreeBytes: 12.34 * GB };
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]), probe: fake({ 'home-mac': healthy(), 'studio-mac': low }) });
    const gaps = report.nodes.find(n => n.name === 'studio-mac')!.gaps;
    expect(gaps).toEqual([
      'studio-mac: only 12.3 GB free; jobs hold under 20 GB. Free space on that computer.',
      'studio-mac: missing repo ashlr-md. Clone it under ~/Projects/ashlrai on that computer.',
    ]);
  });

  it('offline node: not reachable, everything else unknown with a reason, never probed', async () => {
    const probe = vi.fn<NodeProbe>(async () => healthy());
    const report = await readNodesDoctor({ view: deps([['studio-mac', false]]), probe });
    const studio = report.nodes.find(n => n.name === 'studio-mac')!;
    expect(probe).toHaveBeenCalledTimes(1); // this computer only
    expect(studio.reachable).toBe(false);
    expect(studio.gaps).toEqual(['studio-mac: not reachable. Wake it and check it is on Tailscale.']);
    expect(studio.diskFreeGb).toBe('unknown');
    expect(studio.repos).toBe('unknown');
    expect(studio.lanes.every(l => l.status === 'unknown' && l.reason === 'computer is offline')).toBe(true);
  });

  it('offline node: one shared cause prints one unknown line, not one per check', async () => {
    // Every lane check reports 'computer is offline'; the unknowns list is a
    // set of reasons, so the identical line collapses to its first occurrence
    // while disk and repo unknowns (different wording) still print.
    const report = await readNodesDoctor({ view: deps([['studio-mac', false]]), probe: fake({ 'home-mac': healthy() }) });
    const studio = report.nodes.find(n => n.name === 'studio-mac')!;
    expect(studio.unknowns.filter(u => u === 'studio-mac: computer is offline')).toHaveLength(1);
    expect(new Set(studio.unknowns).size).toBe(studio.unknowns.length);
    expect(studio.unknowns).toEqual([
      'studio-mac: computer is offline',
      'studio-mac: free disk unknown (no measurement from that computer)',
      'studio-mac: repo clones unknown (computer is offline)',
    ]);
  });

  it('a computer that cannot be probed stays unknown, never guessed', async () => {
    // studio-mac has no node records and this computer has no pool to enroll
    // it into: membership is the one reported fact — a single unknown line —
    // while every probe fact stays unknown in the fields, never guessed.
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]), probe: fake({ 'home-mac': healthy() }) });
    const studio = report.nodes.find(n => n.name === 'studio-mac')!;
    expect(studio.gaps).toEqual([]);
    expect(studio.lanes.every(l => l.status === 'unknown')).toBe(true);
    expect(studio.diskFreeGb).toBe('unknown');
    expect(studio.repos).toBe('unknown');
    expect(studio.unknowns).toEqual(['studio-mac: not joined; this computer has no node pool to join it']);
    expect(studio.ready).toBe(false);
  });

  it('standalone registry: a peer named like a local node id never inherits this disk', async () => {
    // The standalone store is single-host, so the laptop record is this
    // computer's session; the tailnet peer named laptop is not probed and
    // must report unknown disk, not this machine's 5 GB host stat.
    const local: NodesRegistry = { source: 'local', selfNode: null, pool: null, state: {
      version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
      nodes: [{ nodeId: 'laptop', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000,
        hostStats: { sampledAtMs: NOW, uptimeSeconds: 1, load: [1, 1, 1], ramTotal: 8, ramUsed: 4, diskFree: 5 * GB, cores: [{ total: 1, idle: 1 }] } }],
      leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['laptop', true]]), readRegistry: () => local };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const peer = report.nodes.find(n => n.name === 'laptop')!;
    expect(peer.diskFreeGb).toBe('unknown');
    expect(peer.gaps.some(g => g.includes('GB free'))).toBe(false);
    expect(peer.unknowns).toEqual(['laptop: not joined; this computer has no node pool to join it']);
  });

  it('a remote node advertising omlx caps is local-model ready; a pack cap is not', async () => {
    // Remote probes do not exist yet, so lane readiness falls back to the
    // advertised caps. Workers publish the oMLX family (`omlx`, `omlx-<tier>`)
    // for local-model work; `local-model` is the report name, not a cap.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'node-b', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['omlx', 'omlx-work'], slots: 2 },
          { nodeId: 'node-c', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['pack:omlx-chat'], slots: 2 },
        ],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-b', true], ['node-c', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const b = report.nodes.find(n => n.name === 'node-b')!;
    expect(b.lanes.find(l => l.lane === 'local-model')).toMatchObject({ status: 'ready' });
    expect(b.lanes.find(l => l.lane === 'claude')).toMatchObject({ status: 'unknown' });
    expect(report.nodes.find(n => n.name === 'node-c')!.lanes.find(l => l.lane === 'local-model')!.status).toBe('unknown');
  });

  it('this computer advertising local caps with a refused oMLX endpoint gets a fix line — a peer never does', async () => {
    // home-mac joined advertising omlx: install and sign-in verdicts can
    // both pass while `omlx serve` is stopped (or was never started), so
    // the advertised caps cannot serve jobs — the same dishonest-capacity
    // gap every other doctor fix line names. The endpoint is loopback on
    // THIS machine: node-b advertises the same caps but its server, if any,
    // answers on node-b — no read here can reach it, so the peer row stays
    // unmarked and the probe is paid once for self only.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['omlx'], slots: 1 },
          { nodeId: 'node-b', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['omlx'], slots: 1 },
        ],
        leader: null, jobs: [] } };
    const refusedFetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'),
        { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
    });
    const report = await readNodesDoctor({ view: { ...deps([['node-b', true]]), readRegistry: () => pool },
      probe: fake({ 'home-mac': healthy(), 'node-b': healthy() }),
      omlxEndpoint: { fetch: refusedFetch as unknown as typeof fetch } });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toContain('home-mac: local-model is advertised but no oMLX server answered — the advertised caps cannot serve jobs until `omlx serve` runs (docs/OMLX-SMALL-MACS.md).');
    expect(self.ready).toBe(false);
    const peer = report.nodes.find(n => n.name === 'node-b')!;
    expect(peer.gaps.filter(g => g.includes('oMLX'))).toEqual([]);
    expect(refusedFetch).toHaveBeenCalledTimes(1);
  });

  it('a refused endpoint on a machine with no `omlx` CLI names the install before `omlx serve`', async () => {
    // The lane probe already proved the `omlx` binary absent — the same
    // verdict every other surface's cli check pays — so the endpoint fix
    // cannot stop at `omlx serve`: the serve step has no CLI to run from.
    // The gap line upgrades to install-then-serve, the wording `phm node
    // lanes`, the join reply and contributor status print for the same
    // machine state; an installed CLI keeps the serve-only remedy (the
    // healthy() case above).
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['omlx'], slots: 1 }],
        leader: null, jobs: [] } };
    const refusedFetch = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'),
        { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
    });
    const report = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => pool },
      probe: fake({ 'home-mac': healthy({ 'local-model': { installed: false, signedIn: false } }) }),
      omlxEndpoint: { fetch: refusedFetch as unknown as typeof fetch } });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toContain('home-mac: local-model is advertised but no oMLX server answered — the advertised caps cannot serve jobs until the `omlx` CLI is installed and `omlx serve` runs (docs/OMLX-SMALL-MACS.md).');
    expect(self.gaps).toContain('home-mac: local-model is not installed. Install oMLX (docs/OMLX-SMALL-MACS.md) on that computer.');
    expect(self.ready).toBe(false);
  });

  it('a live oMLX endpoint clears the gap, and a computer advertising no local caps never pays the probe', async () => {
    const pool = (caps: string[]): NodesRegistry => ({ source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps, slots: 1 }],
        leader: null, jobs: [] } });
    const upFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
    const up = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => pool(['omlx']) },
      probe: fake({ 'home-mac': healthy() }), omlxEndpoint: { fetch: upFetch as unknown as typeof fetch } });
    expect(up.nodes[0]!.gaps.filter(g => g.includes('oMLX'))).toEqual([]);
    // No local-model cap advertised: the loopback probe is never paid, so a
    // refused endpoint cannot mark a computer that never claimed the lane.
    const spy = vi.fn(async () => new Response('nope', { status: 503 }));
    const plain = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => pool(['codex']) },
      probe: fake({ 'home-mac': healthy() }), omlxEndpoint: { fetch: spy as unknown as typeof fetch } });
    expect(plain.nodes[0]!.gaps.filter(g => g.includes('oMLX'))).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a node advertising a community agent-CLI cap gets a lane check for it', async () => {
    // node-d joined with --caps aider,codex: the doctor examines the aider
    // lane instead of ignoring the cap. Remote probes do not exist, so the
    // advertised cap is the evidence — the same rule the standard lanes follow.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'node-d', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['aider', 'codex'], slots: 2 }],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-d', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const d = report.nodes.find(n => n.name === 'node-d')!;
    expect(d.lanes.map(l => l.lane)).toEqual(['claude', 'codex', 'devin', 'gemini', 'local-model', 'aider']);
    expect(d.lanes.find(l => l.lane === 'aider')).toMatchObject({ status: 'ready' });
    expect(d.lanes.find(l => l.lane === 'codex')).toMatchObject({ status: 'ready' });
  });

  it('non-agent caps add no lane checks; a community cap this computer lacks is a gap', async () => {
    // node-e advertises build, gh and a runner pack — none are agent CLIs, so
    // its lane set stays the five standard lanes. This computer joined with
    // --caps aider and the probe found no aider binary: the advertised lane
    // is a named gap, the same verdict a standard lane gets.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['aider'], slots: 1 },
          { nodeId: 'node-e', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['build', 'gh', 'pack:codex-file'], slots: 2 },
        ],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-e', true]]), readRegistry: () => pool };
    const reply = healthy();
    reply.lanes['aider'] = { installed: false, signedIn: false };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': reply }) });
    const e = report.nodes.find(n => n.name === 'node-e')!;
    expect(e.lanes.map(l => l.lane)).toEqual(['claude', 'codex', 'devin', 'gemini', 'local-model']);
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.lanes.find(l => l.lane === 'aider')).toMatchObject({ status: 'not-installed' });
    expect(self.gaps).toContain('home-mac: aider is not installed. Install it on that computer.');
  });

  it('a gh-advertising computer whose live sessions report no login is a named gap', async () => {
    // node-f joined with --caps gh and its join probe (or a --probe-auth
    // beat) stamped auth:'missing': routing refuses gh jobs there, so the
    // doctor must say so instead of reporting the cap as silently idle.
    // node-g advertises gh but never reported a verdict: that stays an
    // unknown, never a guessed gap or a guessed ok.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'node-f', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['gh'], slots: 2, auth: 'missing' },
          { nodeId: 'node-g', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['gh'], slots: 2 },
          { nodeId: 'node-h', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['gh'], slots: 2, auth: 'ok' },
        ],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-f', true], ['node-g', true], ['node-h', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const f = report.nodes.find(n => n.name === 'node-f')!;
    expect(f.gaps).toContain('node-f: gh is not signed in. Run `gh auth login` on that computer; the next `--probe-auth` beat (or rejoin) reports ok.');
    expect(f.ready).toBe(false);
    const g = report.nodes.find(n => n.name === 'node-g')!;
    expect(g.gaps.filter(line => line.includes('gh'))).toEqual([]);
    expect(g.unknowns).toContain('node-g: gh login unverified — gh jobs cannot route until a `--probe-auth` beat reports ok');
    const h = report.nodes.find(n => n.name === 'node-h')!;
    expect(h.gaps.filter(line => line.includes('gh'))).toEqual([]);
    expect(h.unknowns.filter(line => line.includes('gh'))).toEqual([]);
  });

  it('a computer that cannot take work does not get a gh-auth line on top of its own verdict', async () => {
    // node-i advertises gh with auth 'missing' but its session expired:
    // "not running" is already the gap, and a stale auth verdict must not
    // resurrect a second, misleading line.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'node-i', session: 1, heartbeatAt: NOW - 60_000, expiresAt: NOW - 30_000, caps: ['gh'], slots: 2, auth: 'missing' }],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-i', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const i = report.nodes.find(n => n.name === 'node-i')!;
    expect(i.gaps.filter(line => line.includes('gh'))).toEqual([]);
    expect(i.unknowns.filter(line => line.includes('gh'))).toEqual([]);
  });

  it('a computer with no node records reports an unknown advertisement, not "not advertised"', async () => {
    // node-c is on the tailnet but never joined this registry, so its lane
    // advertisement is unknown — distinct from node-b, which joined and
    // advertises codex only. The two must not share the "not advertised"
    // wording: that asserts a negative we cannot see for node-c.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'node-b', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 2 }],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-b', true], ['node-c', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const b = report.nodes.find(n => n.name === 'node-b')!;
    const c = report.nodes.find(n => n.name === 'node-c')!;
    expect(b.lanes.find(l => l.lane === 'claude')!.reason).toContain('is not advertised');
    expect(c.lanes.every(l => l.status === 'unknown' && l.reason?.includes('no node records in this registry'))).toBe(true);
    expect(c.lanes.every(l => !l.reason?.includes('is not advertised'))).toBe(true);
  });

  it('a computer that never joined gets the enrollment command as its one fix line', async () => {
    // node-c is reachable on the tailnet with no node records: every probe
    // fact is unknown because it is not a member, so the doctor names the
    // join command the view computed instead of a per-lane battery — and the
    // "Phantom not running" state line does not repeat the same command.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 1 }],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-c', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const c = report.nodes.find(n => n.name === 'node-c')!;
    expect(c.gaps).toEqual(['node-c: not joined to this pool. On that computer run `phm node join --owner acme --primary primary-mac --backup backup-mac`.']);
    expect(c.unknowns).toEqual([]);
    expect(c.lanes.every(l => l.status === 'unknown' && l.reason?.includes('no node records in this registry'))).toBe(true);
    expect(c.diskFreeGb).toBe('unknown');
    expect(c.repos).toBe('unknown');
    expect(c.ready).toBe(false);
  });

  it('an offline computer that never joined keeps its offline unknowns and still names the join', async () => {
    // Offline, not membership, explains every probe unknown — they keep the
    // shared 'computer is offline' wording — but enrollment is still the step
    // that matters once it wakes, so the fix line prints too.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 1 }],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-c', false]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const c = report.nodes.find(n => n.name === 'node-c')!;
    expect(c.gaps).toEqual([
      'node-c: not reachable. Wake it and check it is on Tailscale.',
      'node-c: not joined to this pool. On that computer run `phm node join --owner acme --primary primary-mac --backup backup-mac`.',
    ]);
    expect(c.unknowns).toEqual([
      'node-c: computer is offline',
      'node-c: free disk unknown (no measurement from that computer)',
      'node-c: repo clones unknown (computer is offline)',
    ]);
    expect(c.ready).toBe(false);
  });

  it('an expired record never vouches for disk; only a live session does', async () => {
    // node-b's only registry record is an expired session: the nodes view
    // already reports its memory/load as unknown, so the doctor's disk
    // fallback must not resurrect its last hostStats figure either. node-c's
    // live record still measures disk normally.
    const stats = (diskFree: number) => ({ sampledAtMs: NOW - 2_000, uptimeSeconds: 1, load: [1, 1, 1], ramTotal: 8, ramUsed: 4, diskFree, cores: [{ total: 1, idle: 1 }] });
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [
          { nodeId: 'node-b', session: 1, heartbeatAt: NOW - 7_200_000, expiresAt: NOW - 7_100_000, caps: ['codex'], slots: 2, hostStats: stats(120 * GB) },
          { nodeId: 'node-c', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 2, hostStats: stats(80 * GB) },
        ],
        leader: null, jobs: [] } };
    const viewDeps: NodesViewDeps = { ...deps([['node-b', true], ['node-c', true]]), readRegistry: () => pool };
    const report = await readNodesDoctor({ view: viewDeps, probe: fake({ 'home-mac': healthy() }) });
    const b = report.nodes.find(n => n.name === 'node-b')!;
    expect(b.diskFreeGb).toBe('unknown');
    expect(b.unknowns.some(u => u.includes('free disk unknown'))).toBe(true);
    expect(b.gaps.some(g => g.includes('GB free'))).toBe(false);
    const c = report.nodes.find(n => n.name === 'node-c')!;
    expect(c.diskFreeGb).toBe(80);
    expect(c.unknowns.some(u => u.includes('free disk unknown'))).toBe(false);
  });

  it('a reachable computer with no live Phantom session is a gap, never ready', async () => {
    // NO_POOL leaves this computer's standalone registry empty, so the view
    // proves Phantom is not running here even though every lane checks out.
    const report = await readNodesDoctor({ view: deps([]), probe: fake({ 'home-mac': healthy() }) });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toEqual(['home-mac: reachable but Phantom not running: run `phm node join --owner <scope> --watch` here']);
    expect(self.ready).toBe(false);
  });

  it('this computer with no node records gets the join line, not a per-lane install battery', async () => {
    // NO_POOL leaves this computer's standalone registry empty — never
    // joined, or joined and then left (leave removes the record). Every lane
    // verdict is premised on an advertisement the registry cannot show, so
    // the doctor reports the one step that changes the answer — the join the
    // state line names — while lane rows keep their honest probe statuses. A
    // community contributor's first `phm nodes doctor` must not demand
    // installs for lanes it never claimed.
    const sparse: NodeProbeReply = { ...healthy({ gemini: { installed: false, signedIn: false }, codex: { installed: true, signedIn: false } }), repos: ['phantom'] };
    const report = await readNodesDoctor({ view: deps([]), probe: fake({ 'home-mac': sparse }) });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toEqual(['home-mac: reachable but Phantom not running: run `phm node join --owner <scope> --watch` here']);
    expect(self.unknowns).toEqual([]);
    expect(self.caveats).toEqual([]);
    expect(self.lanes.find(l => l.lane === 'gemini')).toMatchObject({ status: 'not-installed' });
    expect(self.lanes.find(l => l.lane === 'codex')).toMatchObject({ status: 'signed-out' });
    expect(self.lanes.find(l => l.lane === 'claude')).toMatchObject({ status: 'ready' });
    expect(self.ready).toBe(false);
  });

  it('a throwing adapter is unknown, not a crash', async () => {
    const report = await readNodesDoctor({ view: deps([]), probe: async () => { throw new Error('boom'); } });
    expect(report.nodes[0]!.repos).toBe('unknown');
  });

  it('this computer with no node records still lists community CLIs the probe finds installed', async () => {
    // NO_POOL: the advertisement is unseen, so every lane counts as claimed
    // for the conservative readiness reading — an installed community CLI
    // shows its honest lane row like the standard lanes, while the
    // capsUnseen guard keeps the join line the only fix and mints no
    // per-lane caveats. An uninstalled community CLI adds no lane at all.
    const reply = healthy({ goose: { installed: true, signedIn: 'unknown' },
      opencode: { installed: false, signedIn: false } });
    const report = await readNodesDoctor({ view: deps([]), probe: fake({ 'home-mac': reply }) });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.lanes.map(l => l.lane)).toEqual(['claude', 'codex', 'devin', 'gemini', 'local-model', 'goose']);
    expect(self.lanes.find(l => l.lane === 'goose')).toMatchObject({ status: 'ready', advertised: true, unverifiedSignIn: true });
    expect(self.gaps).toEqual(['home-mac: reachable but Phantom not running: run `phm node join --owner <scope> --watch` here']);
    expect(self.caveats).toEqual([]);
  });

  it('fix and unknown lines never name an OS the computer may not run', async () => {
    // A joined computer can be Linux or Windows, so "that Mac"/"this Mac"
    // would misname it — the same wording bug the cloud seat reason fixed.
    // The check is on the phrasing, not the word: a computer named "Mac Pro"
    // legitimately contains it.
    const low: NodeProbeReply = { ...healthy({ gemini: { installed: false, signedIn: false }, codex: { installed: true, signedIn: false } }, ['phantom']), diskFreeBytes: 12 * GB };
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]),
      probe: fake({ 'home-mac': healthy(), 'studio-mac': low }) });
    const lines = report.nodes.flatMap(n => [...n.gaps, ...n.unknowns]);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter(line => /\b(?:that|this) Mac\b/.test(line))).toEqual([]);
  });

  it('an unknown lane check prints the probe reason when one is given', async () => {
    // A probe that found the binary but could not complete its check says why;
    // the generic "no sign-in check" wording is only the fallback.
    const reason = 'claude is installed but did not answer `--version`';
    const report = await readNodesDoctor({ view: deps([['studio-mac', true]]),
      probe: fake({ 'home-mac': healthy(), 'studio-mac': healthy({ claude: { installed: true, signedIn: 'unknown', reason } }) }) });
    const claude = report.nodes.find(n => n.name === 'studio-mac')!.lanes.find(l => l.lane === 'claude')!;
    expect(claude).toMatchObject({ status: 'unknown', reason });
    expect(report.nodes.find(n => n.name === 'studio-mac')!.unknowns).toContain(`studio-mac: ${reason}`);
  });
});

describe('advertised-scope verdicts', () => {
  // A community node joined with --caps aider on this computer's pool: the
  // live record gives it a running Phantom session and the aider advertisement.
  const poolWithSelf = (caps: string[]): NodesRegistry => ({ source: 'pool-witness', selfNode: 'home-mac',
    pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
      version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
      nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps, slots: 1 }],
      leader: null, jobs: [] } });
  const selfView = (registry: NodesRegistry): NodesViewDeps => ({ ...deps([]), readRegistry: () => registry });
  // This computer has only aider: every standard lane CLI is absent, and aider
  // has no Phantom-runnable sign-in check, so the probe reports it installed
  // with sign-in 'unknown' and no reason.
  const communityProbe = (overrides: NodeProbeReply['lanes'] = {}): NodeProbeReply => ({
    lanes: { claude: { installed: false, signedIn: false }, codex: { installed: false, signedIn: false },
      devin: { installed: false, signedIn: false }, gemini: { installed: false, signedIn: false },
      'local-model': { installed: false, signedIn: false },
      aider: { installed: true, signedIn: 'unknown' }, ...overrides },
    repos: ['phantom'], diskFreeBytes: 120 * GB,
  });

  it('a community node advertising an installed CLI with no sign-in check reads ready, with the caveat kept', async () => {
    // Before the advertised-scope verdict this node could never be ready: the
    // five standard lanes it never claimed each demanded an install fix, and
    // aider's uncheckable sign-in stayed an unknown forever.
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['aider'])), probe: fake({ 'home-mac': communityProbe() }) });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.lanes.find(l => l.lane === 'aider')).toMatchObject({ status: 'ready', advertised: true, unverifiedSignIn: true });
    expect(self.lanes.find(l => l.lane === 'claude')).toMatchObject({ status: 'not-installed', advertised: false });
    expect(self.gaps).toEqual([]);
    expect(self.unknowns).toEqual([]);
    expect(self.caveats).toEqual(['home-mac: aider is installed and advertised, but Phantom has no sign-in check for it — sign-in is unverified']);
    expect(self.ready).toBe(true);
  });

  it('an advertised lane that is missing or signed out is still a gap', async () => {
    const missing = await readNodesDoctor({ view: selfView(poolWithSelf(['aider'])),
      probe: fake({ 'home-mac': communityProbe({ aider: { installed: false, signedIn: false } }) }) });
    expect(missing.nodes[0]!.gaps).toEqual(['home-mac: aider is not installed. Install it on that computer.']);
    expect(missing.nodes[0]!.ready).toBe(false);
    const signedOut = await readNodesDoctor({ view: selfView(poolWithSelf(['codex'])),
      probe: fake({ 'home-mac': communityProbe({ codex: { installed: true, signedIn: false } }) }) });
    expect(signedOut.nodes[0]!.gaps).toEqual(['home-mac: codex is not signed in. Run `codex login` on that computer.']);
    expect(signedOut.nodes[0]!.ready).toBe(false);
  });

  it('a checkable lane whose sign-in check could not run stays a blocking unknown', async () => {
    // claude has a Phantom-runnable check, so a reason-less 'unknown' there is
    // not the no-check case: it still gates readiness when advertised.
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['claude'])),
      probe: fake({ 'home-mac': communityProbe({ claude: { installed: true, signedIn: 'unknown' } }) }) });
    const self = report.nodes[0]!;
    expect(self.lanes.find(l => l.lane === 'claude')).toMatchObject({ status: 'unknown', advertised: true });
    expect(self.unknowns).toContain('home-mac: claude is installed but has no sign-in check Phantom can run');
    expect(self.ready).toBe(false);
  });

  it('ready and signed-out lanes the node never advertised are caveats, not gaps or unknowns', async () => {
    const probe = communityProbe({
      codex: { installed: true, signedIn: true },
      claude: { installed: true, signedIn: false },
    });
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['aider'])), probe: fake({ 'home-mac': probe }) });
    const self = report.nodes[0]!;
    // Lane checks iterate the five standard lanes before the advertised
    // community caps, so the caveats print in that order.
    expect(self.caveats).toEqual([
      'home-mac: claude is installed but signed out and not advertised — sign in, then advertise it at join to serve claude jobs',
      'home-mac: codex is ready but not advertised — re-join naming it in --caps to serve codex jobs',
      'home-mac: aider is installed and advertised, but Phantom has no sign-in check for it — sign-in is unverified',
    ]);
    expect(self.gaps).toEqual([]);
    expect(self.unknowns).toEqual([]);
    expect(self.ready).toBe(true);
  });

  it('a ready lane the node never advertised names the fix that claims it — --caps for provider lanes, the oMLX plan for local-model', async () => {
    // home-mac joined advertising only claude and codex; the probe proves
    // devin, gemini and the local model all ready. Each unadvertised ready
    // lane is idle proven capacity, so the caveat names the step that claims
    // it — and the step differs: devin and gemini advertise through --caps
    // under their own name, while local-model is served only by the oMLX cap
    // family the lane plan derives at join, so `--caps local-model` would
    // advertise a name that serves nothing and the fix names `phm node
    // lanes` plus the re-join instead.
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['claude', 'codex'])),
      probe: fake({ 'home-mac': healthy() }) });
    const self = report.nodes[0]!;
    expect(self.caveats).toEqual([
      'home-mac: devin is ready but not advertised — re-join naming it in --caps to serve devin jobs',
      'home-mac: gemini is ready but not advertised — re-join naming it in --caps to serve gemini jobs',
      'home-mac: local-model is ready but not advertised — the oMLX lane plan backs its advertised caps — check `phm node lanes`, then re-join to serve local-model jobs',
    ]);
    expect(self.gaps).toEqual([]);
    expect(self.ready).toBe(true);
  });

  it('an advertised cap that near-misses a known lane spelling is a caveat, never a gap', async () => {
    // The join's capSuggestions warning is a one-shot reply and caps are
    // frozen at join — without this caveat a `--caps claudee` node reads
    // ready while the lane it meant takes nothing. The check is the same
    // pure vocabulary match the join and `phm node status` run (no probe),
    // so it is exact for peers too, and it stays a caveat: capability names
    // are open, so `ready` does not wait on a spelling guess.
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['codex', 'claudee', 'gkemini'])),
      probe: fake({ 'home-mac': healthy() }) });
    const self = report.nodes[0]!;
    expect(self.caveats).toContain("home-mac: advertised caps that look like misspellings of known lanes — 'claudee' looks like 'claude', 'gkemini' looks like 'gemini'; a job requiring the corrected name will not route to it. Re-join --caps naming it on that computer if one was meant (capability names are open — the join stands as typed).");
    expect(self.gaps).toEqual([]);
    expect(self.ready).toBe(true);
    // A peer's advertisement gets the same caveat with no probe at all — the
    // advertised names are all the check reads, and with no probe answering
    // it is the row's only caveat.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'node-d', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['claudee'], slots: 1 }],
        leader: null, jobs: [] } };
    const peer = await readNodesDoctor({ view: { ...deps([['node-d', true]]), readRegistry: () => pool },
      probe: fake({ 'home-mac': healthy() }) });
    const d = peer.nodes.find(n => n.name === 'node-d')!;
    expect(d.caveats).toEqual(["node-d: advertised caps that look like misspellings of known lanes — 'claudee' looks like 'claude'; a job requiring the corrected name will not route to it. Re-join --caps naming it on that computer if one was meant (capability names are open — the join stands as typed)."]);
  });

  it('an advertised local-model lane with no oMLX binary names oMLX and its commissioning doc', async () => {
    // home-mac advertises the omlx cap but the probe found no `omlx` binary:
    // the fix names the software and its doc — "Install it" would not say
    // what the lane needs. The endpoint answers so only the install gap fires.
    const upFetch = async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 });
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['omlx'])),
      probe: fake({ 'home-mac': healthy({ 'local-model': { installed: false, signedIn: false } }) }),
      omlxEndpoint: { fetch: upFetch as unknown as typeof fetch } });
    const self = report.nodes[0]!;
    expect(self.gaps).toContain('home-mac: local-model is not installed. Install oMLX (docs/OMLX-SMALL-MACS.md) on that computer.');
    expect(self.gaps.filter(g => g.includes('oMLX server'))).toEqual([]);
  });

  it('a community CLI the probe finds installed but the node never advertised gets a lane row and a --caps caveat', async () => {
    // home-mac joined advertising aider only; the probe also found goose
    // installed. The unadvertised lane is real capacity — listed honestly —
    // but it can never gate readiness: the caveat names the re-join --caps
    // step that would claim it, and an uninstalled community CLI adds no
    // lane row at all.
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['aider'])),
      probe: fake({ 'home-mac': communityProbe({ goose: { installed: true, signedIn: 'unknown' },
        opencode: { installed: false, signedIn: false } }) }) });
    const self = report.nodes[0]!;
    expect(self.lanes.map(l => l.lane)).toEqual(['claude', 'codex', 'devin', 'gemini', 'local-model', 'aider', 'goose']);
    expect(self.lanes.find(l => l.lane === 'goose')).toMatchObject({ status: 'unknown', advertised: false });
    expect(self.caveats).toEqual([
      'home-mac: aider is installed and advertised, but Phantom has no sign-in check for it — sign-in is unverified',
      'home-mac: goose is installed but not advertised — re-join naming it in --caps to serve goose jobs',
    ]);
    expect(self.gaps).toEqual([]);
    expect(self.unknowns).toEqual([]);
    expect(self.ready).toBe(true);
  });

  it('a remote node advertising a community cap gets the same ready verdict; unadvertised lanes stay silent', async () => {
    // Remote probes do not exist, so advertised caps already read ready. The
    // change is that lanes the node never advertised no longer pile "not
    // advertised" lines into unknowns — the lane row still carries the reason.
    const pool: NodesRegistry = { source: 'pool-witness', selfNode: 'home-mac',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
        version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
        nodes: [{ nodeId: 'node-d', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['aider'], slots: 1 }],
        leader: null, jobs: [] } };
    const report = await readNodesDoctor({ view: { ...deps([['node-d', true]]), readRegistry: () => pool }, probe: fake({ 'home-mac': healthy() }) });
    const d = report.nodes.find(n => n.name === 'node-d')!;
    expect(d.lanes.find(l => l.lane === 'aider')).toMatchObject({ status: 'ready', advertised: true });
    expect(d.lanes.find(l => l.lane === 'claude')).toMatchObject({ status: 'unknown', advertised: false });
    expect(d.lanes.find(l => l.lane === 'claude')!.reason).toContain('is not advertised');
    expect(d.unknowns.filter(u => u.includes('is not advertised'))).toEqual([]);
    expect(d.ready).toBe(false); // repos stay unknown without a remote probe
  });

  it('text output prints caveats and the ready verdict', async () => {
    const report = await readNodesDoctor({ view: selfView(poolWithSelf(['aider'])), probe: fake({ 'home-mac': communityProbe() }) });
    const text = doctorText(report);
    expect(text).toContain('caveat: home-mac: aider is installed and advertised');
    expect(text).toContain('ready for jobs');
  });
});

describe('localProbe lane verdicts', () => {
  // Fake binaries under a scratch home; system allowlist dirs may also hold a
  // lane binary, but the stubbed runner answers every path the same, so the
  // verdicts below never depend on which host paths exist.
  let home: string;
  const touch = (name: string) => {
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', name), '#!/bin/sh\n', { mode: 0o755 });
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nodes-doctor-'));
    touch('claude');
    touch('gemini');
  });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  const timedOut = { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
  const runFn = (handler: (args: string[]) => { status: number | null; error?: Error }) =>
    vi.fn((_binary: string, args: string[]) => handler(args)) as unknown as typeof spawnSync;

  it('a binary that exists but cannot answer --version is unknown, never "not installed"', () => {
    const reply = localProbe(runFn(() => timedOut), home);
    expect(reply.lanes['claude']).toMatchObject({ installed: true, signedIn: 'unknown' });
    expect(reply.lanes['claude']!.reason).toContain('`--version`');
  });

  it('a sign-in check that cannot run is unknown, never "signed out"', () => {
    const reply = localProbe(runFn(args => args[0] === '--version' ? { status: 0 } : timedOut), home);
    expect(reply.lanes['claude']).toMatchObject({ installed: true, signedIn: 'unknown' });
    expect(reply.lanes['claude']!.reason).toContain('sign-in check');
  });

  it('a nonzero sign-in exit is still a definitive signed-out', () => {
    const reply = localProbe(runFn(args => ({ status: args[0] === '--version' ? 0 : 1 })), home);
    expect(reply.lanes['claude']).toMatchObject({ installed: true, signedIn: false });
    expect(reply.lanes['claude']!.reason).toBeUndefined();
  });

  it('a lane with no sign-in command stays unknown without a probe reason', () => {
    const reply = localProbe(runFn(() => ({ status: 0 })), home);
    expect(reply.lanes['gemini']).toMatchObject({ installed: true, signedIn: 'unknown' });
    expect(reply.lanes['gemini']!.reason).toBeUndefined();
  });

  it('a community agent CLI reports file presence with unknown sign-in', () => {
    // droid is a --caps community harness, not a standard lane: the probe
    // covers it by the same file-presence check join pays, and no sign-in
    // command exists for it, so signedIn stays 'unknown' — never guessed.
    touch('droid');
    const reply = localProbe(runFn(() => ({ status: 0 })), home);
    expect(reply.lanes['droid']).toMatchObject({ installed: true, signedIn: 'unknown' });
    expect(reply.lanes['droid']!.reason).toBeUndefined();
  });

  it('local-model is the oMLX lane: ollama or llama-server alone is not installed, the commissioning venv is', () => {
    // The lane's caps are the oMLX family capServesLane maps to local-model —
    // only `omlx`, the CLI `omlx serve` runs from, backs them, so an
    // ollama/llama-server install must not read as this lane ready. The
    // documented commissioning venv sits outside binaryCandidates' allowlist
    // but is still a real install. homeOnly scopes presence to the scratch
    // home so host binaries cannot leak a verdict.
    const homeOnly = (path: string) => path.startsWith(home) && executableFile(path);
    touch('ollama');
    touch('llama-server');
    let reply = localProbe(runFn(() => ({ status: 0 })), home, homeOnly);
    expect(reply.lanes['local-model']).toMatchObject({ installed: false, signedIn: false });

    const venvBin = join(home, '.local', 'share', 'ashlr', 'omlx-venv', 'bin');
    mkdirSync(venvBin, { recursive: true });
    writeFileSync(join(venvBin, 'omlx'), '#!/bin/sh\n', { mode: 0o755 });
    reply = localProbe(runFn(() => ({ status: 0 })), home, homeOnly);
    expect(reply.lanes['local-model']).toMatchObject({ installed: true, signedIn: true });
  });

  it('a community CLI path that is not an executable file is not installed', () => {
    // join's installedClis/unverifiedCaps require an executable regular file;
    // the doctor probe takes the same rule through its `executable` seam, so a
    // directory or a file without the execute bit at an allowlisted path is
    // not "installed" — bare existence would have called both installed. The
    // seam is scoped to the scratch home so no host binary leaks a verdict.
    const homeOnly = (path: string) => path.startsWith(home) && executableFile(path);
    mkdirSync(join(home, '.local', 'bin', 'goose'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', 'droid'), 'no shebang, no execute bit\n', { mode: 0o644 });
    touch('aider');
    const reply = localProbe(runFn(() => ({ status: 0 })), home, homeOnly);
    expect(reply.lanes['aider']).toMatchObject({ installed: true, signedIn: 'unknown' });
    expect(reply.lanes['goose']).toMatchObject({ installed: false, signedIn: false });
    expect(reply.lanes['droid']).toMatchObject({ installed: false, signedIn: false });
  });

  it('provider --version and sign-in probes run under the session env, not a bare PATH/HOME', () => {
    // probeProviderStates — the join reply's and `phm node status`/`list`'s
    // providerSignIn read — spawns the same `claude auth status`/`codex login
    // status` commands under providerSessionEnv, the scrubbed env that keeps
    // USER/LOGNAME and the CLI-home vars a login lives under. A bare
    // {PATH, HOME} env here could read a signed-in machine as signed-out
    // while those surfaces reported ok. Every probe call must carry that
    // session env with HOME pinned to the probed home.
    const envs: NodeJS.ProcessEnv[] = [];
    const run = vi.fn((_binary: string, _args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      envs.push(opts?.env ?? {});
      return { status: 0 };
    }) as unknown as typeof spawnSync;
    localProbe(run, home);
    expect(envs.length).toBeGreaterThan(0);
    const expected = { ...providerSessionEnv(), HOME: home };
    for (const env of envs) expect(env).toEqual(expected);
  });
});

describe('the report join path', () => {
  const poolRegistry = (source: NodesRegistry['source']): NodesRegistry => ({ source, selfNode: 'home-mac',
    pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' }, state: {
      version: 'drive.nodes.v1', sequence: 1, observedAt: NOW - 1_000,
      nodes: [{ nodeId: 'home-mac', session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['codex'], slots: 1 }],
      leader: null, jobs: [] } });

  it('a pool member reports the enrollment command every computer can run', async () => {
    const report = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => poolRegistry('pool-witness') },
      probe: fake({ 'home-mac': healthy() }) });
    expect(report.join).toEqual({ command: 'phm node join --owner acme --primary primary-mac --backup backup-mac', pool: true });
  });

  it('a standalone store reports its own --owner join, never a bare join', async () => {
    // --owner is required on join and a standalone registry is single-host:
    // the bare `phm node join` the old empty state printed fails here, so the
    // report names the keep-alive --owner form instead.
    const report = await readNodesDoctor({ view: deps([]), probe: fake({ 'home-mac': healthy() }) });
    expect(report.join).toEqual({ command: 'phm node join --owner <scope> --watch', pool: false });
  });

  it('an unreadable registry claims no join path', async () => {
    const report = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => { throw new Error('unreadable'); } },
      probe: fake({ 'home-mac': healthy() }) });
    expect(report.join).toBeNull();
  });

  it('a broken standalone node store marks this computer not ready — the verbs that read it refuse', async () => {
    // nodes/nodes.json failing its integrity checks makes every `phm node`
    // verb that reads it refuse, so lane, disk and repo readiness cannot
    // leave the row "ready for jobs": the gap names the repair and `ready`
    // goes false. The default poolRole read finds no pool config in the
    // hermetic home — the standalone case.
    const broken = { ...deps([]), readRegistry: () => { throw new Error('unreadable'); } };
    const report = await readNodesDoctor({ view: broken, probe: fake({ 'home-mac': healthy() }) });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toEqual([
      'home-mac: this computer\'s node registry could not be read — the store file failed its integrity checks, so the `phm node` verbs that read it refuse until it is repaired; inspect the file the `phm node` error names and, if it cannot be repaired, move it aside and rejoin — the store never resets its records on its own.',
    ]);
    expect(self.ready).toBe(false);
    expect(doctorText(report)).toContain('fix: home-mac: this computer\'s node registry could not be read');
  });

  it('a broken backup witness store blocks the same way — its verbs read it locally', async () => {
    const broken = { ...deps([]), readRegistry: () => { throw new Error('unreadable'); } };
    const report = await readNodesDoctor({ view: broken, probe: fake({ 'home-mac': healthy() }), poolRole: () => 'backup' });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps.some(g => g.includes('node registry could not be read'))).toBe(true);
    expect(self.ready).toBe(false);
  });

  it('a pool config that cannot be read counts as blocking — the verbs refuse on it too', async () => {
    const broken = { ...deps([]), readRegistry: () => { throw new Error('unreadable'); } };
    const report = await readNodesDoctor({ view: broken, probe: fake({ 'home-mac': healthy() }),
      poolRole: () => { throw new Error('Invalid node pool config'); } });
    expect(report.nodes.find(n => n.name === 'home-mac')!.ready).toBe(false);
  });

  it('a pool primary\'s unreadable display mirror does not mark it unready — the verbs reach the witness over SSH', async () => {
    // primary-mirror.json is evidence only — "no path loads this as
    // authority" — so its corruption degrades `phm nodes` while join, beat
    // and pull still work over the SSH witness: the row keeps its honest
    // lane verdict instead of a false not-ready.
    const broken = { ...deps([]), readRegistry: () => { throw new Error('unreadable'); } };
    const report = await readNodesDoctor({ view: broken, probe: fake({ 'home-mac': healthy() }), poolRole: () => 'primary' });
    const self = report.nodes.find(n => n.name === 'home-mac')!;
    expect(self.gaps).toEqual([]);
    expect(self.ready).toBe(true);
  });

  it('the broken-store gap is this computer\'s own — peers keep their own verdicts', async () => {
    const broken = { ...deps([['node-d', true]]), readRegistry: () => { throw new Error('unreadable'); } };
    const report = await readNodesDoctor({ view: broken, probe: fake({ 'home-mac': healthy() }), poolRole: () => null });
    const peer = report.nodes.find(n => n.name === 'node-d')!;
    expect(peer.gaps.some(g => g.includes('node registry could not be read'))).toBe(false);
  });

  it('the empty fleet text names the real join command for each registry kind', async () => {
    const base = await readNodesDoctor({ view: deps([]), probe: fake({ 'home-mac': healthy() }) });
    const standalone = doctorText({ ...base, nodes: [] });
    expect(standalone).toContain('On this computer run: `phm node join --owner <scope> --watch`');
    expect(standalone).toContain('single-host');
    const pooled = await readNodesDoctor({ view: { ...deps([]), readRegistry: () => poolRegistry('pool-witness') },
      probe: fake({ 'home-mac': healthy() }) });
    const poolText = doctorText({ ...pooled, nodes: [] });
    expect(poolText).toContain('On each computer run: `phm node join --owner acme --primary primary-mac --backup backup-mac`');
    // An unreadable registry claims no join path: the empty line names no
    // command it cannot prove (the trailing note: lines are the view's own
    // reasons, unchanged).
    const unreadable = doctorText({ ...base, nodes: [], join: null });
    expect(unreadable.split('\n')[0]).toBe('No computers known.');
    expect(unreadable).not.toContain('phm node join');
  });
});

describe('phm nodes doctor', () => {
  it('--json carries the schema id', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdNodes(['doctor', '--json'], deps([['studio-mac', true]]), undefined, fake({ 'home-mac': healthy() }));
    expect(code).toBe(0);
    expect(JSON.parse(String(out.mock.calls[0]![0])).schema).toBe('phantom.nodes-doctor.v1');
  });

  it('--node with an unknown name exits 1; bad flags exit 2', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdNodes(['doctor', '--node', 'nope'], deps([]), undefined, fake({}))).toBe(1);
    expect(await cmdNodes(['doctor', '--bogus'], deps([]), undefined, fake({}))).toBe(2);
  });

  it('--node=<name> spells the same flag as --node <name>', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdNodes(['doctor', '--node=studio-mac', '--json'], deps([['studio-mac', true]]), undefined,
      fake({ 'home-mac': healthy(), 'studio-mac': healthy() }));
    expect(code).toBe(0);
    const report = JSON.parse(String(out.mock.calls[0]![0]));
    expect(report.nodes.map((n: { name: string }) => n.name)).toEqual(['studio-mac']);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdNodes(['doctor', '--node='], deps([['studio-mac', true]]), undefined, fake({}))).toBe(2);
    expect(await cmdNodes(['doctor', '--node=studio-mac', '--node', 'home-mac'], deps([['studio-mac', true]]), undefined, fake({}))).toBe(2);
  });

  it('human output prints a fix line', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await cmdNodes(['doctor'], deps([['studio-mac', true]]), undefined,
      fake({ 'home-mac': healthy(), 'studio-mac': healthy({ codex: { installed: true, signedIn: false } }) }));
    expect(String(out.mock.calls[0]![0])).toContain('fix: studio-mac: codex is not signed in. Run `codex login` on that computer.');
  });

  it('human output prints the view reasons the JSON carries', async () => {
    // NO_POOL leaves this computer with no node pool, so a reachable remote
    // computer gets no join command; the reason that explains why must reach
    // the text output the same way `phm nodes` prints it, not stay JSON-only.
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await cmdNodes(['doctor'], deps([['studio-mac', true]]), undefined, fake({ 'home-mac': healthy(), 'studio-mac': healthy() }));
    expect(String(out.mock.calls[0]![0])).toContain('note: no node pool on this computer');
  });
});
