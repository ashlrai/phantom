/**
 * `phm node join --caps` spelling suggestions: capability names are an open
 * namespace, so a custom name is a legitimate lane — but a name that
 * near-misses a known lane (`gkemini` for `gemini`) advertises a capability
 * no job requires and the node silently takes no work for the lane the
 * operator intended. The join now maps each such cap to its likely spelling
 * under `capSuggestions` — advice only: the join stands as typed, exact
 * known spellings, short prefixes (`code` for `codex`), version stamps and
 * ambiguous near-ties never appear, and a bare join's machine-detected caps
 * are never checked because they cannot be mistyped.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import { capSpellSuggestions } from '../src/core/drive/nodes/cap-suggest.js';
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

describe('capSpellSuggestions', () => {
  it('names the known lane spelling each near-miss cap most likely meant', () => {
    expect(capSpellSuggestions(['gkemini'])).toEqual({ gkemini: 'gemini' });
    expect(capSpellSuggestions(['codx'])).toEqual({ codx: 'codex' });
    expect(capSpellSuggestions(['claud'])).toEqual({ claud: 'claude' });
    expect(capSpellSuggestions(['opencde'])).toEqual({ opencde: 'opencode' });
    expect(capSpellSuggestions(['omx'])).toEqual({ omx: 'omlx' });
    expect(capSpellSuggestions(['ghh'])).toEqual({ ghh: 'gh' });
    expect(capSpellSuggestions(['ashlr-code'])).toEqual({ 'ashlr-code': 'ashlrcode' });
    // A provider pack cap near-miss resolves to the pack's own spelling.
    expect(capSpellSuggestions(['pack:codx-file'])).toEqual({ 'pack:codx-file': 'pack:codex-file' });
    // Several suspects map independently; unrelated caps stay out.
    expect(capSpellSuggestions(['gkemini', 'codx', 'build'])).toEqual({ gkemini: 'gemini', codx: 'codex' });
  });

  it('never suggests for exact known spellings, version stamps or custom names', () => {
    expect(capSpellSuggestions([
      'codex', 'claude', 'gh', 'aider', 'gemini', 'copilot', 'cursor', 'devin', 'droid',
      'goose', 'grok', 'hermes', 'opencode', 'pi', 'aw', 'ashlrcode', 'cline',
      'omlx', 'omlx-fast', 'omlx-work', 'omlx-frontier',
      'pack:codex-file', 'pack:codex-worktree', 'pack:claude-file', 'pack:claude-worktree',
    ])).toEqual({});
    expect(capSpellSuggestions(['phm-9.9.9', 'phm-1.2.3'])).toEqual({});
    // Open-namespace names carry no canonical spelling to correct toward:
    // build lanes, runner packs, secrets references and plain custom caps.
    expect(capSpellSuggestions([
      'build', 'custom-lane', 'shell-check', 'pack:shell-check', 'secrets:deploy_key',
      'backend', 'deploy', 'worker', 'runner', 'agent', 'models', 'xcode',
    ])).toEqual({});
  });

  it('leaves short strict prefixes alone as plausible abbreviations', () => {
    // `code`, `droi`, `goos` and `oml` prefix a known name but read as
    // intentional short forms at four characters or fewer; the longer
    // truncations `claud`/`gemin` still earn suggestions (covered above).
    expect(capSpellSuggestions(['code', 'droi', 'goos', 'oml'])).toEqual({});
  });

  it('suggests nothing when two known names are equally close', () => {
    // Every cap below either matches a known name exactly or sits further
    // than its edit-distance limit from all of them — the conservative side
    // of "unknown stays unknown".
    expect(capSpellSuggestions(['comms', 'light', 'local', 'model', 'gogle', 'go'])).toEqual({});
  });
});

describe('standalone join cap spelling suggestions', () => {
  it('reports capSuggestions on an explicit --caps near-miss without refusing the join', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // --caps gkemini advertises a lane no job requires; the join still
      // succeeds — the suggestion names the likely spelling, it does not
      // block or rewrite the advertisement.
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,gkemini', '--json'],
        { store, phmVersion: () => '9.9.9', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ command: 'join', capSuggestions: { gkemini: 'gemini' } });
      // The advertised caps are unchanged — open namespace, join stands.
      expect(out.caps).toEqual(['build', 'gkemini', 'phm-9.9.9']);
      expect(store.state.nodes.find(n => n.nodeId === 'laptop')!.caps).toEqual(['build', 'gkemini', 'phm-9.9.9']);
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the misspelling line and the leave+rejoin fix in text mode', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'gkemini,codx'],
        { store, phmVersion: () => null, providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false } });
      expect(code).toBe(0);
      const text = lines.at(-1)!;
      expect(text).toContain("'gkemini' looks like 'gemini'");
      expect(text).toContain("'codx' looks like 'codex'");
      expect(text).toContain('capability names are open');
      // The fix names the leave that ends the live session and a re-join
      // carrying the corrected caps — version stamp re-derives, so it is
      // absent from the hint.
      expect(text).toContain('phm node leave --node laptop --session 1');
      expect(text).toContain('--caps codex,gemini');
      expect(text).toContain('--watch');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent when every advertised cap is a known spelling or a custom name', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join',
        ['--node', 'laptop', '--owner', 'acme', '--caps', 'build,codex,gh', '--json'],
        { store, phmVersion: () => null, probeAuth: () => 'ok', providerStates: () => [],
          cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } });
      expect(code).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).not.toHaveProperty('capSuggestions');
    } finally { vi.restoreAllMocks(); }
  });

  it('does not run the check on a bare join — machine-detected caps cannot be mistyped', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const code = await cmdNodeFleet('join', ['--node', 'laptop', '--owner', 'acme', '--json'],
        { store, phmVersion: () => null, providerLanes: () => ['codex'],
          cliBinaryDeps: { executable: () => { throw new Error('the cap check must not run on a bare join'); } } });
      expect(code).toBe(0);
      const out = JSON.parse(lines.at(-1)!);
      expect(out).toMatchObject({ autoCaps: ['codex'], caps: ['codex'] });
      expect(out).not.toHaveProperty('capSuggestions');
    } finally { vi.restoreAllMocks(); }
  });
});
