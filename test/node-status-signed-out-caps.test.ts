/**
 * `phm node status`/`list` re-check advertised provider lanes' sign-in live.
 *
 * The join's `providerSignIn` reply is a one-shot field — caps are frozen at
 * join and no beat re-probes a provider's sign-in — so a node that joined
 * while codex/claude was signed in keeps the lane advertised after the CLI
 * signs out or its token dies, and jobs requiring it route here and fail at
 * run time: the same dishonest-capacity class `unverified-caps=` names for a
 * missing binary. Status re-runs the provider's own exit-code-only status
 * check (the same probeProviderStates the join and contributor status pay,
 * narrowed to the providers the advertised caps name) and tags the node's
 * line `signed-out-caps=<cap>` plus each dead sign-in's login fix — the fix
 * is the provider's own login on this machine, after which the advertised
 * caps serve again without re-joining. 'ok' serves, 'unknown' is a check
 * that could not complete and 'absent' is the missing-binary case
 * unverified-caps already names, so none of them mark. Text only: the
 * --json view stays the scope-filtered projection.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderBinaryDeps } from '../src/core/drive/nodes/provider-binary.js';
import type { ProviderProbe, ProviderSignIn } from '../src/core/drive/nodes/worker.js';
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

/** Binary presence answer per path suffix: the named CLIs "exist". */
const binaries = (...names: string[]): ProviderBinaryDeps => ({
  home: '/nonexistent-home', execPath: '/nonexistent/node',
  executable: path => names.some(name => path.endsWith(`/${name}`)),
});
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';

const codexFailed: ProviderProbe = { provider: 'codex', binary: '/opt/homebrew/bin/codex', signIn: 'failed' };
const claudeOk: ProviderProbe = { provider: 'claude', binary: '/opt/homebrew/bin/claude', signIn: 'ok' };

describe('status/list signed-out advertised provider caps', () => {
  it('names the caps a dead provider sign-in strands, per node, with the login fix', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: binaries('codex', 'claude', 'aider'),
        providerStates: () => [codexFailed, claudeOk] };
      // node-a advertises codex plus its provider pack cap; node-b advertises
      // only claude (signed in); node-c advertises a community CLI and a
      // custom cap — no provider binary, so no sign-in can strand them.
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'codex,pack:codex-file,build', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('join', ['--node', 'b', '--owner', 'acme', '--caps', 'claude,build', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('join', ['--node', 'c', '--owner', 'acme', '--caps', 'aider,custom-lane', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      const a = nodeLine(text, 'a');
      expect(a).toContain('signed-out-caps=codex,pack:codex-file');
      expect(a).toContain('codex is not signed in — run `codex login` here');
      expect(a).toContain('serve again without re-joining');
      const b = nodeLine(text, 'b');
      expect(b).toContain('caps=');
      expect(b).not.toContain('signed-out-caps');
      const c = nodeLine(text, 'c');
      expect(c).not.toContain('signed-out-caps');
      expect(c).not.toContain('unverified-caps');
    } finally { vi.restoreAllMocks(); }
  });

  it('names every dead provider\'s login command when both sign-ins failed', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const both: ProviderProbe[] = [
        { provider: 'codex', binary: '/opt/homebrew/bin/codex', signIn: 'failed' },
        { provider: 'claude', binary: '/opt/homebrew/bin/claude', signIn: 'failed' },
      ];
      const deps = { store, phmVersion: version, cliBinaryDeps: binaries('codex', 'claude'),
        providerStates: () => both };
      expect(await cmdNodeFleet('join', ['--node', 'both', '--owner', 'acme', '--caps', 'codex,claude,build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'both');
      expect(line).toContain('signed-out-caps=claude,codex');
      expect(line).toContain('claude auth login');
      expect(line).toContain('codex login');
    } finally { vi.restoreAllMocks(); }
  });

  it('re-checks live: a sign-in that recovers stops flagging, one that dies starts — and unknown/absent never mark', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let signIn: ProviderSignIn = 'ok';
      const deps = { store, phmVersion: version, cliBinaryDeps: binaries('codex'),
        providerStates: (): ProviderProbe[] => [{ provider: 'codex', binary: '/opt/homebrew/bin/codex', signIn }] };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'codex,build', '--json'], deps)).toBe(0);
      lines.length = 0;
      // Signed in at status time: nothing to flag.
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'n')).not.toContain('signed-out-caps');
      // The provider signs out after the join: the same advertised cap flags.
      signIn = 'failed';
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'n')).toContain('signed-out-caps=codex');
      // A check that could not complete is never a verdict — the flag clears.
      signIn = 'unknown';
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'n')).not.toContain('signed-out-caps');
      // 'absent' means no binary resolved — the missing-binary case
      // unverified-caps names, never a sign-in verdict.
      signIn = 'absent';
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'n')).not.toContain('signed-out-caps');
    } finally { vi.restoreAllMocks(); }
  });

  it('never pays the provider probe when no advertised cap names one', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: binaries(),
        providerStates: () => { throw new Error('the provider probe must not run'); } };
      expect(await cmdNodeFleet('join', ['--node', 'w', '--owner', 'acme', '--caps', 'build,custom-lane', '--json'],
        { store, phmVersion: version, cliBinaryDeps: binaries() })).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'w')).not.toContain('signed-out-caps');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json view as the pure scope-filtered projection', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: binaries('codex'),
        providerStates: () => [codexFailed, claudeOk] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'codex,build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.nodes[0].caps).toContain('codex');
      expect(JSON.stringify(parsed)).not.toContain('signed-out');
      expect(JSON.stringify(parsed)).not.toContain('signedOut');
    } finally { vi.restoreAllMocks(); }
  });
});
