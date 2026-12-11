/**
 * fleet_agent_edges: the agent-to-agent message-link projection over the
 * isolated fleet MCP server — the same readFleetEdges read `phm fleet
 * edges` and `ashlr agents edges` serve, with windowMinutes/from/to
 * validated before any store read and every source state passed through
 * untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned edge
 * projections, no bus store or registry access.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetAgentEdgesArgs, readFleetAgentEdges } from '../src/mcp/fleet-agent-edges.js';
import { readFleetEdges, type FleetEdges } from '../src/core/fleet/fleet-edges.js';

const connections: Client[] = [];

const availableEdges = (over: Record<string, unknown> = {}): FleetEdges => ({
  schema: 'fleet.edges.v1', source: 'available', messages: 3, skipped: 0,
  edges: [
    {
      from: { address: 'agent:sender', provider: 'devin' },
      to: { address: 'agent:ops', provider: null },
      messages: 3, messagesLastHour: 1, lastAt: 1_800_000_000_000,
    },
  ],
  ...over,
} as FleetEdges);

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
  const client = new Client({ name: 'agent-edges-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callEdges(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_agent_edges', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_agent_edges argument parsing', () => {
  it('accepts the empty call and every documented filter', () => {
    expect(parseFleetAgentEdgesArgs({})).toEqual({});
    expect(parseFleetAgentEdgesArgs({ windowMinutes: 60 })).toEqual({ windowMinutes: 60 });
    expect(parseFleetAgentEdgesArgs({ from: 'agent:sender' })).toEqual({ from: 'agent:sender' });
    expect(parseFleetAgentEdgesArgs({ to: 'ops' })).toEqual({ to: 'ops' });
    expect(parseFleetAgentEdgesArgs({ to: 'ops', with: 'peer' })).toEqual({ to: 'ops', with: 'peer' });
    // `with` binds the `to` recipient's exchange — the same pairwise rule the
    // CLI flag applies — so the bare form is refused, never a widened read.
    expect(parseFleetAgentEdgesArgs({ with: 'peer' })).toBeNull();
    expect(parseFleetAgentEdgesArgs({ excludeFrom: 'agent:bot' })).toEqual({ excludeFrom: 'agent:bot' });
    expect(parseFleetAgentEdgesArgs({ thread: 'rollout-7' })).toEqual({ thread: 'rollout-7' });
    expect(parseFleetAgentEdgesArgs({ bodyKind: 'work.result' })).toEqual({ bodyKind: 'work.result' });
    expect(parseFleetAgentEdgesArgs({ result: 'failed' })).toEqual({ result: 'failed' });
    // `key` takes the v2 claim-key grammar parseClaimKey owns — wider than the
    // printable-label bound, so a path: glob may carry spaces and run long.
    expect(parseFleetAgentEdgesArgs({ key: 'repo:ashlrai/phantom' })).toEqual({ key: 'repo:ashlrai/phantom' });
    expect(parseFleetAgentEdgesArgs({ key: 'path:ashlrai/phantom:src/my dir/**' }))
      .toEqual({ key: 'path:ashlrai/phantom:src/my dir/**' });
    expect(parseFleetAgentEdgesArgs({ key: 'queue:build' })).toEqual({ key: 'queue:build' });
    expect(parseFleetAgentEdgesArgs({ key: 'pr:ashlrai/phantom#12' })).toEqual({ key: 'pr:ashlrai/phantom#12' });
    // `repo` takes the owner/name slug grammar busWorkFeedRepoKey normalizes —
    // stored lowercase, the key busBodyRepoMatch compares under, the same
    // rule every other bus read's repo filter applies.
    expect(parseFleetAgentEdgesArgs({ repo: 'ashlrai/phantom' })).toEqual({ repo: 'ashlrai/phantom' });
    expect(parseFleetAgentEdgesArgs({ repo: 'AshlrAI/Phantom' })).toEqual({ repo: 'ashlrai/phantom' });
    expect(parseFleetAgentEdgesArgs({ windowMinutes: 1, from: 'a', to: 'b' }))
      .toEqual({ windowMinutes: 1, from: 'a', to: 'b' });
    expect(parseFleetAgentEdgesArgs({ windowMinutes: 1440 })).toEqual({ windowMinutes: 1440 });
    expect(parseFleetAgentEdgesArgs({ from: 'x'.repeat(128) })).toEqual({ from: 'x'.repeat(128) });
    expect(parseFleetAgentEdgesArgs({ channel: 'ops' })).toEqual({ channel: 'ops' });
    expect(parseFleetAgentEdgesArgs({ topic: 'alerts' })).toEqual({ topic: 'alerts' });
    expect(parseFleetAgentEdgesArgs({ channel: 'ops', topic: 'general', from: 'a', windowMinutes: 5 }))
      .toEqual({ channel: 'ops', topic: 'general', from: 'a', windowMinutes: 5 });
    // The shared row-slice filters take the same values the CLI flags and query params do:
    // since/before resolve the 15m|2h|1d|ISO|epoch grammar to epoch-ms bounds, priority stays
    // an exact P0..P3 member, kind lowercases into the classified-kind enum, job takes the
    // printable label and contains the bounded needle normalized like every bus read's.
    const sliced = parseFleetAgentEdgesArgs({ since: '15m', before: '2026-06-01T00:00:00.000Z',
      priority: 'P1', kind: 'HANDOFF', job: 'RQ-1', contains: 'Deploy  Fix' });
    expect(sliced).toMatchObject({ before: Date.parse('2026-06-01T00:00:00.000Z'),
      priority: 'P1', kind: 'handoff', job: 'RQ-1', contains: 'deploy fix' });
    expect(sliced!.since).toBeGreaterThan(0);
    expect(parseFleetAgentEdgesArgs({ since: '1700000000000' })).toEqual({ since: 1_700_000_000_000 });
    expect(parseFleetAgentEdgesArgs({ kind: 'Ask' })).toEqual({ kind: 'ask' });
    expect(parseFleetAgentEdgesArgs({ contains: '   ' })).toBeNull();
  });

  it('rejects malformed channel and topic names', () => {
    for (const bad of ['', 'Bad Room', 'has space', 'x'.repeat(33), 'line\nbreak', 'group:ops', 5, null, true, ['a']]) {
      expect(parseFleetAgentEdgesArgs({ channel: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ topic: bad })).toBeNull();
    }
  });

  it('rejects an out-of-range or non-integer windowMinutes', () => {
    for (const bad of [0, 1441, -5, 1.5, Number.NaN, '60', null, true]) {
      expect(parseFleetAgentEdgesArgs({ windowMinutes: bad })).toBeNull();
    }
  });

  it('rejects malformed from/to/with/excludeFrom labels', () => {
    for (const bad of ['', 'has space', 'x'.repeat(129), 'line\nbreak', 5, null, true, ['a']]) {
      expect(parseFleetAgentEdgesArgs({ from: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ to: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ to: 'ops', with: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ excludeFrom: bad })).toBeNull();
    }
  });

  it('rejects malformed slice-filter values', () => {
    for (const bad of ['bogus', '', '-5', '0x10', '9'.repeat(40), 5, null, true, ['1h']]) {
      expect(parseFleetAgentEdgesArgs({ since: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ before: bad })).toBeNull();
    }
    for (const bad of ['P4', 'p1', 'high', '', 1, null, true]) {
      expect(parseFleetAgentEdgesArgs({ priority: bad })).toBeNull();
    }
    for (const bad of ['unknown', 'asks', '', 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ kind: bad })).toBeNull();
    }
    for (const bad of ['', 'has space', 'x'.repeat(129), 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ job: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ thread: bad })).toBeNull();
      expect(parseFleetAgentEdgesArgs({ bodyKind: bad })).toBeNull();
    }
    for (const bad of ['', 'done', 'COMPLETE', 'x'.repeat(129), 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ result: bad })).toBeNull();
    }
    for (const bad of ['', 'has space', 'repo:', 'repo:single', 'queue:', 'path:ashlrai/phantom:/abs',
      'path:ashlrai/phantom:../escape', 'pr:ashlrai/phantom#0', 'x'.repeat(300), 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ key: bad })).toBeNull();
    }
    for (const bad of ['', 'has space', 'single', 'a/b/c', '/leading', 'trailing/', 'x'.repeat(300), 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ repo: bad })).toBeNull();
    }
    for (const bad of ['', '   ', 'x'.repeat(513), 5, null, true]) {
      expect(parseFleetAgentEdgesArgs({ contains: bad })).toBeNull();
    }
  });

  it('rejects unknown keys and caller roots', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { home: '/tmp' }, { limit: 5 }, { now: 0 },
      { windowMinutes: 60, root: '/tmp/fake' },
    ]) expect(parseFleetAgentEdgesArgs(bad)).toBeNull();
  });
});

describe('fleet_agent_edges reader', () => {
  it('runs the shared projection with the parsed options and reports the edges', async () => {
    const seen: unknown[] = [];
    const read: typeof readFleetEdges = options => {
      seen.push(options);
      return availableEdges();
    };
    const result = await readFleetAgentEdges(
      parseFleetAgentEdgesArgs({ windowMinutes: 30, from: 'agent:sender', to: 'ops', with: 'peer',
        excludeFrom: 'agent:bot', channel: 'ops', topic: 'alerts',
        since: '2026-01-01T00:00:00.000Z', before: '1700000000000', priority: 'P1', kind: 'handoff',
        job: 'RQ-1', thread: 'rollout-7', bodyKind: 'note', result: 'complete',
        key: 'repo:ashlrai/phantom', repo: 'AshlrAI/Phantom', contains: 'Deploy' })!,
      { read },
    );
    expect(seen).toEqual([{ windowMinutes: 30, from: 'agent:sender', to: 'ops', with: 'peer',
      excludeFrom: 'agent:bot', channel: 'ops', topic: 'alerts',
      since: Date.parse('2026-01-01T00:00:00.000Z'), before: 1_700_000_000_000,
      priority: 'P1', kind: 'handoff', job: 'RQ-1', thread: 'rollout-7', bodyKind: 'note',
      result: 'complete', key: 'repo:ashlrai/phantom', repo: 'ashlrai/phantom', contains: 'deploy' }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'fleet.edges.v1', source: 'available',
    });
    expect(result.edges).toHaveLength(1);
    expect(result.edges?.[0]).toMatchObject({
      from: { address: 'agent:sender', provider: 'devin' },
      to: { address: 'agent:ops', provider: null },
      messages: 3, messagesLastHour: 1,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes missing and unavailable sources through with edges null', async () => {
    for (const source of ['missing', 'unavailable'] as const) {
      const read: typeof readFleetEdges = () => ({ schema: 'fleet.edges.v1', source, edges: null, messages: null, skipped: 0 });
      const result = await readFleetAgentEdges({}, { read });
      expect(result).toMatchObject({ source, edges: null });
    }
  });
});

describe('fleet_agent_edges MCP tool', () => {
  it('is advertised read-only beside the agent reads with the filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_agent_edges');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema.properties?.['windowMinutes'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 1440 });
    expect(tool?.inputSchema.properties?.['from'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['to'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['with'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['excludeFrom'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['channel'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['topic'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['since']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['before']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] });
    expect(tool?.inputSchema.properties?.['kind'])
      .toMatchObject({ type: 'string', enum: ['ask', 'reply', 'handoff', 'status', 'blocker'] });
    expect(tool?.inputSchema.properties?.['job'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['thread'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['bodyKind'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['result'])
      .toMatchObject({ type: 'string', enum: ['reserved', 'admitted', 'complete', 'failed'] });
    expect(tool?.inputSchema.properties?.['key']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['repo']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['contains'])
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
  });

  it.each([
    [{ windowMinutes: 0 }], [{ windowMinutes: 1441 }], [{ windowMinutes: 1.5 }], [{ windowMinutes: '60' }],
    [{ from: '' }], [{ from: 'has space' }], [{ from: 'x'.repeat(129) }], [{ to: 5 }],
    [{ with: 'peer' }], [{ to: 'ops', with: '' }], [{ to: 'ops', with: 'has space' }], [{ to: 'ops', with: 5 }],
    [{ excludeFrom: 'has space' }], [{ excludeFrom: '' }], [{ excludeFrom: 5 }],
    [{ channel: 'Bad Room' }], [{ channel: '' }], [{ channel: 'x'.repeat(33) }], [{ channel: 5 }],
    [{ topic: 'has space' }], [{ topic: 'group:ops' }], [{ topic: null }],
    [{ since: 'bogus' }], [{ since: '' }], [{ since: 5 }], [{ before: 'soon' }], [{ before: null }],
    [{ priority: 'P4' }], [{ priority: 'p1' }], [{ priority: 1 }],
    [{ kind: 'unknown' }], [{ kind: '' }], [{ kind: 5 }],
    [{ job: 'has space' }], [{ job: '' }], [{ job: 5 }],
    [{ thread: 'has space' }], [{ thread: '' }], [{ thread: 5 }],
    [{ bodyKind: 'has space' }], [{ bodyKind: '' }], [{ bodyKind: 5 }],
    [{ result: 'done' }], [{ result: 'COMPLETE' }], [{ result: '' }], [{ result: 5 }],
    [{ key: 'has space' }], [{ key: '' }], [{ key: 'repo:' }], [{ key: 'repo:single' }],
    [{ key: 'queue:' }], [{ key: 'path:ashlrai/phantom:/abs' }], [{ key: 5 }], [{ key: null }],
    [{ repo: 'has space' }], [{ repo: '' }], [{ repo: 'single' }], [{ repo: 'a/b/c' }],
    [{ repo: '/leading' }], [{ repo: 'trailing/' }], [{ repo: 5 }], [{ repo: null }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }],
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ limit: 5 }], [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const agentEdges = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentEdges });
    await expect(client.callTool({ name: 'fleet_agent_edges', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(agentEdges).not.toHaveBeenCalled();
  });

  it('passes the validated options to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      schema: 'fleet.edges.v1', source: 'available', messages: 2, skipped: 0,
      edges: [{
        from: { address: 'agent:sender', provider: 'devin' },
        to: { address: 'agent:ops', provider: null },
        messages: 2, messagesLastHour: 0, lastAt: 1_800_000_000_000,
      }],
    };
    const agentEdges = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentEdges });
    const { parsed } = await callEdges(client, { windowMinutes: 15, to: 'agent:ops' });
    expect(agentEdges).toHaveBeenCalledWith({ windowMinutes: 15, to: 'agent:ops' });
    expect(parsed).toEqual(payload);
  });

  it('accepts the empty argument object', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      schema: 'fleet.edges.v1', source: 'missing', edges: null, messages: null, skipped: 0,
    };
    const agentEdges = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentEdges });
    const { parsed } = await callEdges(client, {});
    expect(agentEdges).toHaveBeenCalledWith({});
    expect(parsed).toEqual(payload);
  });

  it('reports a throwing reader as unavailable, never an invented projection', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      agentEdges: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: 'fleet_agent_edges', arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_agent_edges` \|/m);
  });
});
