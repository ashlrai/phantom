/**
 * ashlr_comms_owner_history: the archived owner-thread read over the
 * native MCP surface — the same `readOwnerThreadHistory` projection
 * `phm fleet owner-history` and `fleet_owner_history` serve, off the one
 * shared implementation in `src/core/comms/owner-thread-history-mcp.ts`.
 * `ashlr_comms_thread` reads only the live thread window; once rotation
 * moves the oldest messages into owner-thread-archive files beside the
 * live record, this is the only native read that pages them back.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation plus the shared parser's strict argument allowlist
 * that refuses caller roots/runs dirs and every malformed filter before
 * any store read, the read-class safety that keeps working under KILL,
 * and the shared secret scrub every native result passes — while the
 * archive read itself runs against crafted owner-thread archive fixtures
 * under the worker's relocated runs dir, exactly as `fixedOwnerRunsDir()`
 * resolves it.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a throwaway
 * worker home; archive fixtures land under <home>/.ashlr-runs/leader and
 * are removed after each test. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';
import {
  COMMS_OWNER_HISTORY_LIMIT_DEFAULT, COMMS_OWNER_HISTORY_LIMIT_MAX,
  handleCommsOwnerHistoryTool, parseCommsOwnerHistoryArgs, readCommsOwnerHistory,
} from '../src/core/comms/owner-thread-history-mcp.js';
import { readOwnerThreadHistory } from '../src/core/comms/owner-thread-archive.js';
import type { OwnerThreadMessage } from '../src/core/comms/owner-thread.js';

const NAME = 'ashlr_comms_owner_history';

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  rmSync(join(fixedOwnerRunsDir(), 'leader'), { recursive: true, force: true });
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

const message = (seq: number, text = `fake message ${seq}`, extra: Partial<OwnerThreadMessage> = {}): OwnerThreadMessage => ({
  seq, id: `m${seq}`, idempotencyKey: `message-${seq}`, channel: 'desktop',
  senderId: 'local-owner', direction: 'inbound', at: '2026-01-01T00:00:00.000Z', text, ...extra,
});

/** A temp runs dir whose leader/ holds the given archive records — the same layout the fleet suite crafts. */
function runsDir(archives: Array<{ first: number; last: number; messages: unknown[] } | string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'comms-owner-history-'));
  roots.push(dir);
  const leader = join(dir, 'leader');
  mkdirSync(leader, { recursive: true });
  for (const entry of archives) {
    if (typeof entry === 'string') {
      writeFileSync(join(leader, entry), '{not json');
      continue;
    }
    writeFileSync(
      join(leader, `owner-thread-archive-${entry.first}-${entry.last}.json`),
      JSON.stringify({ v: 1, threadId: 'owner', messages: entry.messages }),
      { mode: 0o600 },
    );
  }
  return dir;
}

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_owner_history registration', () => {
  it('is a read-class native tool with the shared history schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        before: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        channel: { enum: ['desktop', 'telegram', 'email', 'imessage', 'slack'] },
        direction: { enum: ['inbound', 'outbound'] },
        since: { type: 'string' },
        beforeAt: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        replyTo: { type: 'string' },
      },
    });
  });
});

describe('ashlr_comms_owner_history argument gates', () => {
  it('refuses caller roots, runs dirs, clocks and unknown keys before any store read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'extra', 'json']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filters before any store read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
      { before: 0 }, { before: -3 }, { before: 1.5 }, { before: '9' }, { before: null },
      { channel: 'sms' }, { channel: 5 }, { channel: null },
      { direction: 'sideways' }, { direction: 1 },
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null },
      { beforeAt: 'bogus' }, { beforeAt: 5 }, { beforeAt: '-1' }, { beforeAt: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
      { replyTo: 'has space' }, { replyTo: 'short' }, { replyTo: 'x'.repeat(81) }, { replyTo: 5 }, { replyTo: null },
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
    expect(payload(result)['schema']).toBe('comms.owner-thread-history.v1');
  });
});

describe('ashlr_comms_owner_history read', () => {
  it('serves the comms.owner-thread-history.v1 projection with honest paging counts', async () => {
    const dir = runsDir([
      { first: 1, last: 2, messages: [message(1), message(2)] },
      { first: 3, last: 4, messages: [message(3), message(4, `token=${'a'.repeat(30)}`)] },
      { first: 5, last: 6, messages: [message(5), message(6)] },
      'owner-thread-archive-7-7.json',
    ]);
    // Point the server-owned read at the crafted runs dir through the
    // shared reader's own dep — the tool itself never accepts one.
    const newest = await readCommsOwnerHistory({ limit: 3 }, { runsDir: dir });
    const newestView = newest as ReturnType<typeof readOwnerThreadHistory>;
    expect(newestView.schema).toBe('comms.owner-thread-history.v1');
    expect(newestView.messages.map(m => m.seq)).toEqual([4, 5, 6]);
    expect(newestView.archives).toBe(4);
    expect(newestView.skipped).toBe(1);
    expect(newestView.matched).toBe(6);
    expect(newestView.omitted).toBe(3);
    expect(newestView.messages[0]!.text).toContain('[REDACTED]');
    expect(newest.schemaVersion).toBe(1);
    expect(newest.snapshotKind).toBe('local-persisted');
    expect(newest.authority).toBe('none');
    expect(newest.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const older = await readCommsOwnerHistory({ before: 5, limit: 3 }, { runsDir: dir });
    const olderView = older as ReturnType<typeof readOwnerThreadHistory>;
    expect(olderView.messages.map(m => m.seq)).toEqual([2, 3, 4]);
    expect(olderView.matched).toBe(4);
    expect(olderView.omitted).toBe(1);
  });

  it('applies the shared view slice to the real archived projection', async () => {
    const dir = runsDir([{
      first: 1, last: 3,
      messages: [
        message(1, 'ship it', { channel: 'telegram', direction: 'outbound', replyTo: 'message-2' }),
        message(2),
        message(3, 'please review the fix', { channel: 'email', at: '2026-01-03T00:00:00.000Z' }),
      ],
    }]);
    const seqs = async (filter: NonNullable<Parameters<typeof readCommsOwnerHistory>[0]['filter']>) =>
      ((await readCommsOwnerHistory({ limit: 50, filter }, { runsDir: dir })) as ReturnType<typeof readOwnerThreadHistory>).messages.map(m => m.seq);
    expect(await seqs({ channel: 'telegram' })).toEqual([1]);
    expect(await seqs({ direction: 'outbound' })).toEqual([1]);
    expect(await seqs({ since: Date.parse('2026-01-02T00:00:00.000Z') })).toEqual([3]);
    expect(await seqs({ beforeAt: Date.parse('2026-01-03T00:00:00.000Z') })).toEqual([1, 2]);
    expect(await seqs({ contains: 'review' })).toEqual([3]);
    expect(await seqs({ channel: 'slack' })).toEqual([]);
    expect(await seqs({ replyTo: 'message-2' })).toEqual([1, 2]);
    expect(await seqs({ replyTo: 'no-such-key-9' })).toEqual([]);
  });

  it('reports a verified-empty history for a missing leader dir — real zeros, not unknown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'comms-owner-history-empty-'));
    roots.push(dir);
    const result = await readCommsOwnerHistory({ limit: 50 }, { runsDir: dir });
    const view = result as ReturnType<typeof readOwnerThreadHistory>;
    expect('status' in result).toBe(false);
    expect(view.messages).toEqual([]);
    expect(view.archives).toBe(0);
    expect(view.skipped).toBe(0);
    expect(view.matched).toBe(0);
    expect(view.omitted).toBe(0);
  });

  it('reports a throwing read as unavailable — never an invented empty history', async () => {
    const result = await readCommsOwnerHistory(
      { limit: 50 },
      { runsDir: '/server-owned', history: (() => { throw new Error('archive store unreadable'); }) as typeof readOwnerThreadHistory },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'owner-thread-history-unreadable',
    });
    expect('messages' in result).toBe(false);
    expect('archives' in result).toBe(false);
  });
});

describe('ashlr_comms_owner_history shared adapter', () => {
  it('parses the shared argument set and refuses everything else', () => {
    expect(parseCommsOwnerHistoryArgs({})).toEqual({ limit: COMMS_OWNER_HISTORY_LIMIT_DEFAULT });
    expect(parseCommsOwnerHistoryArgs({ before: 42, limit: 10 })).toEqual({ limit: 10, before: 42 });
    expect(parseCommsOwnerHistoryArgs({ channel: 'telegram' })).toEqual({ limit: 50, filter: { channel: 'telegram' } });
    expect(parseCommsOwnerHistoryArgs({ direction: 'inbound' })).toEqual({ limit: 50, filter: { direction: 'inbound' } });
    expect(parseCommsOwnerHistoryArgs({ since: '2h' })).toEqual({ limit: 50, filter: { since: expect.any(Number) } });
    expect(parseCommsOwnerHistoryArgs({ beforeAt: '2026-01-02T00:00:00Z' })).toEqual({ limit: 50, filter: { beforeAt: Date.parse('2026-01-02T00:00:00Z') } });
    expect(parseCommsOwnerHistoryArgs({ contains: 'deploy fix' })).toEqual({ limit: 50, filter: { contains: 'deploy fix' } });
    expect(parseCommsOwnerHistoryArgs({ replyTo: 'message-2' })).toEqual({ limit: 50, filter: { replyTo: 'message-2' } });
    expect(parseCommsOwnerHistoryArgs({ limit: COMMS_OWNER_HISTORY_LIMIT_MAX })).toEqual({ limit: COMMS_OWNER_HISTORY_LIMIT_MAX });
    for (const bad of [
      { channel: 'sms' }, { direction: 'sideways' }, { since: 'bogus' }, { beforeAt: 'bogus' },
      { contains: '' }, { contains: 'x'.repeat(513) }, { replyTo: 'has space' }, { replyTo: 'short' },
      { limit: 0 }, { limit: COMMS_OWNER_HISTORY_LIMIT_MAX + 1 }, { before: 0 }, { before: '9' },
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { extra: 1 },
    ]) expect(parseCommsOwnerHistoryArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the page verbatim otherwise', async () => {
    expect(await handleCommsOwnerHistoryTool({ limit: 0 })).toEqual({ error: 'invalid' });
    expect(await handleCommsOwnerHistoryTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    const dir = runsDir([{ first: 1, last: 1, messages: [message(1)] }]);
    // The tool resolves the server-owned runs dir; exercise the same read
    // the handler delegates to with the crafted dir injected.
    const view = await readCommsOwnerHistory({ limit: 50 }, { runsDir: dir });
    expect((view as ReturnType<typeof readOwnerThreadHistory>).messages.map(m => m.seq)).toEqual([1]);
  });
});
