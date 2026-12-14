/**
 * fleet_work_claims: the durable per-envelope work-claim journal read over
 * the isolated fleet MCP server — the same listBusClaims projection
 * `phm agents bus work claims` serves, with every filter validated before
 * any store read and non-ok results passed through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned journal
 * listings, no bus store, identity registry or coordination access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetWorkClaimsArgs, readFleetWorkClaims } from '../src/mcp/fleet-work-claims.js';
import type { BusWorkClaimsListOptions, BusWorkClaimsListResult } from '../src/core/agents/bus-work-claims-list.js';

const connections: Client[] = [];

const row = {
  id: 'bus-msg-1', cursor: 0, receivedAt: 1_800_000_000_000, owner: 'agent:worker',
  leaseUntil: 1_800_000_060_000, completedAt: null, state: 'live' as const,
  message: { status: 'not-found' as const, id: 'bus-msg-1' },
};

const okList = (over: Partial<Extract<BusWorkClaimsListResult, { status: 'ok' }>> = {}): BusWorkClaimsListResult => ({
  status: 'ok', source: 'available', claims: [row], asOf: '2026-01-01T00:00:00.000Z', ...over,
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
  const client = new Client({ name: 'work-claims-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callWorkClaims(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_work_claims', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_work_claims argument parsing', () => {
  it('accepts an empty argument object — every root stays server-owned', () => {
    expect(parseFleetWorkClaimsArgs({})).toEqual({});
  });

  it('maps every shared journal filter onto the list options', () => {
    expect(parseFleetWorkClaimsArgs({
      state: 'expired', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-9',
      job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post', repo: 'AshlrAI/Phantom',
      from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
      channel: 'releases', topic: 'deploys',
      priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
      provider: 'claude', status: 'running', tier: 'frontier',
      announcer: 'planner', excludeAnnouncer: 'agent:other',
      since: '1800000000000', before: '2026-01-02T00:00:00.000Z',
      contains: 'worker', limit: 25,
    })).toEqual({
      state: 'expired', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-9',
      job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post', repo: 'ashlrai/phantom',
      from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
      channel: 'releases', topic: 'deploys',
      priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
      provider: 'claude', status: 'running', tier: 'frontier',
      announcer: 'planner', excludeAnnouncer: 'agent:other',
      since: 1_800_000_000_000, before: Date.parse('2026-01-02T00:00:00.000Z'),
      contains: 'worker', limit: 25,
    });
    expect(parseFleetWorkClaimsArgs({ state: 'live', id: 'env-1', limit: 1 }))
      .toEqual({ state: 'live', id: 'env-1', limit: 1 });
  });

  it('rejects unknown keys, caller roots and malformed values before any read', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { home: '/tmp' }, { now: 5 },
      { state: 'bogus' }, { state: 'LIVE' }, { state: 1 }, { state: null },
      { owner: 'has space' }, { owner: '' }, { owner: 5 }, { owner: null },
      { excludeOwner: 'has space' }, { excludeOwner: '' }, { excludeOwner: 5 }, { excludeOwner: null },
      { id: 'has space' }, { id: '' }, { id: 'x'.repeat(129) }, { id: 5 }, { id: null },
      { since: 5 }, { since: 'bogus' }, { since: null }, { since: '' },
      { before: 5 }, { before: 'bogus' }, { before: null }, { before: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' }, { limit: null }, { limit: 1025 },
      { job: 'has space' }, { job: '' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { from: 'has space' }, { from: '' }, { from: 'x'.repeat(129) }, { from: 5 }, { from: null },
      { excludeFrom: 'has space' }, { excludeFrom: '' }, { excludeFrom: 5 }, { excludeFrom: null },
      { to: 'has space' }, { to: '' }, { to: 'x'.repeat(129) }, { to: 5 }, { to: null },
      { with: 'has space' }, { with: '' }, { with: 5 }, { with: null },
      // `with` binds the `to` ref into the pairwise exchange — with no
      // addressed agent there is no exchange for the peer to pair with.
      { with: 'peer' }, { with: 'peer', to: 'has space' },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: '' }, { channel: 5 }, { channel: null },
      { topic: 'has space' }, { topic: 'Bad Topic' }, { topic: '' }, { topic: 5 }, { topic: null },
      // `key` takes the wider v2 claim-key grammar — wider than the
      // printable routing-label bound `id`/`job`/`bodyKind` validate under.
      { key: 'bogus' }, { key: 'has space' }, { key: 'repo:bad' }, { key: '' }, { key: 5 }, { key: null },
      // `bodyKind` takes the same printable routing-label bound `id`/`job`
      // validate under — the kind discriminator is matched verbatim.
      { bodyKind: 'has space' }, { bodyKind: '' }, { bodyKind: 'x'.repeat(129) }, { bodyKind: 5 }, { bodyKind: null },
      // `repo` takes the owner/name slug grammar busWorkFeedRepoKey
      // validates every bus --repo under — normalized to the lowercase key.
      { repo: 'has space' }, { repo: 'noslash' }, { repo: 'a/b/c' }, { repo: '' }, { repo: 5 }, { repo: null },
      // `priority` is the closed P0..P3 band enum and `result` the closed
      // WORK_RESULT_OUTCOMES enum; `thread`/`inReplyTo` take the same
      // printable routing-label bound `id`/`job` validate under.
      { priority: 'P9' }, { priority: 'p1' }, { priority: '' }, { priority: 5 }, { priority: null },
      { result: 'bogus' }, { result: 'COMPLETE' }, { result: '' }, { result: 5 }, { result: null },
      { diverged: 'yes' }, { diverged: 1 }, { diverged: 0 }, { diverged: null }, { diverged: {} },
      // `provider`/`status`/`tier` are the cited feed job's closed-enum
      // attributes — PROVIDERS, WORK_STATUSES and WORK_TIERS.
      { provider: 'bogus' }, { provider: 'Claude' }, { provider: '' }, { provider: 5 }, { provider: null },
      { status: 'bogus' }, { status: 'RUNNING' }, { status: '' }, { status: 5 }, { status: null },
      { tier: 'bogus' }, { tier: 'FRONTIER' }, { tier: '' }, { tier: 5 }, { tier: null },
      // `announcer`/`excludeAnnouncer` are the cited feed job's announcer
      // routing refs — the printable routing-label bound `id`/`job`
      // validate under, resolved through busWorkFeedOwnerMatcher inside
      // the shared read, never a closed enum.
      { announcer: 'has space' }, { announcer: '' }, { announcer: 'x'.repeat(129) },
      { announcer: 5 }, { announcer: null },
      { excludeAnnouncer: 'has space' }, { excludeAnnouncer: '' }, { excludeAnnouncer: 'x'.repeat(129) },
      { excludeAnnouncer: 5 }, { excludeAnnouncer: null },
      { thread: 'has space' }, { thread: '' }, { thread: 'x'.repeat(129) }, { thread: 5 }, { thread: null },
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { inReplyTo: 'x'.repeat(129) }, { inReplyTo: 5 }, { inReplyTo: null },
    ]) expect(parseFleetWorkClaimsArgs(bad)).toBeNull();
  });

  it('accepts the page bound at its edges — the journal row bound covers the whole table', () => {
    expect(parseFleetWorkClaimsArgs({ limit: 1 })).toEqual({ limit: 1 });
    expect(parseFleetWorkClaimsArgs({ limit: 1024 })).toEqual({ limit: 1024 });
  });

  it('accepts owner labels up to the claim store bound', () => {
    expect(parseFleetWorkClaimsArgs({ owner: `a${'b'.repeat(200)}` })).toEqual({ owner: `a${'b'.repeat(200)}` });
    expect(parseFleetWorkClaimsArgs({ owner: `a${'b'.repeat(256)}` })).toBeNull();
  });
});

describe('fleet_work_claims reader', () => {
  it('runs the shared list and spreads its result beside the envelope', async () => {
    const seen: BusWorkClaimsListOptions[] = [];
    const list = (options: BusWorkClaimsListOptions): BusWorkClaimsListResult => {
      seen.push(options);
      return okList({
        owner: { ref: 'agent:worker', identity: 'agt_0123456789abcdef0123', registry: 'available' },
        matched: 7, omitted: 3,
      });
    };
    const result = await readFleetWorkClaims(
      { state: 'live', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-1',
        job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post', repo: 'ashlrai/phantom',
        from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
        channel: 'releases', topic: 'deploys',
        priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
        provider: 'claude', status: 'running', tier: 'frontier',
        announcer: 'planner', excludeAnnouncer: 'agent:other',
        since: 1_700_000_000_000, before: 1_900_000_000_000,
        contains: 'worker', limit: 10 },
      { list },
    );
    expect(seen).toEqual([{
      state: 'live', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-1',
      job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post', repo: 'ashlrai/phantom',
      from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
      channel: 'releases', topic: 'deploys',
      priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
      provider: 'claude', status: 'running', tier: 'frontier',
      announcer: 'planner', excludeAnnouncer: 'agent:other',
      since: 1_700_000_000_000, before: 1_900_000_000_000,
      contains: 'worker', limit: 10,
    }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', source: 'available', asOf: '2026-01-01T00:00:00.000Z',
      matched: 7, omitted: 3,
      owner: { ref: 'agent:worker', identity: 'agt_0123456789abcdef0123', registry: 'available' },
      claims: [{ id: 'bus-msg-1', owner: 'agent:worker', state: 'live' }],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes degraded results through untouched — unknown stays unknown, never an empty list', async () => {
    const unavailable = { status: 'unavailable' as const, asOf: '2026-01-01T00:00:00.000Z' };
    const list = (): BusWorkClaimsListResult => unavailable;
    const result = await readFleetWorkClaims({}, { list });
    expect(result).toMatchObject({ status: 'unavailable', asOf: '2026-01-01T00:00:00.000Z' });
    expect(result).not.toHaveProperty('claims');

    const missing = okList({ source: 'missing', claims: [] });
    const result2 = await readFleetWorkClaims({}, { list: () => missing });
    expect(result2).toMatchObject({ status: 'ok', source: 'missing', claims: [] });
  });
});

describe('fleet_work_claims MCP tool', () => {
  it('is advertised read-only beside the work reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_work_claims');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('caller root, path or cwd');
    expect(tool?.description).toContain('listBusWorkClaims');
    expect(tool?.description).toContain('never claims');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['live', 'completed', 'expired'] },
        owner: { type: 'string' },
        excludeOwner: { type: 'string' },
        id: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        contains: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 1024 },
        job: { type: 'string' },
        key: { type: 'string' },
        bodyKind: { type: 'string' },
        repo: { type: 'string' },
        from: { type: 'string' },
        excludeFrom: { type: 'string' },
        to: { type: 'string' },
        with: { type: 'string' },
        channel: { type: 'string' },
        topic: { type: 'string' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
        thread: { type: 'string' },
        inReplyTo: { type: 'string' },
        result: { type: 'string', enum: ['reserved', 'admitted', 'complete', 'failed'] },
        diverged: { type: 'boolean' },
        provider: { type: 'string', enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal',
          'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'] },
        status: { type: 'string', enum: ['queued', 'running', 'idle', 'rescheduled',
          'blocked', 'done', 'failed', 'terminated'] },
        tier: { type: 'string', enum: ['fast', 'mid', 'work', 'frontier'] },
        announcer: { type: 'string' },
        excludeAnnouncer: { type: 'string' },
      },
      additionalProperties: false,
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ now: 5 }],
    [{ state: 'bogus' }], [{ state: 'LIVE' }], [{ owner: 'has space' }], [{ owner: 5 }],
    [{ excludeOwner: 'has space' }], [{ id: 'has space' }], [{ id: 'x'.repeat(129) }],
    [{ job: 'has space' }], [{ job: '' }], [{ job: 'x'.repeat(129) }],
    [{ key: 'bogus' }], [{ key: 'has space' }], [{ key: 'repo:bad' }], [{ key: '' }], [{ key: 5 }],
    [{ bodyKind: 'has space' }], [{ bodyKind: '' }], [{ bodyKind: 'x'.repeat(129) }], [{ bodyKind: 5 }], [{ bodyKind: null }],
    [{ repo: 'has space' }], [{ repo: 'noslash' }], [{ repo: 'a/b/c' }], [{ repo: '' }], [{ repo: 5 }], [{ repo: null }],
    [{ from: 'has space' }], [{ from: '' }], [{ from: 'x'.repeat(129) }], [{ from: 5 }],
    [{ excludeFrom: 'has space' }], [{ excludeFrom: '' }], [{ excludeFrom: 5 }],
    [{ to: 'has space' }], [{ to: '' }], [{ to: 'x'.repeat(129) }], [{ to: 5 }],
    [{ with: 'has space' }], [{ with: '' }], [{ with: 5 }], [{ with: 'peer' }],
    [{ channel: 'Bad Channel' }], [{ channel: 'has space' }], [{ channel: '' }], [{ channel: 5 }],
    [{ topic: 'has space' }], [{ topic: 'Bad Topic' }], [{ topic: '' }], [{ topic: 5 }],
    [{ priority: 'P9' }], [{ priority: 'p1' }], [{ priority: '' }], [{ priority: 5 }],
    [{ result: 'bogus' }], [{ result: 'COMPLETE' }], [{ result: '' }], [{ result: 5 }],
    [{ diverged: 'yes' }], [{ diverged: 1 }], [{ diverged: 0 }], [{ diverged: null }],
    [{ provider: 'bogus' }], [{ provider: 'Claude' }], [{ provider: '' }], [{ provider: 5 }], [{ provider: null }],
    [{ status: 'bogus' }], [{ status: 'RUNNING' }], [{ status: '' }], [{ status: 5 }], [{ status: null }],
    [{ tier: 'bogus' }], [{ tier: 'FRONTIER' }], [{ tier: '' }], [{ tier: 5 }], [{ tier: null }],
    [{ announcer: 'has space' }], [{ announcer: '' }], [{ announcer: 'x'.repeat(129) }],
    [{ announcer: 5 }], [{ announcer: null }],
    [{ excludeAnnouncer: 'has space' }], [{ excludeAnnouncer: '' }], [{ excludeAnnouncer: 'x'.repeat(129) }],
    [{ excludeAnnouncer: 5 }], [{ excludeAnnouncer: null }],
    [{ thread: 'has space' }], [{ thread: '' }], [{ thread: 'x'.repeat(129) }], [{ thread: 5 }],
    [{ inReplyTo: 'has space' }], [{ inReplyTo: '' }], [{ inReplyTo: 'x'.repeat(129) }], [{ inReplyTo: 5 }],
    [{ since: 'bogus' }], [{ before: 5 }], [{ contains: '' }], [{ contains: 'x'.repeat(513) }],
    [{ limit: 0 }], [{ limit: 1.5 }], [{ limit: '5' }], [{ limit: 1025 }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const workClaims = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workClaims });
    await expect(client.callTool({ name: 'fleet_work_claims', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(workClaims).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed filters and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      ...okList({ source: 'missing', claims: [], matched: 0, omitted: 0 }),
    };
    const workClaims = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workClaims });
    const { parsed } = await callWorkClaims(client, {
      state: 'completed', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-1',
      job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post',
      from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
      channel: 'releases', topic: 'deploys',
      priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
      provider: 'claude', status: 'running', tier: 'frontier',
      announcer: 'planner', excludeAnnouncer: 'agent:other',
      since: '1800000000000', before: '2026-06-01T00:00:00.000Z',
      contains: 'worker', limit: 7,
    });
    expect(workClaims).toHaveBeenCalledWith({
      state: 'completed', owner: 'agent:worker', excludeOwner: 'agent:other', id: 'bus-msg-1',
      job: 'job-7', key: 'repo:ashlrai/phantom', bodyKind: 'work.post',
      from: 'planner', excludeFrom: 'fake', to: 'ops', with: 'peer',
      channel: 'releases', topic: 'deploys',
      priority: 'P2', thread: 't-7', inReplyTo: 'env-parent', result: 'complete', diverged: true,
      provider: 'claude', status: 'running', tier: 'frontier',
      announcer: 'planner', excludeAnnouncer: 'agent:other',
      since: 1_800_000_000_000,
      before: Date.parse('2026-06-01T00:00:00.000Z'), contains: 'worker', limit: 7,
    });
    expect(parsed).toEqual(payload);
    expect((parsed.claims as unknown[]).length).toBe(0);
  });

  it('accepts an omitted arguments object', async () => {
    const workClaims = vi.fn(async () => ({ status: 'ok', source: 'missing', claims: [], asOf: 'x' }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workClaims });
    const { parsed } = await callWorkClaims(client);
    expect(workClaims).toHaveBeenCalledWith({});
    expect(parsed).toMatchObject({ status: 'ok', source: 'missing', claims: [] });
  });
});
