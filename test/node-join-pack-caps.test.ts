/**
 * `phm node join --caps` pack-runner honesty: a `pack:*` cap advertises an
 * automated runner for that pack — the claim a pool worker's `packs` probe
 * earns — and the standalone join reply only prints on a registry where
 * `phm node worker` does not run, so no node here has that runner. The join
 * now names the advertised pack caps under `packCaps` and prints the
 * manual-work consequence in text: jobs requiring the cap still route
 * (caps are the operator's open-namespace claim) but arrive for a manual
 * pull/complete — an embedded-task pack like codex-file finishes by hand,
 * a runner-contract pack releases instead. The join stands as typed; the
 * field is an annotation, never a refusal, and a bare join's
 * machine-detected caps never carry pack names so the check cannot fire
 * there.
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

const DEPS = {
  phmVersion: () => '9.9.9',
  providerStates: () => [],
  cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false },
};

describe('standalone join pack caps', () => {
  it('reports packCaps on an explicit --caps naming pack runners without refusing the join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps pack:codex-file,pack:shell-check advertises runner work this
      // registry cannot automate; the join still succeeds — packCaps names
      // the claim, it does not block or rewrite the advertisement.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,pack:codex-file,pack:shell-check', '--json'],
        { store, ...DEPS });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', packCaps: ['pack:codex-file', 'pack:shell-check'] });
      // The advertised caps are unchanged — open namespace, join stands.
      expect(out.caps).toEqual(['build', 'pack:codex-file', 'pack:shell-check', 'phm-9.9.9']);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'pack:codex-file', 'pack:shell-check', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the manual-work consequence and the advertised set in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'pack:codex-file'],
        { store, ...DEPS });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('pack caps claim an automated runner');
      expect(text).toContain('phm node worker');
      expect(text).toContain('manual pull/complete');
      expect(text).toContain('pack:codex-file');
      // The pack cap's provider lane still earns its own sign-in verdict —
      // the runner note annotates the pack claim, it does not replace the
      // provider check providerLaneCap already runs.
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when no advertised cap names a pack runner', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,codex,gh', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'ok', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('packCaps');
    } finally { vi.restoreAllMocks(); }
  });

  it('does not fire on a bare join — machine-detected caps never name runners', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => ['codex'],
          cliBinaryDeps: { executable: () => { throw new Error('the pack check must not run on a bare join'); } } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ autoCaps: ['codex'], caps: ['codex'] });
      expect(out).not.toHaveProperty('packCaps');
    } finally { vi.restoreAllMocks(); }
  });
});
