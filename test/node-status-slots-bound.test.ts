/**
 * `phm node status`/`list` render an expired node's slot bound from the
 * durable advertised profile (`slotsBound`), never the stale measured
 * effective bound (`slots`) the last beats left behind.
 *
 * `slots` is the effective admission bound: join/rejoin `--slots` capped by
 * the latest capacity sample, with a measured hold reporting 0 and a
 * per-beat `--slots` overwriting it — all transient state that only means
 * something while the session lives. `slotsBound` is the `--slots` the join
 * or last rejoin declared, the profile a rejoin restores. For a live node
 * the effective bound is the honest read (a hold really does admit zero
 * right now), but an expired record's session is dead: its effective bound
 * is a leftover measurement — a hold's 0 or an unbounded join's last
 * sample — that reads as the node's capacity when it is only history. The
 * expired line names the advertised bound instead: `slots=N` for a bounded
 * join, `slots=unbounded` for one that declared none. --json is unchanged —
 * it carries both fields for consumers to read.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState, parseState } from '../src/core/drive/nodes/state.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = parseState(draft);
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

describe('status/list expired-node slots bound', () => {
  it('shows the durable advertised bound for an expired node, not the stale measured one', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // Join advertising --slots 2: the durable bound and the effective bound
      // both start at 2.
      const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'build', '--slots', '2'], nodes()) as { session: number };
      // A per-beat --slots 0 — the keep-alive's unreportable-hold zero — zeroes
      // the effective bound for this beat; the advertised bound stays 2.
      executeNodeFleet('beat', ['--node', 'box', '--session', String(joined.session), '--slots', '0'], nodes());
      // While the session lives, status reads the effective bound — 0 is the
      // measured hold the node is under right now.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain('slots=0');
      // Past the 30 s session TTL the record is dead. Its effective bound is
      // now stale measured state, so the line names the advertised profile
      // bound a rejoin restores — slotsBound 2 — never the leftover 0.
      now += 40_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'box');
      expect(line).toContain('expired');
      expect(line).toContain('slots=2');
      expect(line).not.toContain('slots=0');
      // list shares the same rendering.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'box')).toContain('slots=2');
    } finally { vi.restoreAllMocks(); }
  });

  it('reads an expired unbounded join as unbounded, never a transient beat sample', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version };
      const nodes = () => new DriveNodes(store, { now: () => now });
      // No --slots at join: slotsBound stays undefined — the advertised bound
      // is unbounded. A per-beat --slots 0 is per-beat evidence (an
      // unreportable hold), never a declared bound.
      const joined = executeNodeFleet('join', ['--node', 'held', '--owner', 'acme', '--caps', 'build'], nodes()) as { session: number };
      executeNodeFleet('beat', ['--node', 'held', '--session', String(joined.session), '--slots', '0'], nodes());
      // Live, the effective bound is the measured 0.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.join('\n'), 'held')).toContain('slots=0');
      // Expired, the profile is what a rejoin restores: unbounded — the beat's
      // 0 was transient, not the node's configured capacity.
      now += 40_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.join('\n'), 'held');
      expect(line).toContain('expired');
      expect(line).toContain('slots=unbounded');
      expect(line).not.toContain('slots=0');
      // --json keeps both raw fields for consumers to read.
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const json = JSON.parse(lines.join('\n')) as { nodes: { nodeId: string; slots?: number; slotsBound?: number }[] };
      const record = json.nodes.find(n => n.nodeId === 'held')!;
      expect(record.slots).toBe(0);
      expect(record.slotsBound).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});
