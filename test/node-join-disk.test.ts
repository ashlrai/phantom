/**
 * `phm node join` disk verdict: the standalone join reply reported every
 * machine-readiness signal that keeps advertised caps from serving jobs —
 * ghAuth, providerSignIn, unverifiedCaps, the lane reports — except free
 * disk space, the one condition `phm node contributor status` and `phm nodes
 * doctor` already name and a joined node would otherwise discover only when
 * its next capacity sample held 'disk-pressure'. The reply now carries
 * `disk` — the same {freeBytes, verdict} shape contributor status emits —
 * measured once at join through a statfs of the home filesystem, projected
 * through contributorDisk so an unreadable filesystem reports 'unknown',
 * never a guessed number.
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

describe('standalone join disk verdict', () => {
  it('reports disk free-bytes and verdict on --json, matching contributor status\'s shape', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], diskFree: () => 80_000_000_000 });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', disk: { freeBytes: 80_000_000_000, verdict: 'ok' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('reports verdict low below the floor and names the fix in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], diskFree: () => 5_000_000_000 });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ disk: { freeBytes: 5_000_000_000, verdict: 'low' } });
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], diskFree: () => 5_000_000_000 })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Free disk on this machine\'s home filesystem is only about 5 GB');
      expect(text).toContain('disk-pressure');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports verdict unknown when the disk read cannot run — never a guessed number', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], diskFree: () => null });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ disk: { freeBytes: null, verdict: 'unknown' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps an ok or unknown verdict out of the text reply — only low names a fix', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], diskFree: () => 80_000_000_000 })).toBe(0);
      expect(lines.at(-1)!).not.toContain('Free disk');
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], diskFree: () => null })).toBe(0);
      expect(lines.at(-1)!).not.toContain('Free disk');
    } finally { vi.restoreAllMocks(); }
  });

  it('defaults to the real statfs probe when no seam is injected', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // No diskFree: the reply pays the same statfs-of-home read contributor
      // status runs. The verdict is machine-dependent — assert only that the
      // field is present with a well-formed verdict, never a specific number.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [] });
      expect(code).toBe(0);
      const disk = JSON.parse(lines.at(-1)!)['disk'];
      expect(['ok', 'low', 'unknown']).toContain(disk?.verdict);
      if (disk?.verdict === 'unknown') expect(disk.freeBytes).toBeNull();
      else expect(typeof disk.freeBytes).toBe('number');
    } finally { vi.restoreAllMocks(); }
  });
});
