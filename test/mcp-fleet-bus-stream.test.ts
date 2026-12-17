/**
 * fleet_bus_stream: the bounded raw bus watch over the isolated fleet MCP
 * server — the same followBusStream projection `phm fleet bus-follow`
 * streams as JSONL and `phm comms bus watch` pages under its own
 * checkpoint loop, collected into one bounded call where fleet_bus_inbox
 * answers one point-in-time page and fleet_agent_follow watches only one
 * agent's addressed inbox. Every argument validates before the follower
 * runs and the result keeps the follower's own terminal status plus the
 * record-bound `limit` outcome.
 *
 * Hermetic: injected readers and an injected follower, in-memory MCP
 * transports, canned follow results, no bus store or registry access.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  MAX_FLEET_BUS_STREAM_MS, MAX_FLEET_BUS_STREAM_RECORDS,
  parseFleetBusStreamArgs, readFleetBusStream, type FleetBusStreamArgs,
} from '../src/mcp/fleet-bus-stream.js';
import {
  followBusStream,
  type BusFollowRecord, type BusFollowRequest, type BusFollowResult,
} from '../src/core/fleet/bus-follow-stream.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const connections: Client[] = [];

const envelope = (over: Partial<BusEnvelope> = {}): BusEnvelope => ({
  id: 'm-1', from: 'agent:sender', to: 'agent:planner', priority: 'P2', ttl: 60_000,
  body: { kind: 'note', text: 'ping' },
  ...over,
});

const streamMessage = (over: Partial<Extract<BusFollowRecord, { type: 'message' }>> = {}): BusFollowRecord => ({
  type: 'message', cursor: 7, receivedAt: 1_800_000_000_000, envelope: envelope(), ...over,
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

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  vi.restoreAllMocks();
});

async function connect(readers: FleetReaders = {
  status: async () => ({}),
  loop: async () => ({}),
}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer(readers);
  const client = new Client({ name: 'bus-stream-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callStream(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_bus_stream', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_bus_stream argument parsing', () => {
  it('requires durationMs and defaults the resume cursor', () => {
    expect(parseFleetBusStreamArgs({ durationMs: 5_000 })).toEqual({ after: 0, durationMs: 5_000 });
    expect(MAX_FLEET_BUS_STREAM_MS).toBe(60_000);
    expect(MAX_FLEET_BUS_STREAM_RECORDS).toBe(200);
  });

  it('rejects a missing durationMs and malformed values', () => {
    for (const bad of [
      {}, { after: 3 }, { durationMs: 0 }, { durationMs: -1 }, { durationMs: 60_001 },
      { durationMs: 1.5 }, { durationMs: '5000' }, { durationMs: null }, { durationMs: true },
    ]) expect(parseFleetBusStreamArgs(bad)).toBeNull();
  });

  it('bounds the optional cursor, poll interval and untilReply flag', () => {
    expect(parseFleetBusStreamArgs({ durationMs: 1_000, after: 12, intervalMs: 250, untilReply: true, inReplyTo: 'm-0' }))
      .toMatchObject({ after: 12, intervalMs: 250, untilReply: true, inReplyTo: 'm-0' });
    for (const bad of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { intervalMs: 0 }, { intervalMs: 99 }, { intervalMs: 60_001 }, { intervalMs: 1.5 }, { intervalMs: '250' },
      { untilReply: 'yes' }, { untilReply: 1 },
    ]) expect(parseFleetBusStreamArgs({ durationMs: 1_000, ...bad })).toBeNull();
  });

  it('requires inReplyTo for untilReply and to for with — the shared watch rules', () => {
    expect(parseFleetBusStreamArgs({ durationMs: 1_000, untilReply: true })).toBeNull();
    expect(parseFleetBusStreamArgs({ durationMs: 1_000, with: 'agent:peer' })).toBeNull();
    expect(parseFleetBusStreamArgs({ durationMs: 1_000, to: 'agent:a', with: 'agent:peer' }))
      .toMatchObject({ to: 'agent:a', with: 'agent:peer' });
  });

  it('maps every shared raw-page filter onto the flat request fields', () => {
    const parsed = parseFleetBusStreamArgs({
      durationMs: 2_000, after: 3, intervalMs: 100, untilReply: true, inReplyTo: 'm-0',
      to: 'agent:planner', channel: 'ops', groupTopic: 'deploy', job: 'RQ-9',
      key: 'repo:o/n', repo: 'o/n', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P1', thread: 't-1', since: '1800000000000', before: '1700000000000',
      contains: '  Parser   Fix ', id: 'm-9', kind: 'result', topic: 'fleet.*', bodyKind: 'work.result', result: 'failed',
    });
    expect(parsed).toEqual({
      after: 3, durationMs: 2_000, intervalMs: 100, untilReply: true, inReplyTo: 'm-0',
      to: 'agent:planner', channel: 'ops', groupTopic: 'deploy', job: 'RQ-9',
      key: 'repo:o/n', repo: 'o/n', from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      priority: 'P1', thread: 't-1', since: 1800000000000, before: 1700000000000,
      contains: 'parser fix', id: 'm-9', kind: 'result', topic: 'fleet.*', bodyKind: 'work.result', result: 'failed',
    });
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { durationMs: 1, extra: 1 }, { durationMs: 1, root: '/tmp/fake' },
      { durationMs: 1, path: '/tmp/x' }, { durationMs: 1, cwd: '/tmp' },
      { durationMs: 1, runsDir: '/tmp' }, { durationMs: 1, home: '/tmp' },
      { durationMs: 1, thread: 'has space' }, { durationMs: 1, thread: '' },
      { durationMs: 1, priority: 'P9' }, { durationMs: 1, kind: 'bogus' },
      // kind is the protocol-v1 vocabulary, never the addressed inbox's delivery kinds.
      { durationMs: 1, kind: 'dm' }, { durationMs: 1, kind: 'handoff' },
      { durationMs: 1, result: 'bogus' }, { durationMs: 1, channel: 'Bad Channel!' },
      { durationMs: 1, groupTopic: 'Bad Topic' }, { durationMs: 1, topic: 'Bad Topic' }, { durationMs: 1, topic: 'deploy:extra' },
      { durationMs: 1, topic: '' }, { durationMs: 1, topic: 'x'.repeat(33) },
      { durationMs: 1, since: 'never' }, { durationMs: 1, before: 'never' },
      { durationMs: 1, contains: '' }, { durationMs: 1, contains: '   ' },
      { durationMs: 1, contains: 'x'.repeat(513) },
      { durationMs: 1, id: 'has space' }, { durationMs: 1, inReplyTo: 5 },
      { durationMs: 1, key: 'bogus' }, { durationMs: 1, key: 'repo:' },
      { durationMs: 1, key: 'has space' }, { durationMs: 1, key: 5 },
      { durationMs: 1, repo: 'not a slug' }, { durationMs: 1, repo: 5 },
      { durationMs: 1, agent: 'planner' },
    ]) expect(parseFleetBusStreamArgs(bad)).toBeNull();
  });
});

describe('fleet_bus_stream reader', () => {
  it('runs the shared follower with the parsed request and collects message records', async () => {
    let seenRequest: BusFollowRequest | undefined;
    const follow: typeof followBusStream = async (request, deps) => {
      seenRequest = request;
      await deps.emit(streamMessage({ cursor: 3 }));
      await deps.emit(checkpoint(4));
      await deps.emit(streamMessage({ cursor: 8, envelope: envelope({ id: 'm-2' }) }));
      return { status: 'expired', cursor: 9, delivered: 2, elapsedMs: 7 };
    };
    const result = await readFleetBusStream(
      parseFleetBusStreamArgs({ durationMs: 5_000, after: 4, intervalMs: 250, kind: 'task' })!,
      undefined, { follow });
    expect(seenRequest).toMatchObject({
      after: 4, durationMs: 5_000, intervalMs: 250, kind: 'task', root: undefined,
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      outcome: 'expired', cursor: 9, delivered: 2, elapsedMs: 7,
    });
    // Checkpoint records are cursor bookkeeping — never returned as payload.
    expect(result.records).toHaveLength(2);
    expect(result.records.map(record => record.envelope.id)).toEqual(['m-1', 'm-2']);
    expect(result.records.every(record => record.type === 'message')).toBe(true);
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
    await readFleetBusStream(parseFleetBusStreamArgs({
      durationMs: 1_000,
      to: 'agent:a', with: 'agent:peer', channel: 'ops', groupTopic: 'deploy', job: 'RQ-1',
      key: 'repo:o/n', repo: 'o/n', from: 'agent:sender', excludeFrom: 'agent:bot',
      priority: 'P0', thread: 't-9', since: '1800000000000', before: '1700000000000',
      contains: 'Parser Fix', id: 'm-9', inReplyTo: 'm-0', untilReply: true,
      kind: 'review', topic: 'fleet.*', bodyKind: 'wake', result: 'complete',
    })!, undefined, { follow });
    expect(seenRequest).toMatchObject({
      durationMs: 1_000,
      to: 'agent:a', with: 'agent:peer', channel: 'ops', groupTopic: 'deploy', job: 'RQ-1',
      key: 'repo:o/n', repo: 'o/n', from: 'agent:sender', excludeFrom: 'agent:bot',
      priority: 'P0', thread: 't-9', since: 1800000000000, before: 1700000000000,
      contains: 'parser fix', id: 'm-9', inReplyTo: 'm-0', untilReply: true,
      kind: 'review', topic: 'fleet.*', bodyKind: 'wake', result: 'complete',
    });
  });

  it('reports limit and a bounded record slice when the watch emits past the record bound', async () => {
    const records: BusFollowRecord[] = [];
    for (let i = 0; i < MAX_FLEET_BUS_STREAM_RECORDS + 5; i += 1) {
      records.push(streamMessage({ cursor: i + 1, envelope: envelope({ id: `m-${i}` }) }));
    }
    const result = await readFleetBusStream(
      parseFleetBusStreamArgs({ durationMs: 60_000 })!,
      undefined, { follow: fakeFollow(records, { status: 'cancelled', cursor: 205, delivered: 205, elapsedMs: 3 }) });
    expect(result.outcome).toBe('limit');
    expect(result.records).toHaveLength(MAX_FLEET_BUS_STREAM_RECORDS);
    // delivered is the follower's own accepted count — honest that more were emitted than returned.
    expect(result.delivered).toBe(MAX_FLEET_BUS_STREAM_RECORDS + 5);
    expect(result.cursor).toBe(205);
  });

  it.each([
    'expired', 'replied', 'cancelled', 'source-unavailable', 'output-unavailable', 'invalid',
  ] as const)('passes the follower terminal status through as outcome: %s', async status => {
    const result = await readFleetBusStream(
      parseFleetBusStreamArgs({ durationMs: 1_000 })!,
      undefined, { follow: fakeFollow([], { status, cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect(result.outcome).toBe(status);
    expect(result.records).toEqual([]);
  });

  it('passes the follower\'s verified skipped count through and omits it when unverified', async () => {
    const verified = await readFleetBusStream(
      parseFleetBusStreamArgs({ durationMs: 1_000 })!,
      undefined, { follow: fakeFollow([checkpoint(3)],
        { status: 'expired', cursor: 3, delivered: 0, elapsedMs: 1, skipped: 2 }) });
    expect(verified.skipped).toBe(2);
    const unverified = await readFleetBusStream(
      parseFleetBusStreamArgs({ durationMs: 1_000 })!,
      undefined, { follow: fakeFollow([], { status: 'invalid', cursor: 0, delivered: 0, elapsedMs: 1 }) });
    expect(unverified.skipped).toBeUndefined();
  });
});

describe('fleet_bus_stream MCP tool', () => {
  it('is advertised read-only beside the bus reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_stream');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['durationMs'] });
    expect(tool?.inputSchema.properties?.['agent']).toBeUndefined();
    expect(tool?.inputSchema.properties?.['durationMs'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 60_000 });
    expect(tool?.inputSchema.properties?.['intervalMs'])
      .toMatchObject({ type: 'integer', minimum: 100, maximum: 60_000 });
    expect(tool?.inputSchema.properties?.['kind'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['task', 'result', 'review', 'status', 'question']) });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['P0', 'P3']) });
    expect(tool?.inputSchema.properties?.['result'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['reserved', 'admitted', 'complete', 'failed']) });
    expect(tool?.inputSchema.properties?.['with']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['key']).toMatchObject({ type: 'string' });
  });

  it('is documented in the fleet MCP tools catalogs', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_bus_stream` \|/m);
  });

  it.each([
    [{}], [{ after: 3 }], [{ durationMs: 0 }], [{ durationMs: 60_001 }], [{ durationMs: '5000' }],
    [{ durationMs: 1, intervalMs: 99 }], [{ durationMs: 1, intervalMs: 60_001 }],
    [{ durationMs: 1, untilReply: true }], [{ durationMs: 1, with: 'agent:peer' }],
    [{ durationMs: 1, root: '/tmp/fake-root' }], [{ durationMs: 1, path: '/tmp/x' }],
    [{ durationMs: 1, cwd: '/tmp' }], [{ durationMs: 1, kind: 'bogus' }], [{ durationMs: 1, kind: 'dm' }],
    [{ durationMs: 1, priority: 'P9' }], [{ durationMs: 1, result: 'bogus' }],
    [{ durationMs: 1, key: 'bogus' }], [{ durationMs: 1, key: 'repo:' }], [{ durationMs: 1, key: 5 }],
    [{ durationMs: 1, repo: 'not a slug' }], [{ durationMs: 1, channel: 'Bad Channel!' }],
    [{ durationMs: 1, since: 'never' }], [{ durationMs: 1, contains: '' }], [{ durationMs: 1, extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const busStream = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busStream });
    await expect(client.callTool({ name: 'fleet_bus_stream', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(busStream).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', outcome: 'expired',
      cursor: 9, delivered: 2, elapsedMs: 7, records: [streamMessage()], note: 'n',
    };
    const busStream = vi.fn(async (_input: FleetBusStreamArgs, _signal?: AbortSignal) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busStream });
    const { parsed } = await callStream(client, { durationMs: 5_000, kind: 'result', after: 2 });
    expect(busStream).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 5_000, after: 2, kind: 'result' }),
      expect.any(AbortSignal),
    );
    expect(parsed).toEqual(payload);
  });
});
