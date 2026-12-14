/**
 * fleet_bus_group: the ad-hoc agent-bus group room transcript over the
 * isolated fleet MCP server — the same subscribeGroup projection `phm comms
 * bus group read <room> <topic>` serves, with room/topic and every filter
 * validated before any store read, the exchange `with` routed to the group
 * exchange read, `matched` kept a pure page addition and non-ok pages passed
 * through untouched.
 *
 * Hermetic: injected subscribe/count/matcher deps, in-memory MCP transports,
 * canned pages, no bus store or registry access.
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
import type { BusPageAddressRefs, BusPageMatchers } from '../src/core/fleet/bus-page-filters.js';

const connections: Client[] = [];

const receipt = (over: Partial<BusInboxReceipt> = {}): BusInboxReceipt => ({
  cursor: 7, receivedAt: 1_800_000_000_000,
  envelope: {
    id: 'm-1', from: 'agent:sender', to: 'group:ops:general', priority: 'P2', ttl: 60_000,
    body: { kind: 'group.message', value: { text: 'ping' } },
  },
  ...over,
});

const okPage = (over: Partial<Extract<BusInboxPage, { status: 'ok' }>> = {}): BusInboxPage => ({
  status: 'ok', messages: [receipt()], nextCursor: 9, skipped: 0, ...over,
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
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'general' })).toEqual({
      room: 'ops', topic: 'general', after: 0, limit: FLEET_BUS_GROUP_LIMIT_DEFAULT, matched: false,
    });
    expect(FLEET_BUS_GROUP_LIMIT_DEFAULT).toBe(50);
    expect(FLEET_BUS_GROUP_LIMIT_MAX).toBe(100);
  });

  it('rejects a missing or malformed room or topic before any read', () => {
    for (const bad of [
      {}, { room: 'ops' }, { topic: 'general' },
      { room: 5, topic: 'general' }, { room: '', topic: 'general' },
      { room: 'Has Space', topic: 'general' }, { room: 'UPPER', topic: 'general' },
      { room: '-lead', topic: 'general' }, { room: 'x'.repeat(33), topic: 'general' },
      { room: null, topic: 'general' }, { room: true, topic: 'general' },
      { room: 'ops', topic: 5 }, { room: 'ops', topic: '' }, { room: 'ops', topic: 'Has Space' },
      { room: 'ops', topic: 'UPPER' }, { room: 'ops', topic: '-lead' }, { room: 'ops', topic: 'x'.repeat(33) },
      { room: 'ops', topic: null }, { room: 'ops', topic: true },
    ]) expect(parseFleetBusGroupArgs(bad)).toBeNull();
  });

  it('accepts the cursor, limit and matched bounds and rejects the rest', () => {
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'general', after: 12, limit: 1, matched: true }))
      .toMatchObject({ after: 12, limit: 1, matched: true });
    expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'general', limit: 100, matched: false }))
      .toMatchObject({ limit: 100, matched: false });
    for (const bad of [{ after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null }]) {
      expect(parseFleetBusGroupArgs({ room: 'ops', topic: 'general', ...bad })).toBeNull();
    }
  });

  it('maps every shared group filter onto the page fields', () => {
    const parsed = parseFleetBusGroupArgs({
      room: 'ops', topic: 'general', after: 3, limit: 10, matched: true,
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      thread: 't-1', priority: 'P1', job: 'RQ-9',
      since: '1800000000000', before: '1700000000000', contains: '  Parser   Fix ',
      inReplyTo: 'm-0', id: 'm-9', bodyKind: 'group.message', result: 'admitted',
      kind: 'task', key: 'repo:acme/widgets', repo: 'Acme/Widgets',
    });
    expect(parsed).toMatchObject({
      room: 'ops', topic: 'general', after: 3, limit: 10, matched: true,
      from: 'agent:sender', excludeFrom: 'agent:bot', with: 'agent:peer',
      filters: {
        thread: 't-1', priority: 'P1', job: 'RQ-9',
        since: 1800000000000, before: 1700000000000, contains: 'parser fix',
        inReplyTo: 'm-0', id: 'm-9', bodyKind: 'group.message', result: 'admitted',
        kind: 'task', key: 'repo:acme/widgets', repo: 'acme/widgets',
      },
    });
  });

  it('rejects unknown keys, caller roots, address-implied filters and malformed values', () => {
    for (const bad of [
      { room: 'ops', topic: 'general', extra: 1 },
      { room: 'ops', topic: 'general', root: '/tmp/fake' }, { room: 'ops', topic: 'general', path: '/tmp/x' },
      { room: 'ops', topic: 'general', cwd: '/tmp' }, { room: 'ops', topic: 'general', runsDir: '/tmp' },
      { room: 'ops', topic: 'general', home: '/tmp' },
      // The room+topic pair already fixes to/channel and the protocol topic —
      // the address-implied filters every other bus read offers stay refused.
      { room: 'ops', topic: 'general', to: 'agent:x' }, { room: 'ops', topic: 'general', channel: 'ops' },
      { room: 'ops', topic: 'general', groupTopic: 'general' },
      { room: 'ops', topic: 'general', from: 5 }, { room: 'ops', topic: 'general', excludeFrom: null },
      { room: 'ops', topic: 'general', with: 'has space' }, { room: 'ops', topic: 'general', with: '' },
      { room: 'ops', topic: 'general', with: 5 }, { room: 'ops', topic: 'general', with: 'x'.repeat(129) },
      { room: 'ops', topic: 'general', id: 'has space' }, { room: 'ops', topic: 'general', id: '' },
      { room: 'ops', topic: 'general', id: 5 }, { room: 'ops', topic: 'general', id: 'x'.repeat(129) },
      { room: 'ops', topic: 'general', inReplyTo: 'has space' }, { room: 'ops', topic: 'general', inReplyTo: 5 },
      { room: 'ops', topic: 'general', thread: 'has space' }, { room: 'ops', topic: 'general', thread: 5 },
      { room: 'ops', topic: 'general', job: 'has space' }, { room: 'ops', topic: 'general', job: 5 },
      { room: 'ops', topic: 'general', bodyKind: 'has space' }, { room: 'ops', topic: 'general', bodyKind: 5 },
      { room: 'ops', topic: 'general', result: 'bogus' }, { room: 'ops', topic: 'general', result: 'released' },
      { room: 'ops', topic: 'general', result: '' }, { room: 'ops', topic: 'general', result: 5 },
      { room: 'ops', topic: 'general', priority: 'P9' }, { room: 'ops', topic: 'general', priority: 1 },
      { room: 'ops', topic: 'general', kind: 'bogus' }, { room: 'ops', topic: 'general', kind: 5 },
      { room: 'ops', topic: 'general', since: 'never' }, { room: 'ops', topic: 'general', since: 5 },
      { room: 'ops', topic: 'general', before: 'never' }, { room: 'ops', topic: 'general', before: 5 },
      { room: 'ops', topic: 'general', before: '1960-01-01T00:00:00.000Z' },
      { room: 'ops', topic: 'general', contains: '' }, { room: 'ops', topic: 'general', contains: '   ' },
      { room: 'ops', topic: 'general', contains: 'x'.repeat(513) }, { room: 'ops', topic: 'general', contains: 42 },
      { room: 'ops', topic: 'general', key: 'not a claim key' }, { room: 'ops', topic: 'general', key: 'repo:' },
      { room: 'ops', topic: 'general', repo: 'not a repo' }, { room: 'ops', topic: 'general', repo: 'a/b/c' },
      { room: 'ops', topic: 'general', repo: '' }, { room: 'ops', topic: 'general', repo: '/leading' },
      { room: 'ops', topic: 'general', repo: 5 }, { room: 'ops', topic: 'general', repo: null },
    ]) expect(parseFleetBusGroupArgs(bad)).toBeNull();
  });
});

describe('fleet_bus_group reader', () => {
  it('runs the shared subscription with the parsed room, topic and page bounds', async () => {
    const seen: unknown[][] = [];
    const subscribe = vi.fn((...call: unknown[]) => {
      seen.push(call);
      return okPage();
    });
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'alerts', after: 4, limit: 10 })!,
      { subscribe });
    // room, topic, after, limit, server-owned options, no row match on a bare read.
    expect(seen).toEqual([['ops', 'alerts', 4, 10, {}, undefined]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      room: 'ops', topic: 'alerts', after: 4, limit: 10,
      status: 'ok', nextCursor: 9, skipped: 0, returnedMessages: 1,
    });
    expect(result.messages).toHaveLength(1);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes no row match when the read is bare — filters absent means no predicate', async () => {
    let seenMatch: unknown = 'unset';
    const subscribe = vi.fn((_room: string, _topic: string, _after: number, _limit: number,
      _options: unknown, match?: (row: BusInboxReceipt) => boolean) => {
      seenMatch = match;
      return okPage({ messages: [] });
    });
    await readFleetBusGroup(parseFleetBusGroupArgs({ room: 'ops', topic: 'general' })!, { subscribe });
    expect(seenMatch).toBeUndefined();
  });

  it('keeps the read bare under `with` alone — the exchange rule lives in the exchange read', async () => {
    let seenMatch: unknown = 'unset';
    const subscribe = vi.fn(() => okPage());
    const subscribeExchange = vi.fn((_room: string, _topic: string, _peer: string, _after: number,
      _limit: number, _options: unknown, match?: (row: BusInboxReceipt) => boolean) => {
      seenMatch = match;
      return okPage({ messages: [] });
    });
    await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general', with: 'agent:peer' })!,
      { subscribe, subscribeExchange });
    expect(subscribe).not.toHaveBeenCalled();
    expect(seenMatch).toBeUndefined();
  });

  it('routes `with` to the exchange subscription with the peer ref', async () => {
    const seen: Array<unknown[]> = [];
    const subscribeExchange = vi.fn((...call: unknown[]) => {
      seen.push(call);
      return okPage({ messages: [] });
    });
    const subscribe = vi.fn(() => okPage());
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general', with: 'agent:peer', after: 2, limit: 7 })!,
      { subscribe, subscribeExchange });
    expect(subscribe).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.slice(0, 5)).toEqual(['ops', 'general', 'agent:peer', 2, 7]);
    expect(result.status).toBe('ok');
  });

  it('resolves from/excludeFrom through the injected address matchers and applies the row filters', async () => {
    const matcherCalls: BusPageAddressRefs[] = [];
    const addressMatchers = vi.fn((refs: BusPageAddressRefs): BusPageMatchers => {
      matcherCalls.push(refs);
      return { from: (value: string) => value === 'agent:sender' };
    });
    let seenMatch: ((row: BusInboxReceipt) => boolean) | undefined;
    const subscribe = vi.fn((_room: string, _topic: string, _after: number, _limit: number,
      _options: unknown, match?: (row: BusInboxReceipt) => boolean) => {
      seenMatch = match;
      return okPage({ messages: [] });
    });
    await readFleetBusGroup(parseFleetBusGroupArgs({
      room: 'ops', topic: 'general', from: 'agent:sender', excludeFrom: 'agent:bot', id: 'm-1',
    })!, { subscribe, addressMatchers });
    expect(matcherCalls).toEqual([{ from: 'agent:sender', excludeFrom: 'agent:bot' }]);
    expect(seenMatch).toBeTypeOf('function');
    // The composed predicate is the shared busPageRowMatch: the envelope id
    // filter and the resolved sender matcher both apply to each row.
    expect(seenMatch!(receipt())).toBe(true);
    expect(seenMatch!(receipt({ envelope: { ...receipt().envelope, id: 'm-2' } }))).toBe(false);
    expect(seenMatch!(receipt({
      envelope: { ...receipt().envelope, from: 'agent:other' },
    }))).toBe(false);
  });

  it('reports matched and matchedSkipped from the count walk without touching the page', async () => {
    const subscribe = vi.fn(() => okPage({ nextCursor: 9 }));
    const countMatches = vi.fn(() => ({ status: 'ok' as const, matched: 4, skipped: 1 }));
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general', after: 3, matched: true })!,
      { subscribe, countMatches });
    // No deps.options: the reader passes the default empty store options (#13728).
    expect(countMatches).toHaveBeenCalledWith('ops', 'general', 3, undefined, {});
    expect(result).toMatchObject({
      status: 'ok', nextCursor: 9, matched: 4, matchedSkipped: 1, skipped: 0,
    });
  });

  it('counts the exchange total through countGroupExchangeMatches under `with`', async () => {
    const countExchangeMatches = vi.fn(() => ({ status: 'ok' as const, matched: 2 }));
    const countMatches = vi.fn(() => ({ status: 'ok' as const, matched: 9 }));
    const subscribe = vi.fn(() => okPage());
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general', with: 'agent:peer', matched: true })!,
      { subscribe, subscribeExchange: () => okPage({ messages: [] }), countMatches, countExchangeMatches });
    expect(subscribe).not.toHaveBeenCalled();
    expect(countExchangeMatches).toHaveBeenCalledWith('ops', 'general', 'agent:peer', 0, undefined, {});
    expect(countMatches).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'ok', matched: 2, matchedSkipped: null });
  });

  it('reports matched null when the count cannot be proven — never an invented 0', async () => {
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general', matched: true })!,
      {
        subscribe: () => okPage(),
        countMatches: () => ({ status: 'unavailable' as const }),
      });
    expect(result).toMatchObject({ status: 'ok', matched: null, matchedSkipped: null });
  });

  it('omits matched fields entirely when matched was not requested', async () => {
    const countMatches = vi.fn(() => ({ status: 'ok' as const, matched: 4 }));
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general' })!,
      { subscribe: () => okPage(), countMatches });
    expect(countMatches).not.toHaveBeenCalled();
    expect(result.matched).toBeUndefined();
    expect(result.matchedSkipped).toBeUndefined();
  });

  it.each([
    { page: { status: 'invalid' } as const, reason: 'Invalid room or topic.' },
    { page: { status: 'unavailable' } as const, reason: 'Bus store is not readable.' },
    { page: { status: 'retryable' } as const, reason: 'Bus store is not readable.' },
  ])('passes a refused page through untouched: %j', async ({ page, reason }) => {
    const subscribe = vi.fn(() => page);
    const result = await readFleetBusGroup(
      parseFleetBusGroupArgs({ room: 'ops', topic: 'general' })!, { subscribe });
    expect(result).toMatchObject({
      room: 'ops', topic: 'general', status: page.status, reason,
      after: 0, limit: 50,
    });
    expect(result.messages).toBeUndefined();
    expect(result.nextCursor).toBeUndefined();
    expect(result.matched).toBeUndefined();
  });
});

describe('fleet_bus_group MCP tool', () => {
  it('is advertised read-only beside the bus reads with the shared grammar', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_group');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('untrusted data the caller interprets');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false, required: ['room', 'topic'],
    });
    expect(tool?.inputSchema.properties?.['room'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['topic'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 50 });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['P0', 'P3']) });
    expect(tool?.inputSchema.properties?.['result'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['reserved', 'admitted', 'complete', 'failed']) });
  });

  it.each([
    [{}], [{ room: 'ops' }], [{ topic: 'general' }],
    [{ room: '' }], [{ room: 'Has Space' }], [{ room: 'UPPER' }], [{ room: 5 }],
    [{ room: 'ops', topic: '' }], [{ room: 'ops', topic: 'Has Space' }], [{ room: 'ops', topic: 5 }],
    [{ room: 'ops', topic: 'general', root: '/tmp/fake-root' }],
    [{ room: 'ops', topic: 'general', path: '/tmp/x' }], [{ room: 'ops', topic: 'general', cwd: '/tmp' }],
    [{ room: 'ops', topic: 'general', to: 'agent:x' }], [{ room: 'ops', topic: 'general', channel: 'ops' }],
    [{ room: 'ops', topic: 'general', limit: 0 }], [{ room: 'ops', topic: 'general', limit: 101 }],
    [{ room: 'ops', topic: 'general', limit: '5' }], [{ room: 'ops', topic: 'general', after: -1 }],
    [{ room: 'ops', topic: 'general', matched: 'yes' }], [{ room: 'ops', topic: 'general', priority: 'P9' }],
    [{ room: 'ops', topic: 'general', result: 'bogus' }], [{ room: 'ops', topic: 'general', since: 'never' }],
    [{ room: 'ops', topic: 'general', contains: '' }], [{ room: 'ops', topic: 'general', extra: 1 }],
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
      generatedAt: '2026-01-01T00:00:00.000Z', room: 'ops', topic: 'general',
      after: 0, limit: 50, status: 'ok', messages: [receipt()], returnedMessages: 1,
      nextCursor: 9, skipped: 0, matched: 3, matchedSkipped: 0,
    };
    const busGroup = vi.fn(async (_args: FleetBusGroupArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busGroup });
    const { parsed } = await callGroup(client, {
      room: 'ops', topic: 'general', after: 2, limit: 10, matched: true, with: 'agent:peer',
    });
    expect(busGroup).toHaveBeenCalledWith(expect.objectContaining({
      room: 'ops', topic: 'general', after: 2, limit: 10, matched: true, with: 'agent:peer',
    }));
    expect(parsed).toEqual(payload);
  });
});
