/**
 * ashlr_comms_mason_thread / fleet_mason_thread: the merged cross-channel
 * owner thread — `readMasonThread`, the `phantom.mason.thread.v1`
 * projection `phm mason thread`, the Verse mason-thread API and the web
 * pane serve — over both MCP surfaces through the one shared adapter in
 * `src/core/comms/mason-thread-mcp.ts`. `ashlr_comms_thread` reads only
 * the single owner thread's live window; `ashlr_comms_owner_history` the
 * archived owner pages; `ashlr_comms_inbox` the ranked pending items —
 * none answers "what did Mason send across every channel,
 * deduplicated into one item per request, and where does each stand" in
 * one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation plus the shared parser's strict argument allowlist
 * that refuses caller roots/runs dirs and every malformed filter before
 * any store read, the read-class safety that keeps working under KILL —
 * while the merged read itself runs against crafted owner-thread,
 * MASON-INBOX and order-trace fixtures through the adapter's own dep
 * seams, exactly as the CLI's `--runs-dir`/`--bus-root` overrides and
 * `trace` injection drive `readMasonThread`.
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
  COMMS_MASON_THREAD_DEFAULT_SINCE, handleCommsMasonThreadTool, parseCommsMasonThreadArgs,
  readCommsMasonThread,
} from '../src/core/comms/mason-thread-mcp.js';
import { MASON_THREAD_SCHEMA, readMasonThread } from '../src/core/comms/mason-thread.js';
import { acceptOwnerInbound, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import type { OrderTraceV1 } from '../src/core/fleet/order-trace.js';

const NAME = 'ashlr_comms_mason_thread';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  rmSync(join(fixedOwnerRunsDir(), 'leader'), { recursive: true, force: true });
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

const noTrace = async (): Promise<OrderTraceV1> => ({ v: 1, generatedAt: '', sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy' }, orders: [] });

/** A temp runs dir plus crafted owner options — the same fixture `mason-thread.test.ts` drives the CLI read with. */
function fixture(trace: () => Promise<OrderTraceV1> = noTrace) {
  const runsDir = mkdtempSync(join(tmpdir(), 'comms-mason-thread-')); roots.push(runsDir);
  const busRoot = join(runsDir, 'bus');
  const owner: OwnerThreadOptions = {
    runsDir, busRoot, now: () => NOW,
    settings: { owners: { imessage: 'mason', desktop: 'mason' }, secretHandles: {}, imessageBridge: 'loopback', confirmed: true, team: [{ channel: 'bus', id: 'mason' }] },
    mailbox: { async accept() { return { status: 'accepted' }; } },
    transports: { desktop: { async pull() { return []; }, async deliver() { return { status: 'sent', reason: 'ok' }; } } },
  };
  const read = (args: Parameters<typeof readCommsMasonThread>[0]) =>
    readCommsMasonThread(args, {
      runsDir, busRoot, owner, now: NOW,
      read: opts => readMasonThread({ ...opts, trace }),
    });
  const inbound = (channel: 'imessage' | 'desktop', key: string, text: string, at: number) =>
    acceptOwnerInbound({ channel, senderId: 'mason', text, idempotencyKey: key, at }, owner);
  return { runsDir, busRoot, owner, read, inbound };
}

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_mason_thread registration', () => {
  it('is a read-class native tool with the shared window schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        since: { type: 'string' },
        before: { type: 'string' },
        channel: { type: 'string', pattern: '^[a-z0-9._-]{1,32}$' },
        direction: { enum: ['inbound', 'outbound'] },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        job: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
      },
    });
    expect((tool!.inputSchema as { required?: string[] }).required ?? []).toEqual([]);
  });
});

describe('ashlr_comms_mason_thread argument gates', () => {
  it('refuses caller roots, runs dirs, clocks and unknown keys before any store read', async () => {
    for (const key of ['root', 'runsDir', 'busRoot', 'cwd', 'now', 'path', 'configDir', 'owner', 'trace', 'extra', 'json']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filters before any store read', async () => {
    for (const args of [
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(33) }, { channel: 5 }, { channel: null },
      { direction: 'sideways' }, { direction: 1 }, { direction: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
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
    expect(payload(result)['schema']).toBe(MASON_THREAD_SCHEMA);
  });
});

describe('ashlr_comms_mason_thread read', () => {
  it('serves the phantom.mason.thread.v1 projection with envelope metadata and honest gaps', async () => {
    const f = fixture();
    await f.inbound('imessage', 'mcp-key-1', 'Ship the docs fix', NOW - 120_000);
    await f.inbound('desktop', 'mcp-key-2', 'ship the  docs fix', NOW - 90_000);
    const result = await f.read({ sinceMs: NOW - 86_400_000 });
    if ('status' in result) throw new Error('expected the thread view, got unavailable');
    const view = result;
    expect(view.schema).toBe(MASON_THREAD_SCHEMA);
    expect(view.as_of).toBe(new Date(NOW).toISOString());
    expect(view.since).toBe(new Date(NOW - 86_400_000).toISOString());
    expect(view.before).toBeUndefined();
    // The same request seen on two channels merges into one item.
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ dir: 'in', channel: 'imessage', also_on: ['desktop'], state: 'RECEIVED' });
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('links jobs from the order trace and slices by channel, direction, contains and the [since, before) window', async () => {
    const iso = new Date(NOW - 300_000).toISOString();
    const inboxLine = `${iso} [src:telegram id:abc123] [also:slack] Fix the login page\n`;
    const [entry] = (await import('../src/core/fleet/mason-inbox.js')).parseInbox(inboxLine);
    const traced = async (): Promise<OrderTraceV1> => ({
      ...(await noTrace()),
      orders: [{ at: entry!.at, source: entry!.source, key: 'k', jobs: [{ id: 'RQ-ONE', lane: null, state: 'launched', url: null }] }],
    });
    const g = fixture(traced);
    const leader = join(g.runsDir, 'leader'); mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'MASON-INBOX.md'), inboxLine);
    await g.inbound('imessage', 'mcp-key-dir', 'please answer this', NOW - 200_000);
    await sendOwnerReply({ text: 'Answering now.', idempotencyKey: 'reply-mcp' }, g.owner);
    const view = async (extra: { beforeMs?: number; channel?: string; direction?: 'inbound' | 'outbound'; contains?: string; job?: string } = {}) => {
      const result = await g.read({ sinceMs: NOW - 86_400_000, ...extra });
      if ('status' in result) throw new Error('expected the thread view, got unavailable');
      return result;
    };
    // The inbox item carries its order-trace job and RUNNING state.
    const all = await view();
    const inboxItem = all.items.find(i => i.channel === 'telegram');
    expect(inboxItem).toMatchObject({ state: 'RUNNING', job_ids: ['RQ-ONE'], also_on: ['slack'] });
    expect((await view({ channel: 'slack' })).items.map(i => i.channel)).toEqual(['telegram']);
    expect((await view({ direction: 'outbound' })).items.map(i => i.dir)).toEqual(['out']);
    expect((await view({ contains: 'LOGIN page' })).items.map(i => i.text)).toEqual(['Fix the login page']);
    // --job keeps only items whose printed job_ids name the id; the owner
    // inbound and the unlinked reply never match.
    expect((await view({ job: 'RQ-ONE' })).items.map(i => [i.text, i.job_ids])).toEqual([['Fix the login page', ['RQ-ONE']]]);
    expect((await view({ job: 'RQ-TWO' })).items).toEqual([]);
    // The reply stamped at NOW falls outside the [since, before) ceiling.
    const beforeMs = NOW - 150_000;
    const bounded = await view({ beforeMs });
    expect(bounded.before).toBe(new Date(beforeMs).toISOString());
    expect(bounded.items.map(i => i.text)).toEqual(['Fix the login page', 'please answer this']);
  });

  it('reports a throwing read as unavailable — never an invented empty or complete thread', async () => {
    const result = await readCommsMasonThread(
      { sinceMs: NOW - 86_400_000 },
      { runsDir: '/server-owned', read: (() => { throw new Error('thread store unreadable'); }) as typeof readMasonThread },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'mason-thread-unreadable',
    });
    expect('items' in result).toBe(false);
    expect('gaps' in result).toBe(false);
  });
});

describe('ashlr_comms_mason_thread shared adapter', () => {
  it('parses the shared window and refuses everything else', () => {
    const now = NOW;
    expect(parseCommsMasonThreadArgs({}, now)).toEqual({ sinceMs: now - 86_400_000 });
    expect(parseCommsMasonThreadArgs({ since: '2h' }, now)).toEqual({ sinceMs: now - 7_200_000 });
    expect(parseCommsMasonThreadArgs({ before: '1h' }, now)).toEqual({ sinceMs: now - 86_400_000, beforeMs: now - 3_600_000 });
    expect(parseCommsMasonThreadArgs({ channel: 'telegram' }, now)).toEqual({ sinceMs: now - 86_400_000, channel: 'telegram' });
    expect(parseCommsMasonThreadArgs({ direction: 'inbound' }, now)).toEqual({ sinceMs: now - 86_400_000, direction: 'inbound' });
    expect(parseCommsMasonThreadArgs({ contains: 'deploy fix' }, now)).toEqual({ sinceMs: now - 86_400_000, contains: 'deploy fix' });
    expect(parseCommsMasonThreadArgs({ job: 'RQ-ONE' }, now)).toEqual({ sinceMs: now - 86_400_000, job: 'RQ-ONE' });
    for (const bad of [
      { channel: 'Bad Channel' }, { channel: 'x'.repeat(33) }, { direction: 'sideways' },
      { since: 'bogus' }, { before: 'bogus' }, { contains: '' }, { contains: 'x'.repeat(513) },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { owner: {} }, { trace: () => {} }, { extra: 1 },
    ]) expect(parseCommsMasonThreadArgs(bad, now)).toBeNull();
    expect(COMMS_MASON_THREAD_DEFAULT_SINCE).toBe('1d');
  });

  it('returns an error payload for malformed arguments and the view verbatim otherwise', async () => {
    expect(await handleCommsMasonThreadTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsMasonThreadTool({ channel: 'Bad Channel' })).toEqual({ error: 'invalid' });
    // The tool resolves the server-owned roots; exercise the same read the
    // handler delegates to with the crafted dirs injected.
    const f = fixture();
    await f.inbound('imessage', 'mcp-key-handler', 'handler note', NOW - 60_000);
    const view = await f.read({ sinceMs: NOW - 86_400_000 });
    if ('status' in view) throw new Error('expected the thread view, got unavailable');
    expect(view.items.map(i => i.text)).toEqual(['handler note']);
  });
});
