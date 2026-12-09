/**
 * `phm node join --caps` version-stamp honesty: join owns the `phm-<version>`
 * build marker — standaloneJoinCaps swaps every version cap the request
 * carried for this build's own stamp, so a requested spelling the
 * advertisement does not carry is named under `replacedVersionCaps` rather
 * than silently dropped. The same adjusted-input honesty `dropped`,
 * `unverifiedCaps` and `capSuggestions` give: the join still stands — a
 * version marker is observation metadata, never a gate — but the reply says
 * which requested spelling it did not carry. A requested stamp matching the
 * build's own, an unknown build version (requested caps pass through
 * untouched) and a bare join's detected lanes never earn the field.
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

describe('standalone join replaced version caps', () => {
  it('names --caps version stamps this build\'s marker replaced, without refusing the join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps phm-1.2.3 on a build reporting 9.9.9: join owns the stamp and
      // advertises its own — the requested spelling is named under
      // replacedVersionCaps, and the recorded advertisement is unchanged.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-1.2.3', '--json'],
        { store, phmVersion: () => '9.9.9', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.replacedVersionCaps).toEqual(['phm-1.2.3']);
      expect(out.caps).toEqual(['build', 'phm-9.9.9']);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('names every replaced spelling, deduped and sorted', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'phm-2.0.0,build,phm-1.0.0,phm-2.0.0', '--json'],
        { store, phmVersion: () => '9.9.9', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.replacedVersionCaps).toEqual(['phm-1.0.0', 'phm-2.0.0']);
      expect(out.caps).toEqual(['build', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when the requested stamp matches the advertised build', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps phm-9.9.9 on a build reporting 9.9.9: the requested spelling
      // is exactly what the node advertises, so nothing was lost — the
      // field stays out even though join re-derived the stamp.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-9.9.9', '--json'],
        { store, phmVersion: () => '9.9.9', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('replacedVersionCaps');
      expect(out.caps).toEqual(['build', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when the build version is unknown — requested caps pass through untouched', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // phmVersion null means join cannot name its own build, so standalone
      // JoinCaps leaves requested caps verbatim — version markers included —
      // and nothing was replaced, so the field stays out.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-1.2.3', '--json'],
        { store, phmVersion: () => null, providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('replacedVersionCaps');
      expect(out.caps).toEqual(['build', 'phm-1.2.3']);
    } finally { vi.restoreAllMocks(); }
  });

  it('does not fire on a bare join — detected lanes never carry a version stamp', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['codex'],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ autoCaps: ['codex'], caps: ['codex', 'phm-9.9.9'] });
      expect(out).not.toHaveProperty('replacedVersionCaps');
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the notice in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,phm-1.2.3'],
        { store, phmVersion: () => '9.9.9', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('did not carry --caps phm-1.2.3');
      expect(text).toContain('phm-9.9.9');
    } finally { vi.restoreAllMocks(); }
  });
});
