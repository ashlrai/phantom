/**
 * fleet_bus_group: one group:<room>:<topic> bus subscription over the isolated
 * fleet MCP server — the same subscribeGroup/subscribeGroupExchange page
 * `phm comms bus group read` serves, with every argument validated before any
 * store read and non-ok pages passed through untouched.
 *
 * Hermetic: injected readers and injected bus-group primitives, in-memory MCP
 * transports, no bus store or registry access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_BUS_GROUP_LIMIT_DEFAULT, FLEET_BUS_GROUP_LIMIT_MAX,
  parseFleetBusGroupArgs, readFleetBusGroup, type FleetBusGroupArgs,
} from '../src/mcp/fleet-bus-group.js';
import type { BusInboxPage, BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const connections: Client[] = [];

const envelope = (over: Partial<BusEnvelope> = {}): BusEnvelope => ({
  id: 'm-1', from: 'agent:sender', to: 'group:ops:alerts', priority: 'P2', ttl: 60_000,
  body: { kind: 'note', text: 'ping' },
  ...over,
});

const receipt = (over: Partial<BusInboxReceipt> = {}): BusInboxReceipt => ({
  cursor: 7, receivedAt: 1_800_000_000_000, envelope: envelope(), ...over,
});

const okPage = (over: Partial<Extract<BusInboxPage, { status: 'ok' }>> = {}): BusInboxPage => ({
  status: 'ok', messages: [receipt()], nextCursor: 9, ...over,
});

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
  const client = new Client({ name: 'bus-group-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callGroup(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_bus_group', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_bus_group argument parsing', () => {
  it('requires room and topic and defaults the page bounds', () => {
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts' })).toEqual({
      room: 'ops', topic: 'alerts', after: 0, limit: FLEET_BUS_GROUP_LIMIT_DEFAULT,
      matched: false, filters: {},
    });
    expect(FLEET_BUS_GROUP_LIMIT_DEFAULT).toBe(50);
    expect(FLEET_BUS_GROUP_LIMIT_MAX).toBe(100);
  });

  it('rejects a missing or malformed room or topic before any read', () => {
    for (const bad of [
      {}, { room: 'ops' }, { topic: 'alerts' },
      { room: 'Ops', topic: 'alerts' }, { room: 'ops', topic: 'Alerts' },
      { room: 'has space', topic: 'alerts' }, { room: 'ops', topic: 'has space' },
      { room: '-lead', topic: 'alerts' }, { room: 'ops', topic: '_lead' },
      { room: 'x'.repeat(33), topic: 'alerts' }, { room: 'ops', topic: 'x'.repeat(33) },
      { room: 5, topic: 'alerts' }, { room: 'ops', topic: null }, { room: true, topic: 'alerts' },
      { room: 'ops', topic: '' },
    ]) {
      expect(parseFleetBusGroupArgs(bad)).toBeNull();
    }
  });

  it('accepts the cursor, limit and matched bounds and rejects the rest', () => {
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', after: 12, limit: 1, matched: true }))
      .toMatchObject({ after: 12, limit: 1, matched: true });
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', limit: 100, matched: false }))
      .toMatchObject({ limit: 100, matched: false });
    for (const bad of [{ after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null }]) {
      expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', ...bad })).toBeNull();
    }
  });

  it('maps every shared group filter onto refs and page fields', () => {
    const parsed = parseFleetBusGroupArgs({
      room: 'ops', topic: 'alerts', after: 3, limit: 10, matched: true,
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      id: 'm-9', inReplyTo: 'm-0', priority: 'P1', kind: 'task',
      thread: 't-1', job: 'RQ-9', bodyKind: 'work.post', result: 'admitted',
      since: '1800000000000', before: '1700000000000', contains: '  Parser   Fix ',
    });
    expect(parsed).toMatchObject({
      room: 'ops', topic: 'alerts', after: 3, limit: 10, matched: true,
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      filters: {
        id: 'm-9', inReplyTo: 'm-0', priority: 'P1', kind: 'task',
        thread: 't-1', job: 'RQ-9', bodyKind: 'work.post', result: 'admitted',
        since: 1800000000000, before: 1700000000000, contains: 'parser fix',
      },
    });
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { room: 'ops', topic: 'alerts', extra: 1 }, { room: 'ops', topic: 'alerts', root: '/tmp/fake' },
      { room: 'ops', topic: 'alerts', path: '/tmp/x' }, { room: 'ops', topic: 'alerts', cwd: '/tmp' },
      { room: 'ops', topic: 'alerts', to: 'agent:x' }, { room: 'ops', topic: 'alerts', channel: 'ops' },
      { room: 'ops', topic: 'alerts', groupTopic: 'alerts' }, { room: 'ops', topic: 'alerts', topic2: 'x' },
      { room: 'ops', topic: 'alerts', from: 5 }, { room: 'ops', topic: 'alerts', excludeFrom: null },
      { room: 'ops', topic: 'alerts', with: 'has space' }, { room: 'ops', topic: 'alerts', with: '' },
      { room: 'ops', topic: 'alerts', with: 5 }, { room: 'ops', topic: 'alerts', with: 'x'.repeat(129) },
      { room: 'ops', topic: 'alerts', job: 'has space' }, { room: 'ops', topic: 'alerts', thread: '' },
      { room: 'ops', topic: 'alerts', inReplyTo: 'has space' }, { room: 'ops', topic: 'alerts', id: 5 },
      { room: 'ops', topic: 'alerts', bodyKind: 'has space' }, { room: 'ops', topic: 'alerts', bodyKind: '' },
      { room: 'ops', topic: 'alerts', result: 'bogus' }, { room: 'ops', topic: 'alerts', result: 'released' },
      { room: 'ops', topic: 'alerts', result: '' }, { room: 'ops', topic: 'alerts', result: 5 },
      { room: 'ops', topic: 'alerts', priority: 'P9' }, { room: 'ops', topic: 'alerts', priority: 1 },
      { room: 'ops', topic: 'alerts', priority: 'p0' },
      { room: 'ops', topic: 'alerts', kind: 'bogus' }, { room: 'ops', topic: 'alerts', kind: 1 },
      { room: 'ops', topic: 'alerts', since: 'never' }, { room: 'ops', topic: 'alerts', since: 5 },
      { room: 'ops', topic: 'alerts', before: 'never' }, { room: 'ops', topic: 'alerts', before: 5 },
      { room: 'ops', topic: 'alerts', contains: '' }, { room: 'ops', topic: 'alerts', contains: '   ' },
      { room: 'ops', topic: 'alerts', contains: 'x'.repeat(513) }, { room: 'ops', topic: 'alerts', contains: 42 },
    ]) expect(parseFleetBusGroupArgs(bad)).toBeNull();
  });
});

describe('fleet_bus_group reader', () => {
  it('runs the shared subscription read and reports the resolved room and topic', async () => {
    const seen: Array<unknown[]> = [];
    const subscribe = vi.fn((...call: unknown[]) => { seen.push(call); return okPage({ skipped: 2 }); });
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', after: 4, limit: 10, matched: true })!,
      { subscribe: subscribe as never, countMatches: (() => ({ status: 'ok' as const, matched: 3, skipped: 2 })) as never });
    expect(seen[0]!.slice(0, 5)).toEqual(['ops', 'alerts', 4, 10, {}]);
    expect(seen[0]![5]).toBeUndefined();
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      room: 'ops', topic: 'alerts', sourceState: 'ok', nextCursor: 9,
      returnedMessages: 1, skipped: 2, matched: 3, matchedSkipped: 2,
    });
    expect(result.messages).toHaveLength(1);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes a narrowing predicate to the subscription when filters or refs are set', async () => {
    const seen: Array<unknown[]> = [];
    const subscribe = vi.fn((...call: unknown[]) => { seen.push(call); return okPage({ messages: [] }); });
    await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', priority: 'P1', from: 'agent:sender' })!,
      { subscribe: subscribe as never });
    const match = seen[0]![5] as ((row: BusInboxReceipt) => boolean) | undefined;
    expect(typeof match).toBe('function');
    // The composed rule keeps a P1 row from the named sender and drops the rest.
    expect(match!(receipt({ envelope: envelope({ priority: 'P1' }) }))).toBe(true);
    expect(match!(receipt({ envelope: envelope({ priority: 'P2' }) }))).toBe(false);
    expect(match!(receipt({ envelope: envelope({ from: 'agent:other', priority: 'P1' }) }))).toBe(false);
  });

  it('leaves the match hook unset on a bare subscription', async () => {
    const seen: Array<unknown[]> = [];
    const subscribe = vi.fn((...call: unknown[]) => { seen.push(call); return okPage({ messages: [] }); });
    await readFleetBusGroup(parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts' })!,
      { subscribe: subscribe as never });
    expect(seen[0]![5]).toBeUndefined();
  });

  it('switches to the room exchange read when with names a peer', async () => {
    const subscribe = vi.fn(() => okPage({ messages: [] }));
    const subscribeExchange = vi.fn(() => okPage({ messages: [] }));
    const countExchangeMatches = vi.fn(() => ({ status: 'ok' as const, matched: 4 }));
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', with: 'agent:peer', matched: true })!,
      { subscribe: subscribe as never, subscribeExchange: subscribeExchange as never,
        countExchangeMatches: countExchangeMatches as never });
    expect(subscribe).not.toHaveBeenCalled();
    expect(subscribeExchange).toHaveBeenCalledWith('ops', 'alerts', 'agent:peer', 0, 50, {}, undefined);
    expect(countExchangeMatches).toHaveBeenCalledWith('ops', 'alerts', 'agent:peer', 0, undefined, {});
    expect(result).toMatchObject({ sourceState: 'ok', with: 'agent:peer', matched: 4 });
  });

  it('counts matches through countGroupMatches for a plain subscription', async () => {
    const countMatches = vi.fn(() => ({ status: 'ok' as const, matched: 7 }));
    const subscribeExchange = vi.fn(() => okPage({ messages: [] }));
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', matched: true, id: 'm-1' })!,
      { subscribe: (() => okPage({ messages: [] })) as never,
        subscribeExchange: subscribeExchange as never, countMatches: countMatches as never });
    expect(countMatches).toHaveBeenCalledWith('ops', 'alerts', 0, expect.any(Function), {});
    expect(subscribeExchange).not.toHaveBeenCalled();
    expect(result).toMatchObject({ matched: 7 });
  });

  it('reports matched null when the count cannot be proven', async () => {
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', matched: true })!,
      { subscribe: (() => okPage({ messages: [] })) as never,
        countMatches: (() => ({ status: 'unavailable' as const })) as never });
    expect(result).toMatchObject({ sourceState: 'ok', matched: null });
  });

  it.each([
    { status: 'invalid' }, { status: 'unavailable' }, { status: 'retryable' },
    { status: 'full' }, { status: 'conflict' },
  ] as const)('passes a refused page through untouched: %j', async page => {
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts' })!,
      { subscribe: (() => page) as never });
    expect(result).toMatchObject({ room: 'ops', topic: 'alerts', sourceState: page.status });
    expect(result.messages).toBeNull();
    expect(result.returnedMessages).toBeNull();
    expect(result.nextCursor).toBeNull();
    expect(result.matched).toBeUndefined();
  });
});

describe('fleet_bus_group MCP tool', () => {
  it('is advertised read-only beside the bus reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_group');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('untrusted data the caller interprets');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['room', 'topic'] });
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 50 });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['P0', 'P3']) });
    expect(tool?.inputSchema.properties?.['matched']).toMatchObject({ type: 'boolean' });
    expect(tool?.inputSchema.properties?.['before']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['inReplyTo'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['result'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['reserved', 'admitted', 'complete', 'failed']) });
  });

  it.each([
    [{}], [{ room: 'ops' }], [{ topic: 'alerts' }], [{ room: '', topic: 'alerts' }],
    [{ room: 'Ops', topic: 'alerts' }], [{ room: 'ops', topic: 'Has Space' }], [{ room: 5, topic: 'alerts' }],
    [{ room: 'ops', topic: 'alerts', root: '/tmp/fake-root' }], [{ room: 'ops', topic: 'alerts', path: '/tmp/x' }],
    [{ room: 'ops', topic: 'alerts', cwd: '/tmp' }], [{ room: 'ops', topic: 'alerts', to: 'agent:x' }],
    [{ room: 'ops', topic: 'alerts', limit: 0 }], [{ room: 'ops', topic: 'alerts', limit: 101 }],
    [{ room: 'ops', topic: 'alerts', limit: '5' }], [{ room: 'ops', topic: 'alerts', after: -1 }],
    [{ room: 'ops', topic: 'alerts', matched: 'yes' }], [{ room: 'ops', topic: 'alerts', priority: 'P9' }],
    [{ room: 'ops', topic: 'alerts', kind: 'bogus' }], [{ room: 'ops', topic: 'alerts', result: 'bogus' }],
    [{ room: 'ops', topic: 'alerts', since: 'never' }], [{ room: 'ops', topic: 'alerts', before: 'never' }],
    [{ room: 'ops', topic: 'alerts', contains: '' }], [{ room: 'ops', topic: 'alerts', extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const busGroup = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busGroup });
    await expect(client.callTool({ name: 'fleet_bus_group', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(busGroup).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', room: 'ops', topic: 'alerts',
      after: 0, limit: 50, from: null, excludeFrom: null, with: null, filters: null,
      sourceState: 'ok', messages: [receipt()], returnedMessages: 1, nextCursor: 9, skipped: null,
      matched: 3, matchedSkipped: 0,
    };
    const busGroup = vi.fn(async (_args: FleetBusGroupArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busGroup });
    const { parsed } = await callGroup(client, { room: 'ops', topic: 'alerts', limit: 10, matched: true });
    expect(busGroup).toHaveBeenCalledWith(expect.objectContaining({ room: 'ops', topic: 'alerts', limit: 10, matched: true }));
    expect(parsed).toEqual(payload);
  });
});
