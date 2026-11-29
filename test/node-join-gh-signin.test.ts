/**
 * `phm node join` names an installed-but-not-signed-in `gh` even when gh is
 * not advertised.
 *
 * The bare join's sign-in probe already pays the gh login check
 * (`probeLocalAuth`, exit code only), but the verdict only rode the reply as
 * `ghAuth` when the advertised caps included gh — so a machine with gh
 * installed but never logged in joined with no gh lane and no hint that
 * `gh auth login` would add one, reading exactly like a machine with no gh at
 * all. The join now reports a refused gh login under `ghSignIn` (`missing`)
 * when the probe ran, gh is not advertised and the check could confirm the
 * CLI ran — the same "installed but not signed in" gap providerSignIn names
 * for codex and claude, with `gh auth login` and a re-join as the fix.
 * `unknown` stays unreported: it cannot tell "gh absent" from "check failed",
 * and claiming an installed CLI would fabricate what the probe did not see.
 * An explicit --caps skips the lane probe entirely, and an injected
 * providerLanes seam never ran the gh check, so neither reports ghSignIn.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderProbe } from '../src/core/drive/nodes/worker.js';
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

const version = () => '9.9.9';
const codexAbsent: ProviderProbe = { provider: 'codex', binary: null, signIn: 'absent' };
const claudeAbsent: ProviderProbe = { provider: 'claude', binary: null, signIn: 'absent' };

describe('join ghSignIn reply', () => {
  it('names an installed-but-not-signed-in gh with its login fix in JSON and text', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = {
        store, phmVersion: version, probeAuth: () => 'missing' as const,
        providerStates: () => [codexAbsent, claudeAbsent], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-json', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      // gh ran and refused, so it is installed but not signed in — yet it is
      // not advertised (only 'ok' reaches autoCaps), so ghAuth stays absent
      // and the gap rides ghSignIn instead.
      expect(reply.autoCaps).toEqual([]);
      expect(reply.ghSignIn).toBe('missing');
      expect(reply.ghAuth).toBeUndefined();
      expect(reply.caps).not.toContain('gh');
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-text', '--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('gh is installed but not signed in');
      expect(text).toContain('`gh auth login`');
      expect(text).toContain('join again');
      // The advertised-gh wording must not fire: gh is not in the caps.
      expect(text).not.toContain('gh is advertised');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent on unknown — it cannot confirm gh is installed', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = {
        store, phmVersion: version, probeAuth: () => 'unknown' as const,
        providerStates: () => [codexAbsent, claudeAbsent], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-unknown-json', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.ghSignIn).toBeUndefined();
      expect(reply.ghAuth).toBeUndefined();
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-unknown-text', '--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).not.toContain('gh is installed but not signed in');
      expect(text).not.toContain('gh auth login');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghAuth, not ghSignIn, when the bare join advertises gh', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const codexOk: ProviderProbe = { provider: 'codex', binary: '/opt/codex', signIn: 'ok' };
      const deps = {
        store, phmVersion: version, probeAuth: () => 'ok' as const,
        providerStates: () => [codexOk, claudeAbsent], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-ok', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual(['codex', 'gh']);
      expect(reply.caps).toContain('gh');
      expect(reply.ghAuth).toBe('ok');
      // An advertised, verified gh lane needs no sign-in gap line.
      expect(reply.ghSignIn).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('reports neither on an explicit --caps (no lane probe ran) or a stubbed lane probe', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // Explicit --caps skips the sign-in lane probe: probeAuth is never
      // consulted for the reply and no gh verdict is invented.
      const probeAuth = vi.fn((): 'ok' | 'missing' | 'unknown' => 'missing');
      expect(await cmdNodeFleet('join', ['--node', 'm-caps', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: version, probeAuth })).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.ghSignIn).toBeUndefined();
      expect(reply.ghAuth).toBeUndefined();
      expect(reply.autoCaps).toBeUndefined();
      expect(probeAuth).not.toHaveBeenCalled();
      lines.length = 0;
      // An injected providerLanes seam stands in for the whole sign-in lane
      // probe, so the gh check never ran: joinGhAuth stays undefined and the
      // reply must not report a verdict it did not measure — even though a
      // probeAuth seam is present and would answer 'missing'.
      const providerLanes = vi.fn(() => ['claude']);
      expect(await cmdNodeFleet('join', ['--node', 'm-seam', '--owner', 'acme', '--json'],
        { store, phmVersion: version, providerLanes, probeAuth })).toBe(0);
      const seamReply = JSON.parse(lines.at(-1)!);
      expect(seamReply.autoCaps).toEqual(['claude']);
      expect(seamReply.ghSignIn).toBeUndefined();
      expect(seamReply.ghAuth).toBeUndefined();
      expect(probeAuth).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
});
