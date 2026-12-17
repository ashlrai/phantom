/**
 * fleet_work_statuses: the durable per-job work-status registry read over
 * the isolated fleet MCP server — the same listBusWorkStatuses projection
 * `phm agents bus work statuses` serves, with every filter validated
 * before any store read and non-ok results passed through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned registry
 * listings, no coordination store or identity registry access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetWorkStatusesArgs, readFleetWorkStatuses } from '../src/mcp/fleet-work-statuses.js';
import type { BusWorkStatusesOptions, BusWorkStatusesResult } from '../src/core/agents/bus-statuses.js';

const connections: Client[] = [];

const row = {
  jobId: 'RQ-1', owner: 'dot-main', provider: 'devin', repo: 'ashlrai/phantom',
  claimKeys: ['queue:RQ-1'], status: 'running', updatedAt: 1_800_000_000_000,
};

const okList = (over: Partial<Extract<BusWorkStatusesResult, { status: 'ok' }>> = {}): BusWorkStatusesResult => ({
  status: 'ok', source: 'available', statuses: [row], asOf: '2026-01-01T00:00:00.000Z', ...over,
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
  const client = new Client({ name: 'work-statuses-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callWorkStatuses(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_work_statuses', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_work_statuses argument parsing', () => {
  it('accepts an empty argument object — every root stays server-owned', () => {
    expect(parseFleetWorkStatusesArgs({})).toEqual({});
  });

  it('maps every shared registry filter onto the list options', () => {
    expect(parseFleetWorkStatusesArgs({
      job: 'RQ-9', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'blocked',
      provider: 'claude',
      repo: 'AshlrAI/Phantom', key: 'repo:ashlrai/phantom',
      since: '1800000000000', before: '2026-01-02T00:00:00.000Z',
      contains: 'worker', limit: 25, claims: true, open: true, claimable: true,
    })).toEqual({
      job: 'RQ-9', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'blocked',
      provider: 'claude',
      repo: 'ashlrai/phantom', key: 'repo:ashlrai/phantom',
      since: 1_800_000_000_000, before: Date.parse('2026-01-02T00:00:00.000Z'),
      contains: 'worker', limit: 25, claims: true, open: true, claimable: true,
    });
    expect(parseFleetWorkStatusesArgs({ job: 'RQ-1', status: 'done', limit: 1 }))
      .toEqual({ job: 'RQ-1', status: 'done', limit: 1 });
    // claims is a join switch, not a filter: only literal true joins — false
    // and absent are the same unjoined read. open/claimable are candidate
    // filters under the same literal-true rule.
    expect(parseFleetWorkStatusesArgs({ claims: false })).toEqual({});
    expect(parseFleetWorkStatusesArgs({ claims: true, job: 'RQ-1' }))
      .toEqual({ claims: true, job: 'RQ-1' });
    expect(parseFleetWorkStatusesArgs({ open: false, claimable: false })).toEqual({});
    expect(parseFleetWorkStatusesArgs({ open: true, claimable: true, job: 'RQ-1' }))
      .toEqual({ open: true, claimable: true, job: 'RQ-1' });
    // The announcement-scoped filters parse to the same option names the
    // CLI flags take — to/with/priority/tier/channel/topic/id.
    expect(parseFleetWorkStatusesArgs({ to: 'agent:worker', with: 'agent:peer',
      priority: 'P0', tier: 'work', channel: 'release', topic: 'general', id: 'post-1' }))
      .toEqual({ to: 'agent:worker', with: 'agent:peer',
        priority: 'P0', tier: 'work', channel: 'release', topic: 'general', id: 'post-1' });
  });

  it('rejects unknown keys, caller roots and malformed values before any read', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { home: '/tmp' }, { now: 5 },
      { job: 'has space' }, { job: '' }, { job: 5 }, { job: null },
      { owner: 'has space' }, { owner: '' }, { owner: 5 }, { owner: null },
      { excludeOwner: 'has space' }, { excludeOwner: '' }, { excludeOwner: 5 }, { excludeOwner: null },
      { holder: 'has space' }, { holder: '' }, { holder: 5 }, { holder: null },
      { status: 'bogus' }, { status: 'RUNNING' }, { status: 1 }, { status: null },
      { provider: 'bogus' }, { provider: 'Devin' }, { provider: 5 }, { provider: null },
      { repo: 'not a slug' }, { repo: 'has space/x' }, { repo: 5 }, { repo: null },
      { key: 'not a key' }, { key: 'repo:bad' }, { key: '' }, { key: 5 }, { key: null },
      { since: 5 }, { since: 'bogus' }, { since: null }, { since: '' },
      { before: 5 }, { before: 'bogus' }, { before: null }, { before: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { claims: 'yes' }, { claims: 1 }, { claims: 0 }, { claims: null }, { claims: {} },
      { open: 'yes' }, { open: 1 }, { open: 0 }, { open: null }, { open: {} },
      { claimable: 'yes' }, { claimable: 1 }, { claimable: 0 }, { claimable: null }, { claimable: {} },
      { to: 'has space' }, { to: '' }, { to: 5 }, { to: null },
      { with: 'has space' }, { with: '' }, { with: 5 }, { with: null },
      { with: 'agent:peer' }, // --with without --to is refused like every bus --with read
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 }, { priority: null },
      { tier: 'bogus' }, { tier: 'standard' }, { tier: 1 }, { tier: null },
      { channel: 'Bad Room' }, { channel: '' }, { channel: 5 }, { channel: null },
      { topic: 'Bad Topic' }, { topic: '' }, { topic: 5 }, { topic: null },
      { id: 'has space' }, { id: '' }, { id: 5 }, { id: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' }, { limit: null }, { limit: 513 },
    ]) expect(parseFleetWorkStatusesArgs(bad)).toBeNull();
  });

  it('accepts the page bound at its edges — the registry row bound covers the whole table', () => {
    expect(parseFleetWorkStatusesArgs({ limit: 1 })).toEqual({ limit: 1 });
    expect(parseFleetWorkStatusesArgs({ limit: 512 })).toEqual({ limit: 512 });
  });

  it('accepts owner labels up to the claim store bound', () => {
    expect(parseFleetWorkStatusesArgs({ owner: `a${'b'.repeat(200)}` })).toEqual({ owner: `a${'b'.repeat(200)}` });
    expect(parseFleetWorkStatusesArgs({ owner: `a${'b'.repeat(256)}` })).toBeNull();
  });
});

describe('fleet_work_statuses reader', () => {
  it('runs the shared list and spreads its result beside the envelope', async () => {
    const seen: BusWorkStatusesOptions[] = [];
    const list = (options: BusWorkStatusesOptions): BusWorkStatusesResult => {
      seen.push(options);
      return okList({
        owner: { ref: 'agent:worker', identity: 'agt_0123456789abcdef0123', registry: 'available' },
        matched: 7, omitted: 3,
      });
    };
    const result = await readFleetWorkStatuses(
      { job: 'RQ-1', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'running',
        provider: 'devin',
        repo: 'ashlrai/phantom', key: 'repo:ashlrai/phantom',
        since: 1_700_000_000_000, before: 1_900_000_000_000,
        contains: 'worker', limit: 10, claims: true, open: true, claimable: true },
      { list },
    );
    expect(seen).toEqual([{
      job: 'RQ-1', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'running',
      provider: 'devin',
      repo: 'ashlrai/phantom', claimKey: 'repo:ashlrai/phantom',
      since: 1_700_000_000_000, before: 1_900_000_000_000,
      contains: 'worker', limit: 10, claims: true, open: true, claimable: true,
    }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', source: 'available', asOf: '2026-01-01T00:00:00.000Z',
      matched: 7, omitted: 3,
      owner: { ref: 'agent:worker', identity: 'agt_0123456789abcdef0123', registry: 'available' },
      statuses: [{ jobId: 'RQ-1', owner: 'dot-main', status: 'running' }],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes degraded results through untouched — unknown stays unknown, never an empty list', async () => {
    const unavailable = { status: 'unavailable' as const, asOf: '2026-01-01T00:00:00.000Z' };
    const list = (): BusWorkStatusesResult => unavailable;
    const result = await readFleetWorkStatuses({}, { list });
    expect(result).toMatchObject({ status: 'unavailable', asOf: '2026-01-01T00:00:00.000Z' });
    expect(result).not.toHaveProperty('statuses');

    const missing = okList({ source: 'missing', statuses: [] });
    const result2 = await readFleetWorkStatuses({}, { list: () => missing });
    expect(result2).toMatchObject({ status: 'ok', source: 'missing', statuses: [] });
  });
});

describe('fleet_work_statuses MCP tool', () => {
  it('is advertised read-only beside the work reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_work_statuses');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('caller root, path or cwd');
    expect(tool?.description).toContain('listBusWorkStatuses');
    expect(tool?.description).toContain('never posts a work.status');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        job: { type: 'string' },
        owner: { type: 'string' },
        excludeOwner: { type: 'string' },
        holder: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'idle', 'rescheduled', 'blocked', 'done', 'failed', 'terminated'] },
        provider: { type: 'string', enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'] },
        repo: { type: 'string' },
        key: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        contains: { type: 'string' },
        claims: { type: 'boolean' },
        open: { type: 'boolean' },
        claimable: { type: 'boolean' },
        to: { type: 'string' }, with: { type: 'string' },
        priority: { type: 'string' }, tier: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' }, id: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 512 },
      },
      additionalProperties: false,
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ now: 5 }],
    [{ job: 'has space' }], [{ job: 5 }], [{ owner: 'has space' }], [{ owner: 5 }],
    [{ excludeOwner: 'has space' }], [{ holder: 'has space' }], [{ holder: 5 }], [{ holder: null }],
    [{ status: 'bogus' }], [{ status: 'RUNNING' }], [{ status: 1 }],
    [{ provider: 'bogus' }], [{ provider: 'Devin' }], [{ provider: 5 }],
    [{ repo: 'not a slug' }], [{ repo: 'has space/x' }], [{ repo: 5 }],
    [{ key: 'not a key' }], [{ key: 'repo:bad' }], [{ key: 5 }],
    [{ since: 'bogus' }], [{ before: 5 }], [{ contains: '' }], [{ contains: 'x'.repeat(513) }],
    [{ claims: 'yes' }], [{ claims: 1 }], [{ claims: 0 }], [{ claims: null }], [{ claims: {} }],
    [{ open: 'yes' }], [{ open: 1 }], [{ open: 0 }], [{ open: null }], [{ open: {} }],
    [{ claimable: 'yes' }], [{ claimable: 1 }], [{ claimable: 0 }], [{ claimable: null }], [{ claimable: {} }],
    [{ to: 'has space' }], [{ to: 5 }], [{ with: 'agent:peer' }], [{ with: 5 }],
    [{ priority: 'P9' }], [{ priority: 1 }], [{ tier: 'bogus' }], [{ tier: 1 }],
    [{ channel: 'Bad Room' }], [{ channel: 5 }], [{ topic: 'Bad Topic' }], [{ topic: 5 }],
    [{ id: 'has space' }], [{ id: 5 }],
    [{ limit: 0 }], [{ limit: 1.5 }], [{ limit: '5' }], [{ limit: 513 }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const workStatuses = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workStatuses });
    await expect(client.callTool({ name: 'fleet_work_statuses', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(workStatuses).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed filters and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      ...okList({ source: 'missing', statuses: [], matched: 0, omitted: 0 }),
    };
    const workStatuses = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workStatuses });
    const { parsed } = await callWorkStatuses(client, {
      job: 'RQ-1', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'running',
      repo: 'AshlrAI/Phantom', key: 'repo:ashlrai/phantom',
      since: '1800000000000', before: '2026-06-01T00:00:00.000Z',
      contains: 'worker', limit: 7, claims: true, open: true, claimable: true,
      to: 'agent:worker', with: 'agent:peer', priority: 'P0', tier: 'work',
      channel: 'release', topic: 'general', id: 'post-1',
    });
    expect(workStatuses).toHaveBeenCalledWith({
      job: 'RQ-1', owner: 'agent:worker', excludeOwner: 'agent:other', holder: 'agent:seat', status: 'running',
      repo: 'ashlrai/phantom', key: 'repo:ashlrai/phantom',
      since: 1_800_000_000_000,
      before: Date.parse('2026-06-01T00:00:00.000Z'), contains: 'worker', limit: 7, claims: true,
      open: true, claimable: true,
      to: 'agent:worker', with: 'agent:peer', priority: 'P0', tier: 'work',
      channel: 'release', topic: 'general', id: 'post-1',
    });
    expect(parsed).toEqual(payload);
    expect((parsed.statuses as unknown[]).length).toBe(0);
  });

  it('accepts an omitted arguments object', async () => {
    const workStatuses = vi.fn(async () => ({ status: 'ok', source: 'missing', statuses: [], asOf: 'x' }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workStatuses });
    const { parsed } = await callWorkStatuses(client);
    expect(workStatuses).toHaveBeenCalledWith({});
    expect(parsed).toMatchObject({ status: 'ok', source: 'missing', statuses: [] });
  });
});
