/**
 * ashlr_comms_mason_inbox: the owner inbox file's entry read over the
 * native MCP surface — the same `readInboxEntries` + `projectInboxRead`
 * projection `phm comms inbox read --json`, GET /api/verse/runs/inbox
 * and the isolated fleet server's `fleet_mason_inbox` serve (through
 * the `src/mcp/fleet-mason-inbox.ts` shim re-exporting the shared
 * `src/core/comms/mason-inbox-mcp.ts` adapter): every channel-relayed
 * entry in MASON-INBOX.md lists oldest-first under the CLI's own
 * source/contains/priority/after/before/limit rules, where
 * `ashlr_comms_inbox`'s needs-you source itemizes only the unresolved
 * needs-you lines and `ashlr_comms_mason_thread` answers the
 * deduplicated request view — neither reaches the raw file.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, paths, cwd, runs dirs
 * and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic runs dir exactly as
 * `phm comms inbox read` resolves it: `leader/MASON-INBOX.md` under the
 * stubbed ASHLR_RUNS_DIR, seeded in the same channel-line and legacy
 * heading forms the writers append.
 *
 * Hermetic: HOME/ASHLR_HOME/ASHLR_RUNS_DIR/PHM_AGENT_ID are stubbed
 * per test into a mkdtemp root; fixtures are written through the real
 * file. No real ~/.ashlr or ~/.ashlr-runs is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_MASON_INBOX_LIMIT_DEFAULT, COMMS_MASON_INBOX_LIMIT_MAX,
  handleCommsMasonInboxTool, parseCommsMasonInboxArgs, readCommsMasonInbox,
} from '../src/core/comms/mason-inbox-mcp.js';
import {
  FLEET_MASON_INBOX_LIMIT_DEFAULT, FLEET_MASON_INBOX_LIMIT_MAX,
  parseFleetMasonInboxArgs, readFleetMasonInbox,
} from '../src/mcp/fleet-mason-inbox.js';
import { readInboxEntries, type InboxEntriesRead } from '../src/core/fleet/mason-inbox.js';

const TOOL_NAME = 'ashlr_comms_mason_inbox';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-mason-inbox-mcp-'));
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Write MASON-INBOX.md exactly as the channel and legacy writers leave it. */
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

describe('ashlr_comms_mason_inbox registration', () => {
  it('is a read-class native tool taking only the optional inbox filters', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: expect.any(String) },
        source: { type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,40}$', description: expect.any(String) },
        contains: { type: 'string', minLength: 1, maxLength: 512, description: expect.any(String) },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'], description: expect.any(String) },
        after: { type: 'string', description: expect.any(String) },
        before: { type: 'string', description: expect.any(String) },
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('defaults the page bound and accepts an empty argument set on both surfaces identically', () => {
    for (const args of [{}, { limit: 1 }, { limit: 200 }]) {
      expect(parseCommsMasonInboxArgs(args)).toEqual(parseFleetMasonInboxArgs(args));
    }
    expect(parseCommsMasonInboxArgs({})).toEqual({
      query: { limit: COMMS_MASON_INBOX_LIMIT_DEFAULT, source: null },
    });
    expect(COMMS_MASON_INBOX_LIMIT_DEFAULT).toBe(FLEET_MASON_INBOX_LIMIT_DEFAULT);
    expect(COMMS_MASON_INBOX_LIMIT_DEFAULT).toBe(50);
    expect(COMMS_MASON_INBOX_LIMIT_MAX).toBe(FLEET_MASON_INBOX_LIMIT_MAX);
    expect(COMMS_MASON_INBOX_LIMIT_MAX).toBe(200);
  });

  it('accepts the limit bounds and rejects the rest on both surfaces', () => {
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 2.5 }, { limit: '5' }, { limit: null }, { limit: -1 }]) {
      expect(parseCommsMasonInboxArgs(bad)).toBeNull();
      expect(parseFleetMasonInboxArgs(bad)).toBeNull();
    }
  });

  it('maps every filter onto the shared query grammar identically', () => {
    const args = {
      limit: 10, source: 'telegram', contains: 'urgent', priority: 'P0',
      after: '2026-01-01T15:00:00Z', before: '2026-01-01T18:00:00+00:00',
    };
    const parsed = parseCommsMasonInboxArgs(args);
    expect(parsed).toEqual({
      query: {
        limit: 10, source: 'telegram', contains: 'urgent', priority: 'P0',
        after: expect.objectContaining({ seconds: expect.any(Number) }),
        before: expect.objectContaining({ seconds: expect.any(Number) }),
      },
    });
    expect(parsed).toEqual(parseFleetMasonInboxArgs(args));
  });

  it('rejects unknown keys, caller roots and malformed filter values before any read on both surfaces', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { now: '2026-01-01' }, { watch: true }, { newOnly: true }, { frame: 'claude' }, { agent: 'worker' },
      { source: 'has/slash' }, { source: '' }, { source: 'x'.repeat(41) }, { source: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { priority: 'P4' }, { priority: 'p0' }, { priority: 'high' }, { priority: 0 },
      { after: 'never' }, { after: '15m' }, { after: 5 }, { after: '2026-01-01' }, { after: '2026-01-01T00:00:00' },
      { before: 'never' }, { before: '2h' }, { before: 5 }, { before: '2026-13-40T99:99:99Z' },
      { after: '2026-01-02T00:00:00Z', before: '2026-01-01T00:00:00Z' },
    ]) {
      expect(parseCommsMasonInboxArgs(bad)).toBeNull();
      expect(parseFleetMasonInboxArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('runs the shared bounded-tail read with no caller root and reports the envelope identically on both surfaces', async () => {
    const seen: Array<Parameters<typeof readInboxEntries>[0]> = [];
    const read: typeof readInboxEntries = async opts => {
      seen.push(opts ?? {});
      return readResult();
    };
    const args = parseCommsMasonInboxArgs({ limit: 2 })!;
    const comms = await readCommsMasonInbox(args, { read });
    const fleet = await readFleetMasonInbox(parseFleetMasonInboxArgs({ limit: 2 })!, { read });
    expect(seen).toEqual([{ limit: Number.MAX_SAFE_INTEGER }, { limit: Number.MAX_SAFE_INTEGER }]);
    for (const result of [comms, fleet]) {
      expect(result).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        sourceState: 'healthy', limit: 2, source: null,
      });
      expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    // The projection selects the newest `limit` matches and returns them oldest-first.
    expect(comms.entries.map(entry => entry.text)).toEqual(['gamma urgent cli note', 'delta imessage note']);
    expect(comms).toMatchObject({ matched: 4, omitted: 2 });
  });

  it('passes an absent filter set through as the unfiltered read', async () => {
    const seen: Array<Parameters<typeof readInboxEntries>[0]> = [];
    const read: typeof readInboxEntries = async opts => {
      seen.push(opts ?? {});
      return readResult();
    };
    const result = await readCommsMasonInbox(parseCommsMasonInboxArgs({})!, { read });
    expect(result.entries.map(entry => entry.text)).toEqual([
      'alpha legacy ops note', 'beta telegram note', 'gamma urgent cli note', 'delta imessage note',
    ]);
    expect(result).not.toHaveProperty('matched');
    expect(result).not.toHaveProperty('omittedUndated');
  });

  it('passes missing and degraded stores through as their own honest states', async () => {
    const missing: typeof readInboxEntries = async () => ({ sourceState: 'missing', entries: [] });
    expect(await readCommsMasonInbox(parseCommsMasonInboxArgs({})!, { read: missing }))
      .toMatchObject({ sourceState: 'missing', entries: [] });
    const degraded: typeof readInboxEntries = async () => ({ sourceState: 'degraded', entries: [] });
    expect(await readCommsMasonInbox(parseCommsMasonInboxArgs({})!, { read: degraded }))
      .toMatchObject({ sourceState: 'degraded', entries: [] });
  });

  it('passes the tail-coverage flags and counts undated drops only under a window', async () => {
    const read: typeof readInboxEntries = async () => readResult({
      tailTruncated: true,
      entries: [
        ...readResult().entries,
        { at: '## not a timestamp', source: 'unknown', priority: null, text: 'undated row' },
      ],
    });
    const bounded = await readCommsMasonInbox(
      parseCommsMasonInboxArgs({ after: '2026-01-01T00:00:00Z' })!, { read });
    expect(bounded).toMatchObject({ tailTruncated: true, omittedUndated: 1 });
    // The undated row parses as neither Eastern wall time nor RFC3339, so the
    // window excludes it — and the count names the drop instead of hiding it.
    expect(bounded.entries.map(entry => entry.text)).not.toContain('undated row');
    const unbounded = await readCommsMasonInbox(parseCommsMasonInboxArgs({})!, { read });
    expect(unbounded).toMatchObject({ tailTruncated: true });
    expect(unbounded).not.toHaveProperty('omittedUndated');
    expect(unbounded.entries.map(entry => entry.text)).toContain('undated row');
  });

  it('reports degraded rather than throwing when the projection cannot read the store shape', async () => {
    const read: typeof readInboxEntries = async () => ({ bogus: true }) as unknown as InboxEntriesRead;
    const result = await readCommsMasonInbox(parseCommsMasonInboxArgs({ source: 'ops' })!, { read });
    expect(result).toMatchObject({ sourceState: 'degraded', entries: [], source: 'ops', dropped: 0 });
  });
});

describe('ashlr_comms_mason_inbox argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      { root: '/tmp/fake-root' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' },
      { limit: 0 }, { limit: 201 }, { limit: '5' }, { limit: null },
      { source: 'has/slash' }, { contains: '' }, { contains: 'x'.repeat(513) },
      { priority: 'P9' }, { after: 'never' }, { before: '15m' }, { after: '2026-01-02T00:00:00Z', before: '2026-01-01T00:00:00Z' },
      { extra: 1 }, { watch: true }, { newOnly: true }, { frame: 'claude' },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    seed(FIXTURE);
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({ sourceState: 'healthy' });
    expect((payload(result).entries as unknown[]).length).toBe(4);
  });
});

describe('ashlr_comms_mason_inbox read', () => {
  it('answers an honest verified-empty read when no inbox file exists', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'missing', entries: [], limit: 50, source: null,
    });
  });

  it('serves a real inbox through the server-owned runs dir: every entry oldest-first', async () => {
    seed(FIXTURE);
    const all = payload(await callNativeTool(TOOL_NAME, {}));
    expect(all).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'healthy', limit: 50, source: null, dropped: 0,
    });
    const rows = all.entries as Array<Record<string, unknown>>;
    expect(rows.map(row => row.text)).toEqual([
      'alpha legacy ops note', 'beta telegram note', 'gamma urgent cli note', 'delta imessage note',
    ]);
    expect(rows[0]).toMatchObject({ at: '2026-01-01 09:00', source: 'ops', priority: 'P1' });
    expect(rows[1]).toMatchObject({ at: '2026-01-01 10:00', source: 'telegram (tg-aaa111)', priority: null });
    expect(rows[2]).toMatchObject({ at: '2026-01-01 12:00', source: 'cli', priority: 'P0' });
    expect(rows[3]).toMatchObject({ at: '2026-01-01 12:30', source: 'imessage (im-bbb222)', priority: null });
  });

  it('applies the source, contains, priority, window and limit filters exactly like the CLI', async () => {
    seed(FIXTURE);
    const bySource = payload(await callNativeTool(TOOL_NAME, { source: 'telegram' }));
    expect((bySource.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['beta telegram note']);
    const byPriority = payload(await callNativeTool(TOOL_NAME, { priority: 'P0' }));
    expect((byPriority.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['gamma urgent cli note']);
    const byContains = payload(await callNativeTool(TOOL_NAME, { contains: 'LEGACY' }));
    expect((byContains.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['alpha legacy ops note']);
    // 15:00Z–18:00Z keeps the 17:00Z and 17:30Z instants strictly inside; the
    // 15:00Z boundary row stays out — the same strict window the CLI applies.
    const windowed = payload(await callNativeTool(TOOL_NAME, {
      after: '2026-01-01T15:00:00Z', before: '2026-01-01T18:00:00Z',
    }));
    expect(windowed).toMatchObject({ omittedUndated: 0 });
    expect((windowed.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['gamma urgent cli note', 'delta imessage note']);
    const capped = payload(await callNativeTool(TOOL_NAME, { limit: 2 }));
    expect(capped).toMatchObject({ matched: 4, omitted: 2, limit: 2 });
    expect((capped.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['gamma urgent cli note', 'delta imessage note']);
    // --id resolves exactly the channel entry whose stable id was cited —
    // the same exact-id match every bus read applies; the legacy heading
    // entries carry no id and an unmatched id is an honest empty page.
    const byId = payload(await callNativeTool(TOOL_NAME, { id: 'tg-aaa111' }));
    expect((byId.entries as Array<Record<string, unknown>>).map(row => row.text))
      .toEqual(['beta telegram note']);
    const noId = payload(await callNativeTool(TOOL_NAME, { id: 'desk-none' }));
    expect(noId.entries).toEqual([]);
  });

  it('drops path-shaped entry content and counts it in dropped, never serving it', async () => {
    seed(FIXTURE + '## 2026-01-01 13:00 ET (Mason, ops) PRIORITY P2\nleak /tmp/phantom-secret-path here\n');
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({ sourceState: 'healthy', dropped: 1 });
    expect((page.entries as Array<Record<string, unknown>>).map(row => row.text))
      .not.toContain('leak /tmp/phantom-secret-path here');
    expect(JSON.stringify(page)).not.toContain('/tmp/phantom-secret-path');
  });

  it('reports an unreadable store as degraded — never an empty page passed off as fact', async () => {
    mkdirSync(join(runsDir, 'leader', 'MASON-INBOX.md'), { recursive: true });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({ sourceState: 'degraded', entries: [] });
  });

  it('reports an opened non-file as degraded without reading it, as a zero-sized Windows directory opens', async () => {
    // POSIX raises EISDIR on the read; Windows reports the directory as zero
    // bytes, so the descriptor's own kind is the only signal on every host.
    const read = vi.fn();
    const close = vi.fn(async () => undefined);
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => ({
      ...await importOriginal<typeof import('node:fs/promises')>(),
      open: async () => ({ stat: async () => ({ size: 0, isFile: () => false }), read, close }),
    }));
    try {
      const fresh = await import('../src/core/fleet/mason-inbox.js');
      await expect(fresh.readInboxEntries({ runsDir })).resolves.toEqual({ sourceState: 'degraded', entries: [] });
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });
});

describe('handler [comms-mason-inbox-mcp]', () => {
  it('returns the invalid refusal for malformed arguments and the read for well-formed ones', async () => {
    await expect(handleCommsMasonInboxTool({})).resolves.toMatchObject({ sourceState: 'missing' });
    await expect(handleCommsMasonInboxTool({ priority: 'bogus' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ source: 'has/slash' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ after: 'never' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ contains: '' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ limit: 0 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ source: 'ops', root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsMasonInboxTool({ watch: true })).resolves.toEqual({ error: 'invalid' });
  });
});
