/**
 * ashlr_comms_leader_thread / fleet_leader_thread: the merged Leader
 * conversation — `readLeaderThread`, the `leader.thread.v1` projection
 * `phm leader thread`, GET /api/verse/leader/thread/merged and the web
 * pane serve — over both MCP surfaces through the one shared adapter in
 * `src/core/comms/leader-thread-mcp.ts`. `ashlr_comms_mason_thread`
 * answers the deduplicated request view; `ashlr_comms_thread` the single
 * owner thread's live window; `ashlr_comms_owner_history` the archived
 * owner pages — none answers "what is the whole Leader↔Mason
 * conversation across the inbox, outbox and plan-log journals, oldest
 * first" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation plus the shared parser's strict argument allowlist
 * that refuses caller roots/runs dirs and every malformed filter before
 * any store read, the read-class safety that keeps working under KILL —
 * while the merged read itself runs against crafted MASON-INBOX,
 * MASON-OUTBOX and PLAN-LOG fixtures through the adapter's own dep
 * seams, exactly as the CLI's journals drive `readLeaderThread`.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a throwaway
 * worker home; fixtures land under mkdtemp dirs and are removed after
 * each test. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';
import {
  handleCommsLeaderThreadTool, LEADER_THREAD_MCP_LIMIT_MAX, parseCommsLeaderThreadArgs,
  readCommsLeaderThread,
} from '../src/core/comms/leader-thread-mcp.js';
import { readLeaderThread } from '../src/core/fleet/leader-thread-merge.js';

const NAME = 'ashlr_comms_leader_thread';

const NOW = Date.parse('2026-11-19T18:00:00Z');
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

/** A temp runs dir plus the three journals `phm leader thread` merges. */
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'comms-leader-thread-')); roots.push(runsDir);
  const leader = join(runsDir, 'leader'); mkdirSync(leader, { recursive: true });
  const read = (args: Parameters<typeof readCommsLeaderThread>[0]) =>
    readCommsLeaderThread(args, { runsDir, now: NOW });
  const write = (name: 'MASON-INBOX.md' | 'MASON-OUTBOX.md' | 'PLAN-LOG.md', text: string) =>
    writeFileSync(join(leader, name), text);
  return { runsDir, leader, read, write };
}

/** The four-entry conversation every read test shares, oldest first. */
function seedJournals(write: ReturnType<typeof fixture>['write']): void {
  write('MASON-INBOX.md',
    '2026-11-19T09:00:00.000Z [src:telegram id:t1] First message\n'
    + '## 2026-11-19 09:30 ET (Mason, Phantom desktop) PRIORITY P0\n'
    + 'Second message\n');
  write('MASON-OUTBOX.md',
    '# Outbox\n\n## 2026-11-19 10:00 ET\nLeader reply one\n');
  write('PLAN-LOG.md',
    '## 2026-11-19 10:05 ET plan\n**Reply for Mason**: "Plan log reply"\n');
}

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_leader_thread registration', () => {
  it('is a read-class native tool with the shared window schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        since: { type: 'string' },
        before: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: LEADER_THREAD_MCP_LIMIT_MAX },
        from: { enum: ['mason', 'leader', 'teammate', 'unknown'] },
        channel: { type: 'string', pattern: '^[a-z0-9._-]{1,32}$' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
      },
    });
    expect((tool!.inputSchema as { required?: string[] }).required ?? []).toEqual([]);
  });
});

describe('ashlr_comms_leader_thread argument gates', () => {
  it('refuses caller roots, runs dirs, clocks and unknown keys before any store read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'owner', 'extra', 'json']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filters before any store read', async () => {
    for (const args of [
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '50' }, { limit: 10000 }, { limit: null },
      { from: 'sideways' }, { from: 'MASON' }, { from: 1 }, { from: null },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(33) }, { channel: 5 }, { channel: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { contains: '--help' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(dirname(fixedOwnerRunsDir()), '.ashlr'), { recursive: true });
    writeFileSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('leader.thread.v1');
  });
});

describe('ashlr_comms_leader_thread read', () => {
  it('serves the leader.thread.v1 projection with envelope metadata and honest sources', async () => {
    const f = fixture();
    seedJournals(f.write);
    const result = await f.read({});
    if ('status' in result) throw new Error('expected the thread view, got unavailable');
    expect(result.schema).toBe('leader.thread.v1');
    expect(result.sources).toEqual({ inbox: 'healthy', outbox: 'healthy', planLog: 'healthy' });
    expect(result.thread.map(e => [e.from, e.channel, e.source, e.text])).toEqual([
      ['mason', 'telegram', 'inbox', 'First message'],
      ['mason', 'desktop', 'inbox', 'Second message'],
      ['leader', 'outbox', 'outbox', 'Leader reply one'],
      ['leader', 'plan-log', 'plan-log', 'Plan log reply'],
    ]);
    expect(result.thread[0]!.at).toBe('2026-11-19T09:00:00.000Z');
    expect(result.thread[1]!.at).toBe('2026-11-19T14:30:00.000Z');
    expect(result.thread[2]!.at).toBe('2026-11-19T15:00:00.000Z');
    expect(result.thread[3]!.at).toBe('2026-11-19T15:05:00.000Z');
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(result.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('names a missing journal unknown-source-honest and slices by the six view dimensions', async () => {
    const f = fixture();
    f.write('MASON-INBOX.md',
      '2026-11-19T09:00:00.000Z [src:telegram id:t1] First message\n'
      + '## 2026-11-19 09:30 ET (Mason, Phantom desktop) PRIORITY P0\n'
      + 'Second message\n');
    f.write('MASON-OUTBOX.md',
      '# Outbox\n\n## 2026-11-19 10:00 ET\nLeader reply one\n');
    // PLAN-LOG.md deliberately absent: sources.planLog reports missing.
    const all = await f.read({});
    if ('status' in all) throw new Error('expected the thread view, got unavailable');
    expect(all.sources).toEqual({ inbox: 'healthy', outbox: 'healthy', planLog: 'missing' });
    expect(all.thread).toHaveLength(3);

    const leaders = await f.read({ from: 'leader' });
    if ('status' in leaders) throw new Error('expected the thread view, got unavailable');
    expect(leaders.thread.map(e => e.text)).toEqual(['Leader reply one']);

    const telegram = await f.read({ channel: 'telegram' });
    if ('status' in telegram) throw new Error('expected the thread view, got unavailable');
    expect(telegram.thread.map(e => e.text)).toEqual(['First message']);

    const replies = await f.read({ contains: 'REPLY' });
    if ('status' in replies) throw new Error('expected the thread view, got unavailable');
    expect(replies.thread.map(e => e.text)).toEqual(['Leader reply one']);

    // since keeps entries at or after the cutoff; before keeps strictly before it.
    const windowed = await f.read({ beforeAt: '2026-11-19T15:00:00.000Z' });
    if ('status' in windowed) throw new Error('expected the thread view, got unavailable');
    expect(windowed.thread.map(e => e.text)).toEqual(['First message', 'Second message']);

    const limited = await f.read({ limit: 1 });
    if ('status' in limited) throw new Error('expected the thread view, got unavailable');
    expect(limited.thread.map(e => e.text)).toEqual(['Leader reply one']);
    expect(limited.matched).toBe(3);
    expect(limited.omitted).toBe(2);
  });

  it('reports a throwing read as unavailable — never an invented empty or complete thread', async () => {
    const result = await readCommsLeaderThread(
      {},
      { runsDir: '/server-owned', read: (() => { throw new Error('thread store unreadable'); }) as typeof readLeaderThread },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'leader-thread-unreadable',
    });
    expect('thread' in result).toBe(false);
    expect('sources' in result).toBe(false);
  });
});

describe('ashlr_comms_leader_thread shared adapter', () => {
  it('parses the shared window and the thread filters, refusing everything else', () => {
    const now = NOW;
    expect(parseCommsLeaderThreadArgs({}, now)).toEqual({});
    expect(parseCommsLeaderThreadArgs({ since: '2h' }, now))
      .toEqual({ sinceAt: new Date(now - 7_200_000).toISOString() });
    expect(parseCommsLeaderThreadArgs({ before: '1h' }, now))
      .toEqual({ beforeAt: new Date(now - 3_600_000).toISOString() });
    expect(parseCommsLeaderThreadArgs({ since: '2026-11-19T10:00:00Z' }, now))
      .toEqual({ sinceAt: '2026-11-19T10:00:00.000Z' });
    expect(parseCommsLeaderThreadArgs({ limit: 50 }, now)).toEqual({ limit: 50 });
    expect(parseCommsLeaderThreadArgs({ from: 'leader' }, now)).toEqual({ from: 'leader' });
    expect(parseCommsLeaderThreadArgs({ channel: 'telegram' }, now)).toEqual({ channel: 'telegram' });
    expect(parseCommsLeaderThreadArgs({ contains: 'deploy fix' }, now)).toEqual({ contains: 'deploy fix' });
    for (const bad of [
      { channel: 'Bad Channel' }, { channel: 'x'.repeat(33) }, { from: 'sideways' },
      { since: 'bogus' }, { since: 5 }, { before: 'bogus' }, { before: 5 },
      { limit: 0 }, { limit: 1.5 }, { limit: '50' }, { limit: 10000 },
      { contains: '' }, { contains: 'x'.repeat(513) }, { contains: '--help' },
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { now: 1 }, { extra: 1 },
    ]) expect(parseCommsLeaderThreadArgs(bad, now)).toBeNull();
  });

  it('forwards the resolved window and filters to the shared read beside the envelope metadata', async () => {
    const seen: unknown[] = [];
    const read: typeof readLeaderThread = async opts => {
      seen.push(opts);
      return {
        schema: 'leader.thread.v1', generatedAt: new Date(NOW).toISOString(),
        sources: { inbox: 'missing', outbox: 'missing', planLog: 'missing' },
        thread: [],
      };
    };
    const result = await readCommsLeaderThread(
      { sinceAt: '2026-11-19T10:00:00.000Z', beforeAt: '2026-11-19T11:00:00.000Z', limit: 5, from: 'mason', channel: 'telegram', contains: 'deploy' },
      { runsDir: '/server-owned', now: NOW, read },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      runsDir: '/server-owned', nowMs: NOW,
      sinceAt: '2026-11-19T10:00:00.000Z', beforeAt: '2026-11-19T11:00:00.000Z',
      limit: 5, from: 'mason', channel: 'telegram', contains: 'deploy',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'leader.thread.v1', sources: { inbox: 'missing', outbox: 'missing', planLog: 'missing' }, thread: [],
    });
    expect(result.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('returns an error payload for malformed arguments and the view verbatim otherwise', async () => {
    expect(await handleCommsLeaderThreadTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderThreadTool({ channel: 'Bad Channel' })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderThreadTool({ limit: 'x' })).toEqual({ error: 'invalid' });
    // The tool resolves the server-owned roots; exercise the same read the
    // handler delegates to with the crafted dirs injected.
    const f = fixture();
    f.write('MASON-INBOX.md', '2026-11-19T09:00:00.000Z [src:telegram id:t1] handler note\n');
    const view = await f.read({});
    if ('status' in view) throw new Error('expected the thread view, got unavailable');
    expect(view.thread.map(e => e.text)).toEqual(['handler note']);
  });
});
