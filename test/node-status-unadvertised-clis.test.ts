/**
 * `phm node status`/`list` name installed agent CLIs the node's advertised
 * caps do not cover.
 *
 * unverified-caps names the inverse — an advertised cap with no binary —
 * but caps are join-time state in both directions: a CLI installed after
 * the join leaves real capacity unadvertised while `phm nodes doctor` and
 * contributor status already name it. Status re-reads the same
 * installedAgentClis probe the bare join pays (deps.installedClis, else the
 * file-presence check over cliBinaryDeps; an injected providerLanes means
 * the machine probe is stubbed) and prints `installed-clis=<names>` on the
 * node's line with the leave+rejoin (live) or join --watch (expired) that
 * folds them into --caps beside the whole advertised profile. Text only:
 * the --json view stays the scope-filtered projection.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderBinaryDeps } from '../src/core/drive/nodes/provider-binary.js';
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

/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';
/** Binary presence answer per path suffix: only the named CLIs "exist". */
const binaries = (...names: string[]): ProviderBinaryDeps => ({
  home: '/nonexistent-home', execPath: '/nonexistent/node',
  executable: path => names.some(name => path.endsWith(`/${name}`)),
});

describe('status/list installed-but-unadvertised CLIs', () => {
  it('names installed CLIs an expired node does not advertise, with the rejoin that adds them', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => ['cursor', 'devin'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      // Past the node TTL with no beat: the record is expired.
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('installed-clis=cursor,devin');
      // The fix is the rejoin with the missing names folded into --caps —
      // the version stamp join re-derives stays out, the advertised lanes
      // stay in — and it supersedes the narrower ` — rejoin:` hint rather
      // than printing a second join that differs only in the caps list.
      expect(line).toContain('rejoin advertising them: phm node join --node a --owner acme --caps build,cursor,devin --watch');
      expect(line).not.toContain(' — rejoin:');
    } finally { vi.restoreAllMocks(); }
  });

  it('gives a live node the leave+rejoin pair caps are join-time state for', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, installedClis: () => ['cursor', 'devin'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      const session = (JSON.parse(lines.at(-1)!) as { session: number }).session;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('live');
      expect(line).toContain('installed-clis=cursor,devin');
      expect(line).toContain(
        `leave and rejoin advertising them: phm node leave --node a --session ${session}; then rejoin with: phm node join --node a --owner acme --caps build,cursor,devin --watch`);
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps every advertised lane and owner scope in the rejoin keep-set', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => ['cursor'] };
      // Joined under two scopes; a single-scope status must still restore
      // both — the view's owners are filtered to the requested scope, so
      // the fix reads the record's full set.
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme,other', '--caps', 'codex,custom-lane', '--json'], deps)).toBe(0);
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('installed-clis=cursor');
      expect(line).toContain('--owner acme,other');
      expect(line).toContain('--caps codex,custom-lane,cursor');
    } finally { vi.restoreAllMocks(); }
  });

  it('folds fenced capsNeeded into the same rejoin, like the expired hint does', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => ['cursor'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      // A queued job requiring a cap the node lacks fences on caps — the
      // rejoin that adds the installed CLI can pick the work up too.
      expect(await cmdNodeFleet('enqueue', ['--job', 'j1', '--owner', 'acme', '--requires', 'aider'], deps)).toBe(0);
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('installed-clis=cursor');
      expect(line).toContain('--caps build,cursor,aider');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays quiet when every installed CLI is already advertised', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, installedClis: () => ['cursor', 'devin'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build,cursor,devin', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('caps=build,cursor,devin');
      expect(line).not.toContain('installed-clis');
    } finally { vi.restoreAllMocks(); }
  });

  it('reads the real file-presence probe through cliBinaryDeps when no seam is injected', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version,
        // Only cursor-agent "exists" at an allowlisted path: installedAgentClis
        // resolves it to the cursor cap, devin stays absent.
        cliBinaryDeps: binaries('cursor-agent') };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const line = nodeLine(lines.at(-1)!, 'a');
      expect(line).toContain('installed-clis=cursor');
      expect(line).toContain('--caps build,cursor');
      expect(line).not.toContain('devin');
    } finally { vi.restoreAllMocks(); }
  });

  it('treats an injected providerLanes as a stubbed machine probe — no installed list', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, providerLanes: () => [] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'a')).not.toContain('installed-clis');
    } finally { vi.restoreAllMocks(); }
  });

  it('skips a pool witness store — member nodes advertise caps their own machines set', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => ['cursor', 'devin'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      // This machine's CLIs say nothing about a pool witness's member nodes.
      store.state.pool = { primary: 'primary-mac', backup: 'backup-mac', active: 'primary', epoch: 1, heartbeatAt: now };
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'a')).not.toContain('installed-clis');
    } finally { vi.restoreAllMocks(); }
  });

  it('annotates on list the same way and leaves the --json view pure', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      const deps = { store, now: () => now, phmVersion: version, installedClis: () => ['cursor', 'devin'] };
      expect(await cmdNodeFleet('join', ['--node', 'a', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      now += 60_000;
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'a')).toContain('installed-clis=cursor,devin');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!) as { nodes: { caps: string[] }[] };
      expect(parsed.nodes[0]!.caps).toContain('build');
      expect(JSON.stringify(parsed)).not.toContain('installed-clis');
      expect(JSON.stringify(parsed)).not.toContain('unadvertised');
    } finally { vi.restoreAllMocks(); }
  });
});
