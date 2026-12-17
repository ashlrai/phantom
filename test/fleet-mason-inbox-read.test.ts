/**
 * `ashlr fleet mason-inbox` — the fleet spelling of `phm comms inbox
 * read`: the same `readInboxEntries` + `projectInboxRead` projection and
 * `parseInboxReadQuery` grammar `phm comms inbox read`, GET
 * /api/verse/runs/inbox, `fleet_mason_inbox` and
 * `ashlr_comms_mason_inbox` serve through the one shared
 * `src/core/comms/mason-inbox-mcp.ts` adapter, so the surfaces can
 * never disagree. `fleet comms-inbox` is the ranked unified pending
 * view, `fleet inbox` the agent-addressed coordination read and
 * `fleet inbox-acks` the same file's ack state — this verb is the only
 * fleet read that answers "what entries actually sit in MASON-INBOX.md
 * right now".
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout — a bare
 *     `post`/positional included, so the write stays on `phm comms
 *     inbox post`
 *   - --json prints the readCommsMasonInbox document verbatim — the
 *     shared envelope plus sourceState/limit/source/dropped/entries and
 *     the tailTruncated/matched/omitted/omittedUndated coverage flags;
 *     the default prints the same inboxReadFrameLines head and rows the
 *     frame carries
 *   - the flag grammar is the comms spelling's own: value flags
 *     serialize into URLSearchParams for parseInboxReadQuery, the
 *     watch-only flags refuse without --watch and --frame decorates
 *     every emitted snapshot
 *   - --watch streams one document per interval, --new-only emits only
 *     newly-appeared entries by record multiplicity with the
 *     bounded/selectionReduced/recovered observation fields, and a
 *     degraded sample exits 1
 *   - --runs-dir retargets the runs context through the shared dep seam;
 *     absent, the reader keeps its ASHLR_RUNS_DIR-or-~/.ashlr-runs
 *     resolution
 *   - a missing file reports sourceState 'missing' and exits 0, a
 *     degraded one exits 1 — never an invented empty or healthy page
 *
 * Hermetic: every read runs against an injected `read` seam or a seeded
 * MASON-INBOX.md under a mkdtemp runs dir; no real ~/.ashlr-runs is
 * touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdCommsInbox } from '../src/cli/comms-inbox.js';
import { cmdFleetMasonInbox, type FleetMasonInboxDeps } from '../src/cli/fleet-mason-inbox.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import type { CommsMasonInboxResult } from '../src/core/comms/mason-inbox-mcp.js';
import type { InboxEntriesRead } from '../src/core/fleet/mason-inbox.js';

let runsDir: string;
let prevRunsDir: string | undefined;

beforeEach(() => {
  prevRunsDir = process.env.ASHLR_RUNS_DIR;
  runsDir = mkdtempSync(join(tmpdir(), 'fleet-mason-inbox-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (prevRunsDir === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = prevRunsDir;
  rmSync(runsDir, { recursive: true, force: true });
});

/** Seed MASON-INBOX.md exactly as the channel and legacy writers leave it. */
function seed(markdown: string): void {
  mkdirSync(join(runsDir, 'leader'), { recursive: true });
  writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), markdown, 'utf8');
}

const FIXTURE = [
  '## 2026-01-01 09:00 ET (Mason, ops) PRIORITY P1',
  'alpha legacy ops note',
  '',
  '2026-01-01T15:00:00.000Z [src:telegram id:tg-aaa111] beta telegram note',
  '',
  '## 2026-01-01 12:00 ET (Mason, cli) PRIORITY P0',
  'gamma urgent cli note',
  '',
  '2026-01-01T17:30:00.000Z [src:imessage id:im-bbb222] delta imessage note',
  '',
].join('\n');

const readResult = (over: Partial<InboxEntriesRead> = {}): InboxEntriesRead => ({
  sourceState: 'healthy',
  entries: [
    { at: '2026-01-01 12:30', source: 'imessage (im-bbb222)', priority: null, text: 'delta imessage note' },
    { at: '2026-01-01 12:00', source: 'cli', priority: 'P0', text: 'gamma urgent cli note' },
    { at: '2026-01-01 10:00', source: 'telegram (tg-aaa111)', priority: null, text: 'beta telegram note' },
    { at: '2026-01-01 09:00', source: 'ops', priority: 'P1', text: 'alpha legacy ops note' },
  ],
  ...over,
});

/** A deps bundle whose inner read seam returns canned store pages in order. */
function deps(pages: InboxEntriesRead[], over: Partial<FleetMasonInboxDeps> = {}): FleetMasonInboxDeps {
  let calls = 0;
  return {
    read: async () => pages[Math.min(calls++, pages.length - 1)]!,
    signals: { on: () => undefined, off: () => undefined },
    wait: async () => undefined,
    ...over,
  };
}

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetMasonInboxDeps = {}) =>
  capture(() => cmdFleetMasonInbox(args, d));

describe('fleet mason-inbox', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('mason-inbox')).toEqual({
      module: './fleet-mason-inbox.js', exportName: 'cmdFleetMasonInbox' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const d = deps([], { read: async () => { throw new Error('must not run'); } });
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet mason-inbox');
    expect(err).toHaveLength(0);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet mason-inbox');
  });

  it('rejects write-looking and stray tokens as usage — the post verb stays on the comms spelling', async () => {
    for (const args of [['post'], ['post', '--file', 'x'], ['read'], ['extra'], ['--bogus'],
      ['--json', '--json'], ['--source'], ['--source', '--json'], ['--source', 'a', '--source', 'b'],
      ['--limit', '0'], ['--limit', '201'], ['--limit', 'abc'], ['--priority', 'P4'],
      ['--after', 'never'], ['--after', '2026-01-02T00:00:00Z', '--before', '2026-01-01T00:00:00Z'],
      ['--new-only'], ['--interval-ms', '500'], ['--max-samples', '0'], ['--frame', 'bogus'],
      ['--runs-dir'], ['--runs-dir', '--json']]) {
      const { code, out, err } = await fleet([...args, '--json']);
      expect(code, args.join(' ')).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet mason-inbox');
      expect(out).toHaveLength(1);
      expect(JSON.parse(out[0]!)).toMatchObject({
        schemaVersion: 1, command: 'mason-inbox', readOnly: true,
        error: { code: 'usage', fix: 'Run: phm fleet mason-inbox --help' },
      });
    }
  });

  it('keeps usage refusals off stdout without --json', async () => {
    const { code, out, err } = await fleet(['post']);
    expect(code).toBe(2);
    expect(out).toHaveLength(0);
    expect(err.join('\n')).toContain('Usage: ashlr fleet mason-inbox');
  });

  it('prints the readCommsMasonInbox document verbatim under --json', async () => {
    const seen: Array<{ runsDir?: string; limit?: number }> = [];
    const read = async (opts?: { runsDir?: string; limit?: number }) => {
      seen.push(opts ?? {});
      return readResult();
    };
    const { code, out, err } = await fleet(['--json', '--limit', '2'], deps([readResult()], { read }));
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const result = JSON.parse(out[0]!) as CommsMasonInboxResult;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'healthy', limit: 2, source: null,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The projection selects the newest `limit` matches, oldest-first.
    expect(result.entries.map(entry => entry.text)).toEqual(['gamma urgent cli note', 'delta imessage note']);
    expect(result).toMatchObject({ matched: 4, omitted: 2 });
    // The whole bounded tail is always pulled so filters — never the
    // reader's own limit — decide the page.
    expect(seen).toEqual([{ runsDir: undefined, limit: Number.MAX_SAFE_INTEGER }]);
  });

  it('prints the shared frame lines by default — the same head and rows the frame carries', async () => {
    const { code, out, err } = await fleet([], deps([readResult()]));
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toEqual([[
      'comms inbox read sourceState=healthy',
      '[2026-01-01 09:00 ops P1] alpha legacy ops note',
      '[2026-01-01 10:00 telegram (tg-aaa111)] beta telegram note',
      '[2026-01-01 12:00 cli P0] gamma urgent cli note',
      '[2026-01-01 12:30 imessage (im-bbb222)] delta imessage note',
    ].join('\n')]);
  });

  it('passes --runs-dir and the dep runsDir through to the shared reader', async () => {
    const seen: Array<string | undefined> = [];
    const read = async (opts?: { runsDir?: string }) => { seen.push(opts?.runsDir); return readResult(); };
    await fleet(['--runs-dir', '/flag-runs', '--json'], deps([readResult()], { read }));
    await fleet(['--json'], deps([readResult()], { read, runsDir: '/dep-runs' }));
    // The flag wins over the dep default, exactly the fleet-read rule.
    expect(seen).toEqual(['/flag-runs', '/dep-runs']);
  });

  it('reads a seeded MASON-INBOX.md through --runs-dir and matches `phm comms inbox read` entries', async () => {
    seed(FIXTURE);
    process.env.ASHLR_RUNS_DIR = runsDir;
    const fleetJson = await fleet(['--json']);
    const commsJson = await capture(() => cmdCommsInbox(['read', '--json']));
    expect(commsJson.code).toBe(0);
    expect(fleetJson.code).toBe(0);
    const fleetResult = JSON.parse(fleetJson.out[0]!) as CommsMasonInboxResult;
    const commsResult = JSON.parse(commsJson.out[0]!) as { sourceState: string; entries: unknown[] };
    expect(fleetResult.sourceState).toBe(commsResult.sourceState);
    expect(fleetResult.entries).toEqual(commsResult.entries);
    expect(fleetResult.entries.map(entry => entry.text)).toEqual([
      'alpha legacy ops note', 'beta telegram note', 'gamma urgent cli note', 'delta imessage note',
    ]);
    // The dep-seam retarget reads the same file without the env var.
    delete process.env.ASHLR_RUNS_DIR;
    const depJson = await fleet(['--json'], { runsDir });
    expect(JSON.parse(depJson.out[0]!).entries).toEqual(fleetResult.entries);
  });

  it('applies the shared filters — source, contains, priority, id and the RFC3339 window', async () => {
    const { code, out } = await fleet(['--json', '--priority', 'P0', '--contains', 'urgent'], deps([readResult()]));
    expect(code).toBe(0);
    const result = JSON.parse(out[0]!) as CommsMasonInboxResult;
    expect(result.entries.map(entry => entry.text)).toEqual(['gamma urgent cli note']);
    const byId = await fleet(['--json', '--id', 'tg-aaa111'], deps([readResult()]));
    // Entry ids live on the channel records the projection binds to the
    // display source — the injected page carries none, so an honest empty.
    expect((JSON.parse(byId.out[0]!) as CommsMasonInboxResult).entries).toEqual([]);
    const windowed = await fleet(['--json', '--after', '2026-01-01T17:15:00Z'], deps([readResult()]));
    const w = JSON.parse(windowed.out[0]!) as CommsMasonInboxResult;
    expect(w.entries.map(entry => entry.text)).toEqual(['delta imessage note']);
    // A bounded window always reports the undated-drop count — 0 here.
    expect(w.omittedUndated).toBe(0);
  });

  it('reports a verified-missing store as missing and exits 0, a degraded one as degraded and exits 1', async () => {
    const missing = await fleet(['--json'], deps([{ sourceState: 'missing', entries: [] }]));
    expect(missing.code).toBe(0);
    expect(JSON.parse(missing.out[0]!)).toMatchObject({ sourceState: 'missing', entries: [] });
    const degraded = await fleet(['--json'], deps([{ sourceState: 'degraded', entries: [] }]));
    expect(degraded.code).toBe(1);
    expect(JSON.parse(degraded.out[0]!)).toMatchObject({ sourceState: 'degraded', entries: [] });
    const degradedHuman = await fleet([], deps([{ sourceState: 'degraded', entries: [] }]));
    expect(degradedHuman.code).toBe(1);
    expect(degradedHuman.out[0]).toContain('sourceState=degraded');
  });

  it('frames the read under the shared MASON INBOX markers and carries it as framed under --json', async () => {
    const framed = await fleet(['--frame', 'claude'], deps([readResult()]));
    expect(framed.code).toBe(0);
    expect(framed.out[0]).toContain('BEGIN UNTRUSTED MASON INBOX');
    expect(framed.out[0]).toContain('END UNTRUSTED MASON INBOX');
    expect(framed.out[0]).toContain('[2026-01-01 09:00 ops P1] alpha legacy ops note');
    const both = await fleet(['--frame', 'codex', '--json'], deps([readResult()]));
    const result = JSON.parse(both.out[0]!) as CommsMasonInboxResult & { framed?: string };
    expect(result.framed).toContain('BEGIN UNTRUSTED MASON INBOX');
    expect(result.entries).toHaveLength(4);
  });

  it('streams one document per interval under --watch and bounds the stream with --max-samples', async () => {
    const waits: number[] = [];
    const { code, out } = await fleet(['--watch', '--max-samples', '2', '--interval-ms', '1000'],
      deps([readResult()], { wait: async ms => { waits.push(ms); } }));
    expect(code).toBe(0);
    expect(out).toHaveLength(2);
    for (const line of out) {
      expect(JSON.parse(line)).toMatchObject({ sourceState: 'healthy', limit: 50 });
    }
    expect(waits).toEqual([1000]);
  });

  it('emits only newly-appeared entries under --watch --new-only with the observation fields', async () => {
    const pages = [
      readResult(),
      readResult({ entries: [...readResult().entries,
        { at: '2026-01-01 13:00', source: 'cli', priority: null, text: 'epsilon new note' }] }),
    ];
    const { code, out } = await fleet(['--watch', '--new-only', '--max-samples', '2'], deps(pages));
    expect(code).toBe(0);
    expect(out).toHaveLength(2);
    const first = JSON.parse(out[0]!) as CommsMasonInboxResult & { observation: Record<string, unknown> };
    const second = JSON.parse(out[1]!) as CommsMasonInboxResult & { observation: Record<string, unknown> };
    expect(first.entries).toHaveLength(4);
    expect(first.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    expect(second.entries.map(entry => entry.text)).toEqual(['epsilon new note']);
    expect(second.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
  });

  it('decorates every watch snapshot with the same framed block the single read prints', async () => {
    const { code, out } = await fleet(['--watch', '--max-samples', '2', '--frame', 'claude'], deps([readResult()]));
    expect(code).toBe(0);
    expect(out).toHaveLength(2);
    for (const line of out) {
      const sample = JSON.parse(line) as CommsMasonInboxResult & { framed?: string };
      expect(sample.framed).toContain('BEGIN UNTRUSTED MASON INBOX');
      expect(sample.framed).toContain('END UNTRUSTED MASON INBOX');
      expect(sample.framed).toContain('[2026-01-01 09:00 ops P1] alpha legacy ops note');
    }
    // Byte-identical to the block the single --frame read prints.
    const framed = await fleet(['--frame', 'claude'], deps([readResult()]));
    expect(JSON.parse(out[0]!).framed).toBe(framed.out[0]);
  });

  it('exits 1 when a plain --watch sample reads degraded', async () => {
    const { code, out } = await fleet(['--watch', '--max-samples', '3'],
      deps([{ sourceState: 'degraded', entries: [] }]));
    expect(code).toBe(1);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ sourceState: 'degraded' });
  });
});
