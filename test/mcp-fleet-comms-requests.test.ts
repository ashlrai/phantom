/**
 * fleet_comms_requests: the comms request ledger's full-history read over
 * the isolated fleet MCP server — the same readCommsRequestsView
 * projection `phm comms requests` serves, the only read that reaches
 * answered, expired and report rows the unified inbox's requests source
 * never lists. Every filter validates before any store read and the
 * view's missing/available/unavailable tri-state plus windowed/skipped
 * coverage flags pass through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned request
 * views, no comms store access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_COMMS_REQUESTS_LIMIT_DEFAULT, FLEET_COMMS_REQUESTS_LIMIT_MAX,
  parseFleetCommsRequestsArgs, readFleetCommsRequests,
  type FleetCommsRequestsArgs,
} from '../src/mcp/fleet-comms-requests.js';
import {
  readCommsRequestsView, type CommsRequest, type CommsRequestsQuery, type CommsRequestsView,
} from '../src/core/comms/requests.js';

const connections: Client[] = [];

const request = (over: Partial<CommsRequest> = {}): CommsRequest => ({
  id: 'req-abc-123', kind: 'merge-gate', type: 'approval',
  text: 'Merge the release PR?', options: ['yes', 'no'],
  status: 'answered', answerIndex: 0, answerText: 'yes',
  createdAt: '2026-01-01T00:00:00.000Z', sentAt: '2026-01-01T00:01:00.000Z',
  answeredAt: '2026-01-01T00:05:00.000Z',
  ...over,
});

const view = (over: Partial<CommsRequestsView> = {}): CommsRequestsView => ({
  status: 'available', requests: [request()], matched: 1, limit: 50, ...over,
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
  const client = new Client({ name: 'comms-requests-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callCommsRequests(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_comms_requests', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_comms_requests argument parsing', () => {
  it('defaults the page bound and accepts an empty argument set', () => {
    expect(parseFleetCommsRequestsArgs({})).toEqual({ limit: FLEET_COMMS_REQUESTS_LIMIT_DEFAULT });
    expect(FLEET_COMMS_REQUESTS_LIMIT_DEFAULT).toBe(50);
    expect(FLEET_COMMS_REQUESTS_LIMIT_MAX).toBe(200);
  });

  it('accepts the limit bounds and rejects the rest', () => {
    expect(parseFleetCommsRequestsArgs({ limit: 1 })).toMatchObject({ limit: 1 });
    expect(parseFleetCommsRequestsArgs({ limit: 200 })).toMatchObject({ limit: 200 });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 2.5 }, { limit: '5' }, { limit: null }, { limit: -1 }]) {
      expect(parseFleetCommsRequestsArgs(bad)).toBeNull();
    }
  });

  it('maps the status/type sets and every scalar filter onto the view query', () => {
    const parsed = parseFleetCommsRequestsArgs({
      limit: 10, status: ['sent', 'answered'], type: ['question', 'report'],
      kind: 'merge-gate', id: 'req-abc-123',
      since: '1700000000000', before: '1800000000000', contains: '  Merge   the PR ',
    });
    expect(parsed).toEqual({
      limit: 10,
      query: {
        status: ['sent', 'answered'], type: ['question', 'report'],
        kind: 'merge-gate', id: 'req-abc-123',
        sinceMs: 1700000000000, beforeMs: 1800000000000, contains: '  Merge   the PR ',
      },
    });
  });

  it('collapses duplicate set members like the CLI repeatable flags', () => {
    expect(parseFleetCommsRequestsArgs({ status: ['sent', 'sent', 'answered'] }))
      .toMatchObject({ query: { status: ['sent', 'answered'] } });
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { now: '2026-01-01' }, { watch: true }, { frame: 'claude' }, { agent: 'worker' }, { after: 0 },
      { status: 'sent' }, { status: [] }, { status: ['bogus'] }, { status: ['sent', 'bogus'] }, { status: [5] },
      { status: ['pending', 'sent', 'answered', 'expired', 'pending'] },
      { type: 'question' }, { type: [] }, { type: ['bogus'] }, { type: [5] },
      { kind: 'has space' }, { kind: '' }, { kind: 5 }, { kind: 'x'.repeat(129) },
      { id: 'has space' }, { id: '' }, { id: 5 }, { id: 'x'.repeat(129) },
      { since: 'never' }, { since: 5 }, { since: '' }, { since: '1960-01-01T00:00:00.000Z' },
      { before: 'never' }, { before: 5 }, { before: '' }, { before: '1960-01-01T00:00:00.000Z' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) expect(parseFleetCommsRequestsArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_requests reader', () => {
  it('runs the shared view read with the parsed query and reports the envelope', async () => {
    const seen: Array<{ query: CommsRequestsQuery | undefined; limit: number }> = [];
    const read: typeof readCommsRequestsView = (query, limit) => {
      seen.push({ query, limit });
      return view({ matched: 3, requests: [request(), request({ id: 'req-def-456' })], limit });
    };
    const result = await readFleetCommsRequests(
      parseFleetCommsRequestsArgs({ status: ['answered'], kind: 'merge-gate', limit: 10 })!,
      { read });
    expect(seen).toEqual([{ query: { status: ['answered'], kind: 'merge-gate' }, limit: 10 }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'available', matched: 3, limit: 10,
    });
    expect(result.requests).toHaveLength(2);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes an absent query through as the unfiltered ledger read', async () => {
    const seen: Array<{ query: CommsRequestsQuery | undefined; limit: number }> = [];
    const read: typeof readCommsRequestsView = (query, limit) => {
      seen.push({ query, limit });
      return view();
    };
    await readFleetCommsRequests(parseFleetCommsRequestsArgs({})!, { read });
    expect(seen).toEqual([{ query: undefined, limit: 50 }]);
  });

  it('passes a missing store through as verified-empty and an unreadable one as unavailable', async () => {
    const missing: typeof readCommsRequestsView = () => view({ status: 'missing', requests: [], matched: 0 });
    expect(await readFleetCommsRequests(parseFleetCommsRequestsArgs({})!, { read: missing }))
      .toMatchObject({ status: 'missing', matched: 0, requests: [] });
    const unavailable: typeof readCommsRequestsView = () => view({ status: 'unavailable', requests: [], matched: null });
    expect(await readFleetCommsRequests(parseFleetCommsRequestsArgs({})!, { read: unavailable }))
      .toMatchObject({ status: 'unavailable', matched: null, requests: [] });
  });

  it('passes the windowed and skipped coverage flags through untouched', async () => {
    const read: typeof readCommsRequestsView = () => view({ matched: 2, windowed: true, skipped: 3 });
    const result = await readFleetCommsRequests(parseFleetCommsRequestsArgs({})!, { read });
    expect(result).toMatchObject({ status: 'available', matched: 2, windowed: true, skipped: 3 });
  });
});

describe('fleet_comms_requests MCP tool', () => {
  it('is advertised read-only beside the comms reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_comms_requests');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema).not.toHaveProperty('required');
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 200, default: 50 });
    expect(tool?.inputSchema.properties?.['status'])
      .toMatchObject({
        type: 'array', minItems: 1, uniqueItems: true,
        items: { type: 'string', enum: expect.arrayContaining(['pending', 'sent', 'answered', 'expired']) },
      });
    expect(tool?.inputSchema.properties?.['type'])
      .toMatchObject({
        type: 'array', minItems: 1, uniqueItems: true,
        items: { type: 'string', enum: expect.arrayContaining(['question', 'approval', 'report']) },
      });
    expect(tool?.inputSchema.properties?.['kind'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['id'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
    expect(tool?.inputSchema.properties?.['before']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['contains'])
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ runsDir: '/tmp' }],
    [{ limit: 0 }], [{ limit: 201 }], [{ limit: '5' }], [{ limit: null }],
    [{ status: 'sent' }], [{ status: [] }], [{ status: ['bogus'] }], [{ type: 'question' }], [{ type: [] }],
    [{ kind: 'has space' }], [{ id: 'has space' }], [{ since: 'never' }], [{ before: 'never' }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }],
    [{ extra: 1 }], [{ watch: true }], [{ frame: 'claude' }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const commsRequests = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), commsRequests });
    await expect(client.callTool({ name: 'fleet_comms_requests', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(commsRequests).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      status: 'available', requests: [request()], matched: 3, limit: 10,
    };
    const commsRequests = vi.fn(async (_input: FleetCommsRequestsArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), commsRequests });
    const { parsed } = await callCommsRequests(client, {
      status: ['answered', 'expired'], type: ['approval'], kind: 'merge-gate', limit: 10,
    });
    expect(commsRequests).toHaveBeenCalledWith(expect.objectContaining({ limit: 10 }));
    const query = commsRequests.mock.calls[0]![0].query;
    expect(query).toMatchObject({
      status: ['answered', 'expired'], type: ['approval'], kind: 'merge-gate',
    });
    expect(parsed).toEqual(payload);
  });

  it('documents the tool in both MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_comms_requests` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_requests` \|/m);
  });
});
