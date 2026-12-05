/**
 * `phm node join` memory verdict: the standalone join reply reported every
 * machine-readiness signal that keeps advertised caps from serving jobs —
 * ghAuth, providerSignIn, unverifiedCaps, the lane reports and disk — except
 * RAM headroom, the one condition `phm node contributor status` and `phm node
 * capacity` already name and a joined node would otherwise discover only when
 * its next capacity sample held 'memory-pressure'. The reply now carries
 * `memory` — the same {freePercent, pressureLevel, verdict} shape contributor
 * status emits — measured once at join through allocatableMemoryHeadroom (the
 * allocatable share `phm node capacity` publishes),
 * projected through contributorMemory (the pool's own assessHostHeadroom
 * floor) so unreadable telemetry reports 'unknown', never a guessed number.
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

const HEALTHY: HostHeadroom = { freePercent: 62.5, swapGb: 0.4, pressureLevel: 1 };
const PRESSURED: HostHeadroom = { freePercent: 7.25, swapGb: 3.5, pressureLevel: 2 };

describe('standalone join memory verdict', () => {
  it('reports memory headroom and verdict on --json, matching contributor status\'s shape', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], memoryHeadroom: () => HEALTHY });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', memory: { freePercent: 62.5, pressureLevel: 1, verdict: 'ok' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('reports verdict pressure above the admission floor and names the fix in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], memoryHeadroom: () => PRESSURED });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ memory: { freePercent: 7.25, pressureLevel: 2, verdict: 'pressure' } });
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], memoryHeadroom: () => PRESSURED })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Memory pressure on this machine is high');
      expect(text).toContain('memory-pressure');
      expect(text).toContain('close memory-heavy apps');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports verdict unknown when the memory read cannot run — never a guessed number', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], memoryHeadroom: () => null });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ memory: { freePercent: null, pressureLevel: null, verdict: 'unknown' } });
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps an ok or unknown verdict out of the text reply — only pressure names a fix', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], memoryHeadroom: () => HEALTHY })).toBe(0);
      expect(lines.at(-1)!).not.toContain('Memory pressure');
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], memoryHeadroom: () => null })).toBe(0);
      expect(lines.at(-1)!).not.toContain('Memory pressure');
    } finally { vi.restoreAllMocks(); }
  });

  it('defaults to the real platform probe when no seam is injected', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // No memoryHeadroom: the reply pays the same allocatableMemoryHeadroom
      // read contributor status runs. The verdict is machine-dependent —
      // assert only that the field is present with a well-formed verdict,
      // never a specific number.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [] });
      expect(code).toBe(0);
      const memory = JSON.parse(lines.at(-1)!)['memory'];
      expect(['ok', 'pressure', 'unknown']).toContain(memory?.verdict);
      if (memory?.verdict === 'unknown') {
        expect(memory.freePercent).toBeNull();
        expect(memory.pressureLevel).toBeNull();
      } else {
        expect(typeof memory.freePercent).toBe('number');
        expect([1, 2, 4]).toContain(memory.pressureLevel);
      }
    } finally { vi.restoreAllMocks(); }
  });
});
