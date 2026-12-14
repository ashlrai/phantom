/**
 * `phm node status`/`list --json` carry each node's runnable fix per record.
 *
 * The text render already annotates an expired node with its `join --watch`
 * rejoin and a heartbeat-stale node with its `beat --watch` restore, and
 * `phm node contributor status --json` `localNodes` already reports the same
 * per-node `recovery`/`leave`/`pull` commands, and the `--json` view handed
 * an agent consumer only the raw projection — `live`, `routingLive`, `caps`,
 * `auth` — so recovering a node meant parsing the node line or round-tripping
 * a session-expired error for its `fix`. The `--json` nodes now carry the
 * same fields contributor status does: `recovery` names the join/beat
 * command that restores the node (absent while it routes), `leave` names
 * the `phm node leave` that retires the record, and `pull` names the
 * `phm node pull` that claims the job the router assigns the node. All three
 * derive from the one store snapshot the text hints already read — no live
 * probe — so the fields are additive on the projected nodes and the rest of
 * the view is unchanged. Text mode has no `pull` field, so the routed node
 * line itself names the same claim command, gated on the identical
 * live-session / standalone / plan-assigned conditions the `--json` field
 * applies.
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

/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';

interface JsonNode {
  nodeId: string;
  live: boolean;
  session?: number;
  recovery?: string;
  leave?: string;
  pull?: string;
}
interface JsonView { nodes: JsonNode[] }

describe('status/list --json per-node recovery and leave', () => {
  it('names the join --watch rejoin and leave command on an expired node', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      // Past the node TTL with no beat: the record is expired, so its session
      // is dead and the view carries no `session` — but `leave` still matches
      // the record, so the command names the stored session number.
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as JsonView;
      const node = json.nodes.find(n => n.nodeId === 'box')!;
      expect(node.live).toBe(false);
      expect(node.session).toBeUndefined();
      expect(node.recovery).toContain('phm node join');
      expect(node.recovery).toContain('--watch');
      expect(node.leave).toBe(`phm node leave --node box --session ${session.session}`);
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const listed = JSON.parse(lines.join('\n')) as JsonView;
      expect(listed.nodes.find(n => n.nodeId === 'box')!.recovery).toBe(node.recovery);
    } finally { vi.restoreAllMocks(); }
  });

  it('names the beat --watch restore and leave command on a heartbeat-stale node', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme'], nodes());
      const pulled = executeNodeFleet('pull', ['--node', 'box', '--session', String(session.session)], nodes()) as
        { claim: { token: number; leaderToken: number } };
      const lease = ['--job', 'j1', '--node', 'box', '--session', String(session.session),
        '--token', String(pulled.claim.token), '--leader-token', String(pulled.claim.leaderToken)];
      // Renew the claim every 25 s: expiresAt stays fresh (session live) while
      // heartbeatAt stays at the join — past the router's freshness window the
      // node reads live but routes nothing, so --json names the restoring beat.
      for (let i = 0; i < 13; i++) {
        now += 25_000;
        executeNodeFleet('renew', lease, nodes());
      }
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as JsonView;
      const node = json.nodes.find(n => n.nodeId === 'box')!;
      expect(node.live).toBe(true);
      expect(node.session).toBe(session.session);
      expect(node.recovery).toBe(`phm node beat --node box --session ${session.session} --watch`);
      expect(node.leave).toBe(`phm node leave --node box --session ${session.session}`);
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves a routing node without recovery but still names leave', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = executeNodeFleet('join', ['--node', 'fresh', '--owner', 'acme'], nodes()) as { session: number };
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as JsonView;
      const node = json.nodes.find(n => n.nodeId === 'fresh')!;
      // A routing node needs no recovery; `leave` is still the retire command.
      expect(node.recovery).toBeUndefined();
      expect(node.leave).toBe(`phm node leave --node fresh --session ${session.session}`);
      // With no job routed to it the plan assigns nothing, so `pull` — the
      // claim command — stays absent rather than naming an empty answer.
      expect(node.pull).toBeUndefined();
      // The rest of the view stays the scope-filtered projection.
      expect(json.nodes[0]).toMatchObject({ nodeId: 'fresh', live: true });
    } finally { vi.restoreAllMocks(); }
  });

  it('names the pull command on a node the plan assigns work to', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // 'box' advertises build and 'other' does not, so a build job routes to
      // box alone — `pull` is present exactly where the command returns work.
      const box = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes()) as { session: number };
      executeNodeFleet('join', ['--node', 'other', '--owner', 'acme', '--caps', 'test'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as JsonView;
      const routed = json.nodes.find(n => n.nodeId === 'box')!;
      const idle = json.nodes.find(n => n.nodeId === 'other')!;
      expect(routed.pull).toBe(`phm node pull --node box --session ${box.session}`);
      expect(idle.pull).toBeUndefined();
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const listed = JSON.parse(lines.join('\n')) as JsonView;
      expect(listed.nodes.find(n => n.nodeId === 'box')!.pull).toBe(routed.pull);
      expect(listed.nodes.find(n => n.nodeId === 'other')!.pull).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('names the pull command on the routed node line in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // The same routing as the --json case: 'box' alone can take the build
      // job, so the plan assigns it there. Text mode has no `pull` field, so
      // the node line itself must name the claim command — and only where the
      // command returns work.
      const box = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build'], nodes()) as { session: number };
      executeNodeFleet('join', ['--node', 'other', '--owner', 'acme', '--caps', 'test'], nodes());
      executeNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'build'], nodes());
      const nodeLines = () => lines.join('\n').split('\n').filter(l => l.startsWith('node '));
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLines().find(l => l.startsWith('node box '))).toContain(` — pull: phm node pull --node box --session ${box.session}`);
      expect(nodeLines().find(l => l.startsWith('node other '))).not.toContain('pull:');
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLines().find(l => l.startsWith('node box '))).toContain(` — pull: phm node pull --node box --session ${box.session}`);
      expect(nodeLines().find(l => l.startsWith('node other '))).not.toContain('pull:');
    } finally { vi.restoreAllMocks(); }
  });
});
