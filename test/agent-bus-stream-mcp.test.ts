/**
 * ashlr_agent_bus_stream: the bounded raw bus watch over the native MCP
 * surface — the same `followBusStream` projection `phm fleet bus-follow`
 * streams as JSONL and `phm comms bus watch` pages under its own
 * checkpoint loop, where every sibling native bus read
 * (`ashlr_agent_bus_page`, `ashlr_agent_bus_inbox`,
 * `ashlr_agent_bus_follow`, `ashlr_agent_bus_show`,
 * `ashlr_agent_bus_group`, `ashlr_agent_bus_work_feed`,
 * `ashlr_agent_bus_wakes`) answers a point-in-time slice and none waits
 * on the raw stream itself. The adapter is
 * `src/core/agents/bus-stream-mcp.ts`; unlike the addressed follow it is
 * native-only — the fleet server keeps `fleet_agent_follow` for the
 * addressed watch and `fleet bus-follow` stays a CLI stream.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks, an `agent` key (the raw stream is
 * fleet-wide — there is no addressed default to require) and every
 * malformed filter before the follower runs, the read-class KILL
 * exemption, and the real bounded watch against the hermetic ASHLR_HOME
 * exactly as `phm` resolves it — while the adapter's own
 * parse/read/handle seam is covered with an injected follower for the
 * record bound, terminal-status passthrough, root pinning and
 * checkpoint exclusion the live store cannot stage deterministically.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through the same `appendBusInbox`
 * the CLI uses. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import {
  AGENT_BUS_STREAM_MAX_MS, AGENT_BUS_STREAM_MAX_RECORDS,
  handleAgentBusStreamTool, parseAgentBusStreamArgs, readAgentBusStream,
} from '../src/core/agents/bus-stream-mcp.js';
import {
  followBusStream,
  type BusFollowRecord, type BusFollowRequest, type BusFollowResult,
} from '../src/core/fleet/bus-follow-stream.js';

const NAME = 'ashlr_agent_bus_stream';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-stream-mcp-'));
  // Mirror the inbox fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function post(id: string, over: Record<string, unknown> = {}, from = 'agent:nova', to = 'agent:worker-a') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `body ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

type StreamMessage = Extract<BusFollowRecord, { type: 'message' }>;

const streamMessage = (over: Partial<StreamMessage> = {}): StreamMessage => ({
  type: 'message', cursor: 7, receivedAt: 1_800_000_000_000,
  envelope: {
    id: 'm-1', from: 'agent:sender', to: 'agent:planner', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'ping' },
  },
  ...over,
});

const checkpoint = (cursor: number): BusFollowRecord => ({ type: 'checkpoint', cursor });

/** A follower that emits the given records then reports the canned result. */
const fakeFollow = (
  records: BusFollowRecord[],
  result: Partial<BusFollowResult> = {},
): typeof followBusStream =>
  async (_request, deps) => {
    for (const record of records) await deps.emit(record);
    const delivered = records.filter(record => record.type === 'message').length;
    return { status: 'expired', cursor: 9, delivered, elapsedMs: 5, ...result };
  };

describe('ashlr_agent_bus_stream registration', () => {
  it('is a read-class native tool with the shared stream schema and required durationMs', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        after: { type: 'integer', minimum: 0, default: 0 },
        durationMs: { type: 'integer', minimum: 1, maximum: 60000 },
        intervalMs: { type: 'integer', minimum: 100, maximum: 60000 },
        untilReply: { type: 'boolean' },
        to: { type: 'string' },
        from: { type: 'string' },
        excludeFrom: { type: 'string' },
        with: { type: 'string' },
        channel: { type: 'string' },
        groupTopic: { type: 'string' },
        job: { type: 'string' },
        key: { type: 'string' },
        repo: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        thread: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        id: { type: 'string' },
        inReplyTo: { type: 'string' },
        kind: { enum: ['task', 'result', 'review', 'status', 'question'] },
        topic: { type: 'string' },
        bodyKind: { type: 'string' },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
      },
      required: ['durationMs'],
    });
    // The raw stream is fleet-wide — there is no addressed default, so no
    // agent key exists on this schema at all.
    const properties = (tool!.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(properties).not.toHaveProperty('agent');
  });
});

describe('parseAgentBusStreamArgs', () => {
  it('requires durationMs and defaults the resume cursor', () => {
    expect(parseAgentBusStreamArgs({ durationMs: 5_000 })).toEqual({ after: 0, durationMs: 5_000 });
    expect(AGENT_BUS_STREAM_MAX_MS).toBe(60_000);
    expect(AGENT_BUS_STREAM_MAX_RECORDS).toBe(200);
  });

  it('rejects a missing durationMs and malformed values', () => {
    for (const bad of [
      {}, { after: 3 },
      { durationMs: 0 }, { durationMs: -1 }, { durationMs: 60_001 },
      { durationMs: 1.5 }, { durationMs: '5000' }, { durationMs: null }, { durationMs: true },
      { durationMs: 1, agent: 'planner' },
    ]) expect(parseAgentBusStreamArgs(bad)).toBeNull();
  });

  it('bounds the optional cursor and poll interval', () => {
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, after: 12, intervalMs: 250 }))
      .toMatchObject({ after: 12, intervalMs: 250 });
    for (const bad of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { intervalMs: 0 }, { intervalMs: 99 }, { intervalMs: 60_001 }, { intervalMs: 1.5 }, { intervalMs: '250' },
      { intervalMs: null },
    ]) expect(parseAgentBusStreamArgs({ durationMs: 1_000, ...bad })).toBeNull();
  });

  it('maps every raw-stream filter onto the BusFollowRequest fields', () => {
    const parsed = parseAgentBusStreamArgs({
      durationMs: 2_000, after: 3, intervalMs: 100,
      to: 'agent:planner', channel: 'ops', groupTopic: 'general', job: 'RQ-9', key: 'repo:org/repo', repo: 'org/repo',
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P1', thread: 't-1',
      since: '1800000000000', before: '1700000000000',
      contains: '  Parser   Fix ', id: 'm-9', inReplyTo: 'm-0',
      kind: 'task', topic: 'fleet.deploy', bodyKind: 'work.result', result: 'failed',
    });
    expect(parsed).toMatchObject({
      after: 3, durationMs: 2_000, intervalMs: 100,
      to: 'agent:planner', channel: 'ops', groupTopic: 'general', job: 'RQ-9', key: 'repo:org/repo', repo: 'org/repo',
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P1', thread: 't-1',
      since: 1800000000000, before: 1700000000000,
      contains: 'parser fix', id: 'm-9', inReplyTo: 'm-0',
      kind: 'task', topic: 'fleet.deploy', bodyKind: 'work.result', result: 'failed',
    });
  });

  it('keeps the protocol-v1 kind vocabulary — inbox delivery kinds never parse', () => {
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, kind: 'task' })).toMatchObject({ kind: 'task' });
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, kind: 'result' })).toMatchObject({ kind: 'result' });
    for (const kind of ['dm', 'channel', 'handoff', 'legacy', 'bogus', 'Task']) {
      expect(parseAgentBusStreamArgs({ durationMs: 1_000, kind }), kind).toBeNull();
    }
  });

  it('parses untilReply only beside inReplyTo — the bounded wait-for-reply', () => {
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, untilReply: true, inReplyTo: 'm-0' }))
      .toMatchObject({ untilReply: true, inReplyTo: 'm-0' });
    // `false` is a valid explicit no — it parses and never reaches the follower as true.
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, untilReply: false }))
      .not.toHaveProperty('untilReply');
    // Without the citation the flag is meaningless — refused before any store read.
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, untilReply: true })).toBeNull();
    for (const bad of [
      { durationMs: 1_000, untilReply: 'yes' }, { durationMs: 1_000, untilReply: 1 },
      { durationMs: 1_000, untilReply: null },
    ]) expect(parseAgentBusStreamArgs(bad)).toBeNull();
  });

  it('enforces the with→to pairwise rule the CLI watches share', () => {
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, with: 'agent:peer' })).toBeNull();
    expect(parseAgentBusStreamArgs({ durationMs: 1_000, to: 'agent:a', with: 'agent:peer' }))
      .toMatchObject({ to: 'agent:a', with: 'agent:peer' });
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { durationMs: 1, extra: 1 }, { durationMs: 1, root: '/tmp/fake' },
      { durationMs: 1, path: '/tmp/x' }, { durationMs: 1, cwd: '/tmp' },
      { durationMs: 1, runsDir: '/tmp' }, { durationMs: 1, home: '/tmp' },
      { durationMs: 1, now: 0 }, { durationMs: 1, clock: 'x' }, { durationMs: 1, limit: 5 }, { durationMs: 1, matched: true },
      { durationMs: 1, to: 'has space' }, { durationMs: 1, from: '' }, { durationMs: 1, excludeFrom: 5 },
      { durationMs: 1, with: 'has space', to: 'agent:a' }, { durationMs: 1, job: 'has space' },
      { durationMs: 1, key: 'bogus' }, { durationMs: 1, key: 'repo:bad' }, { durationMs: 1, key: '' }, { durationMs: 1, key: 5 },
      { durationMs: 1, repo: 'bogus' }, { durationMs: 1, repo: 'has space' }, { durationMs: 1, repo: 'org/repo/extra' },
      { durationMs: 1, repo: '' }, { durationMs: 1, repo: 5 },
      { durationMs: 1, thread: 'has space' }, { durationMs: 1, thread: '' },
      { durationMs: 1, priority: 'P9' }, { durationMs: 1, result: 'bogus' },
      { durationMs: 1, channel: 'Bad Channel!' }, { durationMs: 1, groupTopic: 'Bad!' },
      { durationMs: 1, topic: 'Bad Topic' }, { durationMs: 1, topic: 'deploy:extra' },
      { durationMs: 1, topic: 'Fleet.deploy' }, { durationMs: 1, topic: '' },
      { durationMs: 1, since: 'never' }, { durationMs: 1, before: 'never' }, { durationMs: 1, since: 5 },
      { durationMs: 1, contains: '' }, { durationMs: 1, contains: '   ' }, { durationMs: 1, contains: 5 },
      { durationMs: 1, id: 'has space' }, { durationMs: 1, inReplyTo: 5 }, { durationMs: 1, bodyKind: 'has space' },
      { durationMs: 1, key: 'bogus' }, { durationMs: 1, key: 'repo:bad' }, { durationMs: 1, key: 'has space' }, { durationMs: 1, key: 5 },
    ]) expect(parseAgentBusStreamArgs(bad)).toBeNull();
  });
});

describe('readAgentBusStream', () => {
  it('runs the shared follower with the parsed request and collects message records', async () => {
    let seenRequest: BusFollowRequest | undefined;
    const follow: typeof followBusStream = async (request, deps) => {
      seenRequest = request;
      await deps.emit(streamMessage({ cursor: 3 }));
      await deps.emit(checkpoint(4));
      await deps.emit(streamMessage({ cursor: 8 }));
      return { status: 'expired', cursor: 9, delivered: 2, elapsedMs: 7 };
    };
    const result = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 5_000, after: 4, intervalMs: 250, kind: 'task' })!,
      { follow });
    expect(seenRequest).toMatchObject({
      after: 4, durationMs: 5_000, intervalMs: 250, kind: 'task',
    });
    // The store root stays server-owned — a caller root can never reach the follower.
    expect(seenRequest!.root).toBeUndefined();
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      outcome: 'expired', cursor: 9, delivered: 2, elapsedMs: 7,
    });
    // Checkpoint records are cursor bookkeeping — never returned as payload.
    expect(result.records).toHaveLength(2);
    expect(result.records.every(record => record.type === 'message')).toBe(true);
    expect(result.records.map(record => record.cursor)).toEqual([3, 8]);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.note).toContain('cursor');
  });

  it('forwards every parsed filter into the follower request', async () => {
    let seenRequest: BusFollowRequest | undefined;
    const follow: typeof followBusStream = async (request, deps) => {
      seenRequest = request;
      await deps.emit(checkpoint(1));
      return { status: 'expired', cursor: 1, delivered: 0, elapsedMs: 1 };
    };
    await readAgentBusStream(parseAgentBusStreamArgs({
      durationMs: 1_000,
      to: 'agent:planner', channel: 'ops', groupTopic: 'general', job: 'RQ-1', key: 'repo:org/repo', repo: 'org/repo',
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P0', thread: 't-9', since: '1800000000000', before: '1700000000000',
      contains: 'Parser Fix', id: 'm-9', inReplyTo: 'm-0',
      kind: 'review', topic: 'fleet.*', bodyKind: 'wake', result: 'complete',
    })!, { follow });
    expect(seenRequest).toMatchObject({
      durationMs: 1_000,
      to: 'agent:planner', channel: 'ops', groupTopic: 'general', job: 'RQ-1', key: 'repo:org/repo', repo: 'org/repo',
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P0', thread: 't-9', since: 1800000000000, before: 1700000000000,
      contains: 'parser fix', id: 'm-9', inReplyTo: 'm-0',
      kind: 'review', topic: 'fleet.*', bodyKind: 'wake', result: 'complete',
    });
  });

  it('pins a forged caller root to undefined before the follower runs', async () => {
    let seenRequest: BusFollowRequest | undefined;
    const follow: typeof followBusStream = async (request, deps) => {
      seenRequest = request;
      await deps.emit(checkpoint(1));
      return { status: 'expired', cursor: 1, delivered: 0, elapsedMs: 1 };
    };
    // A direct readAgentBusStream caller forging `root` through `any` still
    // cannot redirect the store — the adapter pins it server-side.
    const forged = { ...(parseAgentBusStreamArgs({ durationMs: 1_000 })!), root: '/tmp/evil' } as never;
    await readAgentBusStream(forged, { follow });
    expect(seenRequest!.root).toBeUndefined();
  });

  it('reports limit and a bounded record slice when the watch emits past the record bound', async () => {
    const records: BusFollowRecord[] = [];
    for (let i = 0; i < AGENT_BUS_STREAM_MAX_RECORDS + 5; i += 1) {
      records.push(streamMessage({ cursor: i + 1 }));
    }
    const result = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 60_000 })!,
      { follow: fakeFollow(records, { status: 'cancelled', cursor: 205, delivered: 205, elapsedMs: 3 }) });
    expect(result.outcome).toBe('limit');
    expect(result.records).toHaveLength(AGENT_BUS_STREAM_MAX_RECORDS);
    // delivered is the follower's own accepted count — honest that more were emitted than returned.
    expect(result.delivered).toBe(AGENT_BUS_STREAM_MAX_RECORDS + 5);
    expect(result.cursor).toBe(205);
  });

  it('forwards untilReply into the follower request beside its inReplyTo filter', async () => {
    let seenRequest: BusFollowRequest | undefined;
    const follow: typeof followBusStream = async (request, deps) => {
      seenRequest = request;
      await deps.emit(checkpoint(3));
      return { status: 'replied', cursor: 3, delivered: 1, elapsedMs: 2 };
    };
    const result = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 5_000, inReplyTo: 'm-0', untilReply: true })!,
      { follow });
    expect(seenRequest).toMatchObject({ inReplyTo: 'm-0', untilReply: true });
    expect(result.outcome).toBe('replied');
  });

  it.each([
    'expired', 'replied', 'cancelled', 'source-unavailable', 'output-unavailable', 'invalid',
  ] as const)('passes the follower terminal status through as outcome: %s', async status => {
    const result = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 1_000 })!,
      { follow: fakeFollow([], { status, cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect(result.outcome).toBe(status);
    expect(result.records).toEqual([]);
  });

  it('passes the follower\'s verified skipped count through and omits it when unverified', async () => {
    const verified = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 1_000 })!,
      { follow: fakeFollow([], { status: 'expired', cursor: 3, delivered: 0, elapsedMs: 1, skipped: 2 }) });
    expect(verified.skipped).toBe(2);
    const unverified = await readAgentBusStream(
      parseAgentBusStreamArgs({ durationMs: 1_000 })!,
      { follow: fakeFollow([], { status: 'source-unavailable', cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect('skipped' in unverified).toBe(false);
  });
});

describe('handleAgentBusStreamTool', () => {
  it('refuses malformed arguments before the follower runs', async () => {
    await expect(handleAgentBusStreamTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleAgentBusStreamTool({ durationMs: 1, root: '/tmp/x' }))
      .resolves.toEqual({ error: 'invalid' });
    // The raw stream has no agent parameter — an addressed watch is
    // ashlr_agent_bus_follow's job, never a silently ignored key here.
    await expect(handleAgentBusStreamTool({ agent: 'a', durationMs: 1 }))
      .resolves.toEqual({ error: 'invalid' });
  });
});

describe('ashlr_agent_bus_stream argument gates', () => {
  it('refuses caller roots, runs dirs, wait budgets, clocks, agent and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'clock', 'waitMs', 'path', 'op', 'extra', 'limit', 'matched', 'agent']) {
      const result = await callNativeTool(NAME, { durationMs: 1, [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses a missing durationMs and malformed filter values before any store read', async () => {
    for (const args of [
      {}, { after: 3 },
      { durationMs: 0 }, { durationMs: 60_001 }, { durationMs: 'x' },
      { durationMs: 1, after: -1 }, { durationMs: 1, intervalMs: 99 },
      { durationMs: 1, to: 'has space' }, { durationMs: 1, kind: 'dm' }, { durationMs: 1, kind: 'bogus' },
      { durationMs: 1, topic: 'Bad Topic' }, { durationMs: 1, priority: 'P9' },
      { durationMs: 1, result: 'bogus' }, { durationMs: 1, channel: 'Bad Channel!' },
      { durationMs: 1, since: 'never' }, { durationMs: 1, before: 'never' },
      { durationMs: 1, contains: '' }, { durationMs: 1, id: 'has space' },
      { durationMs: 1, untilReply: true }, { durationMs: 1, untilReply: 'yes' },
      { durationMs: 1, with: 'agent:peer' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { durationMs: 1 });
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(['expired', 'source-unavailable']).toContain(page['outcome']);
    expect(Array.isArray(page['records'])).toBe(true);
  });
});

describe('ashlr_agent_bus_stream read', () => {
  it('watches the raw stream and reports the honest bounded outcome', async () => {
    // The raw stream is fleet-wide: mail addressed anywhere emits — no
    // addressed-inbox projection narrows it.
    post('m-1', { body: { kind: 'note', text: 'first ping' } }, 'agent:nova', 'agent:worker-a');
    post('m-2', { priority: 'P0' }, 'agent:lead', 'group:eng:general');
    post('m-3', {}, 'agent:bot', 'fleet.deploy');

    const watch = payload(await callNativeTool(NAME, { durationMs: 200 }));
    expect(watch['outcome']).toBe('expired');
    expect(watch['schemaVersion']).toBe(1);
    expect(watch['snapshotKind']).toBe('local-persisted');
    expect(watch['authority']).toBe('none');
    const records = watch['records'] as { type: string; envelope: { id: string } }[];
    expect(records.map(record => record.envelope.id).sort()).toEqual(['m-1', 'm-2', 'm-3']);
    expect(records.every(record => record.type === 'message')).toBe(true);
    expect(typeof watch['cursor']).toBe('number');
    expect(watch['delivered']).toBe(3);
    expect(typeof watch['elapsedMs']).toBe('number');
    expect(typeof watch['note']).toBe('string');

    // The returned cursor is the safe resume point: a second watch from it
    // replays nothing.
    const resumed = payload(await callNativeTool(NAME, { durationMs: 200, after: watch['cursor'] }));
    expect(resumed['outcome']).toBe('expired');
    expect(resumed['records']).toEqual([]);
  });

  it('applies the raw stream filters inside the watch', async () => {
    post('m-note', { body: { kind: 'note', text: 'parser fix' } });
    post('m-result', { body: { kind: 'work.result', outcome: 'failed', jobId: 'job-9' } });
    post('m-proto', { to: 'fleet.deploy', body: { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy' }, text: 'ship it' } });
    post('m-claim', { body: { kind: 'work.post', jobId: 'job-claim', title: 'x', claimKeys: ['repo:org/repo'] } });
    post('m-other-claim', { body: { kind: 'work.post', jobId: 'job-other', title: 'y', claimKeys: ['repo:other/repo'] } });
    post('m-own-repo', { body: { kind: 'work.post', jobId: 'job-own', title: 'z', repo: 'Org/Repo' } });

    const byResult = payload(await callNativeTool(NAME, { durationMs: 200, result: 'failed' }));
    const resultRecords = byResult['records'] as { envelope: { id: string } }[];
    expect(resultRecords.map(record => record.envelope.id)).toEqual(['m-result']);

    const byKind = payload(await callNativeTool(NAME, { durationMs: 200, kind: 'task' }));
    const kindRecords = byKind['records'] as { envelope: { id: string } }[];
    expect(kindRecords.map(record => record.envelope.id)).toEqual(['m-proto']);

    const byTopic = payload(await callNativeTool(NAME, { durationMs: 200, topic: 'fleet.*' }));
    const topicRecords = byTopic['records'] as { envelope: { id: string } }[];
    expect(topicRecords.map(record => record.envelope.id)).toEqual(['m-proto']);

    const byId = payload(await callNativeTool(NAME, { durationMs: 200, id: 'm-note' }));
    const idRecords = byId['records'] as { envelope: { id: string } }[];
    expect(idRecords.map(record => record.envelope.id)).toEqual(['m-note']);

    const byContains = payload(await callNativeTool(NAME, { durationMs: 200, contains: 'parser' }));
    const containsRecords = byContains['records'] as { envelope: { id: string } }[];
    expect(containsRecords.map(record => record.envelope.id)).toEqual(['m-note']);

    const byKey = payload(await callNativeTool(NAME, { durationMs: 200, key: 'repo:org/repo' }));
    const keyRecords = byKey['records'] as { envelope: { id: string } }[];
    expect(keyRecords.map(record => record.envelope.id)).toEqual(['m-claim']);

    // `repo` keeps bodies that provably scope to the owner/name slug — the
    // claim-keyed post and the post naming the repo on its own field, whose
    // slug matches case-insensitively; the other-repo post and every
    // repo-less body stay out.
    const byRepo = payload(await callNativeTool(NAME, { durationMs: 200, repo: 'org/repo' }));
    const repoRecords = byRepo['records'] as { envelope: { id: string } }[];
    expect(repoRecords.map(record => record.envelope.id)).toEqual(['m-claim', 'm-own-repo']);
  });

  it('narrows to one addressed pending set under --to without requiring registration', async () => {
    post('mine', {}, 'agent:nova', 'worker-a');
    post('theirs', {}, 'agent:nova', 'worker-b');
    post('channel-post', {}, 'agent:nova', 'group:eng:general');

    const watch = payload(await callNativeTool(NAME, { durationMs: 200, to: 'worker-a' }));
    const records = watch['records'] as { envelope: { id: string; to: string } }[];
    // worker-a is unregistered, so the addressed-pending matcher degrades to
    // exact-label matching — 'worker-a' mail only, never a widened guess.
    expect(records.map(record => record.envelope.id)).toEqual(['mine']);
    expect(records[0]!.envelope.to).toBe('worker-a');
  });

  it('ends replied on the first page that emits the awaited citation', async () => {
    post('m-ask', { body: { kind: 'note', text: 'question' } });
    post('m-answer', { body: { kind: 'note', text: 'the reply', inReplyTo: 'm-ask' } });

    const watch = payload(await callNativeTool(NAME, {
      durationMs: 5_000, inReplyTo: 'm-ask', untilReply: true,
    }));
    expect(watch['outcome']).toBe('replied');
    const records = watch['records'] as { envelope: { id: string } }[];
    expect(records.map(record => record.envelope.id)).toEqual(['m-answer']);
  });

  it('keeps an empty watch honest — no envelope emitted inside the call is not an empty bus', async () => {
    const watch = payload(await callNativeTool(NAME, { durationMs: 200 }));
    expect(watch['outcome']).toBe('expired');
    expect(watch['records']).toEqual([]);
    expect(watch['delivered']).toBe(0);
    expect(watch['note']).toContain('not that the bus is empty');
  });
});
