/** `phm nodes offload`: every source is injected; no real tailscale, home, registry, queue or guard is read. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdNodes } from '../src/cli/nodes.js';
import type { HostStats, NodeRecord, NodesState } from '../src/core/drive/nodes/state.js';
import type { NodeProbe, NodeProbeReply } from '../src/core/fleet/nodes-doctor.js';
import { NODES_OFFLOAD_EVENT_SCHEMA, readRecordedOffloads, recordOffloadMoves, NODES_OFFLOAD_SCHEMA, assessHostGuard, readNodesOffload, readOffloadEnabled, writeOffloadEnabled, type HostGuardInputs, type NodesOffloadDeps } from '../src/core/fleet/nodes-offload.js';
import type { NodesRegistry, NodesViewDeps } from '../src/core/fleet/nodes-view.js';
import { ENGINE_ADMISSION_POLICY } from '../src/core/fleet/engine-admission-view.js';
import type { QueueOrderJob, QueueOrderV1 } from '../src/core/queue/order-types.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const GIB = 1024 ** 3;
const stats = (load: number): HostStats => ({ sampledAtMs: NOW, uptimeSeconds: 60, load: [load, load, load], ramTotal: 32 * GIB, ramUsed: 8 * GIB, diskFree: null,
  cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })) });
const node = (nodeId: string, extra: Partial<NodeRecord> = {}): NodeRecord =>
  ({ nodeId, session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000,
    caps: ['claude', 'codex', 'pack:claude-file', 'pack:codex-file'], slots: 2, hostStats: stats(1), ...extra });
const registry = (nodes: NodeRecord[], jobs: NodesState['jobs'] = []): NodesRegistry => ({ source: 'pool-witness', selfNode: 'node-a',
  pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' },
  state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000, nodes, leader: null, jobs } satisfies NodesState });
const tailnet = JSON.stringify({ BackendState: 'Running', Self: { HostName: 'node-a' },
  Peer: { p0: { HostName: 'node-b', OS: 'macOS', Online: true, LastSeen: '2026-11-17T10:42:00Z' } } });
const viewDeps = (nodes: NodeRecord[], jobs: NodesState['jobs'] = []): NodesViewDeps => ({ peers: { now: () => new Date(NOW), homeDir: () => '/fake-home', exec: () => tailnet },
  readRegistry: () => registry(nodes, jobs), localStats: () => stats(1), hostName: () => 'node-a.fake.example', timeZone: 'UTC' });
const ok = { installed: true, signedIn: true } as const;
const healthy = (): NodeProbeReply => ({ lanes: { claude: ok, codex: ok, devin: ok, gemini: ok, 'local-model': ok }, repos: ['phantom'], diskFreeBytes: 120e9 });
const probeAll: NodeProbe = async () => healthy();
const probeSelfOnly: NodeProbe = async (_n, isSelf) => (isSelf ? healthy() : null);
const job = (id: string, lane: string, position: number): QueueOrderJob => ({ position, id, repo: 'phantom', lane, tier: 'work', ageSeconds: 5, family: null, supersededBy: null, market: null });
// Read-only ready rows are the jobs the claim bridge can actually offer a
// node (pack:<cap>-file); anything else needs the unshipped worktree pack.
const ro = (n: number, lane = 'claude') => job(`RQ-REVIEW-J${n}`, lane, n);
const queueOf = (jobs: QueueOrderJob[]): QueueOrderV1 => ({ schema: 'queue.order.v1', version: 1, generatedAt: new Date(NOW).toISOString(), count: jobs.length, parked: 0, lanes: ['claude', 'codex'], jobs });
const memory = (allowed: boolean | null) => ({ gated: true, allowed, free_pct: 75, swap_gb: 4, pressure_level: allowed === false ? 2 as const : 1 as const, reason: allowed === false ? 'memory pressure is high' : null, policy: ENGINE_ADMISSION_POLICY });
const busy: HostGuardInputs = { load: { load1: 20, load5: 20, load15: 20, cores: 8, ratio: 2.5 }, admission: { state: 'waiting', why: 'load 20', settleSeconds: 60, load1: 20, ownedLoad1: 10 }, memory: memory(true) };
const fine: HostGuardInputs = { load: { load1: 1, load5: 1, load15: 1, cores: 8, ratio: 0.1 }, admission: { state: 'open', why: null, settleSeconds: null, load1: 1, ownedLoad1: 1 }, memory: memory(true) };

function deps(host: HostGuardInputs, over: Partial<NodesOffloadDeps> & { nodes?: NodeRecord[]; running?: NodesState['jobs']; probe?: NodeProbe; jobs?: QueueOrderJob[] } = {}): NodesOffloadDeps & { recorded: string[] } {
  const recorded: string[] = [];
  return { view: viewDeps(over.nodes ?? [node('node-a'), node('node-b')], over.running), probe: over.probe ?? probeAll,
    readQueue: async () => queueOf(over.jobs ?? [ro(1), ro(2), ro(3)]),
    readHost: () => host, readEnabled: () => true, readRecorded: () => new Set(), now: () => new Date(NOW),
    record: moves => { recorded.push(...moves.map(m => m.job)); return moves.length; }, recorded, ...over } as NodesOffloadDeps & { recorded: string[] };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('nodes offload', () => {
  it('host busy with a ready node: picks it, never past its free slots, records one event per move', async () => {
    const d = deps(busy);
    const report = await readNodesOffload(d, { dryRun: false });
    expect(report.schema).toBe(NODES_OFFLOAD_SCHEMA);
    expect(report).toMatchObject({ enabled: true, mode: 'live', recorded: 2, host: { state: 'busy', reasons: ['load'] } });
    expect(report.moves.map(m => [m.job, m.node])).toEqual([['RQ-REVIEW-J1', 'node-b'], ['RQ-REVIEW-J2', 'node-b']]);
    expect(report.moves[0]!.why).toMatch(/load on this computer; node-b passes the doctor/);
    expect(report.stays).toEqual([{ job: 'RQ-REVIEW-J3', lane: 'claude', why: 'computers serving the claude lane are full; waiting here' }]);
    expect(d.recorded).toEqual(['RQ-REVIEW-J1', 'RQ-REVIEW-J2']);
  });

  it('memory backoff counts as busy and is named as the reason', async () => {
    const report = await readNodesOffload(deps({ ...fine, memory: memory(false) }), { dryRun: true });
    expect(report.host).toMatchObject({ state: 'busy', reasons: ['memory'] });
    expect(report.moves[0]!.reasons).toEqual(['memory']);
    expect(report).toMatchObject({ mode: 'dry-run', recorded: 0 });
  });

  it('host busy with no ready node: every job waits here and nothing is recorded', async () => {
    // node-b advertises codex only, so the claude jobs have no computer; its
    // unprobed facts stay unknown and are named, never guessed.
    const d = deps(busy, { nodes: [node('node-a'), node('node-b', { caps: ['codex', 'pack:codex-file'] })], probe: probeSelfOnly });
    const report = await readNodesOffload(d, { dryRun: false });
    expect(report.moves).toEqual([]);
    expect(report.stays).toHaveLength(3);
    expect(report.summary).toMatch(/No computer is ready, so jobs keep waiting here/);
    expect(report.stays.every(s => s.why === 'no other computer advertises claude; join a node with --caps claude or the claude lane keeps waiting here')).toBe(true);
    expect(report.reasons.some(r => r.includes('node-b: readiness rests on advertised caps and heartbeat'))).toBe(true);
    expect(d.recorded).toEqual([]);
  });

  it('an unreadable queue is unknown, never "nothing is queued"; an empty one still is', async () => {
    const unreadable = await readNodesOffload(deps(busy, { readQueue: async () => { throw new Error('no order file'); } }), { dryRun: true });
    expect(unreadable.moves).toEqual([]);
    expect(unreadable.stays).toEqual([]);
    expect(unreadable.summary).not.toMatch(/nothing is queued/);
    expect(unreadable.summary).toMatch(/ready queue could not be read/);
    expect(unreadable.reasons).toContain('queue unreadable; ready jobs unknown');
    const empty = await readNodesOffload(deps(busy, { jobs: [] }), { dryRun: true });
    expect(empty.summary).toMatch(/Nothing is queued/);
  });

  it('host fine: nothing moves', async () => {
    const d = deps(fine);
    const report = await readNodesOffload(d, { dryRun: false });
    expect(report.host.state).toBe('fine');
    expect(report.moves).toEqual([]);
    expect(report.stays.every(s => s.why === 'this computer would launch it')).toBe(true);
    expect(d.recorded).toEqual([]);
  });

  it('setting off: shows what would move but records nothing', async () => {
    const d = deps(busy, { readEnabled: () => false });
    const report = await readNodesOffload(d, { dryRun: false });
    expect(report).toMatchObject({ enabled: false, mode: 'dry-run', recorded: 0 });
    expect(report.moves).toHaveLength(2);
    expect(report.summary).toMatch(/^Offload is off\./);
    expect(d.recorded).toEqual([]);
  });

  it('never moves a running job or one already chosen; an unknown guard moves nothing', async () => {
    const running = [node('node-a', { slots: 2 }), node('node-b', { slots: 4 })];
    const live = [{ id: 'RQ-REVIEW-J1', state: 'running', claim: { nodeId: 'node-a', session: 1, expiresAt: NOW + 30_000 } } as unknown as NodesState['jobs'][number]];
    const a = await readNodesOffload(deps(busy, { nodes: running, running: live, readRecorded: () => new Set(['RQ-REVIEW-J2']) }), { dryRun: true });
    const j = (id: string) => a.stays.find(s => s.job === id)?.why;
    expect(j('RQ-REVIEW-J1')).toMatch(/already running/);
    expect(j('RQ-REVIEW-J2')).toMatch(/already chosen/);
    expect(a.moves.map(m => m.job)).toEqual(['RQ-REVIEW-J3']);
    const unknown = await readNodesOffload(deps({ load: { load1: null, load5: null, load15: null, cores: null, ratio: null }, admission: { state: 'unknown', why: null, settleSeconds: null, load1: null, ownedLoad1: null }, memory: memory(true) }), { dryRun: true });
    expect(unknown.host.state).toBe('unknown');
    expect(unknown.moves).toEqual([]);
  });

  it('busy host with only running or already-chosen jobs does not claim they wait', async () => {
    // Every queued job is already running on this computer or was chosen for
    // another on an earlier pass, so nothing is waiting — yet stays.length
    // still counts them. The summary must not say "jobs keep waiting here"
    // (or "No computer is ready" while node-b sits ready with free slots).
    const running = [node('node-a', { slots: 2 }), node('node-b', { slots: 4 })];
    const live = ['RQ-REVIEW-J1', 'RQ-REVIEW-J3'].map(id =>
      ({ id, state: 'running', claim: { nodeId: 'node-a', session: 1, expiresAt: NOW + 30_000 } }) as unknown as NodesState['jobs'][number]);
    const report = await readNodesOffload(deps(busy, {
      nodes: running, running: live, readRecorded: () => new Set(['RQ-REVIEW-J2']),
      jobs: [ro(1), ro(2), ro(3)],
    }), { dryRun: true });
    expect(report.moves).toEqual([]);
    expect(report.stays).toHaveLength(3);
    expect(report.summary).not.toMatch(/keep waiting here/);
    expect(report.summary).not.toMatch(/No computer is ready/);
    expect(report.summary).toMatch(/No job is waiting to move/);
  });

  it('never moves a ready row whose job already runs on a node under the bridge id', async () => {
    // The claim bridge enqueues a ready row as `ready:<job>:<attempt>`
    // (routerJobId in drive/nodes/ready-bridge.ts), so jobsRunning carries
    // node job ids, not ready-row ids. A re-queued row for the same job must
    // still count as running.
    const running = [node('node-a', { slots: 2 }), node('node-b', { slots: 4 })];
    const live = [{ id: 'ready:RQ-REVIEW-J1:1', state: 'running', claim: { nodeId: 'node-a', session: 1, jobId: 'ready:RQ-REVIEW-J1:1', expiresAt: NOW + 30_000 } } as unknown as NodesState['jobs'][number]];
    const report = await readNodesOffload(deps(busy, { nodes: running, running: live }), { dryRun: true });
    expect(report.stays.find(s => s.job === 'RQ-REVIEW-J1')?.why).toMatch(/already running/);
    expect(report.moves.map(m => m.job)).toEqual(['RQ-REVIEW-J2', 'RQ-REVIEW-J3']);
  });

  it('resolves market lanes to the node cap the bridge requires; host-bound lanes stay', async () => {
    // job.lane is a market lane: codex-personal needs the codex cap — the same
    // map the claim bridge applies (remoteLaneCap in unfed-market). `omlx` only
    // runs on this host, so a remote omlx cap never takes it; it keeps waiting here.
    const report = await readNodesOffload(deps(busy, {
      nodes: [node('node-a'), node('node-b', { caps: ['codex', 'omlx', 'omlx-work', 'pack:codex-file'] })],
      jobs: [ro(1, 'codex-personal'), ro(2, 'omlx'), ro(3, 'codex-personal')],
    }), { dryRun: true });
    expect(report.moves.map(m => [m.job, m.node])).toEqual([['RQ-REVIEW-J1', 'node-b'], ['RQ-REVIEW-J3', 'node-b']]);
    expect(report.stays).toEqual([{ job: 'RQ-REVIEW-J2', lane: 'omlx', why: 'the omlx lane cannot run on another computer; waiting here' }]);
    const without = await readNodesOffload(deps(busy, {
      nodes: [node('node-a'), node('node-b', { caps: ['claude'] })],
      jobs: [ro(1, 'codex-personal')],
    }), { dryRun: true });
    expect(without.moves).toEqual([]);
    expect(without.stays).toEqual([{ job: 'RQ-REVIEW-J1', lane: 'codex-personal', why: 'no other computer advertises codex; join a node with --caps codex or the codex-personal lane keeps waiting here' }]);
  });

  it('a remote computer the probe cannot see is a candidate on advertised caps, with unknowns named', async () => {
    // Production shape: defaultNodeProbe answers only for this computer, so a
    // remote node's repos and unchecked lanes stay unknown forever. The old
    // zero-unknown doctor bar made every remote node ineligible; the plan now
    // uses the same evidence the claim bridge routes on — live heartbeat,
    // advertised caps, free slots, no known gap — and says so in `why`.
    const report = await readNodesOffload(deps(busy, { probe: probeSelfOnly }), { dryRun: true });
    expect(report.moves.map(m => [m.job, m.node])).toEqual([['RQ-REVIEW-J1', 'node-b'], ['RQ-REVIEW-J2', 'node-b']]);
    expect(report.moves[0]!.why).toContain('node-b is ready on advertised caps');
    expect(report.moves[0]!.why).not.toContain('passes the doctor');
    expect(report.reasons.some(r => r.includes('node-b: readiness rests on advertised caps and heartbeat'))).toBe(true);
  });

  it('ranks the offload target by measured speed, not just free slots', async () => {
    // node-b holds four free slots but its completions measure 60 s; node-c
    // holds one but measures 1 s. With no latency evidence the plan keeps the
    // old most-free-slots order (node-b); once each host has a measured
    // median the same score planRoutes and --can-take apply picks node-c.
    const twoPeers = JSON.stringify({ BackendState: 'Running', Self: { HostName: 'node-a' },
      Peer: { p0: { HostName: 'node-b', OS: 'macOS', Online: true, LastSeen: '2026-11-17T10:42:00Z' },
        p1: { HostName: 'node-c', OS: 'macOS', Online: true, LastSeen: '2026-11-17T10:42:00Z' } } });
    const machines = [node('node-a'), node('node-b', { slots: 4 }), node('node-c', { slots: 1 })];
    const twoPeerView = (jobs: NodesState['jobs']): NodesViewDeps => {
      const base = viewDeps(machines, jobs);
      return { ...base, peers: { ...base.peers, exec: () => twoPeers } };
    };
    const completed = (id: string, host: string, startedAt: number, completedAt: number) => ({
      id, state: 'completed' as const,
      claim: { jobId: id, nodeId: host, session: 1, token: 2, leaderToken: 1, expiresAt: NOW + 5_000 },
      executionHostId: host, startedAt, completedAt,
    });
    const measured = [
      completed('slow-1', 'node-b', NOW - 7_300_000, NOW - 7_240_000), completed('slow-2', 'node-b', NOW - 7_200_000, NOW - 7_140_000),
      completed('fast-1', 'node-c', NOW - 3_700_000, NOW - 3_699_000), completed('fast-2', 'node-c', NOW - 3_600_000, NOW - 3_599_000),
    ];
    const withLatency = await readNodesOffload(deps(busy, { view: twoPeerView(measured), jobs: [ro(1)] }), { dryRun: true });
    expect(withLatency.moves.map(m => [m.job, m.node])).toEqual([['RQ-REVIEW-J1', 'node-c']]);
    const without = await readNodesOffload(deps(busy, { view: twoPeerView([]), jobs: [ro(1)] }), { dryRun: true });
    expect(without.moves.map(m => [m.job, m.node])).toEqual([['RQ-REVIEW-J1', 'node-b']]);
  });

  it('a known doctor gap still rules a remote computer out', async () => {
    // node-b's live heartbeat measures 5 GB free — under the 20 GB floor — so
    // admission holds it and the plan refuses it even though its caps and
    // slots look fine.
    const lowDisk = { ...stats(1), diskFree: 5e9 };
    const report = await readNodesOffload(deps(busy, {
      nodes: [node('node-a'), node('node-b', { hostStats: lowDisk })], probe: probeSelfOnly,
    }), { dryRun: true });
    expect(report.moves).toEqual([]);
    expect(report.stays).toHaveLength(3);
    // The whole-host admission gate (drive/nodes/admission.ts) holds it first, by name.
    expect(report.reasons).toContain('node-b is not ready: holding: disk 4.7 GB free (floor 20 GB)');
  });

  it('mirrors the claim bridge: host-bound rows and unshipped packs stay home', async () => {
    const report = await readNodesOffload(deps(busy, {
      jobs: [job('RQ-FIX-MAIN-9', 'claude', 1), job('RQ-IMPROVE-7', 'claude', 2), ro(3)],
    }), { dryRun: true });
    expect(report.moves.map(m => m.job)).toEqual(['RQ-REVIEW-J3']);
    const why = (id: string) => report.stays.find(s => s.job === id)?.why;
    expect(why('RQ-FIX-MAIN-9')).toBe('this job is bound to this computer; waiting here');
    expect(why('RQ-IMPROVE-7')).toBe('the claude lane cannot run code-writing jobs on another computer — the claude-worktree pack is not shipped yet; waiting here');
  });

  it('a lane-ready computer without the pack cap is named, not chosen', async () => {
    const report = await readNodesOffload(deps(busy, {
      nodes: [node('node-a'), node('node-b', { caps: ['claude', 'codex'] })],
      jobs: [ro(1)],
    }), { dryRun: true });
    expect(report.moves).toEqual([]);
    expect(report.stays).toEqual([{ job: 'RQ-REVIEW-J1', lane: 'claude', why: 'no ready computer advertises pack:claude-file; waiting here' }]);
  });

  it('names which "no computer took it" case a stay is: full, advertised-but-unready, or no advertiser', async () => {
    // node-b serves only claude with two slots, so the first two claude jobs
    // fill it and the third reads "full". node-c advertises codex but is not
    // in the tailnet peer map, so it stays unreachable and out of the pool —
    // the codex job then reads "advertised but not ready". Drop node-c and the
    // same codex job has no advertiser at all, naming the join --caps fix.
    const machines = [
      node('node-a'),
      node('node-b', { caps: ['claude', 'pack:claude-file'], slots: 2 }),
      node('node-c', { caps: ['codex', 'pack:codex-file'] }),
    ];
    const jobs = [ro(1, 'claude'), ro(2, 'claude'), ro(3, 'claude'), ro(4, 'codex-personal')];
    const withC = await readNodesOffload(deps(busy, { nodes: machines, probe: probeSelfOnly, jobs }), { dryRun: true });
    const whyC = (id: string) => withC.stays.find(s => s.job === id)?.why;
    expect(withC.moves.map(m => m.job)).toEqual(['RQ-REVIEW-J1', 'RQ-REVIEW-J2']);
    expect(whyC('RQ-REVIEW-J3')).toBe('computers serving the claude lane are full; waiting here');
    expect(whyC('RQ-REVIEW-J4')).toBe('computers advertising codex exist but none is ready with a free slot; waiting here');
    const withoutC = await readNodesOffload(deps(busy, { nodes: machines.slice(0, 2), probe: probeSelfOnly, jobs }), { dryRun: true });
    expect(withoutC.stays.find(s => s.job === 'RQ-REVIEW-J4')?.why)
      .toBe('no other computer advertises codex; join a node with --caps codex or the codex-personal lane keeps waiting here');
  });

  it('assessHostGuard: the launch guard speaks first; load ratio only when it is silent', () => {
    const silent = { ...fine, admission: { ...fine.admission, state: 'unknown' as const }, load: { ...fine.load, ratio: 4.5 } };
    expect(assessHostGuard(silent)).toMatchObject({ state: 'busy', reasons: ['load'] });
    expect(assessHostGuard({ ...busy, admission: { ...busy.admission, state: 'open' } }).state).toBe('fine');
  });

  it('a record that throws is reported honestly, never crashes the read', async () => {
    const report = await readNodesOffload({ ...deps(busy), record: () => { throw new Error('disk full'); } }, { dryRun: false });
    expect(report).toMatchObject({ mode: 'live', recorded: 0 });
    expect(report.moves).toHaveLength(2);
    expect(report.summary).toMatch(/could not be written/);
    expect(report.reasons.some(r => r.includes('could not be written'))).toBe(true);
  });
});

describe('setting and CLI', () => {
  it('is off by default; on|off flips it and --json carries the schema id and records the event', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'offload-'));
    try {
      const path = join(dir, 'nodes-offload.json');
      expect(readOffloadEnabled(path)).toBe(false);
      writeOffloadEnabled(true, new Date(NOW), path);
      expect(readOffloadEnabled(path)).toBe(true);
      writeOffloadEnabled(false, new Date(NOW), path);
      expect(readOffloadEnabled(path)).toBe(false);

      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
      const code = await cmdNodes(['offload', '--dry-run', '--json'], viewDeps([node('node-a'), node('node-b')]), async () => queueOf([ro(1)]), probeAll,
        { readHost: () => busy, readEnabled: () => true, readRecorded: () => new Set(), now: () => new Date(NOW) });
      expect(code).toBe(0);
      expect(JSON.parse(lines[0]!)).toMatchObject({ schema: NODES_OFFLOAD_SCHEMA, mode: 'dry-run', moves: [{ job: 'RQ-REVIEW-J1', node: 'node-b' }] });
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await cmdNodes(['offload', 'maybe'], viewDeps([node('node-a')]))).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a live run writes one typed event per move to the events file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'offload-'));
    try {
      const events = join(dir, 'events.jsonl');
      const report = await readNodesOffload({ ...deps(busy), record: (moves, from, now) => recordOffloadMoves(moves, from, now, events) }, { dryRun: false });
      expect(report.recorded).toBe(2);
      const first = JSON.parse(readFileSync(events, 'utf8').split('\n')[0]!);
      expect(first).toMatchObject({ schema: NODES_OFFLOAD_EVENT_SCHEMA, job: 'RQ-REVIEW-J1', from: 'node-a', to: 'node-b', reasons: ['load'] });
      expect([...readRecordedOffloads(events)].sort()).toEqual(['RQ-REVIEW-J1', 'RQ-REVIEW-J2']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
