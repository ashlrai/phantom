/**
 * `phm nodes plan`: read-only plan over the node view and the queue.
 * Every source is injected; no real tailscale, home directory, registry or queue is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_COMMANDS } from '../src/cli/help.js';
import { cmdNodes } from '../src/cli/nodes.js';
import type { HostStats, NodeRecord, NodesState } from '../src/core/drive/nodes/state.js';
import type { NodesRegistry, NodesViewDeps } from '../src/core/fleet/nodes-view.js';
import { NODES_PLAN_SCHEMA, readNodesPlan, TAILSCALE_MISSING_WORDS } from '../src/core/fleet/nodes-plan.js';
import type { QueueOrderJob, QueueOrderV1 } from '../src/core/queue/order-types.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const GIB = 1024 ** 3;
const stats = (usedGib: number, load: number): HostStats => ({
  sampledAtMs: NOW, uptimeSeconds: 60, load: [load, load, load], ramTotal: 32 * GIB, ramUsed: usedGib * GIB, diskFree: null,
  cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })),
});
const node = (nodeId: string, extra: Partial<NodeRecord> = {}): NodeRecord => ({
  nodeId, session: 1, heartbeatAt: NOW - 2_000, expiresAt: NOW + 30_000, caps: ['claude', 'codex'], slots: 2, ...extra,
});
const registry = (nodes: NodeRecord[]): NodesRegistry => ({
  source: 'pool-witness', selfNode: 'node-a', pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' },
  state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000, nodes, leader: null, jobs: [] } satisfies NodesState,
});
const peer = (name: string, online: boolean) => ({ HostName: name, OS: 'macOS', Online: online, LastSeen: '2026-11-17T10:42:00Z' });
const tailnet = (peers: Record<string, unknown>[]) => JSON.stringify({
  BackendState: 'Running', Self: { HostName: 'node-a' }, Peer: Object.fromEntries(peers.map((p, i) => [`peer-${i}`, p])),
});
function deps(exec: () => string, read: NodesRegistry): NodesViewDeps {
  return { peers: { now: () => new Date(NOW), homeDir: () => '/fake-home', exec }, readRegistry: () => read,
    localStats: () => stats(8, 1), hostName: () => 'node-a.fake.example', timeZone: 'UTC' };
}
const job = (id: string, lane: string, position: number): QueueOrderJob =>
  ({ position, id, repo: 'phantom', lane, tier: 'work', ageSeconds: 5, family: null, supersededBy: null, market: null });
const queueOf = (jobs: QueueOrderJob[]): QueueOrderV1 =>
  ({ schema: 'queue.order.v1', version: 1, generatedAt: new Date(NOW).toISOString(), count: jobs.length, parked: 0, lanes: ['claude', 'codex'], jobs });

afterEach(() => { vi.restoreAllMocks(); });

describe('readNodesPlan', () => {
  const healthy = (): NodesViewDeps => deps(() => tailnet([peer('node-b', true), peer('node-c', false)]),
    registry([node('node-a', { slots: 1 }), node('node-b', { hostStats: stats(8, 4) })]));

  it('two healthy nodes and one offline node: slots, memory, load and the offline zero', async () => {
    const plan = await readNodesPlan({ view: healthy(), readQueue: async () => queueOf([]) });
    expect(plan.schema).toBe(NODES_PLAN_SCHEMA);
    expect(plan.readOnly).toBe(true);
    expect(plan.as_of).toBe('2026-11-17T12:00:00.000Z');
    expect(plan.nodes.map(n => [n.name, n.online, n.suggested_slots])).toEqual([['node-a', true, 1], ['node-b', true, 2], ['node-c', false, 0]]);
    expect(plan.nodes[1]).toMatchObject({ free_mem_pct: 75, load: 4, lanes: ['claude', 'codex'] });
    expect(plan.nodes[2]!.why).toMatch(/^offline since .*no jobs suggested$/);
    expect(plan.reasons).toEqual([]);
  });

  it('assigns queued jobs in launch order, remote first, never past the suggested slots', async () => {
    // Read-only rows are the only ones the claim bridge can send remote, and
    // only to a node advertising the row's pack cap — node-b carries
    // pack:claude-file, so these RQ-REVIEW-* jobs may land there.
    const view = deps(() => tailnet([peer('node-b', true), peer('node-c', false)]),
      registry([node('node-a', { slots: 1 }), node('node-b', { caps: ['claude', 'codex', 'pack:claude-file'], hostStats: stats(8, 4) })]));
    const jobs = [job('RQ-REVIEW-j1', 'claude', 1), job('RQ-REVIEW-j2', 'claude', 2), job('RQ-REVIEW-j3', 'claude', 3), job('RQ-REVIEW-j4', 'claude', 4), job('j5', 'gemini', 5)];
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf(jobs) });
    expect(plan.assignable.map(a => [a.job, a.node])).toEqual([['RQ-REVIEW-j1', 'node-b'], ['RQ-REVIEW-j2', 'node-b'], ['RQ-REVIEW-j3', 'node-a']]);
    expect(plan.unassigned).toBe(2);
    expect(plan.nodes.every(n => n.suggested_slots !== 'unknown')).toBe(true);
  });

  it('does not replan a ready row whose job already runs on a computer', async () => {
    // The claim bridge runs a ready row as `ready:<job>:<attempt>`; while
    // that router job lives, the row is placed work — the plan must not
    // suggest a second computer take it (the same exclusion planOffload
    // applies). node-b's two live claims also fill its advertised slots, so
    // the one still-queued row can only land on this computer.
    const busy: NodesRegistry = {
      source: 'pool-witness', selfNode: 'node-a',
      pool: { owner: 'acme', primary: 'primary-mac', backup: 'backup-mac' },
      state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000,
        nodes: [node('node-a', { slots: 1 }),
          node('node-b', { caps: ['claude', 'codex', 'pack:claude-file'] })],
        leader: null,
        jobs: ['RQ-REVIEW-j1', 'RQ-REVIEW-j2'].map((job, i) => ({
          id: `ready:${job}:${i + 1}`, state: 'running' as const, owner: 'acme',
          claim: { nodeId: 'node-b', session: 1, jobId: `ready:${job}:${i + 1}`, token: 5 + i, leaderToken: 4, expiresAt: NOW + 30_000 },
        })) } satisfies NodesState,
    };
    const view = deps(() => tailnet([peer('node-b', true)]), busy);
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-REVIEW-j1', 'claude', 1), job('RQ-REVIEW-j2', 'claude', 2), job('RQ-REVIEW-j3', 'claude', 3)]) });
    expect(plan.assignable.map(a => [a.job, a.node])).toEqual([['RQ-REVIEW-j3', 'node-a']]);
    expect(plan.unassigned).toBe(0);
    expect(plan.reasons).toContain('2 jobs are already running on a computer and are not replanned');
  });

  it('keeps unknown unknown: unreadable queue and unmeasured slots', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]), registry([node('node-a'), node('node-b', { slots: undefined })]));
    const plan = await readNodesPlan({ view, readQueue: async () => { throw new Error('no queue'); } });
    expect(plan.nodes.find(n => n.name === 'node-b')).toMatchObject({ suggested_slots: 'unknown' });
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned).toBe('unknown');
    expect(plan.reasons).toContain('queue unreadable; job assignments unknown');
  });

  it('does not repeat the free-slots clause a running node\'s state already carries', async () => {
    // A joined computer that has not reported slots reads "Phantom running;
    // free slots unknown" — the plan's why must not say it twice.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { slots: undefined })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([]) });
    const row = plan.nodes.find(n => n.name === 'node-b')!;
    expect(row.suggested_slots).toBe('unknown');
    expect(row.why).toBe('Phantom running; free slots unknown');
  });

  it('a live heartbeat with unconfirmed reachability suggests unknown slots, never assignable room', async () => {
    // node-d heartbeats into the registry but is absent from the tailnet read,
    // so its state is unconfirmed: the plan must not advertise slots it cannot assign.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { slots: 1 }), node('node-b'), node('node-d', { caps: ['gemini'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('j1', 'gemini', 1)]) });
    const dark = plan.nodes.find(n => n.name === 'node-d')!;
    expect(dark).toMatchObject({ suggested_slots: 'unknown' });
    expect(dark.why).toContain('reachability unknown');
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned).toBe(1);
  });

  it('names the lane and reason for queued jobs no computer advertises', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]), registry([node('node-a')]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('c1', 'claude', 1), job('g1', 'gemini', 2), job('g2', 'gemini', 3)]) });
    expect(plan.assignable.map(a => a.job)).toEqual(['c1']);
    expect(plan.unassigned).toBe(2);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'gemini', jobs: 2, why: 'the gemini lane cannot run on another computer' }]);
  });

  it('says when this plan spent the last suggested slot of an advertised lane', async () => {
    const view = deps(() => tailnet([]), registry([node('node-a', { slots: 1 })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-c1', 'claude', 1), job('RQ-REVIEW-c2', 'claude', 2)]) });
    expect(plan.assignable.map(a => a.job)).toEqual(['RQ-REVIEW-c1']);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'claude', jobs: 1, why: 'computers that can run claude: no free slots left in this plan' }]);
  });

  it('reports the plain state of computers that advertise a lane but cannot take work', async () => {
    const view = deps(() => tailnet([peer('node-b', false)]),
      registry([node('node-a', { caps: ['claude'] }), node('node-b', { caps: ['codex', 'pack:codex-file'], slots: 1, hostStats: stats(8, 1) })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1)]) });
    expect(plan.unassigned).toBe(1);
    expect(plan.unassigned_reasons).toHaveLength(1);
    expect(plan.unassigned_reasons[0]).toMatchObject({ lane: 'codex-personal', jobs: 1 });
    expect(plan.unassigned_reasons[0]!.why).toContain('offline since');
  });

  it('names online computers that could join when a remote lane starves', async () => {
    // node-c is an online tailnet peer with no node record: it never joined, so
    // it cannot take work — but the starvation reason names it and the
    // enrollment command as capacity the lane could still gain.
    const view = deps(() => tailnet([peer('node-b', true), peer('node-c', true)]),
      registry([node('node-a', { caps: ['claude'] }), node('node-b', { caps: ['codex', 'pack:codex-file'], slots: 1 })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1), job('RQ-REVIEW-p2', 'codex-personal', 2)]) });
    expect(plan.assignable.map(a => a.job)).toEqual(['RQ-REVIEW-p1']);
    expect(plan.unassigned_reasons).toHaveLength(1);
    expect(plan.unassigned_reasons[0]).toMatchObject({ lane: 'codex-personal', jobs: 1 });
    expect(plan.unassigned_reasons[0]!.why).toBe(
      'computers that can run codex-personal: no free slots left in this plan; 1 online computer is not joined — on it, run: phm node join --owner acme --primary primary-mac --backup backup-mac');
  });

  it('names unjoined computers when no computer advertises the lane', async () => {
    const view = deps(() => tailnet([peer('node-c', true)]),
      registry([node('node-a', { caps: ['claude'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1)]) });
    expect(plan.unassigned_reasons).toEqual([{ lane: 'codex-personal', jobs: 1,
      why: 'no computer can run codex-personal jobs; 1 online computer is not joined — on it, run: phm node join --owner acme --primary primary-mac --backup backup-mac' }]);
  });

  it('uses plural wording for several unjoined computers', async () => {
    const view = deps(() => tailnet([peer('node-c', true), peer('node-d', true)]),
      registry([node('node-a', { caps: ['claude'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1)]) });
    expect(plan.unassigned_reasons[0]!.why).toContain('2 online computers are not joined — on each, run:');
  });

  it('counts only confirmed-online unjoined computers', async () => {
    const view = deps(() => tailnet([peer('node-c', false)]),
      registry([node('node-a', { caps: ['claude'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1)]) });
    expect(plan.unassigned_reasons[0]!.why).toBe('no computer can run codex-personal jobs');
  });

  it('does not name unjoined computers for a host-bound lane', async () => {
    // omlx only runs on this host, so an unjoined remote computer can never
    // take its rows — the starvation reason must not suggest joining one.
    const view = deps(() => tailnet([peer('node-c', true)]),
      registry([node('node-a', { caps: ['claude'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('m1', 'omlx', 1)]) });
    expect(plan.unassigned_reasons).toEqual([{ lane: 'omlx', jobs: 1, why: 'the omlx lane cannot run on another computer' }]);
  });

  it('names no join command when this computer has no pool', async () => {
    // The standalone registry is single-host: a tailnet peer has no pool to
    // join, so joinCommand stays null and the reason names no enrollment.
    const local: NodesRegistry = { source: 'local', selfNode: 'node-a', pool: null,
      state: { version: 'drive.nodes.v1', sequence: 9, observedAt: NOW - 1_000, nodes: [node('node-a', { caps: ['claude'] })], leader: null, jobs: [] } satisfies NodesState };
    const view = deps(() => tailnet([peer('node-c', true)]), local);
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-p1', 'codex-personal', 1)]) });
    expect(plan.unassigned_reasons[0]!.why).toBe('no computer can run codex-personal jobs');
  });

  it('resolves a market lane to the node cap the claim bridge requires', async () => {
    // ready.tsv lanes are market lanes; a computer advertises provider caps.
    // codex-personal jobs need the codex cap — the same map the claim bridge
    // applies (remoteLaneCap in unfed-market) before a row can leave this host.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { caps: ['codex', 'pack:codex-file'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-REVIEW-p1', 'codex-personal', 1), job('RQ-REVIEW-p2', 'codex-personal', 2), job('RQ-REVIEW-p3', 'codex-personal', 3)]) });
    expect(plan.assignable.map(a => [a.job, a.node])).toEqual([['RQ-REVIEW-p1', 'node-b'], ['RQ-REVIEW-p2', 'node-b'], ['RQ-REVIEW-p3', 'node-a']]);
    expect(plan.unassigned).toBe(0);
  });

  it('keeps a host-bound lane off remote computers even when a cap name matches', async () => {
    // `omlx` only runs on this host (local_execution_required in the market);
    // a remote node's omlx cap serves pool jobs, never ready.tsv rows.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { caps: ['omlx'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('m1', 'omlx', 1)]) });
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'omlx', jobs: 1, why: 'the omlx lane cannot run on another computer' }]);
  });

  it('lets this computer take a host-bound lane it advertises', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { caps: ['omlx'] }), node('node-b', { caps: ['omlx'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('m1', 'omlx', 1)]) });
    expect(plan.assignable).toEqual([{ job: 'm1', node: 'node-a', lane: 'omlx', why: expect.stringContaining('omlx lane') }]);
  });

  it('keeps host-bound and code-writing rows off remote computers the bridge cannot pay', async () => {
    // The claim bridge refuses RQ-FIX-MAIN-*/RQ-REL-*/RQ-DESK-*/RQ-BATCH-*
    // rows as host_bound_job and every code-writing row as pack_inert while
    // the worktree pack is inert — even for a node advertising the lane cap
    // and pack:codex-file. The plan must name this computer, never the node.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { caps: ['codex', 'pack:codex-file'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-FIX-MAIN-1', 'codex-personal', 1), job('RQ-PHX-WRITE-1', 'codex-personal', 2)]) });
    expect(plan.assignable.map(a => [a.job, a.node])).toEqual([
      ['RQ-FIX-MAIN-1', 'node-a'], ['RQ-PHX-WRITE-1', 'node-a']]);
    expect(plan.unassigned).toBe(0);
  });

  it('names this computer as the only taker when a bound row finds it full', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { slots: 1 }), node('node-b', { caps: ['codex', 'pack:codex-file'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-FIX-MAIN-1', 'codex-personal', 1), job('RQ-PHX-WRITE-1', 'codex-personal', 2)]) });
    expect(plan.assignable.map(a => a.job)).toEqual(['RQ-FIX-MAIN-1']);
    expect(plan.unassigned).toBe(1);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'codex-personal', jobs: 1,
      why: 'the codex-personal lane cannot run code-writing jobs on another computer — the codex-worktree pack is not shipped yet; no free slots left in this plan' }]);
  });

  it('assigns a host-bound row only here even when this computer lacks the lane', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { caps: ['claude'] }), node('node-b', { caps: ['codex', 'pack:codex-file'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REL-9', 'codex-personal', 1)]) });
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'codex-personal', jobs: 1,
      why: 'this job is bound to this computer; this computer does not advertise codex' }]);
  });

  it('counts a read-only row against computers advertising its pack, not just the lane', async () => {
    // RQ-REVIEW-* rows are the only ready rows the bridge can send remote,
    // and only to a node advertising pack:<cap>-file: node-b serves codex but
    // lacks the pack, node-c has both, so both jobs land on node-c.
    const view = deps(() => tailnet([peer('node-b', true), peer('node-c', true)]),
      registry([node('node-a', { caps: ['claude'] }),
        node('node-b', { caps: ['codex'] }),
        node('node-c', { caps: ['codex', 'pack:codex-file'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-REVIEW-1', 'codex-personal', 1), job('RQ-REVIEW-2', 'codex-personal', 2)]) });
    expect(plan.assignable.map(a => [a.job, a.node])).toEqual([['RQ-REVIEW-1', 'node-c'], ['RQ-REVIEW-2', 'node-c']]);
    expect(plan.unassigned).toBe(0);
  });

  it('names the missing pack cap when lane computers cannot run the row', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { caps: ['claude'] }), node('node-b', { caps: ['codex'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-1', 'codex-personal', 1)]) });
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned).toBe(1);
    expect(plan.unassigned_reasons).toEqual([{ lane: 'codex-personal', jobs: 1,
      why: 'computers that can run codex-personal do not advertise pack:codex-file' }]);
  });

  it('splits one lane\'s waiting jobs by the reason none fit', async () => {
    // codex-personal rows starve three ways at once: host-bound rows only
    // this computer can ever run, code-writing rows the inert worktree pack
    // fences, and a read-only row no computer advertises pack:codex-file
    // for. Lane-only grouping would count all five under whichever reason
    // landed last; each (lane, reason) pair reports the jobs it explains.
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a', { caps: ['claude'] }), node('node-b', { caps: ['codex'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([
      job('RQ-FIX-MAIN-1', 'codex-personal', 1), job('RQ-FIX-MAIN-2', 'codex-personal', 2),
      job('j-write-1', 'codex-personal', 3), job('j-write-2', 'codex-personal', 4),
      job('RQ-REVIEW-1', 'codex-personal', 5)]) });
    expect(plan.assignable).toEqual([]);
    expect(plan.unassigned).toBe(5);
    expect(plan.unassigned_reasons).toEqual([
      { lane: 'codex-personal', jobs: 2, why: 'this job is bound to this computer; this computer does not advertise codex' },
      { lane: 'codex-personal', jobs: 2, why: 'the codex-personal lane cannot run code-writing jobs on another computer — the codex-worktree pack is not shipped yet; this computer does not advertise codex' },
      { lane: 'codex-personal', jobs: 1, why: 'computers that can run codex-personal do not advertise pack:codex-file' },
    ]);
  });

  it('lets this computer take a read-only row when no remote advertises its pack', async () => {
    const view = deps(() => tailnet([peer('node-b', true)]),
      registry([node('node-a'), node('node-b', { caps: ['codex'] })]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('RQ-REVIEW-1', 'codex-personal', 1)]) });
    expect(plan.assignable).toEqual([{ job: 'RQ-REVIEW-1', node: 'node-a', lane: 'codex-personal', why: expect.stringContaining('codex-personal lane') }]);
    expect(plan.unassigned).toBe(0);
  });

  it('keeps unassigned_reasons empty when the queue is unreadable', async () => {
    const view = deps(() => tailnet([]), registry([node('node-a')]));
    const plan = await readNodesPlan({ view, readQueue: async () => { throw new Error('no queue'); } });
    expect(plan.unassigned).toBe('unknown');
    expect(plan.unassigned_reasons).toEqual([]);
  });

  it('missing Tailscale CLI: says so in plain words and plans this computer only', async () => {
    const view = deps(() => { throw Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }); }, registry([node('node-a')]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([job('j1', 'claude', 1)]) });
    expect(plan.reasons).toEqual([TAILSCALE_MISSING_WORDS]);
    expect(TAILSCALE_MISSING_WORDS).toBe('Tailscale is not installed here.');
    expect(plan.nodes.map(n => n.name)).toEqual(['node-a']);
    expect(plan.assignable).toEqual([{ job: 'j1', node: 'node-a', lane: 'claude', why: expect.stringContaining('claude lane') }]);
  });

  it('a Tailscale that fails for another reason is not called missing', async () => {
    const view = deps(() => { throw new Error('exit 1'); }, registry([node('node-a')]));
    const plan = await readNodesPlan({ view, readQueue: async () => queueOf([]) });
    expect(plan.reasons).toEqual(['tailscale unavailable or status unreadable']);
  });
});

describe('phm nodes plan', () => {
  it('prints typed JSON with a schema id and changes nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = vi.fn(() => tailnet([peer('node-b', true)]));
    const code = await cmdNodes(['plan', '--json'], deps(exec, registry([node('node-a'), node('node-b')])), async () => queueOf([job('j1', 'codex', 1)]));
    expect(code).toBe(0);
    const out = JSON.parse(String(log.mock.calls[0]![0]));
    expect(Object.keys(out)).toEqual(['schema', 'readOnly', 'as_of', 'nodes', 'assignable', 'unassigned', 'unassigned_reasons', 'reasons']);
    expect(out.schema).toBe('phantom.nodes-plan.v1');
    expect(out.assignable).toHaveLength(1);
  });

  it('prints plain words without --json, and rejects extra arguments', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = deps(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }, registry([node('node-a')]));
    expect(await cmdNodes(['plan'], view, async () => queueOf([]))).toBe(0);
    const text = String(log.mock.calls[0]![0]);
    expect(text).toContain('node-a: 2 slots');
    expect(text).toContain('note: Tailscale is not installed here.');
    expect(await cmdNodes(['plan', '--bogus'], view, async () => queueOf([]))).toBe(2);
    expect(err).toHaveBeenCalled();
  });

  it('prints waiting jobs with their lane reason in plain words', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const view = deps(() => tailnet([]), registry([node('node-a')]));
    expect(await cmdNodes(['plan'], view, async () => queueOf([job('g1', 'gemini', 1)]))).toBe(0);
    const text = String(log.mock.calls[0]![0]);
    expect(text).toContain('waiting: 1 gemini job (the gemini lane cannot run on another computer)');
  });

  it('the agent-docs shape names the lane each assignable entry carries', () => {
    const doc = AGENT_COMMANDS.find(c => c.usage === 'phm nodes plan [--json]');
    const assignable = /assignable:\[\{([^}]*)\}\]/.exec(doc?.jsonShape ?? '')?.[1] ?? '';
    expect(assignable.split(',')).toContain('lane?');
  });
});
