/**
 * fleet_mason_inbox: the owner inbox file's entry read over the
 * isolated fleet MCP server — the same readInboxEntries +
 * projectInboxRead projection `phm comms inbox read --json` and GET
 * /api/verse/runs/inbox serve, the only read that reaches the raw
 * MASON-INBOX.md entries the unified inbox's needs-you source and the
 * mason thread's deduplicated request view never itemize. Every filter
 * validates before any store read and the
 * healthy/missing/degraded plus tailTruncated/matched/omitted/
 * omittedUndated coverage flags pass through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned inbox
 * reads, no inbox store access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_MASON_INBOX_LIMIT_DEFAULT, FLEET_MASON_INBOX_LIMIT_MAX,
  parseFleetMasonInboxArgs, readFleetMasonInbox,
  type FleetMasonInboxArgs,
} from '../src/mcp/fleet-mason-inbox.js';
import type { InboxEntriesRead, readInboxEntries } from '../src/core/fleet/mason-inbox.js';

const connections: Client[] = [];

const inboxRead = (over: Partial<InboxEntriesRead> = {}): InboxEntriesRead => ({
  sourceState: 'healthy',
  entries: [
    { at: '2026-01-01 12:30', source: 'imessage (im-bbb222)', priority: null, text: 'delta imessage note' },
    { at: '2026-01-01 09:00', source: 'ops', priority: 'P1', text: 'alpha legacy ops note' },
  ],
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
  const client = new Client({ name: 'mason-inbox-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callMasonInbox(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_mason_inbox', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_mason_inbox argument parsing', () => {
  it('defaults the page bound and accepts an empty argument set', () => {
    expect(parseFleetMasonInboxArgs({})).toEqual({
      query: { limit: FLEET_MASON_INBOX_LIMIT_DEFAULT, source: null },
    });
    expect(FLEET_MASON_INBOX_LIMIT_DEFAULT).toBe(50);
    expect(FLEET_MASON_INBOX_LIMIT_MAX).toBe(200);
  });

  it('accepts the limit bounds and rejects the rest', () => {
    expect(parseFleetMasonInboxArgs({ limit: 1 })).toMatchObject({ query: { limit: 1 } });
    expect(parseFleetMasonInboxArgs({ limit: 200 })).toMatchObject({ query: { limit: 200 } });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 2.5 }, { limit: '5' }, { limit: null }, { limit: -1 }]) {
      expect(parseFleetMasonInboxArgs(bad)).toBeNull();
    }
  });

  it('maps every filter onto the shared query grammar', () => {
    const parsed = parseFleetMasonInboxArgs({
      limit: 10, source: 'telegram', contains: 'urgent', priority: 'P0',
      after: '2026-01-01T15:00:00Z', before: '2026-01-01T18:00:00+00:00',
    });
    expect(parsed).toMatchObject({
      query: { limit: 10, source: 'telegram', contains: 'urgent', priority: 'P0' },
    });
    expect(parsed!.query.after).toBeDefined();
    expect(parsed!.query.before).toBeDefined();
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { now: '2026-01-01' }, { watch: true }, { newOnly: true }, { frame: 'claude' }, { agent: 'worker' },
      { source: 'has/slash' }, { source: '' }, { source: 'x'.repeat(41) }, { source: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { priority: 'P4' }, { priority: 'p0' }, { priority: 'high' }, { priority: 0 },
      { after: 'never' }, { after: '15m' }, { after: 5 }, { after: '2026-01-01' }, { after: '2026-01-01T00:00:00' },
      { before: 'never' }, { before: '2h' }, { before: 5 }, { before: '2026-13-40T99:99:99Z' },
      { after: '2026-01-02T00:00:00Z', before: '2026-01-01T00:00:00Z' },
    ]) expect(parseFleetMasonInboxArgs(bad)).toBeNull();
  });
});

describe('fleet_mason_inbox reader', () => {
  it('runs the shared bounded-tail read with no caller root and reports the envelope', async () => {
    const seen: Array<Parameters<typeof readInboxEntries>[0]> = [];
    const read: typeof readInboxEntries = async opts => {
      seen.push(opts);
      return inboxRead();
    };
    const result = await readFleetMasonInbox(
      parseFleetMasonInboxArgs({ source: 'ops', limit: 10 })!,
      { read });
    expect(seen).toEqual([{ limit: Number.MAX_SAFE_INTEGER }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'healthy', limit: 10, source: 'ops', dropped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.entries.map(entry => entry.text)).toEqual(['alpha legacy ops note']);
  });

  it('passes missing and degraded stores through as their own honest states', async () => {
    const missing: typeof readInboxEntries = async () => ({ sourceState: 'missing', entries: [] });
    expect(await readFleetMasonInbox(parseFleetMasonInboxArgs({})!, { read: missing }))
      .toMatchObject({ sourceState: 'missing', entries: [] });
    const degraded: typeof readInboxEntries = async () => ({ sourceState: 'degraded', entries: [] });
    expect(await readFleetMasonInbox(parseFleetMasonInboxArgs({})!, { read: degraded }))
      .toMatchObject({ sourceState: 'degraded', entries: [] });
  });
});

describe('fleet_mason_inbox MCP tool', () => {
  it('is advertised read-only beside the comms reads with the shared filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_mason_inbox');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path, cwd or runs dir is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema).not.toHaveProperty('required');
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 200, default: 50 });
    expect(tool?.inputSchema.properties?.['source'])
      .toMatchObject({ type: 'string', pattern: '^[A-Za-z0-9 ._-]{1,40}$' });
    expect(tool?.inputSchema.properties?.['contains'])
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] });
    expect(tool?.inputSchema.properties?.['after']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['before']).toMatchObject({ type: 'string' });
    expect(tool?.inputSchema.properties?.['id'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }], [{ runsDir: '/tmp' }],
    [{ limit: 0 }], [{ limit: 201 }], [{ limit: '5' }], [{ limit: null }],
    [{ source: 'has/slash' }], [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }],
    [{ priority: 'P9' }], [{ priority: 'p0' }], [{ after: 'never' }], [{ after: '15m' }], [{ before: '2h' }],
    [{ id: '' }], [{ id: 'has space' }], [{ id: 'x'.repeat(129) }], [{ id: 7 }],
    [{ after: '2026-01-02T00:00:00Z', before: '2026-01-01T00:00:00Z' }],
    [{ extra: 1 }], [{ watch: true }], [{ newOnly: true }], [{ frame: 'claude' }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const masonInbox = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), masonInbox });
    await expect(client.callTool({ name: 'fleet_mason_inbox', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(masonInbox).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      sourceState: 'healthy', limit: 10, source: 'ops', dropped: 0,
      entries: [{ at: '2026-01-01 09:00', source: 'ops', priority: 'P1', text: 'alpha legacy ops note' }],
      matched: 4, omitted: 3,
    };
    const masonInbox = vi.fn(async (_input: FleetMasonInboxArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), masonInbox });
    const { parsed } = await callMasonInbox(client, {
      source: 'ops', contains: 'legacy', priority: 'P1', limit: 10,
    });
    expect(masonInbox).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ limit: 10, source: 'ops', contains: 'legacy', priority: 'P1' }),
    }));
    expect(parsed).toEqual(payload);
  });

  it('documents the tool in both MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_mason_inbox` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_mason_inbox` \|/m);
  });
});
