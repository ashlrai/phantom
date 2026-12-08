/**
 * `phm node plan` names the runnable fix for a live-session node whose
 * heartbeat went stale.
 *
 * `renew --watch` keeps a claim, the node session and the leader lease alive
 * but is not a heartbeat: about five minutes after the last `phm node beat`
 * the router stops offering the node new work even though its session stays
 * live. `liveNodes` drops the record, so an owner scope whose only node sits
 * in that state reads as "no live node" and the route fix used to name a
 * `phm node join` that fails `node-live` — the session is still held. The fix
 * now names the `beat --watch` that restores routing, the same command status,
 * list and an empty pull already print, and only when the stale node would
 * actually take the job once its heartbeat refreshes.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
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

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}

interface Rig { store: MemoryStore; nodes: () => DriveNodes; advance: (ms: number) => void; now: () => number }

function rig(): Rig {
  const store = new MemoryStore();
  let now = 1_000_000;
  return { store, nodes: () => new DriveNodes(store, { now: () => now }),
    advance: (ms: number) => { now += ms; }, now: () => now };
}

/** Join, claim one job and renew it every 25 s until the heartbeat is stale:
 * the session and claim stay live while heartbeatAt freezes at the join. */
function makeStaleHeartbeat(r: Rig, nodeId: string, owner: string, caps: string[] = []) {
  const session = executeNodeFleet('join',
    ['--node', nodeId, '--owner', owner, ...(caps.length ? ['--caps', caps.join(',')] : [])], r.nodes()) as { session: number };
  executeNodeFleet('enqueue', ['--job', `${nodeId}-held`, '--owner', owner], r.nodes());
  const pulled = executeNodeFleet('pull', ['--node', nodeId, '--session', String(session.session)], r.nodes()) as
    { claim: { token: number; leaderToken: number } };
  const lease = ['--job', `${nodeId}-held`, '--node', nodeId, '--session', String(session.session),
    '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
  for (let i = 0; i < 13; i++) { r.advance(25_000); executeNodeFleet('renew', lease, r.nodes()); }
  return session;
}

interface Route { jobId: string; nodeId: string | null; fix?: string }

async function planJson(r: Rig, owner: string): Promise<Route[]> {
  const lines = capture();
  try {
    expect(await cmdNodeFleet('plan', ['--owner', owner, '--json'],
      { store: r.store, now: r.now })).toBe(0);
    return (JSON.parse(lines.join('\n')) as { routes: Route[] }).routes;
  } finally { vi.restoreAllMocks(); }
}

describe('plan fix for a stale-heartbeat node', () => {
  it('names beat --watch, not a join that fails node-live, and the beat routes the job', async () => {
    const r = rig();
    const session = makeStaleHeartbeat(r, 'box', 'acme');
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], r.nodes());
    const route = (await planJson(r, 'acme')).find(x => x.jobId === 'j2')!;
    expect(route.nodeId).toBeNull();
    expect(route.fix).toContain(`phm node beat --node box --session ${session.session} --watch`);
    expect(route.fix).not.toContain('phm node join');
    // The named command is the real fix: beating restores routing for j2.
    executeNodeFleet('beat', ['--node', 'box', '--session', String(session.session)], r.nodes());
    expect((await planJson(r, 'acme')).find(x => x.jobId === 'j2')!.nodeId).toBe('box');
  });

  it('still names the first join when the scope has no node record at all', async () => {
    const r = rig();
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], r.nodes());
    const route = (await planJson(r, 'acme')).find(x => x.jobId === 'j2')!;
    expect(route.fix).toContain('phm node join --owner acme');
  });

  it('names the expired record\'s profile rejoin — join succeeds on a dead record without dropping it', async () => {
    const r = rig();
    executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], r.nodes());
    r.advance(400_000); // past nodeTtl with no renew: the session is dead.
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme'], r.nodes());
    const route = (await planJson(r, 'acme')).find(x => x.jobId === 'j2')!;
    // The bare first join would run but re-advertise only the job's caps;
    // the fix names the dead record's own rejoin so the profile it last
    // advertised — owners, caps, slot bound — comes back intact.
    expect(route.fix).toContain('phm node join --node box --owner acme --watch');
    expect(route.fix).not.toContain('phm node join --owner acme --watch');
  });

  it('does not name beat when the stale node lacks the job\'s required cap', async () => {
    const r = rig();
    makeStaleHeartbeat(r, 'box', 'acme', ['build']);
    executeNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--requires', 'gpu'], r.nodes());
    const route = (await planJson(r, 'acme')).find(x => x.jobId === 'j2')!;
    // Beating cannot supply the missing cap, so the fix stays the join path —
    // the same guided leave-then-join recovery capsRejoinFix already relies on.
    expect(route.fix).toContain('phm node join');
    expect(route.fix).not.toContain('phm node beat');
  });
});
