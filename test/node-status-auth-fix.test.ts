/**
 * `phm node status`/`list` name the `--probe-auth` beat that restores gh
 * routing for a live node whose recorded login verdict is not ok.
 *
 * Routing fences gh jobs on anything but `auth: 'ok'`, and only a beat
 * carrying `--probe-auth` (or `--auth`) rewrites the field: a node that
 * joined before `gh auth login` ran, or whose login was revoked since, keeps
 * reporting `missing`/`unknown` forever under a paced beater. Join's reply,
 * plan's auth fix and `phm nodes doctor` all name the fix, but a node with
 * no gh jobs queued showed only the bare `auth=` word — the node line now
 * carries the same verdict wording plus the runnable beat, session
 * included, exactly as the heartbeat-stale and expired-node hints do.
 * Text only: the --json view already reports `auth` per node.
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

/** Join a node under the given caps and stamp the given auth verdict with a
 * plain beat — the record state a paced beater leaves behind. */
function joinWithAuth(nodes: () => DriveNodes, nodeId: string, caps: string, auth: 'ok' | 'missing' | 'unknown'): number {
  const session = executeNodeFleet('join', ['--node', nodeId, '--owner', 'acme', '--caps', caps], nodes()) as { session: number };
  executeNodeFleet('beat', ['--node', nodeId, '--session', String(session.session), '--auth', auth], nodes());
  return session.session;
}

describe('status/list gh-auth fix naming', () => {
  it('names gh auth login and the --probe-auth beat for a live node reporting auth missing', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = joinWithAuth(nodes, 'box', 'build,gh,phm-3.30.89', 'missing');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain('auth=missing');
      expect(line).toContain('gh auth missing:');
      expect(line).toContain('`gh auth login`');
      expect(line).toContain(`phm node beat --node box --session ${session} --probe-auth`);
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain('gh auth missing:');
      // --json keeps the projection: auth is already a per-node field and no
      // fix clause is added to the machine-readable view.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; auth: string }[] };
      expect(json.nodes.find(n => n.nodeId === 'box')).toMatchObject({ auth: 'missing' });
      expect(lines.join('\n')).not.toContain('gh auth missing:');
    } finally { vi.restoreAllMocks(); }
  });

  it('names the re-check beat for a live node reporting auth unknown', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = joinWithAuth(nodes, 'box', 'build,gh,phm-3.30.89', 'unknown');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain('auth=unknown');
      expect(line).toContain('gh auth unverified:');
      expect(line).toContain(`phm node beat --node box --session ${session} --probe-auth`);
      expect(line).not.toContain('gh auth missing:');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays quiet for auth ok and for a non-gh node while both are live', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // auth ok on a gh node: nothing fenced, no clause.
      joinWithAuth(nodes, 'healthy', 'build,gh,phm-3.30.89', 'ok');
      // auth missing but no gh cap: the verdict fences nothing, no clause.
      joinWithAuth(nodes, 'nogh', 'build,phm-3.30.89', 'missing');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const text = lines.join('\n');
      for (const id of ['healthy', 'nogh']) {
        const line = nodeLine(text, id);
        expect(line).toContain(' live ');
        expect(line).not.toContain('gh auth');
      }
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves an expired gh node to its rejoin hint — a fresh join re-probes auth', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      // installedClis pins the machine probe this test does not exercise —
      // status's installed-clis clause would otherwise widen the rejoin
      // hint this test asserts on any host with community CLIs installed.
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => [] as string[] };
      const nodes = () => new DriveNodes(store, { now: () => now });
      joinWithAuth(nodes, 'dead', 'build,gh,phm-3.30.89', 'missing');
      now += 60_000; // past the 30 s node TTL: the record is expired
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'dead');
      expect(line).toContain('expired');
      expect(line).toContain('rejoin:');
      expect(line).not.toContain('gh auth');
      expect(line).not.toContain('--probe-auth');
    } finally { vi.restoreAllMocks(); }
  });
});
