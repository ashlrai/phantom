/**
 * `phm node join` names provider CLIs whose sign-in state needs a fix.
 *
 * The bare join's sign-in probe advertises only lanes whose CLI answered its
 * status command 0; every other provider was dropped silently, so a machine
 * with codex installed but never logged in read "no sign-ins detected" —
 * indistinguishable from having nothing installed. The probe now keeps each
 * provider's verdict (`probeProviderStates`), and the join reply reports the
 * non-ok ones under `providerSignIn` with the verdict (`signed-out` is the
 * CLI's own refusal, `unknown` a check that could not complete, `absent` no
 * allowlisted binary — the install gap `ghSignIn`'s `absent` and
 * contributor status's `providerSignIn` already name) plus, in `--json`,
 * `providerLogin` — the per-provider login command keyed beside the verdicts
 * a login answers (`signed-out`/`unknown`; `absent` needs the install first),
 * the same action half contributor status reports — and, in text mode, the
 * provider's login command and the re-join that advertises the lane.
 * 'ok' providers are the autoCaps themselves, and an explicit --caps skips
 * the lane probe — unless it names a provider lane (codex, claude or a
 * provider pack cap), which pays the same per-provider sign-in check once
 * so a hand-written advertisement cannot claim a CLI this machine has not
 * signed in to. One exception keeps the reply to one fact per line: an
 * absent provider the advertised caps already claim (a `claude` or
 * `pack:claude-file` cap) stays with `unverifiedCliCaps`, which names that
 * missing binary — reporting it under `providerSignIn` too would print the
 * same gap twice. gh is the auth lane, not a provider, so it never appears
 * here: an advertised gh reports `ghAuth`, and a bare join whose gh check
 * kept the lane out reports the skipped verdict under `ghSignIn` (`missing`,
 * `absent` or `unknown`) — naming it in both places printed the same
 * `gh auth login` fix twice on one reply.
 */
import { describe, expect, it, vi } from 'vitest';
import type { spawnSync } from 'node:child_process';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderProbe } from '../src/core/drive/nodes/worker.js';
import { probeProviderBinaries, probeProviderStates } from '../src/core/drive/nodes/worker.js';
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
const codexOk: ProviderProbe = { provider: 'codex', binary: '/opt/homebrew/bin/codex', signIn: 'ok' };
const claudeOk: ProviderProbe = { provider: 'claude', binary: '/opt/homebrew/bin/claude', signIn: 'ok' };
const claudeFailed: ProviderProbe = { provider: 'claude', binary: '/opt/homebrew/bin/claude', signIn: 'failed' };
const codexAbsent: ProviderProbe = { provider: 'codex', binary: null, signIn: 'absent' };
const claudeAbsent: ProviderProbe = { provider: 'claude', binary: null, signIn: 'absent' };

describe('probeProviderStates', () => {
  const deps = { home: '/nonexistent-home', execPath: '/nonexistent/node' };

  it('keeps each provider verdict: ok and failed', () => {
    const run = vi.fn((command: string) => ({ status: command.endsWith('/codex') ? 0 : 1 })) as unknown as typeof spawnSync;
    const executable = (path: string) => path.endsWith('/codex') || path.endsWith('/claude');
    const states = probeProviderStates(run, { ...deps, executable });
    expect(states).toEqual([
      { provider: 'codex', binary: expect.stringContaining('/codex'), signIn: 'ok' },
      { provider: 'claude', binary: expect.stringContaining('/claude'), signIn: 'failed' },
    ]);
    // The status commands each provider's own CLI documents, on the resolved binary only.
    expect(vi.mocked(run).mock.calls.map(c => [String(c[0]).split('/').pop(), c[1]])).toEqual([
      ['codex', ['login', 'status']], ['claude', ['auth', 'status', '--json']]]);
  });

  it('reports absent without running the check, and unknown when the check cannot complete', () => {
    const run = vi.fn(() => ({ status: null })) as unknown as typeof spawnSync;
    // Only claude exists; its status check is killed (status null) — unknown, never a verdict.
    const executable = (path: string) => path.endsWith('/claude');
    const states = probeProviderStates(run, { ...deps, executable });
    expect(states).toEqual([
      { provider: 'codex', binary: null, signIn: 'absent' },
      { provider: 'claude', binary: expect.stringContaining('/claude'), signIn: 'unknown' },
    ]);
    expect(vi.mocked(run).mock.calls).toHaveLength(1);
    expect(String(vi.mocked(run).mock.calls[0]![0])).toContain('/claude');
  });

  it('probeProviderBinaries still advertises exactly the ok providers', () => {
    const run = vi.fn((command: string) => ({ status: command.endsWith('/codex') ? 0 : 1 })) as unknown as typeof spawnSync;
    const executable = () => true;
    expect(probeProviderBinaries(run, { ...deps, executable })).toEqual({ codex: expect.stringContaining('/codex') });
    const states = probeProviderStates(run, { ...deps, executable });
    expect(states.map(s => s.signIn)).toEqual(['ok', 'failed']);
  });

  it('probes only the providers asked for — the node status check pays for its caps alone', () => {
    const run = vi.fn((command: string) => ({ status: command.endsWith('/codex') ? 0 : 1 })) as unknown as typeof spawnSync;
    const executable = (path: string) => path.endsWith('/codex') || path.endsWith('/claude');
    const states = probeProviderStates(run, { ...deps, executable }, ['codex']);
    expect(states).toEqual([{ provider: 'codex', binary: expect.stringContaining('/codex'), signIn: 'ok' }]);
    // claude's binary exists but was never spawned — one status check, not two.
    expect(vi.mocked(run).mock.calls).toHaveLength(1);
    expect(String(vi.mocked(run).mock.calls[0]![0])).toContain('/codex');
  });
});

describe('join providerSignIn reply', () => {
  it('names an installed-but-signed-out provider and an absent one with their fixes in JSON and text', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = {
        store, phmVersion: version, probeAuth: () => 'unknown' as const,
        providerStates: () => [codexAbsent, claudeFailed], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-json', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual([]);
      // 'absent' reports the install gap the same way contributor status's
      // providerSignIn does — the bare join's "no sign-ins detected" line
      // alone cannot tell "claude never installed" from "nothing probed".
      expect(reply.providerSignIn).toEqual({ codex: 'absent', claude: 'signed-out' });
      // providerLogin is providerSignIn's action half: the signed-out claude
      // gets its login command, the absent codex does not — it needs the
      // install first, the same boundary contributor status draws.
      expect(reply.providerLogin).toEqual({ claude: 'claude auth login' });
      // The binary path never rides the reply — verdicts only.
      expect(JSON.stringify(reply)).not.toContain('/opt/homebrew');
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-text', '--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('claude is installed but not signed in');
      expect(text).toContain('`claude auth login`');
      expect(text).toContain('join again');
      expect(text).toContain('codex is not installed on this machine');
      expect(text).toContain('`codex login`');
      expect(text).not.toContain('codex is installed but');
    } finally { vi.restoreAllMocks(); }
  });

  it('reports an unverifiable sign-in check as unknown, never signed-out', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const unknownClaude: ProviderProbe = { provider: 'claude', binary: '/opt/homebrew/bin/claude', signIn: 'unknown' };
      expect(await cmdNodeFleet('join', ['--node', 'm-unknown-json', '--owner', 'acme', '--json'],
        { store, phmVersion: version, probeAuth: () => 'unknown' as const, providerStates: () => [codexOk, unknownClaude], installedClis: () => [] })).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual(['codex']);
      expect(reply.providerSignIn).toEqual({ claude: 'unknown' });
      // An 'unknown' verdict is one a login can still answer — providerLogin
      // names the command beside it, same as contributor status.
      expect(reply.providerLogin).toEqual({ claude: 'claude auth login' });
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-unknown-text', '--owner', 'acme'],
        { store, phmVersion: version, probeAuth: () => 'unknown' as const, providerStates: () => [codexOk, unknownClaude], installedClis: () => [] })).toBe(0);
      expect(lines.at(-1)!).toContain('claude is installed but its sign-in check could not complete');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps gh out of providerSignIn on a bare join: its skipped verdict rides ghSignIn once', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // 'missing' means the gh binary ran `auth status` and reported no
      // login: installed but not signed in — the same first-run gap a
      // provider CLI gets, but gh is the auth lane, not a provider, so the
      // verdict reports under ghSignIn rather than joining the provider map.
      // A signed-out provider rides alongside to prove the map still fills.
      const probeAuth = vi.fn((): 'ok' | 'missing' | 'unknown' => 'missing');
      const deps = {
        store, phmVersion: version, probeAuth,
        providerStates: () => [codexOk, claudeFailed], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-gh-json', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual(['codex']);
      expect(reply.providerSignIn).toEqual({ claude: 'signed-out' });
      expect(reply.providerSignIn).not.toHaveProperty('gh');
      expect(reply.ghSignIn).toBe('missing');
      expect(reply.caps).not.toContain('gh');
      expect(reply).not.toHaveProperty('ghAuth');
      // The verdict rode the one sign-in probe the bare join already paid.
      expect(probeAuth).toHaveBeenCalledTimes(1);
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-gh-text', '--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('gh is installed but reports no login');
      expect(text).toContain('`gh auth login`');
      expect(text).toContain('join again');
      // One fact, one line: the providerSignIn wording must not also print
      // for gh — the dedicated ghSignIn line already carries the fix.
      expect(text.match(/gh auth login/g)).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps an unverifiable gh check out of providerSignIn: unknown cannot tell absent from failed', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = {
        store, phmVersion: version, probeAuth: () => 'unknown' as const,
        providerStates: () => [codexOk], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-gh-unknown', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual(['codex']);
      // gh absent and gh-installed-but-check-failed both read 'unknown';
      // claiming "installed" would be a lie, so providerSignIn stays off —
      // the honest 'unknown' verdict reports under ghSignIn instead.
      expect(reply.providerSignIn).toBeUndefined();
      expect(reply.ghSignIn).toBe('unknown');
      expect(reply).not.toHaveProperty('ghAuth');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps an advertised gh out of providerSignIn: its ok verdict is the autoCap itself', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = {
        store, phmVersion: version, probeAuth: () => 'ok' as const,
        providerStates: () => [codexOk], installedClis: () => [],
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-gh-ok', '--owner', 'acme', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.autoCaps).toEqual(['codex', 'gh']);
      expect(reply.providerSignIn).toBeUndefined();
      expect(reply.ghAuth).toBe('ok');
    } finally { vi.restoreAllMocks(); }
  });

  it('omits providerSignIn when every provider is ok, and on explicit --caps naming no provider lane', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'm-ok-json', '--owner', 'acme', '--json'],
        { store, phmVersion: version, probeAuth: () => 'unknown' as const, providerStates: () => [codexOk, claudeOk], installedClis: () => [] })).toBe(0);
      const okReply = JSON.parse(lines.at(-1)!);
      expect(okReply.autoCaps).toEqual(['claude', 'codex']);
      expect(okReply.providerSignIn).toBeUndefined();
      // providerLogin emits only beside a providerSignIn verdict a login
      // answers — all-ok providers need none.
      expect(okReply).not.toHaveProperty('providerLogin');
      lines.length = 0;
      // An explicit --caps naming no provider lane skips the sign-in probe
      // entirely: providerStates is never consulted and the reply carries
      // no providerSignIn.
      const states = vi.fn(() => [claudeFailed]);
      expect(await cmdNodeFleet('join', ['--node', 'm-caps', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: version, providerStates: states, installedClis: () => [] })).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.providerSignIn).toBeUndefined();
      expect(reply).not.toHaveProperty('providerLogin');
      expect(reply.autoCaps).toBeUndefined();
      expect(states).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it('names a signed-out provider an explicit --caps advertises, with the login fix and no re-join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const codexFailed: ProviderProbe = { provider: 'codex', binary: '/opt/homebrew/bin/codex', signIn: 'failed' };
      const deps = {
        store, phmVersion: version, providerStates: () => [codexFailed, claudeAbsent],
        cliBinaryDeps: { executable: () => true },
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-explicit-json', '--owner', 'acme', '--caps', 'codex', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      // The cap is already advertised, so the verdict names the gap without
      // pretending the lane is missing — the fix is the login itself. The
      // unclaimed claude absent verdict rides along with its re-join hint.
      expect(reply.caps).toEqual(['codex', 'phm-9.9.9']);
      expect(reply.providerSignIn).toEqual({ codex: 'signed-out', claude: 'absent' });
      // The advertised codex's signed-out verdict gets its login command;
      // the unclaimed claude absent verdict needs the install first, so it
      // earns no providerLogin entry — the same boundary status draws.
      expect(reply.providerLogin).toEqual({ codex: 'codex login' });
      expect(reply.autoCaps).toBeUndefined();
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-explicit-text', '--owner', 'acme', '--caps', 'codex'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('codex is installed but not signed in');
      expect(text).toContain('`codex login`');
      expect(text).toContain('jobs that need it will fail until it signs in');
      expect(text).toContain('claude is not installed on this machine');
      expect(text).toContain('re-join with --caps naming it');
      // The advertised lane's fix is the login itself — the text must not
      // tell the operator to join again to advertise it.
      expect(text).not.toContain('join again so its lane is advertised');
    } finally { vi.restoreAllMocks(); }
  });

  it('pays the provider check for a provider pack cap and names an unclaimed broken provider with the re-join hint', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps pack:codex-file executes codex, so the sign-in probe runs; the
      // probe also reports claude signed-out — a provider the advertisement
      // does not claim — which keeps the re-join hint instead of the
      // already-advertised wording.
      const deps = {
        store, phmVersion: version,
        providerStates: () => [codexOk, claudeFailed],
        cliBinaryDeps: { executable: () => true },
      };
      expect(await cmdNodeFleet('join', ['--node', 'm-pack', '--owner', 'acme', '--caps', 'pack:codex-file', '--json'], deps)).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.providerSignIn).toEqual({ claude: 'signed-out' });
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-pack-text', '--owner', 'acme', '--caps', 'pack:codex-file'], deps)).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('claude is installed but not signed in');
      expect(text).toContain('re-join with --caps naming it to advertise its lane');
    } finally { vi.restoreAllMocks(); }
  });

  it('names an unclaimed absent provider on an explicit --caps with the re-join hint, but keeps a claimed one with unverifiedCliCaps', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps codex claims only codex: claude's absent verdict is a lane the
      // advertisement does not cover, so it reports under providerSignIn with
      // the same re-join hint a signed-out unclaimed provider gets.
      const states = vi.fn(() => [codexOk, claudeAbsent]);
      expect(await cmdNodeFleet('join', ['--node', 'm-explicit-ok', '--owner', 'acme', '--caps', 'codex', '--json'],
        { store, phmVersion: version, providerStates: states, cliBinaryDeps: { executable: () => true } })).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.providerSignIn).toEqual({ claude: 'absent' });
      // An 'absent'-only map earns no providerLogin: the missing binary needs
      // the install before any login command can run — the same boundary
      // contributor status draws, so the field stays absent rather than
      // naming a fix that cannot work yet.
      expect(reply).not.toHaveProperty('providerLogin');
      expect(states).toHaveBeenCalledTimes(1);
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-explicit-absent-text', '--owner', 'acme', '--caps', 'codex'],
        { store, phmVersion: version, providerStates: states, cliBinaryDeps: { executable: () => true } })).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('claude is not installed on this machine');
      expect(text).toContain('`claude auth login`');
      expect(text).toContain('re-join with --caps naming it');
      // --caps claude claims the absent provider itself: unverifiedCliCaps
      // already names the missing binary, so providerSignIn stays silent —
      // one fact, one line.
      lines.length = 0;
      expect(await cmdNodeFleet('join', ['--node', 'm-explicit-claimed', '--owner', 'acme', '--caps', 'claude', '--json'],
        { store, phmVersion: version, providerStates: () => [claudeAbsent],
          cliBinaryDeps: { executable: () => false } })).toBe(0);
      const claimed = JSON.parse(lines.at(-1)!);
      expect(claimed.providerSignIn).toBeUndefined();
      expect(claimed.unverifiedCaps).toEqual(['claude']);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the stubbed-machine boundary: providerLanes injected without providerStates runs no real probe', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // providerLanes marks the machine probe as stubbed; with no
      // providerStates seam the explicit provider --caps join must not fall
      // through to the real probeProviderStates (which would spawn binaries).
      expect(await cmdNodeFleet('join', ['--node', 'm-stubbed', '--owner', 'acme', '--caps', 'codex', '--json'],
        { store, phmVersion: version, providerLanes: () => [],
          cliBinaryDeps: { executable: () => true } })).toBe(0);
      const reply = JSON.parse(lines.at(-1)!);
      expect(reply.providerSignIn).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });
});
