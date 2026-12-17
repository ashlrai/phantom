/**
 * fleet_agent_trail: the stigmergy trail-marker read over the isolated fleet
 * MCP server — the same readTrailClaims-backed projection `phm trail
 * list|show|resume` serves, every argument validated before any store read.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned marker views;
 * no trail store, claim table or checkpoint slot is touched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetAgentTrailArgs, readFleetAgentTrail } from '../src/mcp/fleet-agent-trail.js';
import type { TrailClaimsRead, TrailClaimView } from '../src/core/stigmergy.js';

const connections: Client[] = [];
afterEach(async () => { await Promise.all(connections.splice(0).map(c => c.close())); });

const view = {
  claimKey: 'repo:ashlrai/phantom', owner: 'agent:worker', status: 'live',
  jobId: 'job-1', note: 'working', checkpoint: '/tmp/slot.json',
} as unknown as TrailClaimView;

const scan = (over: Partial<TrailClaimsRead> = {}): TrailClaimsRead =>
  ({ state: 'available', claims: [view], unreadable: 0, truncated: false, ...over });

async function connect(readers: FleetReaders = { status: async () => ({}), loop: async () => ({}) }) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agent-trail-test', version: '1.0.0' });
  connections.push(client);
  await createFleetServer(readers).connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_agent_trail', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_agent_trail argument parsing', () => {
  it('requires a known op and refuses unknown keys, caller roots and clocks', () => {
    expect(parseFleetAgentTrailArgs({})).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'claim' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', dir: '/tmp' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', now: 1 })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list' })).toEqual({ op: 'list' });
  });

  it('keeps claimKey to show/resume and filters/limit to list', () => {
    expect(parseFleetAgentTrailArgs({ op: 'show' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'bogus' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:ashlrai/phantom' })).toEqual({ op: 'show', claimKey: 'repo:ashlrai/phantom' });
    expect(parseFleetAgentTrailArgs({ op: 'list', claimKey: 'repo:ashlrai/phantom' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'show', claimKey: 'repo:ashlrai/phantom', status: 'live' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'resume', claimKey: 'repo:ashlrai/phantom', limit: 1 })).toBeNull();
  });

  it('validates the list filters', () => {
    expect(parseFleetAgentTrailArgs({ op: 'list', limit: 0 })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', limit: 1025 })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', status: 'stale' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', since: 'not-a-time' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', contains: '  ' })).toBeNull();
    expect(parseFleetAgentTrailArgs({ op: 'list', status: 'live', limit: 5, owner: 'agent:worker' }))
      .toEqual({ op: 'list', status: 'live', limit: 5, owner: 'agent:worker' });
  });
});

describe('readFleetAgentTrail', () => {
  it('passes list filters to the shared list read and reports matched/omitted', async () => {
    let seen: unknown;
    const result = await readFleetAgentTrail({ op: 'list', status: 'live', limit: 1 }, {
      list: options => {
        seen = options;
        return { status: 'ok', asOf: 'x', state: 'available', claims: [view], unreadable: 0, truncated: false, matched: 3, omitted: 2 } as never;
      },
    });
    expect(seen).toEqual({ status: 'live', limit: 1 });
    expect(result).toMatchObject({ op: 'list', state: 'available', matched: 3, omitted: 2, authority: 'none' });
  });

  it('degrades a throwing or unavailable list to state unavailable, never an empty set', async () => {
    const thrown = await readFleetAgentTrail({ op: 'list' }, { list: () => { throw new Error('boom'); } });
    expect(thrown).toMatchObject({ op: 'list', state: 'unavailable', claims: [] });
    const unavailable = await readFleetAgentTrail({ op: 'list' }, { list: () => ({ status: 'unavailable', asOf: 'x' }) as never });
    expect(unavailable).toMatchObject({ state: 'unavailable', claims: [] });
  });

  it('passes an invalid list verdict through as a refusal', async () => {
    expect(await readFleetAgentTrail({ op: 'list' }, { list: () => ({ status: 'invalid' }) as never }))
      .toEqual({ error: 'invalid' });
  });

  it('show finds the claim in one scan; a miss is null', async () => {
    const hit = await readFleetAgentTrail({ op: 'show', claimKey: 'repo:ashlrai/phantom' }, { readTrail: () => scan() });
    expect(hit).toMatchObject({ op: 'show', claim: { claimKey: 'repo:ashlrai/phantom' } });
    const miss = await readFleetAgentTrail({ op: 'show', claimKey: 'repo:ashlrai/other' }, { readTrail: () => scan({ unreadable: 1 }) });
    expect(miss).toMatchObject({ claim: null, unreadable: 1 });
  });

  it('resume adds the checkpoint, and null when the read throws', async () => {
    const checkpoint = { goal: 'g' } as never;
    const ok = await readFleetAgentTrail({ op: 'resume', claimKey: 'repo:ashlrai/phantom' }, {
      readTrail: () => scan(), readCheckpoint: async path => { expect(path).toBe('/tmp/slot.json'); return checkpoint; },
    });
    expect(ok).toMatchObject({ op: 'resume', checkpoint: { goal: 'g' } });
    const bad = await readFleetAgentTrail({ op: 'resume', claimKey: 'repo:ashlrai/phantom' }, {
      readTrail: () => scan(), readCheckpoint: async () => { throw new Error('bad slot'); },
    });
    expect(bad).toMatchObject({ checkpoint: null });
  });

  it('a throwing scan reports unavailable', async () => {
    const result = await readFleetAgentTrail({ op: 'show', claimKey: 'repo:ashlrai/phantom' }, { readTrail: () => { throw new Error('x'); } });
    expect(result).toMatchObject({ state: 'unavailable', claim: null });
  });
});

describe('fleet_agent_trail over MCP', () => {
  it('is advertised read-only after fleet_agent_wakes', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name);
    expect(names).toEqual([...FLEET_MCP_TOOL_NAMES]);
    expect(names.indexOf('fleet_agent_trail')).toBe(names.indexOf('fleet_agent_wakes') + 1);
    const tool = tools.find(t => t.name === 'fleet_agent_trail')!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.required).toEqual(['op']);
  });

  it('routes a valid call to the injected reader and refuses invalid arguments before it runs', async () => {
    const seen: unknown[] = [];
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      agentTrail: async input => { seen.push(input); return { op: 'list', claims: [] }; },
    });
    expect((await call(client, { op: 'list', status: 'expired' })).parsed).toEqual({ op: 'list', claims: [] });
    expect(seen).toEqual([{ op: 'list', status: 'expired' }]);
    const refused = await call(client, { op: 'show' }).catch(() => null);
    expect(seen).toHaveLength(1);
    expect(refused === null || (refused.result as { isError?: boolean }).isError === true).toBe(true);
  });
});
