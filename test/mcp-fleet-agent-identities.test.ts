/**
 * fleet_agent_identities: the agent-bus identity roster over the isolated
 * fleet MCP server — the same readAgentRegistry + seatParticipants join
 * `phm agents bus id list` serves, with every argument refused before any
 * store read and unreadable sources reported unavailable, never invented.
 *
 * Hermetic: injected registry/participant readers, in-memory MCP
 * transports, no store access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetAgentIdentitiesArgs, readFleetAgentIdentities,
} from '../src/mcp/fleet-agent-identities.js';
import type { AgentRegistry } from '../src/core/agents/bus-identity.js';
import type { Participant } from '../src/core/agents/bus-v2-schema.js';

const connections: Client[] = [];

const registry: AgentRegistry = {
  version: 1,
  identities: [{
    id: 'agt_0123456789abcdef0123',
    handle: 'devin',
    displayName: 'Devin',
    aliases: ['devin-cli'],
    runtimes: [{ cli: 'devin', provider: 'devin', model: null, lastSeenAt: 1_800_000_000_000 }],
    createdAt: 1_799_000_000_000,
  }],
  channels: [{
    name: 'ops',
    members: ['devin', 'comms'],
    createdBy: 'devin',
    createdAt: 1_799_500_000_000,
  }],
};

const participant: Participant = {
  participantId: 'seat-comms',
  provider: 'devin',
  displayName: 'Comms seat',
  capabilities: ['comms'],
  wake: { kind: 'poll', target: 'agent:comms' },
  status: 'active',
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
  const client = new Client({ name: 'agent-identities-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callIdentities(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_agent_identities', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_agent_identities argument parsing', () => {
  it('accepts an empty object, one PROVIDERS-member provider, one BUS_CLIS-member cli and one bounded contains needle', () => {
    expect(parseFleetAgentIdentitiesArgs({})).toEqual({});
    expect(parseFleetAgentIdentitiesArgs({ provider: 'devin' })).toEqual({ provider: 'devin' });
    expect(parseFleetAgentIdentitiesArgs({ provider: 'local' })).toEqual({ provider: 'local' });
    expect(parseFleetAgentIdentitiesArgs({ cli: 'devin' })).toEqual({ cli: 'devin' });
    expect(parseFleetAgentIdentitiesArgs({ cli: 'grok' })).toEqual({ cli: 'grok' });
    expect(parseFleetAgentIdentitiesArgs({ provider: 'devin', cli: 'devin' }))
      .toEqual({ provider: 'devin', cli: 'devin' });
    expect(parseFleetAgentIdentitiesArgs({ contains: 'dev' })).toEqual({ contains: 'dev' });
    // The needle arrives normalized — lowercase, whitespace collapsed, trimmed.
    expect(parseFleetAgentIdentitiesArgs({ contains: ' Devin\nSeat ' })).toEqual({ contains: 'devin seat' });
    expect(parseFleetAgentIdentitiesArgs({ provider: 'devin', cli: 'devin', contains: 'ops' }))
      .toEqual({ provider: 'devin', cli: 'devin', contains: 'ops' });
  });

  it('rejects every other key and every non-member provider, cli or contains before any read', () => {
    for (const bad of [
      { agent: 'devin' }, { channel: 'ops' }, { limit: 10 }, { extra: 1 },
      { provider: 'bogus' }, { provider: 'Devin' }, { provider: 7 }, { provider: null },
      { cli: 'bogus' }, { cli: 'Devin' }, { cli: 7 }, { cli: null },
      { provider: 'devin', agent: 'devin' }, { cli: 'devin', agent: 'devin' },
      { contains: 7 }, { contains: null }, { contains: '   ' }, { contains: 'x'.repeat(600) },
      { provider: 'devin', contains: 7 }, { cli: 'devin', contains: '   ' },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
    ]) expect(parseFleetAgentIdentitiesArgs(bad)).toBeNull();
  });
});

describe('fleet_agent_identities reader', () => {
  it('joins the registry roster with seat participants and reports provenance', async () => {
    const result = await readFleetAgentIdentities({}, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', source: 'available',
    });
    expect(result.identities).toEqual(registry.identities);
    expect(result.channels).toEqual(registry.channels);
    expect(result.participants).toEqual([participant]);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('narrows identities and participants to the provider while channels stay whole', async () => {
    const claudeParticipant: Participant = { ...participant, participantId: 'seat-claude', provider: 'claude' };
    const result = await readFleetAgentIdentities({ provider: 'devin' }, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => [participant, claudeParticipant],
    });
    expect(result).toMatchObject({ status: 'ok', source: 'available', provider: 'devin' });
    expect(result.identities).toEqual(registry.identities);
    expect(result.participants).toEqual([participant]);
    expect(result.channels).toEqual(registry.channels);
  });

  it('narrows identities to the cli while participants and channels stay whole', async () => {
    const claudeIdentity: AgentRegistry['identities'][number] = {
      ...registry.identities[0]!,
      id: 'agt_abcdef0123456789abcd', handle: 'claude', displayName: 'Claude',
      aliases: [], runtimes: [{ cli: 'claude', provider: 'claude', model: null, lastSeenAt: 1 }],
      createdAt: 1,
    };
    const wide: AgentRegistry = { ...registry, identities: [...registry.identities, claudeIdentity] };
    const result = await readFleetAgentIdentities({ cli: 'devin' }, {
      registry: () => ({ status: 'ok', source: 'available', registry: wide }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({ status: 'ok', source: 'available', cli: 'devin' });
    expect(result.identities).toEqual(registry.identities);
    // Seat participants carry no cli and channels carry none — both stay
    // whole context exactly like the unfiltered read.
    expect(result.participants).toEqual([participant]);
    expect(result.channels).toEqual(registry.channels);
  });

  it('composes provider and cli conjunctively on identities', async () => {
    const result = await readFleetAgentIdentities({ provider: 'devin', cli: 'claude' }, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({ status: 'ok', provider: 'devin', cli: 'claude' });
    expect(result.identities).toEqual([]);
    expect(result.channels).toEqual(registry.channels);
  });

  it('narrows every roster section by name needle — the id list --contains parity', async () => {
    const deps = {
      registry: () => ({ status: 'ok' as const, source: 'available' as const, registry }),
      participants: async () => [participant],
    };
    // 'dev' hits the devin identity's handle, display name and alias — the
    // ops channel and the seat-comms participant carry no such name.
    const dev = await readFleetAgentIdentities({ contains: ' DEV ' }, deps);
    expect(dev).toMatchObject({ status: 'ok', source: 'available', contains: 'dev' });
    expect(dev.identities).toEqual(registry.identities);
    expect(dev.channels).toEqual([]);
    expect(dev.participants).toEqual([]);
    // 'comms' hits the participant's participantId and displayName — the
    // devin identity and ops channel carry no such name.
    const comms = await readFleetAgentIdentities({ contains: 'comms' }, deps);
    expect(comms).toMatchObject({ status: 'ok', contains: 'comms' });
    expect(comms.identities).toEqual([]);
    expect(comms.channels).toEqual([]);
    expect(comms.participants).toEqual([participant]);
    // 'ops' hits only the channel name.
    const ops = await readFleetAgentIdentities({ contains: 'ops' }, deps);
    expect(ops.identities).toEqual([]);
    expect(ops.channels).toEqual(registry.channels);
    expect(ops.participants).toEqual([]);
    // The needle composes conjunctively with the enum filters.
    const both = await readFleetAgentIdentities({ provider: 'devin', contains: 'comms' }, deps);
    expect(both).toMatchObject({ status: 'ok', provider: 'devin', contains: 'comms' });
    expect(both.identities).toEqual([]);
    expect(both.participants).toEqual([participant]);
    expect(both.channels).toEqual([]);
    // A needle nothing carries is an honest empty roster, never an error.
    const none = await readFleetAgentIdentities({ contains: 'zzz' }, deps);
    expect(none).toMatchObject({ status: 'ok', contains: 'zzz' });
    expect(none.identities).toEqual([]);
    expect(none.channels).toEqual([]);
    expect(none.participants).toEqual([]);
    // A direct caller's rejected needle answers invalid before any store read.
    const invalid = await readFleetAgentIdentities({ contains: '   ' }, {
      registry: () => { throw new Error('must not be read'); },
      participants: async () => { throw new Error('must not be read'); },
    });
    expect(invalid).toMatchObject({ status: 'invalid', reason: 'Invalid contains filter.' });
  });

  it('reports an honest empty cli slice — never an invented roster', async () => {
    const result = await readFleetAgentIdentities({ cli: 'grok' }, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({ status: 'ok', source: 'available', cli: 'grok' });
    expect(result.identities).toEqual([]);
    expect(result.participants).toEqual([participant]);
    expect(result.channels).toEqual(registry.channels);
  });

  it('reports an honest empty provider slice — never an invented roster', async () => {
    const result = await readFleetAgentIdentities({ provider: 'claude' }, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({ status: 'ok', source: 'available', provider: 'claude' });
    expect(result.identities).toEqual([]);
    expect(result.participants).toEqual([]);
    expect(result.channels).toEqual(registry.channels);
  });

  it('reports a missing registry as a verified-empty roster, not unavailable', async () => {
    const result = await readFleetAgentIdentities({}, {
      registry: () => ({ status: 'ok', source: 'missing', registry: { version: 1, identities: [], channels: [] } }),
      participants: async () => [],
    });
    expect(result).toMatchObject({ status: 'ok', source: 'missing' });
    expect(result.identities).toEqual([]);
    expect(result.channels).toEqual([]);
    expect(result.participants).toEqual([]);
  });

  it('passes an unreadable registry through as unavailable with its reason', async () => {
    const result = await readFleetAgentIdentities({}, {
      registry: () => ({ status: 'unavailable', reason: 'Agent identity registry is unreadable.' }),
      participants: async () => [participant],
    });
    expect(result).toMatchObject({
      status: 'unavailable', reason: 'Agent identity registry is unreadable.',
    });
    expect(result.identities).toBeUndefined();
    expect(result.channels).toBeUndefined();
    expect(result.participants).toBeUndefined();
  });

  it('reports a throwing participant read as unavailable, never an empty list', async () => {
    const result = await readFleetAgentIdentities({}, {
      registry: () => ({ status: 'ok', source: 'available', registry }),
      participants: async () => { throw new Error('seat store corrupt'); },
    });
    expect(result).toMatchObject({
      status: 'unavailable', reason: 'Bot seat participant roster is unreadable.',
    });
    expect(result.identities).toBeUndefined();
    expect(result.participants).toBeUndefined();
  });

  it('deep-copies every record so the result cannot alias the stores', async () => {
    const mutable = structuredClone(registry);
    const result = await readFleetAgentIdentities({}, {
      registry: () => ({ status: 'ok', source: 'available', registry: mutable }),
      participants: async () => [structuredClone(participant)],
    });
    result.identities![0]!.aliases.push('mutated');
    result.identities![0]!.runtimes[0]!.model = 'mutated';
    result.channels![0]!.members.push('mutated');
    result.participants![0]!.capabilities.push('mutated');
    expect(mutable.identities[0]!.aliases).toEqual(['devin-cli']);
    expect(mutable.identities[0]!.runtimes[0]!.model).toBeNull();
    expect(mutable.channels[0]!.members).toEqual(['devin', 'comms']);
  });
});

describe('fleet_agent_identities MCP tool', () => {
  it('is advertised read-only beside the bus reads with the provider, cli and contains filters', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_agent_identities');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('agents bus id list --provider');
    expect(tool?.description).toContain('agents bus id list --cli');
    expect(tool?.description).toContain('agents bus id list --contains');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema.required).toBeUndefined();
    expect(tool?.inputSchema.properties).toEqual({
      provider: {
        type: 'string',
        enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'],
        description: expect.any(String),
      },
      cli: {
        type: 'string',
        enum: ['claude', 'codex', 'devin', 'cursor', 'grok'],
        description: expect.any(String),
      },
      contains: {
        type: 'string',
        minLength: 1,
        maxLength: 512,
        description: expect.any(String),
      },
    });
  });

  it.each([
    [{ agent: 'devin' }], [{ channel: 'ops' }], [{ limit: 10 }], [{ extra: 1 }],
    [{ provider: 'bogus' }], [{ provider: 7 }], [{ provider: 'devin', agent: 'devin' }],
    [{ cli: 'bogus' }], [{ cli: 7 }], [{ cli: 'devin', agent: 'devin' }],
    [{ contains: 7 }], [{ contains: null }], [{ contains: '   ' }], [{ contains: 'x'.repeat(600) }],
    [{ provider: 'devin', contains: 7 }], [{ cli: 'devin', contains: '   ' }],
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ runsDir: '/tmp' }], [{ home: '/tmp' }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const agentIdentities = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentIdentities });
    await expect(client.callTool({ name: 'fleet_agent_identities', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(agentIdentities).not.toHaveBeenCalled();
  });

  it('invokes the injected reader with the parsed arguments and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', status: 'ok', source: 'available', provider: 'devin',
      identities: registry.identities, channels: registry.channels, participants: [participant],
    };
    const agentIdentities = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentIdentities });
    const { parsed } = await callIdentities(client, { provider: 'devin' });
    expect(agentIdentities).toHaveBeenCalledWith({ provider: 'devin' });
    expect(parsed).toEqual(payload);
  });

  it('invokes the injected reader with an empty object when no arguments are given', async () => {
    const agentIdentities = vi.fn(async () => ({ status: 'ok' }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentIdentities });
    await callIdentities(client);
    expect(agentIdentities).toHaveBeenCalledWith({});
  });
});
