/**
 * `phm node status`/`list` re-run the join's cap-spelling check on every
 * read.
 *
 * The join reply's `capSuggestions` warning is a one-shot field — caps are
 * frozen at join and nothing stores the verdict — so a node that joined
 * with a `--caps` near-miss (`claudee` for `claude`, `gkemini` for
 * `gemini`) keeps advertising a lane no job requires while every standing
 * surface reads it ready: the same dishonest-capacity class
 * `unverified-caps=` names for a missing binary and `signed-out-caps=` for
 * a dead sign-in. Status re-runs the same pure vocabulary check
 * (`capSpellSuggestions` — no machine probe, so it is exact for live and
 * expired records alike) and tags the node's line `cap-suggest=<typed>->
 * <suggested>` plus the consequence and the rejoin fix. Exact known
 * spellings, custom names, version stamps and ambiguous near-ties never
 * mark, and the --json view stays the scope-filtered projection.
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

/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
/** The single node line out of a multi-line status render. */
const nodeLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`node ${id} `)) ?? '';

describe('status/list advertised-cap spelling suggestions', () => {
  it('names each misspelled cap\'s likely spelling with the consequence and the rejoin fix', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version };
      // typo joins the typo'd caps the one-shot join warning already named;
      // clean advertises only known and custom names; the version stamp the
      // join adds must never suggest.
      expect(await cmdNodeFleet('join', ['--node', 'typo', '--owner', 'acme', '--caps', 'build,claudee,gkemini', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('join', ['--node', 'clean', '--owner', 'acme', '--caps', 'codex,build,custom-lane', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const text = lines.at(-1)!;
      const typo = nodeLine(text, 'typo');
      expect(typo).toContain('cap-suggest=claudee->claude,gkemini->gemini');
      expect(typo).toContain('a job requiring the corrected name will not route here');
      expect(typo).toContain('rejoin --caps naming it');
      expect(typo).toContain('capability names are open');
      const clean = nodeLine(text, 'clean');
      expect(clean).toContain('caps=');
      expect(clean).not.toContain('cap-suggest');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps flagging an expired node — its profile-restoring rejoin carries the same typo', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      let now = 1_000_000;
      // installedClis pins the machine probe this test does not exercise —
      // status's installed-clis clause would otherwise widen the rejoin
      // hint this test asserts on any host with community CLIs installed.
      const deps = { store, phmVersion: version, now: () => now, installedClis: () => [] as string[] };
      expect(await cmdNodeFleet('join', ['--node', 'old', '--owner', 'acme', '--caps', 'gkemini', '--json'], deps)).toBe(0);
      now += 120_000; // past the 30 s session expiry
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const expired = nodeLine(lines.at(-1)!, 'old');
      expect(expired).toContain('expired');
      expect(expired).toContain('cap-suggest=gkemini->gemini');
      // The rejoin hint restores the stored caps verbatim — the clause is
      // what tells the operator to correct them there.
      expect(expired).toContain('rejoin:');
    } finally { vi.restoreAllMocks(); }
  });

  it('stays silent on exact spellings, short prefixes, custom names and ambiguous near-ties', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      // The caps name known CLIs, providers and gh, so the join/status probes
      // are stubbed the same way the sibling honesty suites stub them — the
      // assertion is about cap-suggest alone.
      const deps = { store, phmVersion: version, probeAuth: () => 'ok' as const,
        providerStates: () => [],
        cliBinaryDeps: { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => true } };
      // Every cap below is a known spelling, an intentional abbreviation, a
      // custom name or an ambiguous near-tie — capSpellSuggestions' own
      // conservative side, re-checked through the standing read. (omlx caps
      // stay out: they would pay the status endpoint probe, which this test
      // does not exercise.)
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme',
        '--caps', 'codex,claude,gh,aider,gemini,copilot,cursor,devin,droid,goose,grok,hermes,opencode,pi,aw,ashlrcode,cline,pack:codex-file,build,custom-lane,code,shell-check,secrets:deploy_key', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(nodeLine(lines.at(-1)!, 'n')).not.toContain('cap-suggest');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json view as the pure scope-filtered projection', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version };
      expect(await cmdNodeFleet('join', ['--node', 'typo', '--owner', 'acme', '--caps', 'claudee', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.nodes[0].caps).toContain('claudee');
      expect(JSON.stringify(parsed)).not.toContain('cap-suggest');
      expect(JSON.stringify(parsed)).not.toContain('capSuggest');
    } finally { vi.restoreAllMocks(); }
  });
});
