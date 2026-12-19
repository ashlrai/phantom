/**
 * `phm node join` work-lane projection: the reply's `caps` mixes the
 * join-managed `phm-<version>` build stamp with real work lanes, so a --json
 * consumer had to know the version-cap convention to tell "joined with lanes"
 * from "joined but unable to take lane work" — the first-run dead end a bare
 * join on a machine with no sign-ins and no local lanes lands in. The reply
 * now reports `lanes` (caps minus version stamps — the same projection
 * `phm node status` shows), and text mode closes with the honest bottom line
 * when it is empty: only jobs with no --requires can route to the node.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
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

describe('standalone join work-lane projection', () => {
  it('reports lanes:[] when the join advertises only the version stamp', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // The first-run community case: no sign-ins, no installed CLIs worth
      // naming, no local lanes — caps is the phm build stamp alone, so the
      // node cannot take any capability job.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], installedClis: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', caps: ['phm-9.9.9'], lanes: [] });
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports lanes as caps minus the version stamp when work lanes exist', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['codex'], installedClis: () => [] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ caps: ['codex', 'phm-9.9.9'], lanes: ['codex'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('reports lanes:[] when no version stamp exists and no caps were advertised', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // phmVersion null + an empty bare-join probe + no local lanes: caps is
      // literally empty, and lanes must still answer [] rather than dropping
      // the field — "no work lanes" is a positive read, not an absent key.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], installedClis: () => [],
          localLanes: { configPath: '/nonexistent/local-lanes.json' } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out['caps']).toEqual([]);
      expect(out['lanes']).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps explicit --caps lanes while filtering the merged version stamp', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // An explicit --caps naming gh pays one gh login check. Pin it through
      // the probeAuth seam: unstubbed, the join spawns the host's real
      // `gh auth status`, which validates each account against the GitHub
      // API — a live network call that timed this case out at 5 s on a
      // loaded full-suite runner.
      const probeAuth = vi.fn(() => 'ok' as const);
      const code = await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--caps', 'build,gh', '--json'],
        { store, phmVersion: () => '9.9.9', probeAuth });
      expect(code).toBe(0);
      expect(probeAuth).toHaveBeenCalledTimes(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ caps: ['build', 'gh', 'phm-9.9.9'], lanes: ['build', 'gh'] });
    } finally { vi.restoreAllMocks(); }
  });

  it('closes a lanes-empty text reply with the only-jobs-without-requires line', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], installedClis: () => [] });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('This node advertises no work lanes');
      expect(text).toContain('only jobs with no --requires can route to it');
      expect(text).toContain('--caps');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent about work lanes when the join advertises some', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['codex'], installedClis: () => [] });
      expect(code).toBe(0);
      expect(lines.at(-1)!).not.toContain('no work lanes');
    } finally { vi.restoreAllMocks(); }
  });
});
