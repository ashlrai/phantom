/**
 * `phm node join` capacity offer: the standalone join reply reported every
 * machine-readiness signal that keeps advertised caps from serving jobs —
 * ghAuth, providerSignIn, unverifiedCaps, the lane reports, disk and memory —
 * except the compute offer those readings feed, the one figure `phm node
 * contributor status` already publishes under `capacity` and a contributor
 * deciding what this machine can offer would otherwise have to run a second
 * command to learn. The reply now carries `capacity` — the same
 * {ramBytes, slots, held} shape contributor status emits — derived through
 * assessNodeCapacity from this machine's RAM and the same memory/disk
 * readings the verdicts already pay for, so the field costs no third probe.
 * `slots` is the pre-lease offer a join starts from (the lease-adjusted
 * figure `phm node measure` reports is runtime state a fresh join has not
 * minted); a held offer names why rather than reading as a silent zero, and
 * an unreported read leaves the field absent, never a guessed number.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';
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

const OFFER: NodeCapacity = { ramBytes: 16 * 1024 ** 3, slots: 6, held: null };
const HELD: NodeCapacity = { ramBytes: 16 * 1024 ** 3, slots: 0, held: 'memory-pressure' };

describe('standalone join capacity offer', () => {
  it('reports capacity on --json, matching contributor status\'s {ramBytes, slots, held} shape', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], joinCapacity: () => OFFER });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', capacity: { ramBytes: 16 * 1024 ** 3, slots: 6, held: null } });
    } finally { vi.restoreAllMocks(); }
  });

  it('names the slot offer in text mode when the machine can take compute work', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => OFFER });
      expect(code).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => OFFER })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('can offer 6 slots of compute work');
      expect(text).toContain('admission read');
    } finally { vi.restoreAllMocks(); }
  });

  it('names the hold in plain words in text mode when the offer is held', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => HELD });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!).capacity).toMatchObject({ slots: 0, held: 'memory-pressure' });
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => HELD })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain("compute capacity is held (memory pressure)");
      expect(text).toContain('offers no slots until the hold clears');
    } finally { vi.restoreAllMocks(); }
  });

  it('omits the field when the capacity read cannot run — never a guessed number', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => null });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('capacity');
      // And the text reply names nothing either — an unreported read prints no line.
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], joinCapacity: () => null })).toBe(0);
      expect(lines.at(-1)!).not.toContain('compute capacity');
      expect(lines.at(-1)!).not.toContain('slots of compute work');
    } finally { vi.restoreAllMocks(); }
  });

  it('defaults to the real assessNodeCapacity read when no seam is injected', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // No joinCapacity: the reply pays assessNodeCapacity over this machine's
      // real RAM plus the same memory/disk readings the verdicts run. The
      // offer is machine-dependent — assert only that the field is present
      // with a well-formed shape, never a specific slot count.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [] });
      expect(code).toBe(0);
      const capacity = JSON.parse(lines.at(-1)!)['capacity'];
      expect(capacity).toBeDefined();
      expect(typeof capacity.ramBytes).toBe('number');
      expect(Number.isInteger(capacity.slots)).toBe(true);
      expect(capacity.slots).toBeGreaterThanOrEqual(0);
      expect(['memory-unmeasured', 'memory-pressure', 'disk-unmeasured', 'disk-pressure',
        'cpu-unmeasured', 'cpu-pressure', 'host-slots-unmeasured', 'host-slots-exhausted', null])
        .toContain(capacity.held);
      if (capacity.held !== null) expect(capacity.slots).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });
});
