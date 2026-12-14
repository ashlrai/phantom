/**
 * A refused `phm node join` still reports what the machine offers. The bare
 * join's sign-in and installed-CLI probes run before the store write, so a
 * node-live or store refusal used to drop every advertisement field a
 * successful join carries — autoCaps, capsHint, installedClis and the
 * provider/gh sign-in verdicts with their login fixes — leaving the
 * leave-and-rejoin the fix names less informed than the join that was
 * refused. The join now builds those fields once (joinAdvertisementReply) and
 * spreads them onto the error envelope too, so a refused first run reports
 * exactly what a successful one would. Fields that need the join result —
 * nodeId, session, routedJobs, disk/memory/capacity — stay success-only.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import type { ProviderProbe } from '../src/core/drive/nodes/worker.js';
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

// The community-member machine: signed in to codex only, claude installed but
// signed out, gh missing, and aider/gemini CLIs present but never probed for
// sign-in. Every verdict is injected so the test is hermetic — no real CLI,
// gh or filesystem probe runs.
const machine = {
  phmVersion: () => '9.9.9',
  probeAuth: () => 'missing' as const,
  providerStates: (): ProviderProbe[] => [
    { provider: 'codex', binary: '/usr/local/bin/codex', signIn: 'ok' },
    { provider: 'claude', binary: '/usr/local/bin/claude', signIn: 'failed' },
  ],
  installedClis: () => ['aider', 'gemini'],
};

describe('refused standalone join advertisement', () => {
  it('a node-live refusal carries the same machine-capability fields a success reports', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, ...machine };
      // The first bare join succeeds and leaves 'laptop' live; its reply is the
      // baseline the refused re-join must match field-for-field on the probe
      // side.
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'], deps)).toBe(0);
      const joined = JSON.parse(lines.at(-1)!);
      expect(joined).toMatchObject({ autoCaps: ['codex'], installedClis: ['aider', 'gemini'], capsHint: 'aider,codex,gemini' });
      // Re-joining the live node is refused — but the probes already ran, so
      // the error envelope carries the identical advertisement instead of a
      // bare {error}.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'], deps);
      expect(code).toBe(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.error.code).toBe('node-live');
      // Every probe-derived field the successful join reported rides the
      // refusal: the auto-detected lanes, the installed-CLI candidates and
      // their --caps hint, the signed-out provider verdict with its login fix,
      // and the skipped gh lane with its own.
      expect(out).toMatchObject({
        autoCaps: ['codex'],
        installedClis: ['aider', 'gemini'],
        capsHint: 'aider,codex,gemini',
        providerSignIn: { claude: 'signed-out' },
        providerLogin: { claude: expect.any(String) },
        ghSignIn: 'missing',
        ghLogin: 'gh auth login',
      });
      // The success-only fields that need the join result stay absent — there
      // is no nodeId/session to route, pull or measure against.
      expect(out).not.toHaveProperty('nodeId');
      expect(out).not.toHaveProperty('session');
      expect(out).not.toHaveProperty('routedJobs');
      expect(out).not.toHaveProperty('next');
    } finally { vi.restoreAllMocks(); }
  });

  it('a join refused before its probes ran stays minimal — nothing probed to report', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, ...machine };
      // unsupported-runtime is refused before the sign-in/installed probes, so
      // the envelope carries the pointers but honestly no advertisement: there
      // is nothing probed yet to claim the machine offers.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { ...deps, nodeVersion: () => 'v16.0.0' });
      expect(code).toBe(1);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.error.code).toBe('unsupported-runtime');
      expect(out).not.toHaveProperty('autoCaps');
      expect(out).not.toHaveProperty('installedClis');
      expect(out).not.toHaveProperty('capsHint');
      expect(out).not.toHaveProperty('ghSignIn');
    } finally { vi.restoreAllMocks(); }
  });
});
