/**
 * fleet_forum: the fleet forum board's read ops over the isolated fleet
 * MCP server — the same handleForumTool reads `phm forum
 * channels|read|commitments` and the native `ashlr_forum` tool serve,
 * the only forum surface fleet agents can reach over MCP. `op` is
 * required, the nine `read` filters validate under the same rules
 * readForum applies, filters on `channels`/`commitments` and every
 * write op are refused before the store read, and the handler's own
 * {ok, view} / {ok, commitments} / {ok:false, reason} document passes
 * through beside the MCP envelope untouched.
 *
 * Hermetic: injected readers and handler spies, in-memory MCP
 * transports, no forum store access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_FORUM_LIMIT_DEFAULT, FLEET_FORUM_LIMIT_MAX,
  parseFleetForumArgs, readFleetForum,
  type FleetForumArgs,
} from '../src/mcp/fleet-forum.js';
import type { handleForumTool } from '../src/core/fleet/forum/mcp.js';

const TOOL = 'fleet_forum';
const connections: Client[] = [];

const viewResult = {
  ok: true as const,
  view: {
    v: 1 as const,
    generatedAt: '2026-01-01T00:00:00.000Z',
    channels: [{ id: 'goals', title: '#goals', purpose: 'North-star progress and standups', posts: 2, overdue: 0 }],
    threads: [{ id: 'th-1', channelId: 'goals', title: 'Ship it', posts: 2, createdAt: '2026-01-01T00:00:00.000Z' }],
    posts: [{
      id: 'p-1', threadId: 'th-1', channelId: 'goals', parentId: null,
      authorId: 'agent-1', authorKind: 'agent', kind: 'note', body: 'standup note',
      createdAt: '2026-01-01T00:00:00.000Z', threadTitle: 'Ship it',
      payload: { kind: 'note' as const }, mentions: [],
    }],
    commitments: [],
  },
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
  const client = new Client({ name: 'fleet-forum-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callForum(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: TOOL, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_forum argument parsing', () => {
  it('requires op and accepts the three read ops', () => {
    expect(parseFleetForumArgs({})).toBeNull();
    expect(parseFleetForumArgs({ op: 'bogus' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'post' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'reply' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'invite' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'bridge' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'sweep' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'standup' })).toBeNull();
    expect(parseFleetForumArgs({ op: 'tick' })).toBeNull();
    expect(parseFleetForumArgs({ op: 5 })).toBeNull();
    expect(parseFleetForumArgs({ op: 'channels' })).toEqual({ op: 'channels' });
    expect(parseFleetForumArgs({ op: 'read' })).toEqual({ op: 'read' });
    expect(parseFleetForumArgs({ op: 'commitments' })).toEqual({ op: 'commitments' });
  });

  it('refuses every filter on channels and commitments — the same split `phm forum` keeps', () => {
    for (const op of ['channels', 'commitments'] as const) {
      expect(parseFleetForumArgs({ op })).toEqual({ op });
      for (const key of ['channel', 'thread', 'limit', 'mentions', 'kind', 'author', 'since', 'before', 'contains']) {
        expect(parseFleetForumArgs({ op, [key]: key === 'limit' ? 5 : 'x' })).toBeNull();
      }
      expect(parseFleetForumArgs({ op: 'commitments', done: true, id: 'p-1', author: 'agent-1' })).toBeNull();
    }
  });

  it('maps every read filter onto the parsed args under the readForum rules', () => {
    expect(parseFleetForumArgs({
      op: 'read', channel: 'goals', thread: 'th-1', limit: 10,
      mentions: 'agent-1', kind: 'note', author: 'forum-steward',
      since: '15m', before: '2026-01-02T00:00:00.000Z', contains: '  ship   it ',
    })).toEqual({
      op: 'read', channel: 'goals', thread: 'th-1', limit: 10,
      mentions: 'agent-1', kind: 'note', author: 'forum-steward',
      since: '15m', before: '2026-01-02T00:00:00.000Z', contains: '  ship   it ',
    });
  });

  it('accepts the limit bounds and the shared since/before grammar', () => {
    expect(parseFleetForumArgs({ op: 'read', limit: 1 })).toMatchObject({ limit: 1 });
    expect(parseFleetForumArgs({ op: 'read', limit: 100 })).toMatchObject({ limit: 100 });
    expect(FLEET_FORUM_LIMIT_DEFAULT).toBe(50);
    expect(FLEET_FORUM_LIMIT_MAX).toBe(100);
    for (const since of ['15m', '2h', '1d', '1700000000000', '2026-01-01T00:00:00.000Z']) {
      expect(parseFleetForumArgs({ op: 'read', since })).toMatchObject({ since });
      expect(parseFleetForumArgs({ op: 'read', before: since })).toMatchObject({ before: since });
    }
  });

  it('rejects unknown keys, caller roots and malformed filter values', () => {
    for (const bad of [
      { op: 'read', extra: 1 }, { op: 'read', root: '/tmp/fake' }, { op: 'read', path: '/tmp/x' },
      { op: 'read', cwd: '/tmp' }, { op: 'read', runsDir: '/tmp' }, { op: 'read', home: '/tmp' },
      { op: 'read', done: true }, { op: 'read', id: 'p-1' }, { op: 'read', body: 'x' },
      { op: 'read', channel: 'bogus' }, { op: 'read', channel: '' }, { op: 'read', channel: 5 },
      { op: 'read', thread: '' }, { op: 'read', thread: '   ' }, { op: 'read', thread: 5 },
      { op: 'read', limit: 0 }, { op: 'read', limit: 101 }, { op: 'read', limit: 2.5 }, { op: 'read', limit: '5' }, { op: 'read', limit: null },
      { op: 'read', mentions: 'has space' }, { op: 'read', mentions: 'BAD' }, { op: 'read', mentions: 5 },
      { op: 'read', author: '' }, { op: 'read', author: 'has space' }, { op: 'read', author: 5 },
      { op: 'read', kind: 'bogus' }, { op: 'read', kind: '' }, { op: 'read', kind: 5 },
      { op: 'read', since: 'never' }, { op: 'read', since: '' }, { op: 'read', since: 5 }, { op: 'read', since: '1960-01-01T00:00:00.000Z' },
      { op: 'read', before: 'never' }, { op: 'read', before: '' }, { op: 'read', before: 5 }, { op: 'read', before: '1960-01-01T00:00:00.000Z' },
      { op: 'read', contains: '' }, { op: 'read', contains: '   ' }, { op: 'read', contains: 'x'.repeat(513) }, { op: 'read', contains: 42 },
      { channel: 'goals' }, { op: null }, { op: ['read'] },
    ]) expect(parseFleetForumArgs(bad)).toBeNull();
  });
});

describe('fleet_forum reader', () => {
  it('runs the shared handler with the parsed op and filters and reports the envelope', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const handle: typeof handleForumTool = async (input) => {
      seen.push(input);
      return viewResult;
    };
    const result = await readFleetForum(
      parseFleetForumArgs({ op: 'read', channel: 'goals', kind: 'note', limit: 10, contains: 'ship' })!,
      { handle },
    );
    expect(seen).toEqual([{ op: 'read', channel: 'goals', kind: 'note', limit: 10, contains: 'ship' }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, view: { v: 1 },
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes the channels and commitments op shapes through untouched', async () => {
    const handle: typeof handleForumTool = async (input) =>
      input.op === 'commitments' ? { ok: true, commitments: [] } : viewResult;
    expect(await readFleetForum(parseFleetForumArgs({ op: 'channels' })!, { handle }))
      .toMatchObject({ ok: true, view: { v: 1 } });
    expect(await readFleetForum(parseFleetForumArgs({ op: 'commitments' })!, { handle }))
      .toMatchObject({ ok: true, commitments: [] });
  });

  it('passes an unavailable verdict through and reports a throwing handler as unavailable', async () => {
    const unavailable: typeof handleForumTool = async () => ({ ok: false, reason: 'unavailable' });
    expect(await readFleetForum(parseFleetForumArgs({ op: 'read' })!, { handle: unavailable }))
      .toMatchObject({ ok: false, reason: 'unavailable', schemaVersion: 1 });
    const throwing: typeof handleForumTool = async () => { throw new Error('forum-root'); };
    expect(await readFleetForum(parseFleetForumArgs({ op: 'read' })!, { handle: throwing }))
      .toMatchObject({ ok: false, reason: 'unavailable', schemaVersion: 1 });
  });

  it('refuses a non-read op at the handler boundary even if parsing is bypassed', async () => {
    const handle = vi.fn();
    const result = await readFleetForum({ op: 'post' } as unknown as FleetForumArgs, { handle: handle as never });
    expect(result).toMatchObject({ ok: false, reason: 'invalid' });
    expect(handle).not.toHaveBeenCalled();
  });
});

describe('fleet_forum MCP tool', () => {
  it('is advertised read-only beside the comms reads with the shared forum schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema.required).toEqual(['op']);
    expect(tool?.inputSchema.properties?.['op'])
      .toMatchObject({ type: 'string', enum: ['channels', 'read', 'commitments'] });
    expect(tool?.inputSchema.properties?.['channel'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['goals', 'incidents', 'reviews', 'releases', 'growth']) });
    expect(tool?.inputSchema.properties?.['kind'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['note', 'proposal', 'commitment', 'review-request', 'blocker', 'retro']) });
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 50 });
    expect(tool?.inputSchema.properties?.['contains'])
      .toMatchObject({ type: 'string', minLength: 1, maxLength: 512 });
  });

  it.each([
    [{}], [{ op: 'bogus' }], [{ op: 'post' }], [{ op: 'reply', author: 'a', channel: 'goals', kind: 'note', body: 'x' }],
    [{ op: 'sweep' }], [{ op: 'tick' }], [{ op: 'standup' }], [{ op: 'invite', member: 'm' }],
    [{ op: 'commitments', done: true, id: 'p-1', author: 'agent-1' }],
    [{ op: 'channels', channel: 'goals' }], [{ op: 'commitments', limit: 5 }],
    [{ op: 'read', channel: 'bogus' }], [{ op: 'read', kind: 'bogus' }], [{ op: 'read', limit: 0 }],
    [{ op: 'read', limit: 101 }], [{ op: 'read', limit: '5' }], [{ op: 'read', thread: '' }],
    [{ op: 'read', mentions: 'has space' }], [{ op: 'read', author: 'has space' }],
    [{ op: 'read', since: 'never' }], [{ op: 'read', before: 'never' }],
    [{ op: 'read', contains: '' }], [{ op: 'read', contains: 'x'.repeat(513) }],
    [{ op: 'read', extra: 1 }], [{ op: 'read', runsDir: '/tmp' }], [{ op: 'read', root: '/tmp' }],
    [{ op: 'read', path: '/tmp/x' }], [{ op: 'read', cwd: '/tmp' }], [{ op: 'read', done: true }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const forum = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), forum });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(forum).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      ok: true, view: viewResult.view,
    };
    const forum = vi.fn(async (_input: FleetForumArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), forum });
    const { parsed } = await callForum(client, {
      op: 'read', channel: 'incidents', thread: 'th-9', kind: 'blocker',
      mentions: 'agent-7', author: 'forum-steward', since: '2h', before: '2026-02-01T00:00:00.000Z',
      contains: 'overdue', limit: 25,
    });
    expect(forum).toHaveBeenCalledWith({
      op: 'read', channel: 'incidents', thread: 'th-9', kind: 'blocker',
      mentions: 'agent-7', author: 'forum-steward', since: '2h',
      before: '2026-02-01T00:00:00.000Z', contains: 'overdue', limit: 25,
    });
    expect(parsed).toEqual(payload);
  });

  it('serves the commitments op through the same reader', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', ok: true, commitments: [],
    };
    const forum = vi.fn(async (_input: FleetForumArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), forum });
    const { parsed } = await callForum(client, { op: 'commitments' });
    expect(forum).toHaveBeenCalledWith({ op: 'commitments' });
    expect(parsed).toEqual(payload);
  });

  it('documents the tool in both MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_forum` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_forum` \|/m);
  });
});
