/**
 * `phm node status`/`list` report each node's open-work count.
 *
 * `phm node beat` already answers `open` — the routable jobs in the node's
 * owner scopes with no cap, auth or decline fence — and contributor status's
 * `localNodes` rows carry the same count as `openJobs`, but the status view
 * itself never said how much work waited for a node: an operator had to run a
 * beat pass or read every job line to learn it. The view now carries
 * `openJobs` per node (text `open=<n>`), computed inside the requested owner
 * scopes only, so a node serving several owners never reports work the view
 * filtered out, and only while the count is nonzero — the same
 * only-when-it-says-something rule `beat`'s `open` follows.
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

function rig() {
  const store = new MemoryStore();
  const now = 1_000_000;
  const deps = { store, now: () => now, phmVersion: version };
  const nodes = () => new DriveNodes(store, { now: () => now });
  return { store, deps, nodes };
}

describe('status/list open-work reporting', () => {
  it('names open work on the node line and in --json, and stays silent at zero', async () => {
    const lines = capture();
    try {
      const { deps, nodes } = rig();
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes());
      // No jobs yet: the field stays off the line and out of --json.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).not.toContain('open=');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const empty = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; openJobs?: number }[] };
      expect(empty.nodes.find(n => n.nodeId === 'box')!.openJobs).toBeUndefined();
      // One routable job in scope the node could claim.
      executeNodeFleet('enqueue', ['--job', 'fix-1', '--owner', 'acme'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain(' open=1');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; openJobs?: number }[] };
      expect(json.nodes.find(n => n.nodeId === 'box')).toMatchObject({ openJobs: 1 });
      // A second unfenced job raises the count; list shares the rendering.
      executeNodeFleet('enqueue', ['--job', 'fix-2', '--owner', 'acme'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain(' open=2');
    } finally { vi.restoreAllMocks(); }
  });

  it('counts only unfenced, in-scope work the node could claim', async () => {
    const lines = capture();
    try {
      const { deps, nodes } = rig();
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme,beta'], nodes());
      // Fenced for this node: it advertises no codex cap.
      executeNodeFleet('enqueue', ['--job', 'needs-codex', '--owner', 'acme', '--requires', 'codex'], nodes());
      // In scope 'beta' which the node serves, but the --owner acme view
      // filters it out — a multi-owner node must not report hidden work.
      executeNodeFleet('enqueue', ['--job', 'beta-job', '--owner', 'beta'], nodes());
      // Another owner's scope the node does not serve at all.
      executeNodeFleet('enqueue', ['--job', 'other-job', '--owner', 'other'], nodes());
      lines.length = 0;
      const view = executeNodeFleet('status', ['--owner', 'acme'], nodes()) as
        { nodes: { nodeId: string; openJobs?: number }[] };
      expect(view.nodes.find(n => n.nodeId === 'box')!.openJobs).toBeUndefined();
      // Widening the view to both served scopes counts only the beta job —
      // the codex-fenced and other-owner jobs stay out.
      const wide = executeNodeFleet('status', ['--owner', 'acme,beta'], nodes()) as
        { nodes: { nodeId: string; openJobs?: number }[] };
      expect(wide.nodes.find(n => n.nodeId === 'box')).toMatchObject({ openJobs: 1 });
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme,beta'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain(' open=1');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps counting for an expired node — eligibility, not liveness', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes());
      executeNodeFleet('enqueue', ['--job', 'fix-1', '--owner', 'acme'], nodes());
      // Past the 30 s node TTL with no beat: the session is dead but the work
      // still waits — the count says a rejoin would find it, like contributor
      // status's localNodes rows.
      now += 60_000;
      const view = executeNodeFleet('status', ['--owner', 'acme'], nodes()) as
        { nodes: { nodeId: string; live: boolean; openJobs?: number }[] };
      const node = view.nodes.find(n => n.nodeId === 'box')!;
      expect(node.live).toBe(false);
      expect(node.openJobs).toBe(1);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain(' open=1');
    } finally { vi.restoreAllMocks(); }
  });
});
