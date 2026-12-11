/**
 * ashlr_agent_bus_follow: the bounded addressed-inbox watch over the
 * native MCP surface — the same `followAgentBus` projection `phm agents
 * bus follow` streams as JSONL and the isolated fleet server's
 * `fleet_agent_follow` serves as one bounded call, where every sibling
 * native bus read (`ashlr_agent_bus_inbox`, `ashlr_agent_bus_work`,
 * `ashlr_agent_bus_page`, `ashlr_agent_bus_show`, `ashlr_agent_bus_wakes`)
 * answers a point-in-time slice and none waits. The adapter is the shared
 * `src/core/agents/bus-follow-mcp.ts` implementation the fleet shim
 * re-exports, so argument rules, filter meanings and honest coverage can
 * never diverge between the two surfaces.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before the follower
 * runs, the read-class KILL exemption, and the real bounded watch against
 * the hermetic ASHLR_HOME exactly as `phm` resolves it — while the
 * adapter's own parse/read/handle seam is covered with an injected
 * follower for the record bound, terminal-status passthrough and
 * checkpoint exclusion the live store cannot stage deterministically.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through the same `appendBusInbox`
 * the CLI uses and identities through `registerAgentIdentity`. No real
 * ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import {
  AGENT_BUS_FOLLOW_MAX_MS, AGENT_BUS_FOLLOW_MAX_RECORDS,
  handleAgentBusFollowTool, parseAgentBusFollowArgs, readAgentBusFollow,
} from '../src/core/agents/bus-follow-mcp.js';
import {
  followAgentBus,
  type AgentBusFollowMessage, type AgentBusFollowRecord, type AgentBusFollowRequest,
  type AgentBusFollowResult,
} from '../src/core/agents/bus-follow.js';
import type { InboxMessage } from '../src/core/agents/bus-unified.js';

const NAME = 'ashlr_agent_bus_follow';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-follow-mcp-'));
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

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

function post(id: string, over: Record<string, unknown> = {}, from = 'agent:nova', to = 'agent:worker-a') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `body ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

const inboxMessage = (over: Partial<InboxMessage> = {}): InboxMessage => ({
  cursor: 7, receivedAt: 1_800_000_000_000, kind: 'dm', priority: 'P2',
  fromAgent: 'sender', channel: null,
  envelope: {
    id: 'm-1', from: 'agent:sender', to: 'agent:planner', priority: 'P2', ttl: 60_000,
    body: { kind: 'note', text: 'ping' },
  },
  ...over,
});

const followMessage = (over: Partial<AgentBusFollowMessage> = {}): AgentBusFollowMessage => ({
  type: 'message', ...inboxMessage(), summary: 'ping', ...over,
});

const checkpoint = (cursor: number): AgentBusFollowRecord => ({ type: 'checkpoint', cursor });

/** A follower that emits the given records then reports the canned result. */
const fakeFollow = (
  records: AgentBusFollowRecord[],
  result: Partial<AgentBusFollowResult> = {},
): typeof followAgentBus =>
  async (_request, _options, deps) => {
    for (const record of records) await deps.emit(record);
    const delivered = records.filter(record => record.type === 'message').length;
    return { status: 'expired', cursor: 9, delivered, elapsedMs: 5, ...result };
  };

describe('ashlr_agent_bus_follow registration', () => {
  it('is a read-class native tool with the shared follow schema and required agent/durationMs', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        agent: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        durationMs: { type: 'integer', minimum: 1, maximum: 60000 },
        intervalMs: { type: 'integer', minimum: 100, maximum: 60000 },
        untilReply: { type: 'boolean' },
        thread: { type: 'string' },
        from: { type: 'string' },
        excludeFrom: { type: 'string' },
        with: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        kind: { enum: ['dm', 'channel', 'handoff', 'legacy'] },
        job: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        channel: { type: 'string' },
        topic: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        inReplyTo: { type: 'string' },
        id: { type: 'string' },
        bodyKind: { type: 'string' },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
        repo: { type: 'string' },
      },
      required: ['agent', 'durationMs'],
    });
  });
});

describe('parseAgentBusFollowArgs', () => {
  it('requires agent and durationMs and defaults the resume cursor', () => {
    expect(parseAgentBusFollowArgs({ agent: 'planner', durationMs: 5_000 })).toEqual({
      agent: 'planner', after: 0, durationMs: 5_000, filters: {},
    });
    expect(AGENT_BUS_FOLLOW_MAX_MS).toBe(60_000);
    expect(AGENT_BUS_FOLLOW_MAX_RECORDS).toBe(200);
  });

  it('rejects a missing agent, a missing durationMs and malformed values', () => {
    for (const bad of [
      {}, { durationMs: 5_000 }, { agent: 'planner' },
      { agent: 5, durationMs: 1 }, { agent: '', durationMs: 1 }, { agent: 'has space', durationMs: 1 },
      { agent: 'a', durationMs: 0 }, { agent: 'a', durationMs: -1 }, { agent: 'a', durationMs: 60_001 },
      { agent: 'a', durationMs: 1.5 }, { agent: 'a', durationMs: '5000' }, { agent: 'a', durationMs: null },
      { agent: 'a', durationMs: true },
    ]) expect(parseAgentBusFollowArgs(bad)).toBeNull();
  });

  it('bounds the optional cursor and poll interval', () => {
    expect(parseAgentBusFollowArgs({ agent: 'a', durationMs: 1_000, after: 12, intervalMs: 250 }))
      .toMatchObject({ after: 12, intervalMs: 250 });
    for (const bad of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { intervalMs: 0 }, { intervalMs: 99 }, { intervalMs: 60_001 }, { intervalMs: 1.5 }, { intervalMs: '250' },
    ]) expect(parseAgentBusFollowArgs({ agent: 'a', durationMs: 1_000, ...bad })).toBeNull();
  });

  it('maps every shared inbox filter onto the page fields', () => {
    const parsed = parseAgentBusFollowArgs({
      agent: 'agent:planner', durationMs: 2_000, after: 3, intervalMs: 100,
      thread: 't-1', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P1', kind: 'handoff', job: 'RQ-9',
      since: '1800000000000', before: '1700000000000', channel: 'ops', topic: 'deploy', contains: '  Parser   Fix ',
      inReplyTo: 'm-0', id: 'm-9', bodyKind: 'work.result', result: 'failed', key: 'repo:o/n', repo: 'Acme/Widgets',
    });
    expect(parsed).toMatchObject({
      agent: 'agent:planner', after: 3, durationMs: 2_000, intervalMs: 100,
      filters: {
        thread: 't-1', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
        priority: 'P1', kind: 'handoff', job: 'RQ-9',
        since: 1800000000000, before: 1700000000000, channel: 'ops', topic: 'deploy', contains: 'parser fix',
        inReplyTo: 'm-0', id: 'm-9', bodyKind: 'work.result', result: 'failed', key: 'repo:o/n',
        // repo normalizes to the lowercase owner/name key the feed reads compare under.
        repo: 'acme/widgets',
      },
    });
  });

  it('parses untilReply only beside inReplyTo — the bounded wait-for-reply', () => {
    expect(parseAgentBusFollowArgs({ agent: 'a', durationMs: 1_000, untilReply: true, inReplyTo: 'm-0' }))
      .toMatchObject({ untilReply: true, filters: { inReplyTo: 'm-0' } });
    // `false` is a valid explicit no — it parses and never reaches the follower as true.
    expect(parseAgentBusFollowArgs({ agent: 'a', durationMs: 1_000, untilReply: false }))
      .not.toHaveProperty('untilReply');
    // Without the citation the flag is meaningless — refused before any store read.
    expect(parseAgentBusFollowArgs({ agent: 'a', durationMs: 1_000, untilReply: true })).toBeNull();
    for (const bad of [
      { agent: 'a', durationMs: 1_000, untilReply: 'yes' }, { agent: 'a', durationMs: 1_000, untilReply: 1 },
      { agent: 'a', durationMs: 1_000, untilReply: null },
    ]) expect(parseAgentBusFollowArgs(bad)).toBeNull();
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { agent: 'a', durationMs: 1, extra: 1 }, { agent: 'a', durationMs: 1, root: '/tmp/fake' },
      { agent: 'a', durationMs: 1, path: '/tmp/x' }, { agent: 'a', durationMs: 1, cwd: '/tmp' },
      { agent: 'a', durationMs: 1, runsDir: '/tmp' }, { agent: 'a', durationMs: 1, home: '/tmp' },
      { agent: 'a', durationMs: 1, thread: 'has space' }, { agent: 'a', durationMs: 1, thread: '' },
      { agent: 'a', durationMs: 1, priority: 'P9' }, { agent: 'a', durationMs: 1, kind: 'bogus' },
      { agent: 'a', durationMs: 1, result: 'bogus' }, { agent: 'a', durationMs: 1, channel: 'Bad Channel!' },
      { agent: 'a', durationMs: 1, topic: 'Bad Topic' }, { agent: 'a', durationMs: 1, topic: 'deploy:extra' },
      { agent: 'a', durationMs: 1, topic: '' }, { agent: 'a', durationMs: 1, topic: 'x'.repeat(33) },
      { agent: 'a', durationMs: 1, since: 'never' }, { agent: 'a', durationMs: 1, before: 'never' },
      { agent: 'a', durationMs: 1, contains: '' }, { agent: 'a', durationMs: 1, contains: '   ' },
      { agent: 'a', durationMs: 1, id: 'has space' }, { agent: 'a', durationMs: 1, inReplyTo: 5 },
      { agent: 'a', durationMs: 1, key: 'bogus' }, { agent: 'a', durationMs: 1, key: 'repo:' },
      { agent: 'a', durationMs: 1, key: 'has space' }, { agent: 'a', durationMs: 1, key: 5 },
      { agent: 'a', durationMs: 1, repo: 'has space' }, { agent: 'a', durationMs: 1, repo: 'noslash' },
      { agent: 'a', durationMs: 1, repo: 'a/b/c' }, { agent: 'a', durationMs: 1, repo: 5 }, { agent: 'a', durationMs: 1, repo: '' },
    ]) expect(parseAgentBusFollowArgs(bad)).toBeNull();
  });
});

describe('readAgentBusFollow', () => {
  it('runs the shared follower with the parsed request and collects message records', async () => {
    let seenRequest: AgentBusFollowRequest | undefined;
    const follow: typeof followAgentBus = async (request, _options, deps) => {
      seenRequest = request;
      await deps.emit(followMessage({ cursor: 3 }));
      await deps.emit(checkpoint(4));
      await deps.emit(followMessage({ cursor: 8, summary: 'second' }));
      return { status: 'expired', cursor: 9, delivered: 2, elapsedMs: 7 };
    };
    const result = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'planner', durationMs: 5_000, after: 4, intervalMs: 250, kind: 'dm' })!,
      { follow });
    expect(seenRequest).toMatchObject({
      agent: 'planner', after: 4, durationMs: 5_000, intervalMs: 250, kind: 'dm',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      agent: 'planner', outcome: 'expired', cursor: 9, delivered: 2, elapsedMs: 7,
    });
    // Checkpoint records are cursor bookkeeping — never returned as payload.
    expect(result.records).toHaveLength(2);
    expect(result.records.map(record => record.summary)).toEqual(['ping', 'second']);
    expect(result.records.every(record => record.type === 'message')).toBe(true);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.note).toContain('cursor');
  });

  it('forwards every parsed filter into the follower request', async () => {
    let seenRequest: AgentBusFollowRequest | undefined;
    const follow: typeof followAgentBus = async (request, _options, deps) => {
      seenRequest = request;
      await deps.emit(checkpoint(1));
      return { status: 'expired', cursor: 1, delivered: 0, elapsedMs: 1 };
    };
    await readAgentBusFollow(parseAgentBusFollowArgs({
      agent: 'a', durationMs: 1_000,
      thread: 't-9', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P0', kind: 'channel', job: 'RQ-1', since: '1800000000000', before: '1700000000000',
      channel: 'ops', topic: 'deploy', contains: 'Parser Fix', inReplyTo: 'm-0', id: 'm-9', bodyKind: 'wake', result: 'complete',
      key: 'repo:o/n', repo: 'O/N',
    })!, { follow });
    expect(seenRequest).toMatchObject({
      agent: 'a', durationMs: 1_000,
      thread: 't-9', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P0', kind: 'channel', job: 'RQ-1', since: 1800000000000, before: 1700000000000,
      channel: 'ops', topic: 'deploy', contains: 'parser fix', inReplyTo: 'm-0', id: 'm-9', bodyKind: 'wake', result: 'complete',
      key: 'repo:o/n', repo: 'o/n',
    });
  });

  it('reports limit and a bounded record slice when the watch emits past the record bound', async () => {
    const records: AgentBusFollowRecord[] = [];
    for (let i = 0; i < AGENT_BUS_FOLLOW_MAX_RECORDS + 5; i += 1) {
      records.push(followMessage({ cursor: i + 1, summary: `m${i}` }));
    }
    const result = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'planner', durationMs: 60_000 })!,
      { follow: fakeFollow(records, { status: 'cancelled', cursor: 205, delivered: 205, elapsedMs: 3 }) });
    expect(result.outcome).toBe('limit');
    expect(result.records).toHaveLength(AGENT_BUS_FOLLOW_MAX_RECORDS);
    // delivered is the follower's own accepted count — honest that more were emitted than returned.
    expect(result.delivered).toBe(AGENT_BUS_FOLLOW_MAX_RECORDS + 5);
    expect(result.cursor).toBe(205);
  });

  it('forwards untilReply into the follower request beside its inReplyTo filter', async () => {
    let seenRequest: AgentBusFollowRequest | undefined;
    const follow: typeof followAgentBus = async (request, _options, deps) => {
      seenRequest = request;
      await deps.emit(checkpoint(3));
      return { status: 'replied', cursor: 3, delivered: 1, elapsedMs: 2 };
    };
    const result = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'planner', durationMs: 5_000, inReplyTo: 'm-0', untilReply: true })!,
      { follow });
    expect(seenRequest).toMatchObject({ agent: 'planner', inReplyTo: 'm-0', untilReply: true });
    expect(result.outcome).toBe('replied');
  });

  it.each([
    'expired', 'replied', 'cancelled', 'source-unavailable', 'output-unavailable', 'invalid', 'unknown-agent',
  ] as const)('passes the follower terminal status through as outcome: %s', async status => {
    const result = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'ghost', durationMs: 1_000 })!,
      { follow: fakeFollow([], { status, cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect(result.outcome).toBe(status);
    expect(result.records).toEqual([]);
  });

  it('passes the follower\'s verified skipped count through and omits it when unverified', async () => {
    const verified = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'planner', durationMs: 1_000 })!,
      { follow: fakeFollow([], { status: 'expired', cursor: 3, delivered: 0, elapsedMs: 1, skipped: 2 }) });
    expect(verified.skipped).toBe(2);
    const unverified = await readAgentBusFollow(
      parseAgentBusFollowArgs({ agent: 'ghost', durationMs: 1_000 })!,
      { follow: fakeFollow([], { status: 'unknown-agent', cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect('skipped' in unverified).toBe(false);
  });
});

describe('handleAgentBusFollowTool', () => {
  it('refuses malformed arguments before the follower runs', async () => {
    await expect(handleAgentBusFollowTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleAgentBusFollowTool({ agent: 'a' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleAgentBusFollowTool({ agent: 'a', durationMs: 1, root: '/tmp/x' }))
      .resolves.toEqual({ error: 'invalid' });
  });
});

describe('ashlr_agent_bus_follow argument gates', () => {
  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra', 'limit', 'matched']) {
      const result = await callNativeTool(NAME, { agent: 'a', durationMs: 1, [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses a missing agent, a missing durationMs and malformed filter values before any store read', async () => {
    for (const args of [
      { durationMs: 1 }, { agent: 'a' },
      { agent: 'has space', durationMs: 1 }, { agent: 'a', durationMs: 0 }, { agent: 'a', durationMs: 60_001 },
      { agent: 'a', durationMs: 1, after: -1 }, { agent: 'a', durationMs: 1, intervalMs: 99 },
      { agent: 'a', durationMs: 1, thread: 'has space' }, { agent: 'a', durationMs: 1, priority: 'P9' },
      { agent: 'a', durationMs: 1, kind: 'bogus' }, { agent: 'a', durationMs: 1, result: 'bogus' },
      { agent: 'a', durationMs: 1, channel: 'Bad Channel!' }, { agent: 'a', durationMs: 1, topic: 'Bad Topic' },
      { agent: 'a', durationMs: 1, since: 'never' }, { agent: 'a', durationMs: 1, before: 'never' },
      { agent: 'a', durationMs: 1, contains: '' }, { agent: 'a', durationMs: 1, id: 'has space' },
      { agent: 'a', durationMs: 1, untilReply: true }, { agent: 'a', durationMs: 1, untilReply: 'yes' },
      { agent: 'a', durationMs: 1, repo: 'has space' }, { agent: 'a', durationMs: 1, repo: 'noslash' },
      { agent: 'a', durationMs: 1, repo: 'a/b/c' }, { agent: 'a', durationMs: 1, repo: 5 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { agent: 'a', durationMs: 1 });
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(['expired', 'source-unavailable', 'unknown-agent']).toContain(page['outcome']);
    expect(Array.isArray(page['records'])).toBe(true);
  });
});

describe('ashlr_agent_bus_follow read', () => {
  it('watches a registered agent\'s addressed mail and reports the honest bounded outcome', async () => {
    register('worker-a');
    post('m-1', { body: { kind: 'note', text: 'first ping', thread: 't-1' } });
    post('m-2', { priority: 'P0', body: { kind: 'note', text: 'second ping' } });
    // Mail addressed elsewhere never enters worker-a's watch.
    post('m-other', {}, 'agent:nova', 'agent:worker-b');

    const watch = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1 }));
    expect(watch['agent']).toBe('worker-a');
    expect(watch['outcome']).toBe('expired');
    expect(watch['schemaVersion']).toBe(1);
    expect(watch['snapshotKind']).toBe('local-persisted');
    expect(watch['authority']).toBe('none');
    const records = watch['records'] as { type: string; summary?: string; envelope: { id: string } }[];
    expect(records.map(record => record.envelope.id).sort()).toEqual(['m-1', 'm-2']);
    expect(records.every(record => record.type === 'message')).toBe(true);
    expect(typeof watch['cursor']).toBe('number');
    expect(watch['delivered']).toBe(2);
    expect(typeof watch['elapsedMs']).toBe('number');
    expect(typeof watch['note']).toBe('string');

    // The returned cursor is the safe resume point: a second watch from it
    // replays nothing.
    const resumed = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, after: watch['cursor'] }));
    expect(resumed['outcome']).toBe('expired');
    expect(resumed['records']).toEqual([]);
  });

  it('applies the shared inbox filters inside the watch', async () => {
    register('worker-a');
    post('m-dm', { body: { kind: 'note', text: 'parser fix', thread: 't-1' } });
    post('m-priority', { priority: 'P0' });
    post('m-result', { body: { kind: 'work.result', outcome: 'failed', jobId: 'job-9' } });

    const byKind = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, kind: 'handoff' }));
    expect(byKind['records']).toEqual([]);

    const byThread = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, thread: 't-1' }));
    const threadRecords = byThread['records'] as { envelope: { id: string } }[];
    expect(threadRecords.map(record => record.envelope.id)).toEqual(['m-dm']);

    const byResult = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, result: 'failed' }));
    const resultRecords = byResult['records'] as { envelope: { id: string } }[];
    expect(resultRecords.map(record => record.envelope.id)).toEqual(['m-result']);

    const byContains = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, contains: 'parser' }));
    const containsRecords = byContains['records'] as { envelope: { id: string } }[];
    expect(containsRecords.map(record => record.envelope.id)).toEqual(['m-dm']);
  });

  it('applies the key claim-overlap filter inside the watch', async () => {
    register('worker-a');
    post('m-post', { body: { kind: 'work.post', jobId: 'RQ-K-1', title: 't', repo: 'o/n',
      claimKeys: ['repo:o/n'] } });
    post('m-queue', { body: { kind: 'work.post', jobId: 'RQ-K-2', title: 't', repo: 'o/n',
      claimKeys: ['queue:RQ-K-2'] } });
    post('m-note', { body: { kind: 'note', text: 'plain', claimKey: 'repo:o/n' } });

    const ids = (watch: Record<string, unknown>) =>
      (watch['records'] as { envelope: { id: string } }[]).map(record => record.envelope.id).sort();
    const byRepo = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, key: 'repo:o/n' }));
    expect(ids(byRepo)).toEqual(['m-post']);
    const byQueue = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, key: 'queue:RQ-K-2' }));
    expect(ids(byQueue)).toEqual(['m-queue']);
    const byMiss = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, key: 'repo:other/repo' }));
    expect(ids(byMiss)).toEqual([]);
  });

  it('applies the repo body-scope filter inside the watch', async () => {
    register('worker-a');
    // A work.post naming the repo on its own slug.
    post('m-post', { body: { kind: 'work.post', jobId: 'RQ-R-1', title: 't', repo: 'o/n',
      claimKeys: ['repo:o/n'] } });
    // A work.result whose own claimKey is repo-scoped to the same repo.
    post('m-res-repo', { body: { kind: 'work.result', jobId: 'RQ-R-1', claimKey: 'repo:o/n',
      queueId: 'q', receiptId: 'r', outcome: 'complete' } });
    // A work.result whose claimKey is queue-scoped names no repo — never matches.
    post('m-res-queue', { body: { kind: 'work.result', jobId: 'RQ-R-2', claimKey: 'queue:RQ-R-2',
      queueId: 'q', receiptId: 'r', outcome: 'complete' } });
    // A work.post naming a different repo and a note never scope to o/n.
    post('m-post-other', { body: { kind: 'work.post', jobId: 'RQ-R-3', title: 't', repo: 'other/repo',
      claimKeys: ['repo:other/repo'] } });
    post('m-note', { body: { kind: 'note', text: 'plain' } });

    const ids = (watch: Record<string, unknown>) =>
      (watch['records'] as { envelope: { id: string } }[]).map(record => record.envelope.id).sort();
    const byRepo = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, repo: 'o/n' }));
    expect(ids(byRepo)).toEqual(['m-post', 'm-res-repo']);
    const byRepoCase = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, repo: 'O/N' }));
    expect(ids(byRepoCase)).toEqual(['m-post', 'm-res-repo']);
    const byMiss = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1, repo: 'absent/repo' }));
    expect(ids(byMiss)).toEqual([]);
  });

  it('answers unknown-agent for a ref that resolves to no identity — never a guessed match', async () => {
    const watch = payload(await callNativeTool(NAME, { agent: 'ghost', durationMs: 1 }));
    expect(watch['outcome']).toBe('unknown-agent');
    expect(watch['records']).toEqual([]);
  });

  it('keeps an empty watch honest — no mail emitted inside the call is not an empty inbox', async () => {
    register('worker-a');
    const watch = payload(await callNativeTool(NAME, { agent: 'worker-a', durationMs: 1 }));
    expect(watch['outcome']).toBe('expired');
    expect(watch['records']).toEqual([]);
    expect(watch['delivered']).toBe(0);
    expect(watch['note']).toContain('not that the inbox is empty');
  });
});
