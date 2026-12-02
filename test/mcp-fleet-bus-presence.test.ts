/**
 * fleet_bus_presence: the agent-bus room presence snapshot over the isolated
 * fleet MCP server — the same groupChannelPresence fold `phm comms bus group
 * presence` and `phm agents bus channel presence` serve, with room/topic/member
 * validated before any store read, the member ref resolved through the
 * identity registry and non-ok folds passed through untouched.
 *
 * Hermetic: injected presence fold and registry readers, in-memory MCP
 * transports, no bus store or registry access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetBusPresenceArgs, readFleetBusPresence, type FleetBusPresenceArgs,
} from '../src/mcp/fleet-bus-presence.js';
import {
  AGENT_REGISTRY_VERSION, stableAgentId, type AgentRegistry,
} from '../src/core/agents/bus-identity.js';
import { groupChannelPresence } from '../src/core/fleet/bus-group.js';

const connections: Client[] = [];

const registry: AgentRegistry = {
  version: AGENT_REGISTRY_VERSION,
  identities: [{
    id: stableAgentId('devin'), handle: 'devin', displayName: 'Devin',
    aliases: ['devin-bot'], runtimes: [], createdAt: 1,
  }],
  channels: [],
};

const okPage = (over: Record<string, unknown> = {}) => ({
  status: 'ok' as const, asOf: '2026-01-01T00:00:00.000Z', skipped: 0,
  topics: [{
    topic: 'general',
    members: [
      { member: 'agent:devin', receivedAt: 1_800_000_000_000 },
      { member: 'devin-bot', receivedAt: 1_800_000_000_001 },
      { member: 'ghost', receivedAt: 1_800_000_000_002 },
    ],
  }],
  ...over,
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
  const client = new Client({ name: 'bus-presence-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callPresence(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_bus_presence', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_bus_presence argument parsing', () => {
  it('requires room and leaves topic and member absent by default', () => {
    expect(parseFleetBusPresenceArgs({ room: 'ops' })).toEqual({ room: 'ops' });
    expect(parseFleetBusPresenceArgs({ room: 'ops', topic: 'alerts', member: 'agent:devin' }))
      .toEqual({ room: 'ops', topic: 'alerts', member: 'agent:devin' });
  });

  it('rejects a missing or malformed room before any read', () => {
    for (const bad of [{}, { room: 5 }, { room: '' }, { room: 'Has Space' },
      { room: 'UPPER' }, { room: '-lead' }, { room: 'x'.repeat(33) },
      { room: null }, { room: true }]) {
      expect(parseFleetBusPresenceArgs(bad)).toBeNull();
    }
  });

  it('rejects malformed topic and member values', () => {
    for (const bad of [
      { room: 'ops', topic: 'Bad Topic!' }, { room: 'ops', topic: '' }, { room: 'ops', topic: 5 },
      { room: 'ops', topic: 'x'.repeat(33) }, { room: 'ops', topic: null },
      { room: 'ops', member: 5 }, { room: 'ops', member: '' }, { room: 'ops', member: 'has space' },
      { room: 'ops', member: 'x'.repeat(129) }, { room: 'ops', member: null },
    ]) expect(parseFleetBusPresenceArgs(bad)).toBeNull();
  });

  it('rejects unknown keys and caller roots', () => {
    for (const bad of [
      { room: 'ops', extra: 1 }, { room: 'ops', root: '/tmp/fake' }, { room: 'ops', path: '/tmp/x' },
      { room: 'ops', cwd: '/tmp' }, { room: 'ops', runsDir: '/tmp' }, { room: 'ops', home: '/tmp' },
    ]) expect(parseFleetBusPresenceArgs(bad)).toBeNull();
  });
});

describe('fleet_bus_presence reader', () => {
  it('runs the shared fold with the parsed room and topic', async () => {
    const seen: Array<[string, string | undefined]> = [];
    const presence: typeof groupChannelPresence = (room, topic) => {
      seen.push([room, topic]);
      return okPage();
    };
    const result = await readFleetBusPresence(
      parseFleetBusPresenceArgs({ room: 'ops', topic: 'alerts' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(seen).toEqual([['ops', 'alerts']]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      room: 'ops', status: 'ok', asOf: '2026-01-01T00:00:00.000Z', skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('snapshots every topic when topic is absent', async () => {
    let seenTopic: string | undefined | 'unset' = 'unset';
    const presence: typeof groupChannelPresence = (_room, topic) => {
      seenTopic = topic;
      return okPage();
    };
    await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(seenTopic).toBeUndefined();
  });

  it('passes no member matcher when member is absent', async () => {
    let seenMatch: unknown = 'unset';
    const presence: typeof groupChannelPresence = (_room, _topic, _options, memberMatch) => {
      seenMatch = memberMatch;
      return okPage({ topics: [] });
    };
    await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(seenMatch).toBeUndefined();
  });

  it('resolves the member ref through the registry into a label matcher', async () => {
    let memberMatch: ((member: string) => boolean) | undefined;
    const presence: typeof groupChannelPresence = (_room, _topic, _options, match) => {
      memberMatch = match;
      return okPage({ topics: [] });
    };
    await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops', member: 'devin' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(memberMatch).toBeTypeOf('function');
    // Every label of the devin identity matches; other senders never do.
    expect(memberMatch!('devin')).toBe(true);
    expect(memberMatch!('agent:devin')).toBe(true);
    expect(memberMatch!(stableAgentId('devin'))).toBe(true);
    expect(memberMatch!('devin-bot')).toBe(true);
    expect(memberMatch!('ghost')).toBe(false);
    expect(memberMatch!('agent:ghost')).toBe(false);
  });

  it('keeps exact-label matching for an unresolvable member ref', async () => {
    let memberMatch: ((member: string) => boolean) | undefined;
    const presence: typeof groupChannelPresence = (_room, _topic, _options, match) => {
      memberMatch = match;
      return okPage({ topics: [] });
    };
    await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops', member: 'ghost-ref' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(memberMatch!('ghost-ref')).toBe(true);
    expect(memberMatch!('devin')).toBe(false);
    expect(memberMatch!('agent:devin')).toBe(false);
  });

  it('keeps exact-label matching when the registry is unreadable', async () => {
    let memberMatch: ((member: string) => boolean) | undefined;
    const presence: typeof groupChannelPresence = (_room, _topic, _options, match) => {
      memberMatch = match;
      return okPage({ topics: [] });
    };
    await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops', member: 'devin' })!,
      { presence, registry: () => ({ status: 'unavailable', reason: 'no registry' }) });
    expect(memberMatch!('devin')).toBe(true);
    expect(memberMatch!('agent:devin')).toBe(false);
    expect(memberMatch!('devin-bot')).toBe(false);
  });

  it('joins each online member label to its resolved handle', async () => {
    const result = await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops' })!,
      { presence: () => okPage(), registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(result.status).toBe('ok');
    expect(result.topics).toEqual([{
      topic: 'general',
      members: [
        { member: 'agent:devin', memberAgent: 'devin', receivedAt: 1_800_000_000_000 },
        { member: 'devin-bot', memberAgent: 'devin', receivedAt: 1_800_000_000_001 },
        { member: 'ghost', memberAgent: null, receivedAt: 1_800_000_000_002 },
      ],
    }]);
  });

  it('reports memberAgent null for every member when the registry is unreadable', async () => {
    const result = await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops' })!,
      { presence: () => okPage(), registry: () => ({ status: 'unavailable', reason: 'no registry' }) });
    expect(result.status).toBe('ok');
    expect(result.topics?.[0]?.members.map(member => member.memberAgent)).toEqual([null, null, null]);
  });

  it('reports an honest empty snapshot when no heartbeat is live', async () => {
    const result = await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ghost-room' })!,
      { presence: () => okPage({ topics: [] }), registry: () => ({ status: 'ok', source: 'missing', registry }) });
    expect(result).toMatchObject({ room: 'ghost-room', status: 'ok', topics: [], skipped: 0 });
  });

  it.each([
    { page: { status: 'invalid' }, reason: 'Invalid room or topic.' },
    { page: { status: 'unavailable' }, reason: 'Bus store is not readable.' },
  ] as const)('passes a refused fold through untouched: %j', async ({ page, reason }) => {
    const presence: typeof groupChannelPresence = () => page;
    const result = await readFleetBusPresence(parseFleetBusPresenceArgs({ room: 'ops' })!,
      { presence, registry: () => ({ status: 'ok', source: 'available', registry }) });
    expect(result).toMatchObject({ room: 'ops', status: page.status, reason });
    expect(result.topics).toBeUndefined();
    expect(result.asOf).toBeUndefined();
  });
});

describe('fleet_bus_presence MCP tool', () => {
  it('is advertised read-only beside the bus reads with the shared grammar', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_presence');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('never proof of identity, membership or authority');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['room'] });
    expect(tool?.inputSchema.properties?.['room'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['topic'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['member'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
  });

  it.each([
    [{}], [{ room: '' }], [{ room: 'Has Space' }], [{ room: 'UPPER' }], [{ room: 5 }],
    [{ room: 'ops', root: '/tmp/fake-root' }], [{ room: 'ops', path: '/tmp/x' }], [{ room: 'ops', cwd: '/tmp' }],
    [{ room: 'ops', topic: 'Bad Topic!' }], [{ room: 'ops', topic: 5 }],
    [{ room: 'ops', member: 'has space' }], [{ room: 'ops', member: 5 }], [{ room: 'ops', extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const busPresence = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busPresence });
    await expect(client.callTool({ name: 'fleet_bus_presence', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(busPresence).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', room: 'ops', status: 'ok',
      asOf: '2026-01-01T00:00:00.000Z', skipped: 0,
      topics: [{ topic: 'general', members: [{ member: 'agent:devin', memberAgent: 'devin', receivedAt: 1 }] }],
    };
    const busPresence = vi.fn(async (_args: FleetBusPresenceArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busPresence });
    const { parsed } = await callPresence(client, { room: 'ops', topic: 'general', member: 'devin' });
    expect(busPresence).toHaveBeenCalledWith(expect.objectContaining({ room: 'ops', topic: 'general', member: 'devin' }));
    expect(parsed).toEqual(payload);
  });
});
