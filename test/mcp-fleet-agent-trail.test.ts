/**
 * fleet_agent_trail: the stigmergy trail-marker read over the isolated
 * fleet MCP server — the same `readTrailClaims`/`listTrailClaimsFiltered`
 * projections `phm trail list|show|resume` and the native
 * `ashlr_agent_bus_trail` tool serve, so a fleet-connected agent can
 * answer "which trail claims are live, how fresh is each heartbeat, what
 * did the claimant record, and what does the saved checkpoint say"
 * without shelling out to `phm trail`.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned marker
 * pages, no trail store, registry or checkpoint slot access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetAgentTrailArgs, readFleetAgentTrail, type FleetAgentTrailArgs,
} from '../src/mcp/fleet-agent-trail.js';
import type { TrailClaimView, TrailClaimsRead } from '../src/core/stigmergy.js';
import type {
  TrailClaimsListOptions, TrailClaimsListResult,
} from '../src/core/agents/trail-claims-list.js';
import type { AgentCheckpoint } from '../src/core/agent-checkpoint.js';

const connections: Client[] = [];

const claim = (over: Partial<TrailClaimView> = {}): TrailClaimView => ({
  claimKey: 'repo:ashlrai/phantom', owner: 'agent:worker', status: 'live',
  leaseMs: 900_000, leaseUntil: 1_800_000_900_000, leaseRemainingMs: 600_000,
  heartbeatAt: 1_800_000_000_000, heartbeatAgeMs: 30_000,
  jobId: 'RQ-9', note: 'holding the env claim', worktree: '/tmp/wt',
  createdAt: 1_799_999_000_000, updatedAt: 1_800_000_000_000,
  ...over,
});

const okList = (over: Partial<Extract<TrailClaimsListResult, { status: 'ok' }>> = {}): TrailClaimsListResult => ({
  status: 'ok', state: 'available', claims: [claim()], unreadable: 0, truncated: false,
  asOf: '2026-01-01T00:00:00.000Z', ...over,
});

const scan = (over: Partial<TrailClaimsRead> = {}): TrailClaimsRead => ({
  state: 'available', claims: [claim()], unreadable: 0, truncated: false, ...over,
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
  const client = new Client({ name: 'agent-trail-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callTrail(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_agent_trail', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_agent_trail argument parsing', () => {
  it('requires a valid op and nothing else by default', () => {
    expect(parseFleetAgentTrailArgs({})).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list' })).toEqual({ op: 'list' });
    expect(parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:o/n' })).toEqual({ op: 'show', claimKey: 'repo:o/n' });
    expect(parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'path:o/n:src/**' })).toEqual({ op: 'resume', claimKey: 'path:o/n:src/**' });
  });

  it('rejects a missing or out-of-set op before any read', () => {
    for (const bad of [{ op: 5 }, { op: '' }, { op: 'claim' }, { op: 'beat' }, { op: 'release' },
      { op: 'save' }, { op: 'sweep' }, { op: 'LIST' }, { op: null }, { op: true }, { op: ['list'] }]) {
      expect(parseFleetAgentTrailArgs(bad)).toBeNull();
    }
  });

  it('maps every list filter onto the read arguments', () => {
    const parsed = parseFleetAgentTrailArgs({
      op: 'list', status: 'live', job: 'RQ-9', key: 'repo:o/n', repo: 'O/N',
      owner: 'agent:worker', excludeOwner: 'agent:bot', contains: 'Holding Env',
      since: '15m', before: '2026-01-01T00:00:00.000Z', limit: 25,
    });
    expect(parsed).toEqual({
      op: 'list', status: 'live', job: 'RQ-9', key: 'repo:o/n', repo: 'o/n',
      owner: 'agent:worker', excludeOwner: 'agent:bot', contains: 'Holding Env',
      since: expect.any(Number), before: Date.parse('2026-01-01T00:00:00.000Z'), limit: 25,
    });
  });

  it('scopes claimKey, limit and the filter set to the ops that take them', () => {
    // claimKey required on show/resume, refused on list.
    expect(parseFleetAgentTrailArgs({ op: 'show' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'resume' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', claimKey: 'repo:o/n' })).toBeNull();
    // limit accepted on list only.
    expect(parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:o/n', limit: 5 })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'repo:o/n', limit: 5 })).toBeNull();
    // every list filter refused on show/resume.
    for (const filter of ['status', 'job', 'key', 'repo', 'owner', 'excludeOwner', 'contains', 'since', 'before']) {
      expect(parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:o/n', [filter]: 'x' })).toBeNull();
      expect(parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'repo:o/n', [filter]: 'x' })).toBeNull();
    }
  });

  it('rejects unknown keys, caller roots and malformed values', () => {
    for (const bad of [
      { op: 'list', extra: 1 }, { op: 'list', root: '/tmp/fake' }, { op: 'list', path: '/tmp/x' },
      { op: 'list', cwd: '/tmp' }, { op: 'list', dir: '/tmp' }, { op: 'list', home: '/tmp' },
      { op: 'list', clock: 0 }, { op: 'list', now: 0 },
      { op: 'list', claimKey: 'repo:o/n' },
      { op: 'list', status: 'bogus' }, { op: 'list', status: 'LIVE' }, { op: 'list', status: 5 },
      { op: 'list', job: 'has space' }, { op: 'list', job: '' }, { op: 'list', job: 5 },
      { op: 'list', key: 'bogus' }, { op: 'list', key: 'repo:' }, { op: 'list', key: 'repo:o/n extra' },
      { op: 'list', key: 'path:o/n:../up' }, { op: 'list', key: '' }, { op: 'list', key: 5 },
      { op: 'list', repo: 5 }, { op: 'list', repo: '' }, { op: 'list', repo: 'not a slug!!' },
      { op: 'list', owner: 'has space' }, { op: 'list', owner: '' }, { op: 'list', owner: 5 },
      { op: 'list', owner: 'x'.repeat(257) },
      { op: 'list', excludeOwner: 'has space' }, { op: 'list', excludeOwner: 5 },
      { op: 'list', contains: '' }, { op: 'list', contains: '   ' },
      { op: 'list', contains: 'x'.repeat(513) }, { op: 'list', contains: 42 },
      { op: 'list', since: 'never' }, { op: 'list', since: 5 }, { op: 'list', since: '' },
      { op: 'list', before: 'never' }, { op: 'list', before: 5 }, { op: 'list', before: '' },
      { op: 'list', limit: 0 }, { op: 'list', limit: 1025 }, { op: 'list', limit: 1.5 },
      { op: 'list', limit: '5' }, { op: 'list', limit: null },
      { op: 'show', claimKey: 'bogus' }, { op: 'show', claimKey: 'repo:' }, { op: 'show', claimKey: '' },
      { op: 'show', claimKey: 5 }, { op: 'resume', claimKey: 'queue:' },
    ]) expect(parseFleetAgentTrailArgs(bad)).toBeNull();
  });
});

describe('fleet_agent_trail reader', () => {
  it('runs the shared list read with the parsed filters', async () => {
    const seen: TrailClaimsListOptions[] = [];
    const list = (options: TrailClaimsListOptions): TrailClaimsListResult => {
      seen.push(options);
      return okList({ matched: 3, omitted: 2 });
    };
    const result = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'list', status: 'live', job: 'RQ-9', repo: 'o/n', owner: 'agent:worker', contains: 'env', limit: 10 })!,
      { list });
    expect(seen).toEqual([{
      status: 'live', job: 'RQ-9', repo: 'o/n', owner: 'agent:worker', contains: 'env', limit: 10,
    }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      op: 'list', state: 'available', unreadable: 0, truncated: false, matched: 3, omitted: 2,
    });
    if (!('claims' in result)) throw new Error('unreachable');
    expect(result.claims).toHaveLength(1);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes an unfiltered list through with only the op', async () => {
    const seen: TrailClaimsListOptions[] = [];
    const list = (options: TrailClaimsListOptions): TrailClaimsListResult => {
      seen.push(options);
      return okList({ state: 'missing', claims: [] });
    };
    const result = await readFleetAgentTrail(parseFleetAgentTrailArgs({ op: 'list' })!, { list });
    expect(seen).toEqual([{}]);
    expect(result).toMatchObject({ op: 'list', state: 'missing', claims: [] });
  });

  it('resolves show inside the shared scan and never reads a checkpoint', async () => {
    const readTrail = vi.fn(() => scan({ claims: [claim(), claim({ claimKey: 'queue:q-1', owner: 'agent:other' })] }));
    const readCheckpoint = vi.fn();
    const result = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'show', claimKey: 'queue:q-1' })!,
      { readTrail, readCheckpoint });
    expect(readTrail).toHaveBeenCalledWith({});
    expect(readCheckpoint).not.toHaveBeenCalled();
    expect(result).toMatchObject({ op: 'show', state: 'available', claim: { claimKey: 'queue:q-1' } });
  });

  it('answers a proven claim:null on a missing store for show', async () => {
    const readTrail = () => scan({ state: 'missing', claims: [] });
    const result = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:o/n' })!,
      { readTrail });
    expect(result).toMatchObject({ op: 'show', state: 'missing', claim: null });
  });

  it('adds the parsed checkpoint on resume and degrades a throwing read to null', async () => {
    const checkpoint = { goal: 'g', done: ['d'], next: 'n', evidence: [], openQuestions: [], freshness: 'fresh' } as unknown as AgentCheckpoint;
    const readTrail = () => scan({ claims: [claim({ checkpoint: '/slot/path' })] });
    const readCheckpoint = vi.fn(async () => checkpoint);
    const hit = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'repo:ashlrai/phantom' })!,
      { readTrail, readCheckpoint });
    expect(readCheckpoint).toHaveBeenCalledWith('/slot/path');
    expect(hit).toMatchObject({ op: 'resume', claim: { claimKey: 'repo:ashlrai/phantom' }, checkpoint });

    const miss = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'repo:ashlrai/phantom' })!,
      { readTrail, readCheckpoint: async () => { throw new Error('corrupt'); } });
    expect(miss).toMatchObject({ op: 'resume', checkpoint: null });
  });

  it('keeps an unavailable scan honest — never an invented empty marker set', async () => {
    const readTrail = () => scan({ state: 'unavailable', claims: [] });
    const result = await readFleetAgentTrail(
      parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:o/n' })!,
      { readTrail });
    expect(result).toMatchObject({ op: 'show', state: 'unavailable', claim: null });
  });
});

describe('fleet_agent_trail MCP tool', () => {
  it('is advertised read-only beside the bus reads with the shared op schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_agent_trail');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path, cwd, dir or clock is accepted');
    expect(tool?.description).toContain('docs/STIGMERGY.md');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['op'] });
    expect(tool?.inputSchema.properties?.['op'])
      .toMatchObject({ type: 'string', enum: ['list', 'show', 'resume'] });
    expect(tool?.inputSchema.properties?.['status'])
      .toMatchObject({ type: 'string', enum: ['live', 'expired'] });
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 1024 });
    expect(tool?.inputSchema.properties?.['contains'])
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
    expect(tool?.inputSchema.properties?.['owner'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,256}$' });
    expect(tool?.inputSchema.properties?.['since']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['before']).toMatchObject({ type: 'string' });
  });

  it.each([
    [{}], [{ op: 'claim' }], [{ op: 'beat' }], [{ op: 'release' }], [{ op: 'save' }], [{ op: 'sweep' }],
    [{ op: 'list', claimKey: 'repo:o/n' }], [{ op: 'list', status: 'bogus' }],
    [{ op: 'list', limit: 0 }], [{ op: 'list', limit: 1025 }], [{ op: 'list', job: 'has space' }],
    [{ op: 'list', key: 'bogus' }], [{ op: 'list', repo: 5 }], [{ op: 'list', contains: '' }],
    [{ op: 'list', since: 'never' }], [{ op: 'list', before: 'never' }],
    [{ op: 'show' }], [{ op: 'resume' }], [{ op: 'show', claimKey: 'bogus' }],
    [{ op: 'show', claimKey: 'repo:o/n', status: 'live' }], [{ op: 'resume', claimKey: 'repo:o/n', limit: 5 }],
    [{ op: 'list', root: '/tmp/fake-root' }], [{ op: 'list', path: '/tmp/x' }], [{ op: 'list', cwd: '/tmp' }],
    [{ op: 'list', dir: '/tmp' }], [{ op: 'list', home: '/tmp' }], [{ op: 'list', clock: 0 }],
    [{ op: 'list', extra: 1 }], [{ op: 'list', owner: 'has space' }], [{ op: 'list', excludeOwner: 5 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const agentTrail = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentTrail });
    await expect(client.callTool({ name: 'fleet_agent_trail', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(agentTrail).not.toHaveBeenCalled();
  });

  it('passes the validated arguments to the injected reader and returns its page', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      op: 'list', state: 'available', claims: [claim()], unreadable: 0, truncated: false,
      matched: 4, omitted: 1,
    };
    const agentTrail = vi.fn(async (_input: FleetAgentTrailArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentTrail });
    const { parsed } = await callTrail(client, {
      op: 'list', status: 'live', job: 'RQ-9', repo: 'o/n', owner: 'agent:worker', contains: 'Env Claim', limit: 10,
    });
    expect(agentTrail).toHaveBeenCalledWith(expect.objectContaining({
      op: 'list', status: 'live', job: 'RQ-9', repo: 'o/n', owner: 'agent:worker', contains: 'Env Claim', limit: 10,
    }));
    const args = agentTrail.mock.calls[0]![0];
    expect(args.claimKey).toBeUndefined();
    expect(parsed).toEqual(payload);
  });

  it('serves the show op with its claimKey and returns the single-marker view', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      op: 'show', state: 'available', claim: claim({ claimKey: 'queue:q-1' }), unreadable: 0, truncated: false,
    };
    const agentTrail = vi.fn(async (_input: FleetAgentTrailArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentTrail });
    const { parsed } = await callTrail(client, { op: 'show', claimKey: 'queue:q-1' });
    expect(agentTrail).toHaveBeenCalledWith(expect.objectContaining({ op: 'show', claimKey: 'queue:q-1' }));
    expect(parsed).toEqual(payload);
  });
});
