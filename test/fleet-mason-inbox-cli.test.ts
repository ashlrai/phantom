/**
 * `ashlr fleet mason-inbox` — the fleet-CLI spelling of the owner inbox
 * file's entry read (`readCommsMasonInbox`, the shared read
 * `phm comms inbox read`, GET /api/verse/runs/inbox, `fleet_mason_inbox`
 * and `ashlr_comms_mason_inbox` serve over the `readInboxEntries` +
 * `projectInboxRead` projection), so the surfaces can never disagree on a
 * filter's meaning, a page's coverage or a degraded store's verdict. The
 * verb is bare — `post`, `--watch` and `--new-only` stay on
 * `phm comms inbox`.
 *
 * Hermetic: injected inbox reads and crafted MASON-INBOX.md files under
 * temp runs dirs — never the real home or ~/.ashlr-runs.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetMasonInbox, type FleetMasonInboxDeps } from '../src/cli/fleet-mason-inbox.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { appendInboxEntry, type InboxEntriesRead, type readInboxEntries } from '../src/core/fleet/mason-inbox.js';
import { readCommsMasonInbox } from '../src/core/comms/mason-inbox-mcp.js';
import { MASON_INBOX_FRAME_BEGIN, MASON_INBOX_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  delete process.env.ASHLR_RUNS_DIR;
});

/** Canned inbox reads arrive newest-first, exactly as `readInboxEntries` supplies them. */
const inboxRead = (over: Partial<InboxEntriesRead> = {}): InboxEntriesRead => ({
  sourceState: 'healthy',
  entries: [
    { id: 'im-bbb222', at: '2026-01-02 09:00', source: 'imessage (im-bbb222)', channel: 'imessage', priority: 'P1', text: 'delta imessage note' },
    { at: '2026-01-01 12:30', source: 'ops', priority: null, text: 'alpha legacy ops note' },
  ],
  ...over,
});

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

const spyRead = (result: InboxEntriesRead) => {
  const read = vi.fn(async (_opts?: { runsDir?: string; limit?: number }) => result);
  return { read, deps: { read: read as typeof readInboxEntries } satisfies FleetMasonInboxDeps };
};

describe('fleet mason-inbox', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('mason-inbox')).toEqual({
      module: './fleet-mason-inbox.js', exportName: 'cmdFleetMasonInbox' });
    expect('mason-inbox' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    const { code, out } = await capture(() => cmdFleet(['mason-inbox', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet mason-inbox');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const { read, deps } = spyRead(inboxRead());
    const { code, out, err } = await fleet(['--json', '--help'], deps);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet mason-inbox');
    expect(err).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    const short = await fleet(['-h'], deps);
    expect(short.code).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects every non-filter token as usage — exit 2, usage on stderr', async () => {
    const { read, deps } = spyRead(inboxRead());
    for (const args of [
      ['post', 'hello'], ['read'], ['--watch'], ['--new-only'], ['--root', '/tmp'],
      ['--runs-dir', '/tmp'], ['--bogus'], ['entry-text'], ['--source'],
      ['--source', '--json'], ['--limit', '--frame'], ['--json', '--json'],
      ['--source', 'ops', '--source', 'imessage'], ['--limit', '5', '--limit', '9'],
      ['--frame'], ['--frame', 'bogus'], ['--frame', '--json'], ['--frame', 'claude', '--frame', 'codex'],
    ]) {
      const { code, out, err } = await fleet(args, deps);
      expect(code, args.join(' ')).toBe(2);
      expect(err.join('\n'), args.join(' ')).toContain('Usage: ashlr fleet mason-inbox');
      // --json is read off raw argv, so a refusal whose argv carries it —
      // even as another flag's value — answers the typed envelope on stdout.
      if (args.includes('--json')) {
        expect(JSON.parse(out[0]!).error.code, args.join(' ')).toBe('usage');
      } else {
        expect(out, args.join(' ')).toHaveLength(0);
      }
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('answers --json usage refusals with the typed envelope on stdout', async () => {
    const { read, deps } = spyRead(inboxRead());
    const { code, out, err } = await fleet(['--bogus', '--json'], deps);
    expect(code).toBe(2);
    const doc = JSON.parse(out[0]!);
    expect(doc).toMatchObject({ schemaVersion: 1, command: 'mason-inbox', readOnly: true,
      error: { code: 'usage' } });
    expect(err.join('\n')).toContain('Usage: ashlr fleet mason-inbox');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects values the shared parseInboxReadQuery grammar refuses', async () => {
    const { read, deps } = spyRead(inboxRead());
    for (const args of [
      ['--limit', '0'], ['--limit', '201'], ['--limit', 'abc'], ['--limit', '5.5'],
      ['--priority', 'P4'], ['--priority', 'p1'], ['--priority', 'high'],
      ['--source', 'a/b'], ['--contains', '   '], ['--id', 'has space'],
      ['--after', '15m'], ['--before', 'not-a-time'], ['--after', '2026-01-02T00:00:00Z', '--before', '2026-01-01T00:00:00Z'],
    ]) {
      const { code } = await fleet([...args, '--json'], deps);
      expect(code, args.join(' ')).toBe(2);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('prints the shared read document verbatim under --json', async () => {
    const { read, deps } = spyRead(inboxRead());
    const { code, out, err } = await fleet(['--json'], deps);
    expect(code).toBe(0);
    expect(err).toHaveLength(0);
    expect(out).toHaveLength(1);
    const doc = JSON.parse(out[0]!);
    // The document is exactly what readCommsMasonInbox returns for the same
    // query — envelope metadata plus the projection's honest fields;
    // generatedAt is each call's own stamp, so it is masked for the compare.
    const direct = await readCommsMasonInbox({ query: { limit: 50, source: null } }, { read });
    const { generatedAt: _docStamp, ...docRest } = doc;
    const { generatedAt: _directStamp, ...directRest } = direct;
    expect(docRest).toEqual(directRest);
    expect(doc).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'healthy', limit: 50, source: null, dropped: 0,
    });
    // Oldest-first page: the reader's newest-first order reversed for output.
    expect(doc.entries.map((e: { text: string }) => e.text))
      .toEqual(['alpha legacy ops note', 'delta imessage note']);
    expect(read).toHaveBeenCalledWith({ limit: Number.MAX_SAFE_INTEGER });
  });

  it('applies every filter through the shared query grammar', async () => {
    const { deps } = spyRead(inboxRead());
    const run = async (args: string[]) => JSON.parse((await fleet([...args, '--json'], deps)).out[0]!);

    expect((await run(['--source', 'ops'])).entries.map((e: { source: string }) => e.source)).toEqual(['ops']);
    expect((await run(['--source', 'imessage'])).entries).toHaveLength(1);
    expect((await run(['--contains', 'DELTA'])).entries[0].text).toBe('delta imessage note');
    expect((await run(['--priority', 'P1'])).entries[0].source).toBe('imessage (im-bbb222)');
    expect((await run(['--id', 'im-bbb222'])).entries[0].text).toBe('delta imessage note');
    expect((await run(['--id', 'missing'])).entries).toHaveLength(0);
    // The (after, before) window keeps only entries inside it — the imessage
    // entry's 2026-01-02 09:00 Eastern wall stamp falls after the bound.
    const windowed = await run(['--after', '2026-01-01T00:00:00-05:00', '--before', '2026-01-02T00:00:00-05:00']);
    expect(windowed.entries.map((e: { text: string }) => e.text)).toEqual(['alpha legacy ops note']);
    expect(windowed.omittedUndated).toBe(0);
    // --limit caps the page and reports what it hid.
    const limited = await run(['--limit', '1']);
    expect(limited.entries).toHaveLength(1);
    expect(limited.matched).toBe(2);
    expect(limited.omitted).toBe(1);
  });

  it('prints the same lines human mode and inside the frame block', async () => {
    const { deps } = spyRead(inboxRead());
    const human = await fleet([], deps);
    expect(human.code).toBe(0);
    expect(human.out[0]).toBe('comms inbox read sourceState=healthy');
    expect(human.out[1]).toBe('[2026-01-01 12:30 ops] alpha legacy ops note');
    expect(human.out[2]).toBe('[2026-01-02 09:00 imessage (im-bbb222) P1] delta imessage note');

    const framed = await fleet(['--frame', 'devin'], deps);
    expect(framed.code).toBe(0);
    expect(framed.out).toHaveLength(1);
    expect(framed.out[0]).toContain(MASON_INBOX_FRAME_BEGIN);
    expect(framed.out[0]).toContain(MASON_INBOX_FRAME_END);
    expect(framed.out[0]).toContain('[2026-01-02 09:00 imessage (im-bbb222) P1] delta imessage note');

    const framedJson = await fleet(['--frame', 'claude', '--json'], deps);
    expect(framedJson.code).toBe(0);
    const doc = JSON.parse(framedJson.out[0]!);
    expect(doc.framed).toContain(MASON_INBOX_FRAME_BEGIN);
    expect(doc.framed).toContain(MASON_INBOX_FRAME_END);
    expect(doc.entries).toHaveLength(2);
  });

  it('reports missing and degraded stores honestly — never an invented page', async () => {
    for (const [sourceState, code] of [['missing', 0], ['degraded', 1]] as const) {
      const { deps } = spyRead(inboxRead({ sourceState, entries: [] }));
      const { code: exit, out } = await fleet(['--json'], deps);
      expect(exit).toBe(code);
      const doc = JSON.parse(out[0]!);
      expect(doc.sourceState).toBe(sourceState);
      expect(doc.entries).toEqual([]);
      const human = await fleet([], deps);
      expect(human.code).toBe(code);
      expect(human.out[0]).toBe(`comms inbox read sourceState=${sourceState}`);
      expect(human.out[1]).toBe('(no entries in this read)');
    }
  });

  it('reads a real MASON-INBOX.md under the server-owned runs root', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'fleet-mason-inbox-')); roots.push(runsDir);
    process.env.ASHLR_RUNS_DIR = runsDir;
    const when = new Date('2026-01-02T14:30:00Z'); // 09:30 Eastern
    const appended = await appendInboxEntry('please review the draft', { runsDir, source: 'Telegram', now: () => when });
    expect(appended.ok).toBe(true);
    const { code, out } = await fleet(['--json']);
    expect(code).toBe(0);
    const doc = JSON.parse(out[0]!);
    expect(doc.sourceState).toBe('healthy');
    expect(doc.entries).toHaveLength(1);
    // Channel entries display as `channel (id)`; the bound channel also
    // answers --source telegram.
    expect(doc.entries[0].source).toMatch(/^telegram \(telegram-[0-9a-f]{16}\)$/);
    expect(doc.entries[0]).toMatchObject({ text: 'please review the draft', priority: null });
    expect(doc.entries[0].at).toBe('2026-01-02 09:30');
    const bySource = await fleet(['--source', 'telegram', '--json']);
    expect(JSON.parse(bySource.out[0]!).entries).toHaveLength(1);
    // The entry's own stable id narrows the read to exactly that row.
    const byId = await fleet(['--id', appended.ok ? appended.id : '', '--json']);
    expect(JSON.parse(byId.out[0]!).entries).toHaveLength(1);
    const missing = await fleet(['--id', 'no-such-id', '--json']);
    expect(JSON.parse(missing.out[0]!).entries).toHaveLength(0);
  });
});
