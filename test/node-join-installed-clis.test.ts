/**
 * `phm node join` installed-CLI candidates: a bare join's sign-in probe covers
 * only codex, claude and gh, so a community member whose agent CLIs are aider,
 * gemini or the other measured harnesses used to join with no lanes and no
 * hint that --caps takes those names. The join now also probes which community
 * agent CLI binaries are installed — file presence at allowlisted paths only,
 * never an execution, a sign-in check or a credential read — and names them in
 * the reply as --caps candidates. "Installed" is never advertised as a lane:
 * the caps list stays exactly what the sign-in probe (or an explicit --caps)
 * produced.
 */
import { basename, join, win32 } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { COMMUNITY_CLI_CANDIDATES, installedAgentClis } from '../src/core/drive/nodes/provider-binary.js';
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

describe('installedAgentClis', () => {
  it('names the cap of every candidate CLI whose binary is present', () => {
    // File presence only: the executable seam sees allowlisted paths and
    // answers for two of them — aider directly, cursor through its
    // cursor-agent binary name.
    const found = installedAgentClis({
      home: '/nonexistent-home', execPath: '/nonexistent/node',
      executable: path => ['aider', 'cursor-agent'].includes(basename(path)),
    });
    expect(found).toEqual(['aider', 'cursor']);
  });

  it('maps both ashlrcode install names to the one ashlrcode cap', () => {
    for (const bin of ['ac', 'ashlrcode']) {
      expect(installedAgentClis({
        home: '/nonexistent-home', execPath: '/nonexistent/node',
        executable: path => basename(path) === bin,
      })).toEqual(['ashlrcode']);
    }
  });

  it('covers every cloud-cli harness the capacity measurement knows except the sign-in-probed and opt-in lanes', () => {
    // With every candidate path "present" the probe returns the full list —
    // and the list must never grow codex/claude (the sign-in probe owns those
    // lanes) or local-model (local-lanes.json owns that opt-in).
    const found = installedAgentClis({ home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true });
    expect(found).toEqual(COMMUNITY_CLI_CANDIDATES.map(c => c.cap));
    expect(found).not.toContain('codex');
    expect(found).not.toContain('claude');
    expect(found).not.toContain('local-model');
  });

  it('reports an empty list when no candidate binary is installed', () => {
    expect(installedAgentClis({ home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false })).toEqual([]);
  });

  it('finds community CLIs at the install locations their own installers use', () => {
    // opencode's install script drops the binary in ~/.opencode/bin and a
    // `pnpm add -g` CLI lands in pnpm's global bin — outside the original
    // allowlist, where an installed CLI read as missing.
    const deps = { home: '/Users/air', execPath: '/nonexistent/node' };
    expect(installedAgentClis({ ...deps, executable: path => path === join(deps.home, '.opencode', 'bin', 'opencode') }))
      .toEqual(['opencode']);
    expect(installedAgentClis({ ...deps, executable: path => path === join(deps.home, 'Library', 'pnpm', 'bin', 'gemini') }))
      .toEqual(['gemini']);
    expect(installedAgentClis({ ...deps, executable: path => path === join(deps.home, '.local', 'share', 'pnpm', 'copilot') }))
      .toEqual(['copilot']);
    expect(installedAgentClis({ home: '/home/dev', execPath: '/nonexistent/node',
      executable: path => path === join('/home/dev', '.cargo', 'bin', 'goose') })).toEqual(['goose']);
  });

  it.each([
    ['aider', String.raw`AppData\Roaming\npm\aider.cmd`],
    ['gemini', String.raw`AppData\Local\pnpm\gemini.cmd`],
    ['opencode', String.raw`AppData\Local\mise\shims\opencode.exe`],
    ['droid', String.raw`scoop\shims\droid.exe`],
    ['copilot', String.raw`AppData\Local\Programs\copilot.exe`],
    ['cline', String.raw`AppData\Local\Volta\bin\cline.exe`],
  ])('finds the %s CLI at its Windows per-user install location', (cap, installPath) => {
    const home = String.raw`C:\Users\dev`;
    const expected = win32.join(home, installPath);
    expect(installedAgentClis({ home, platform: 'win32', execPath: '/nonexistent/node',
      executable: path => path === expected })).toEqual([cap]);
  });

  it('finds Windows installs at the npm, Scoop, WinGet and Chocolatey locations with PATHEXT spellings', () => {
    // A Windows npm global install drops `aider`, `aider.cmd` and `aider.ps1`
    // in %APPDATA%\npm — none of which the POSIX allowlist ever named, so an
    // installed CLI read as absent. The presence probe counts every
    // executable spelling; only the exact path matters, never a PATH lookup.
    const deps = { home: '/c/Users/dev', execPath: '/nonexistent/node' };
    expect(installedAgentClis({ ...deps, executable: path => path === '/c/Users/dev/AppData/Roaming/npm/aider.cmd' }))
      .toEqual(['aider']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/c/Users/dev/AppData/Roaming/npm/gemini.ps1' }))
      .toEqual(['gemini']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/c/Users/dev/scoop/shims/goose.exe' }))
      .toEqual(['goose']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/c/Users/dev/AppData/Local/Microsoft/WinGet/Links/cline.exe' }))
      .toEqual(['cline']);
    // Chocolatey's machine-wide bin joins only on Windows; the C:\ literal
    // self-filters off Windows, so this path never resolves on POSIX CI.
    expect(installedAgentClis({ ...deps, executable: path => path === 'C:\\ProgramData\\chocolatey\\bin\\copilot.exe' }))
      .toEqual([]);
  });
});

describe('standalone join installed-CLI candidates', () => {
  it('names installed community CLIs in the reply without advertising them as caps', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // The community-member case: no codex/claude/gh sign-ins, but aider and
      // gemini binaries installed. The reply names them as --caps candidates;
      // the advertised caps stay the version cap alone until the operator
      // passes --caps.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => [], installedClis: () => ['aider', 'gemini'] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', autoCaps: [], installedClis: ['aider', 'gemini'], caps: ['phm-9.9.9'] });
      // capsHint is the --caps value that advertises the installed CLIs; with
      // no sign-in lanes it is just the installed set, sorted.
      expect(out['capsHint']).toBe('aider,gemini');
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('names the union of sign-in lanes and installed CLIs as capsHint in --json', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // A member signed in to codex who also has aider installed: the hint
      // keeps the sign-in lane so a re-join does not silently drop it — the
      // same union the text renderer prints as the suggested --caps.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => '9.9.9', providerLanes: () => ['codex'], installedClis: () => ['aider'] });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ autoCaps: ['codex'], installedClis: ['aider'] });
      expect(out['capsHint']).toBe('aider,codex');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the installed-CLI names alongside the sign-in lanes in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => ['codex'], installedClis: () => ['aider'] });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain("Caps auto-detected from this machine's sign-ins: codex.");
      expect(text).toContain('Agent CLIs installed on this machine that --caps can advertise: aider.');
      // --caps replaces the whole advertisement, so the suggested command keeps
      // the sign-in lane the bare join already found.
      expect(text).toContain('--caps aider,codex');
    } finally { vi.restoreAllMocks(); }
  });

  it('prints a paste-ready re-join that keeps the node, owners, caps, slots and --watch', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --slots 4 proves the hint carries the advertised bound through, the
      // same profile-restore rule dropped.restore's command follows; --watch
      // is the standalone keep-alive every join fix on this path names.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--slots', '4'],
        { store, phmVersion: () => null, providerLanes: () => [], installedClis: () => ['aider'] });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('phm node join --node laptop --owner acme --caps aider --slots 4 --watch');
    } finally { vi.restoreAllMocks(); }
  });

  it('does not claim sign-in lanes to keep when the sign-in probe found none', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // The first-run community case: no codex/claude/gh sign-ins, but aider
      // and gemini binaries installed. The suggested --caps is then just the
      // installed set — there are no sign-in lanes to keep, and the sentence
      // must not imply the join advertised some.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme'],
        { store, phmVersion: () => null, providerLanes: () => [], installedClis: () => ['aider', 'gemini'] });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('No codex, claude or gh sign-ins detected');
      expect(text).toContain('Agent CLIs installed on this machine that --caps can advertise: aider, gemini.');
      expect(text).toContain('--caps aider,gemini');
      expect(text).not.toContain('keep the sign-in lanes');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent about installed CLIs when the probe finds none or --caps was explicit', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // An empty probe adds no field: absence already reads as "nothing to name".
      expect(await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => [], installedClis: () => [] })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('installedClis');
      // An explicit --caps is the complete manual advertisement: the installed
      // probe must not run at all.
      expect(await cmdNodeFleet('join', ['--node', 'desktop', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: () => null,
          installedClis: () => { throw new Error('the installed-CLI probe must not run'); } })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('installedClis');
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('autoCaps');
    } finally { vi.restoreAllMocks(); }
  });
});
