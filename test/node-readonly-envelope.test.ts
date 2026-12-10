/**
 * `phm node` --json readOnly marker: the standalone fleet verbs that only
 * read the registry — status, list, plan and result — answer with
 * `readOnly: true` on both the success and error envelopes, like the sibling
 * fleet lane reports, so a --json consumer tells a report from an actionable
 * envelope without keeping a verb table. The mutating verbs (join, beat,
 * pull, renew, release, complete, leave, enqueue, withdraw) omit it.
 */
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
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
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);

function seeded() {
  const store = new MemoryStore();
  const nodes = new DriveNodes(store);
  executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'codex'], nodes);
  executeNodeFleet('enqueue', ['--job', 'j', '--owner', 'acme'], nodes);
  return store;
}

describe('phm node fleet readOnly envelope', () => {
  it('marks the read verbs readOnly on success and omits it on mutations', async () => {
    const lines = capture();
    try {
      const store = seeded();
      const deps = { store, providerStates: () => [] };
      const reads: [string, string[]][] = [
        ['status', ['--owner', 'acme', '--json']],
        ['list', ['--owner', 'acme', '--json']],
        ['plan', ['--owner', 'acme', '--json']],
        ['result', ['--job', 'j', '--owner', 'acme', '--json']],
      ];
      for (const [verb, args] of reads) {
        lines.length = 0;
        expect(await cmdNodeFleet(verb, args, deps)).toBe(0);
        expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: verb, readOnly: true });
      }
      // A mutating verb answers the same envelope minus readOnly.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'j2', '--owner', 'acme', '--json'], deps)).toBe(0);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('marks the read verbs readOnly on the error envelope too', async () => {
    const lines = capture();
    try {
      const store = seeded();
      const deps = { store, providerStates: () => [] };
      // result requires --job; the refusal is still the read-only verb.
      expect(await cmdNodeFleet('result', ['--owner', 'acme', '--json'], deps)).toBe(2);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'result',
        readOnly: true, error: { code: expect.any(String) } });
      // A mutating verb's refusal carries no readOnly.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--json'], deps)).toBe(2);
      expect(lastJson(lines).readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});
