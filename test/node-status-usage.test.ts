/**
 * `phm node status`/`list` render the self-reported heartbeat load as a
 * percent of saturation, not the raw permille the store keeps.
 *
 * `usage` is recorded in permille (0 idle, 1000 saturated) and the --json
 * field keeps that contract for the router's placement load. The text node
 * line printed the bare permille — a 70%-loaded node read `usage=700`, which
 * looks like a count, not a load — while `phm node contributor status`
 * already renders the same value as `load 70%`. The node line now reads
 * `usage=70%`; an unreported load stays `usage=unknown`, never a fabricated
 * 0, and --json is unchanged.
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

describe('status/list usage rendering', () => {
  it('renders a reported heartbeat load as a percent of saturation', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme'], nodes()) as { session: number };
      // 700 permille is a 70%-of-saturation self-report.
      executeNodeFleet('beat', ['--node', 'box', '--session', String(joined.session), '--usage', '700'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain('usage=70%');
      expect(line).not.toContain('usage=700');
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain('usage=70%');
      // --json keeps the raw permille the router's placement load seeds with.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; usage: number | null }[] };
      expect(json.nodes.find(n => n.nodeId === 'box')!.usage).toBe(700);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps an unreported load unknown and renders a fractional percent honestly', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // A join with no beat reports no usage: the line stays unknown.
      executeNodeFleet('join', ['--node', 'idle', '--owner', 'acme'], nodes());
      const joined = executeNodeFleet('join', ['--node', 'busy', '--owner', 'acme'], nodes()) as { session: number };
      // 705 permille is 70.5% — the percent keeps the fraction, never rounds to a guess.
      executeNodeFleet('beat', ['--node', 'busy', '--session', String(joined.session), '--usage', '705'], nodes());
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const text = lines.join('\n');
      expect(nodeLine(text, 'idle')).toContain('usage=unknown');
      expect(nodeLine(text, 'busy')).toContain('usage=70.5%');
    } finally { vi.restoreAllMocks(); }
  });
});
