/**
 * ashlr_comms_leader_replies / fleet_leader_replies: the ranked "what the
 * leader last told Mason" read — `readLeaderReplies`, the
 * `leader.replies.v1` projection `phm leader replies` prints — over both
 * MCP surfaces through the one shared adapter in
 * `src/core/comms/leader-replies-mcp.ts`. `ashlr_comms_leader_thread`
 * merges all three journals oldest-first into the whole conversation;
 * `ashlr_comms_mason_thread` answers the deduplicated Mason-request
 * view; `ashlr_comms_thread` the single owner thread's live window —
 * none answers "what are the leader's newest replies, which journal
 * each came from and is either journal's tail truncated" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation plus the shared parser's strict argument allowlist
 * that refuses caller files, paths, roots and clocks before any journal
 * read, the read-class safety that keeps working under KILL — while the
 * replies read itself runs against crafted PLAN-LOG and MASON-OUTBOX
 * fixtures through the adapter's own dep seams, exactly as the CLI's
 * journals drive `readLeaderReplies`.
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
  handleCommsLeaderRepliesTool, LEADER_REPLIES_MCP_LIMIT_MAX, parseCommsLeaderRepliesArgs,
  readCommsLeaderReplies,
} from '../src/core/comms/leader-replies-mcp.js';
import { readLeaderReplies } from '../src/core/fleet/mason-outbox.js';

const NAME = 'ashlr_comms_leader_replies';

const NOW = Date.parse('2026-11-19T18:00:00Z');
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

/** A temp dir holding the two journals `phm leader replies` tails. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'comms-leader-replies-')); roots.push(dir);
  const planLog = join(dir, 'PLAN-LOG.md');
  const read = (args: Parameters<typeof readCommsLeaderReplies>[0]) =>
    readCommsLeaderReplies(args, { planLog, now: NOW });
  const write = (name: 'PLAN-LOG.md' | 'MASON-OUTBOX.md', text: string) =>
    writeFileSync(join(dir, name), text);
  return { dir, planLog, read, write };
}

/** The two-reply conversation every read test shares, plus a reply-less plan section. */
function seedJournals(write: ReturnType<typeof fixture>['write']): void {
  write('PLAN-LOG.md',
    '## 2026-11-19 09:00 ET plan\n'
    + '**Reply for Mason**: "First plan reply"\n'
    + '## 2026-11-19 10:30 ET plan\n'
    + 'a plan note with no reply marker\n'
    + '## 2026-11-19 11:00 ET plan\n'
    + '**Reply for Mason**: "Newest plan reply"\n');
  write('MASON-OUTBOX.md',
    '# Outbox\n\n## 2026-11-19 10:00\nOutbox reply one\n');
}

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_leader_replies registration', () => {
  it('is a read-class native tool with the shared window schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: LEADER_REPLIES_MCP_LIMIT_MAX },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        since: { type: 'string' },
        before: { type: 'string' },
      },
    });
    expect((tool!.inputSchema as { required?: string[] }).required ?? []).toEqual([]);
  });
});

describe('ashlr_comms_leader_replies argument gates', () => {
  it('refuses caller files, paths, roots, clocks and unknown keys before any journal read', async () => {
    for (const key of ['file', 'planLog', 'root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'owner', 'sync', 'extra', 'json']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filters before any journal read', async () => {
    for (const args of [
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '50' }, { limit: 201 }, { limit: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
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
    expect(payload(result)['schema']).toBe('leader.replies.v1');
  });
});

describe('ashlr_comms_leader_replies read', () => {
  it('serves the leader.replies.v1 projection with envelope metadata and honest source state', async () => {
    const f = fixture();
    seedJournals(f.write);
    const result = await f.read({});
    if ('status' in result) throw new Error('expected the replies view, got unavailable');
    expect(result.schema).toBe('leader.replies.v1');
    expect(result.version).toBe(1);
    expect(result.sourceState).toBe('healthy');
    // Newest first across both journals, identical text once.
    expect(result.replies.map(r => [r.source, r.at, r.text])).toEqual([
      ['plan-log', '2026-11-19 11:00', 'Newest plan reply'],
      ['outbox', '2026-11-19 10:00', 'Outbox reply one'],
      ['plan-log', '2026-11-19 09:00', 'First plan reply'],
    ]);
    // Dated plan-log entries keep their stable plan- ids, newest first.
    expect(result.entries.map(e => e.text)).toEqual(['Newest plan reply', 'First plan reply']);
    expect(result.entries.every(e => typeof e.id === 'string' && e.id.startsWith('plan-'))).toBe(true);
    expect(result.filtered).toBeUndefined();
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(result.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('names a missing plan log and still answers from the outbox; filters report matched/omitted', async () => {
    const f = fixture();
    f.write('MASON-OUTBOX.md', '# Outbox\n\n## 2026-11-19 10:00\nOutbox reply one\n');
    // PLAN-LOG.md deliberately absent: sourceState reports missing with its reason.
    const missing = await f.read({});
    if ('status' in missing) throw new Error('expected the replies view, got unavailable');
    expect(missing.sourceState).toBe('missing');
    expect(typeof missing.reason).toBe('string');
    expect(missing.replies.map(r => r.text)).toEqual(['Outbox reply one']);
    expect(missing.entries).toEqual([]);

    const g = fixture();
    seedJournals(g.write);
    const narrowed = await g.read({ contains: 'plan' });
    if ('status' in narrowed) throw new Error('expected the replies view, got unavailable');
    expect(narrowed.replies.map(r => r.text)).toEqual(['Newest plan reply', 'First plan reply']);
    expect(narrowed.entries.map(e => e.text)).toEqual(['Newest plan reply', 'First plan reply']);
    expect(narrowed.filtered).toEqual({
      replies: { matched: 2, omitted: 0 },
      entries: { matched: 2, omitted: 0 },
    });

    const limited = await g.read({ contains: 'plan', limit: 1 });
    if ('status' in limited) throw new Error('expected the replies view, got unavailable');
    expect(limited.replies.map(r => r.text)).toEqual(['Newest plan reply']);
    expect(limited.filtered).toEqual({
      replies: { matched: 2, omitted: 1 },
      entries: { matched: 2, omitted: 1 },
    });
  });

  it('reports a throwing read as unavailable — never an invented empty or complete reply list', async () => {
    const result = await readCommsLeaderReplies(
      {},
      { planLog: '/server-owned/PLAN-LOG.md', read: (() => { throw new Error('journal store unreadable'); }) as typeof readLeaderReplies },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'leader-replies-unreadable',
    });
    expect('replies' in result).toBe(false);
    expect('entries' in result).toBe(false);
    expect('sourceState' in result).toBe(false);
  });

  it('forwards the resolved window and filters to the shared read beside the envelope metadata', async () => {
    const seen: unknown[] = [];
    const read: typeof readLeaderReplies = async opts => {
      seen.push(opts);
      return {
        schema: 'leader.replies.v1', version: 1, sourceState: 'healthy',
        replies: [], entries: [],
      };
    };
    const result = await readCommsLeaderReplies(
      { limit: 5, contains: 'deploy', sinceMs: 1767225600000, beforeMs: 1767312000000 },
      { planLog: '/server-owned/PLAN-LOG.md', now: NOW, read },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      limit: 5, planLog: '/server-owned/PLAN-LOG.md',
      filter: { contains: 'deploy', sinceMs: 1767225600000, beforeMs: 1767312000000 },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'leader.replies.v1', sourceState: 'healthy', replies: [], entries: [],
    });
    expect(result.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('resolves relative since/before against the read clock and defaults the limit to the CLI value', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const read: typeof readLeaderReplies = async opts => {
      seen.push(opts as Record<string, unknown>);
      return { schema: 'leader.replies.v1', version: 1, sourceState: 'healthy', replies: [], entries: [] };
    };
    const parsed = parseCommsLeaderRepliesArgs(
      { since: '2h', before: '2026-11-19T12:00:00.000Z' }, NOW,
    );
    expect(parsed).toEqual({ sinceMs: NOW - 2 * 3_600_000, beforeMs: Date.parse('2026-11-19T12:00:00.000Z') });
    await readCommsLeaderReplies(parsed!, { planLog: '/server-owned/PLAN-LOG.md', now: NOW, read });
    expect(seen[0]).toMatchObject({
      limit: 10,
      filter: { sinceMs: NOW - 2 * 3_600_000, beforeMs: Date.parse('2026-11-19T12:00:00.000Z') },
    });
  });

  it('returns an error payload for malformed arguments and the view verbatim otherwise', async () => {
    expect(await handleCommsLeaderRepliesTool({ file: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderRepliesTool({ planLog: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderRepliesTool({ limit: 0 })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderRepliesTool({ since: 'bogus' })).toEqual({ error: 'invalid' });
    expect(await handleCommsLeaderRepliesTool({ contains: '' })).toEqual({ error: 'invalid' });
    // The tool resolves the server-owned plan-log path; exercise the same
    // read the handler delegates to with the crafted journal injected.
    const f = fixture();
    f.write('MASON-OUTBOX.md', '# Outbox\n\n## 2026-11-19 10:00\nhandler reply\n');
    const view = await f.read({});
    if ('status' in view) throw new Error('expected the replies view, got unavailable');
    expect(view.replies.map(r => r.text)).toEqual(['handler reply']);
    expect(view.sourceState).toBe('missing');
  });
});
