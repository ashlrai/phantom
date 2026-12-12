/**
 * `phm node status`/`list` mark a session-live node whose heartbeat went stale.
 *
 * `renew --watch` keeps a claim, the node session and the leader lease alive
 * but is not a heartbeat: about five minutes after the last `phm node beat`
 * the router stops offering the node new work even though its session stays
 * live (`live` true, `routingLive` false). An empty `pull` already names that
 * verdict as `heartbeatStale`; the status/list node line now carries the same
 * honesty — `live (heartbeat stale)` plus the `beat --watch` that restores
 * routing, naming the live session the same way the session-expired and
 * missing-flag fixes do. The --json view reports `routingLive` per node and,
 * for a stale node, carries the same restoring beat as its `recovery` field.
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

/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';

/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';

describe('status/list heartbeat-stale node marking', () => {
  it('marks a renew-only node live (heartbeat stale) and names the restoring beat', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // executeNodeFleet is the store-level dispatch the pull heartbeatStale
      // test uses: join/enqueue/pull/renew need no CLI probes.
      const session = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'box', '--session', String(session.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'box', '--session', String(session.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      // Renew the claim every 25 s: the session and claim stay live, but
      // heartbeatAt stays at the join — past NODE_OFFLINE_MS the router
      // offers the node nothing while status would still read plain "live".
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        expect(executeNodeFleet('renew', lease, nodes())['expiresAt']).toEqual(expect.any(Number));
      }
      expect(store.state.nodes.find(n => n.nodeId === 'box')!.heartbeatAt).toBe(1_000_000);
      // The view agrees: session live, routing dead.
      const view = executeNodeFleet('status', ['--owner', 'acme'], nodes()) as
        { nodes: { nodeId: string; live: boolean; routingLive?: boolean }[] };
      expect(view.nodes.find(n => n.nodeId === 'box')).toMatchObject({ live: true, routingLive: false });
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const text = lines.join('\n');
      const line = nodeLine(text, 'box');
      expect(line).toContain('live (heartbeat stale)');
      expect(line).toContain(`run: phm node beat --node box --session ${session.session} --watch`);
      // The held claim still reads as held work on its own line.
      expect(text).toContain('job j1 running');
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain('live (heartbeat stale)');
    } finally { vi.restoreAllMocks(); }
  });

  it('carries --probe-auth on the restoring beat for a gh-advertising node', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // A gh node kept alive by claim renewals alone goes heartbeat-stale the
      // same way; its recovery must re-check the login verdict every pass, the
      // same --probe-auth join's `next` keep-alive adds — a bare `beat --watch`
      // would restore routing while gh jobs stay fenced on a stale auth.
      const session = executeNodeFleet('join', ['--node', 'ghbox', '--owner', 'acme', '--caps', 'build,gh'], nodes()) as { session: number };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'ghbox', '--session', String(session.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'ghbox', '--session', String(session.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        executeNodeFleet('renew', lease, nodes());
      }
      const view = executeNodeFleet('status', ['--owner', 'acme'], nodes()) as
        { nodes: { nodeId: string; live: boolean; routingLive?: boolean; caps?: string[] }[] };
      expect(view.nodes.find(n => n.nodeId === 'ghbox')).toMatchObject({ live: true, routingLive: false });
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'ghbox');
      expect(line).toContain('live (heartbeat stale)');
      expect(line).toContain(`run: phm node beat --node ghbox --session ${session.session} --probe-auth --watch`);
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves a heartbeating node plain live and --json untouched', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // A fresh join's heartbeat is inside the freshness window, so the node
      // routes: plain `live`, no stale marker, no beat fix.
      executeNodeFleet('join', ['--node', 'fresh', '--owner', 'acme'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'fresh');
      expect(line).toContain(' live ');
      expect(line).not.toContain('heartbeat stale');
      expect(line).not.toContain('run: phm node beat');
      // --json keeps the projection: routingLive is already there, and a
      // routing node carries no recovery — only the leave command.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; routingLive?: boolean }[] };
      expect(json.nodes.find(n => n.nodeId === 'fresh')).toMatchObject({ routingLive: true });
      expect(lines.join('\n')).not.toContain('heartbeat stale');
    } finally { vi.restoreAllMocks(); }
  });
});
