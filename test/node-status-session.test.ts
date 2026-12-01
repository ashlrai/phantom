/**
 * `phm node status`/`list` report a live node's session number.
 *
 * The join reply hands the agent its session once; a restarted or compacted
 * agent that kept only the machine loses it and previously had to round-trip
 * a `node-live` re-join or a missing-`--session` beat error to recover the
 * number `beat`, `pull`, `renew`, `release`, `complete` and `leave` accept.
 * The status view already reads the same store record, so it now carries the
 * live session as `session` — on the node line in text and per node in
 * `--json`. An expired record's session is dead, so the field is present only
 * while `expiresAt` is ahead of the read's clock, matching `live`.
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

describe('status/list live session reporting', () => {
  it('names the live session on the node line and in --json', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const session = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain(' live ');
      expect(line).toContain(`session=${session.session}`);
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain(`session=${session.session}`);
      // --json carries the same live session per node for agent consumers.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; live: boolean; session?: number }[] };
      expect(json.nodes.find(n => n.nodeId === 'box')).toMatchObject({ live: true, session: session.session });
    } finally { vi.restoreAllMocks(); }
  });

  it('omits session once the node record has expired', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes());
      // Past the 30 s node TTL with no beat: the record is expired, so its
      // session is dead and must not be handed out as if still usable.
      now += 60_000;
      const view = executeNodeFleet('status', ['--owner', 'acme'], nodes()) as
        { nodes: { nodeId: string; live: boolean; session?: number }[] };
      const node = view.nodes.find(n => n.nodeId === 'box')!;
      expect(node.live).toBe(false);
      expect(node.session).toBeUndefined();
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain(' expired ');
      expect(line).not.toContain('session=');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; session?: number }[] };
      expect(json.nodes.find(n => n.nodeId === 'box')!.session).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});
