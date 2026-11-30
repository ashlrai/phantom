/**
 * `phm node join --caps` unverified-CLI honesty: an explicit --caps is the
 * operator's manual advertisement — the sign-in probe a bare join pays
 * already required each lane's binary, so only a hand-written cap list can
 * name an agent CLI this machine does not have. The join now checks file
 * presence at the allowlisted install locations for every advertised cap
 * that names a known agent CLI (codex, claude and the community harnesses)
 * and names the ones it cannot find under `unverifiedCaps` — jobs requiring
 * them would route here and cannot run. Presence only: a miss warns, it
 * never refuses the join, and a hit still says nothing about sign-in.
 */
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { unverifiedCliCaps } from '../src/core/drive/nodes/provider-binary.js';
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

describe('unverifiedCliCaps', () => {
  it('names advertised caps whose agent CLI has no binary, sorted and deduped', () => {
    // Presence answers per allowlisted path: aider and cursor-agent exist,
    // codex and gemini do not. Non-CLI caps are never checked — a runner-
    // declared pack name like pack:shell-check carries no provider CLI claim.
    const missing = unverifiedCliCaps(
      ['gemini', 'build', 'codex', 'aider', 'cursor', 'gh', 'pack:shell-check', 'phm-9.9.9', 'gemini'],
      { home: '/nonexistent-home', execPath: '/nonexistent/node',
        executable: path => ['aider', 'cursor-agent'].includes(basename(path)) });
    expect(missing).toEqual(['codex', 'gemini']);
  });

  it('checks provider-suffixed pack caps against the provider binary they execute', () => {
    // pack:codex-file / pack:claude-worktree run the provider's own CLI on the
    // job, so a missing provider binary leaves the pack cap unverifiable the
    // same way the lane cap is. Other pack:* names stay runner-declared.
    const deps = { home: '/nonexistent-home', execPath: '/nonexistent/node',
      executable: (path: string) => basename(path) === 'codex' };
    expect(unverifiedCliCaps(
      ['pack:codex-file', 'pack:codex-worktree', 'pack:claude-file', 'pack:claude-worktree', 'pack:shell-check'], deps))
      .toEqual(['pack:claude-file', 'pack:claude-worktree']);
    expect(unverifiedCliCaps(['pack:codex-file'], deps)).toEqual([]);
    expect(unverifiedCliCaps(['pack:codex-file'], { ...deps, executable: () => false }))
      .toEqual(['pack:codex-file']);
  });

  it('resolves community caps through their candidate bin names', () => {
    // The cursor cap's CLI binary is cursor-agent, not cursor: a hit on the
    // bin name verifies the cap.
    expect(unverifiedCliCaps(['cursor'], {
      home: '/nonexistent-home', execPath: '/nonexistent/node',
      executable: path => basename(path) === 'cursor-agent',
    })).toEqual([]);
    expect(unverifiedCliCaps(['cursor'], {
      home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false,
    })).toEqual(['cursor']);
  });

  it('checks codex and claude through the provider allowlist', () => {
    expect(unverifiedCliCaps(['codex', 'claude'], {
      home: '/nonexistent-home', execPath: '/nonexistent/node',
      executable: path => basename(path) === 'codex',
    })).toEqual(['claude']);
  });

  it('counts a Windows npm shim for community caps but still flags provider caps it cannot exec', () => {
    // A Windows `npm i -g` lands in %APPDATA%\npm as name/name.cmd/name.ps1.
    // Community caps are routing tags Phantom never spawns, so the .cmd
    // spelling verifies aider. Provider caps gate lanes Phantom itself
    // spawns with shell:false — a .cmd shim can never run codex-file jobs —
    // so codex stays unverified even though the CLI is installed.
    const deps = { home: '/c/Users/dev', execPath: '/nonexistent/node' };
    expect(unverifiedCliCaps(['aider'], { ...deps,
      executable: path => path === '/c/Users/dev/AppData/Roaming/npm/aider.cmd' })).toEqual([]);
    expect(unverifiedCliCaps(['codex'], { ...deps,
      executable: path => path === '/c/Users/dev/AppData/Roaming/npm/codex.cmd' })).toEqual(['codex']);
    expect(unverifiedCliCaps(['codex'], { ...deps, executable: () => false })).toEqual(['codex']);
  });

  it('verifies a cap whose CLI sits at its documented install location', () => {
    // opencode's installer uses ~/.opencode/bin, outside the original
    // allowlist — an installed CLI must not read as unverified.
    expect(unverifiedCliCaps(['opencode'], {
      home: '/Users/air', execPath: '/nonexistent/node',
      executable: path => path === join('/Users/air', '.opencode', 'bin', 'opencode'),
    })).toEqual([]);
  });

  it('uses Windows shims for community caps only', () => {
    const shims = [String.raw`C:\Users\dev\AppData\Roaming\npm\aider.cmd`,
      String.raw`C:\Users\dev\AppData\Roaming\npm\codex.cmd`];
    expect(unverifiedCliCaps(['aider', 'codex'], {
      home: String.raw`C:\Users\dev`, platform: 'win32', execPath: '/nonexistent/node',
      executable: path => shims.includes(path),
    })).toEqual(['codex']);
  });

  it('returns an empty list when every named CLI is present or no cap names one', () => {
    expect(unverifiedCliCaps(['codex', 'aider'], {
      home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true,
    })).toEqual([]);
    expect(unverifiedCliCaps(['build', 'gh', 'omlx', 'local-model', 'custom-lane'], {
      home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false,
    })).toEqual([]);
  });
});

describe('standalone join unverified advertised caps', () => {
  it('names explicit --caps agent CLIs with no binary under unverifiedCaps without refusing the join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // The false-advertisement case: --caps codex on a machine with no codex
      // binary. The join still succeeds — the warning names the cap, it does
      // not block it — and the recorded advertisement is unchanged.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,codex,gemini', '--json'],
        { store, phmVersion: () => '9.9.9',
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', unverifiedCaps: ['codex', 'gemini'] });
      // The version cap merges in but is not a CLI claim, so it is never flagged.
      expect(out.caps).toEqual(['build', 'codex', 'gemini', 'phm-9.9.9']);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'codex', 'gemini', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('flags a provider-suffixed pack cap whose provider CLI is missing', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps pack:codex-file claims the codex-file pack, which runs `codex
      // exec` — with no codex binary the pack cannot execute, so the join
      // names it beside the lane caps it cannot back.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'codex,pack:codex-file,pack:shell-check', '--json'],
        { store, phmVersion: () => null,
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out.unverifiedCaps).toEqual(['codex', 'pack:codex-file']);
      // pack:shell-check is runner-declared, not a provider pack — never flagged.
      expect(out.caps).toContain('pack:shell-check');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when every advertised CLI cap has a binary', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,codex,aider', '--json'],
        { store, phmVersion: () => null,
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('unverifiedCaps');
    } finally { vi.restoreAllMocks(); }
  });

  it('never checks caps that name no agent CLI', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // build, gh and custom names carry no CLI claim: even with every
      // binary "absent" the field stays out of the reply. gh keeps its own
      // auth verdict path instead.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gh,custom-lane', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'ok',
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).not.toHaveProperty('unverifiedCaps');
      expect(out.ghAuth).toBe('ok');
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the warning in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'codex'],
        { store, phmVersion: () => null,
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain('Advertised caps with no agent CLI found on this machine: codex');
      expect(text).toContain('jobs that require them will route here and cannot run');
    } finally { vi.restoreAllMocks(); }
  });

  it('does not run the check on a bare join — sign-in lanes already required their binaries', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // providerLanes is the bare-join probe seam: its lanes are treated as
      // sign-in verified, so the CLI-presence check must not run at all —
      // the executable seam throws if it is consulted.
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => ['codex'],
          cliBinaryDeps: { executable: () => { throw new Error('the CLI check must not run on a bare join'); } } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ autoCaps: ['codex'], caps: ['codex'] });
      expect(out).not.toHaveProperty('unverifiedCaps');
    } finally { vi.restoreAllMocks(); }
  });
});
