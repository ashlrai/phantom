/**
 * `phm node join --slots 0` advertises zero job slots — the durable bound
 * that holds every job out: the router offers the node no work and every
 * measured beat re-applies it — yet the join reply named every other
 * first-run dead end (no work lanes, low disk, memory pressure) except the
 * bound itself, so "Joined ..." read as a working node until an unrouted
 * job's plan explained the zero-slot verdict. The reply now names the
 * state at the moment the bound is set and prints the leave+rejoin that
 * raises it; --json already carries `slots`, so only the durable zero
 * earns a text line — an unbounded join and a nonzero bound stay silent.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import type { HostHeadroom } from '../src/core/run/host-headroom.js';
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

const QUIET = {
  phmVersion: () => '9.9.9',
  providerLanes: () => [],
  diskFree: () => 80_000_000_000,
  memoryHeadroom: (): HostHeadroom => ({ freePercent: 62.5, swapGb: 0.4, pressureLevel: 1 }),
};

describe('standalone join slot bound', () => {
  it('names the zero-slot bound and the leave+rejoin that raises it in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'codex', '--slots', '0'],
        { store, ...QUIET });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('advertises zero job slots');
      expect(text).toContain('phm node leave --node laptop --session');
      // The re-join keeps the advertised profile — owner and chosen caps —
      // drops the zero bound so measured beats bound the node again, and
      // holds the session with --watch like every other join fix.
      expect(text).toContain('phm node join --node laptop --owner acme --caps codex --watch');
    } finally { vi.restoreAllMocks(); }
  });

  it('carries slots: 0 on --json while the text line stays a reply concern', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--slots', '0', '--json'],
        { store, ...QUIET });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ command: 'join', slots: 0 });
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent for an unbounded join and for a nonzero bound', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, ...QUIET })).toBe(0);
      expect(lines.at(-1)!).not.toContain('zero job slots');
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--slots', '4'],
        { store, ...QUIET })).toBe(0);
      expect(lines.at(-1)!).not.toContain('zero job slots');
    } finally { vi.restoreAllMocks(); }
  });
});
