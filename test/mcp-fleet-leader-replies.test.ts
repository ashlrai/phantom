/**
 * fleet_leader_replies: the ranked "what the leader last told Mason"
 * read over the isolated fleet MCP server — the same readLeaderReplies
 * projection `phm leader replies` and the native
 * `ashlr_comms_leader_replies` tool serve, off the one shared adapter in
 * `src/core/comms/leader-replies-mcp.ts`. fleet_leader_thread merges all
 * three journals oldest-first into the whole conversation;
 * fleet_mason_thread answers the deduplicated Mason-request view —
 * none answers "what are the leader's newest replies, which journal
 * each came from and is either journal's tail truncated" in one call.
 *
 * Hermetic: injected readers and crafted journal fixtures under temp
 * dirs — never the real home, config, owner thread or pause/kill
 * stores.
 */
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetLeaderRepliesArgs, readFleetLeaderReplies,
} from '../src/mcp/fleet-leader-replies.js';
import { LEADER_REPLIES_MCP_LIMIT_MAX } from '../src/core/comms/leader-replies-mcp.js';
import type { LeaderRepliesV1 } from '../src/core/fleet/mason-outbox.js';

const connections: Client[] = [];
const TOOL = 'fleet_leader_replies';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) , ...extra });
  const client = new Client({ name: 'leader-replies-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: TOOL, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

const view = (over: Partial<LeaderRepliesV1> = {}): LeaderRepliesV1 => ({
  schema: 'leader.replies.v1',
  version: 1,
  sourceState: 'healthy',
  replies: [],
  entries: [],
  ...over,
});

describe('fleet_leader_replies argument parsing', () => {
  it('accepts the four view dimensions and no window by default', () => {
    expect(parseFleetLeaderRepliesArgs({})).toEqual({});
    expect(parseFleetLeaderRepliesArgs({ limit: 25 })).toEqual({ limit: 25 });
    expect(parseFleetLeaderRepliesArgs({ contains: ' Deploy ' })).toEqual({ contains: 'deploy' });
    expect(parseFleetLeaderRepliesArgs({ since: '2026-11-19T10:00:00.000Z' }))
      .toEqual({ sinceMs: Date.parse('2026-11-19T10:00:00.000Z') });
    expect(parseFleetLeaderRepliesArgs({ before: '2h' })).not.toBeNull();
  });

  it.each([
    [{ file: '/tmp/plan-log.md' }], [{ planLog: '/tmp/x' }], [{ path: '/tmp/x' }],
    [{ root: '/tmp/fake-root' }], [{ cwd: '/tmp' }], [{ runsDir: '/tmp/x' }],
    [{ sync: true }], [{ owner: {} }], [{ now: 5 }],
    [{ since: 'bogus' }], [{ since: 5 }], [{ since: '-1' }],
    [{ before: 'bogus' }], [{ before: 5 }],
    [{ limit: 0 }], [{ limit: -1 }], [{ limit: 1.5 }], [{ limit: '50' }],
    [{ limit: LEADER_REPLIES_MCP_LIMIT_MAX + 1 }], [{ limit: null }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }], [{ contains: null }],
    [{ extra: 1 }],
  ])('rejects invalid arguments: %j', args => {
    expect(parseFleetLeaderRepliesArgs(args)).toBeNull();
  });
});

describe('fleet_leader_replies read', () => {
  it('delegates to the shared adapter and returns the projection verbatim', async () => {
    const payload = view({
      replies: [{ at: '2026-11-19 11:00', text: 'Newest plan reply', source: 'plan-log' }],
      entries: [{ at: '2026-11-19 11:00', heading: 'h', id: 'plan-abc', text: 'Newest plan reply' }],
    });
    const read = vi.fn(async () => payload);
    const result = await readFleetLeaderReplies(
      { limit: 3, contains: 'reply' },
      { planLog: '/server-owned/PLAN-LOG.md', now: Date.parse('2026-11-19T18:00:00Z'), read: read as never },
    );
    expect(read).toHaveBeenCalledWith({
      limit: 3, planLog: '/server-owned/PLAN-LOG.md',
      filter: { contains: 'reply' },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'leader.replies.v1', sourceState: 'healthy',
    });
    expect((result as { replies: unknown[] }).replies).toEqual(payload.replies);
  });

  it('reports a throwing read as unavailable — never an invented reply list', async () => {
    const result = await readFleetLeaderReplies(
      {},
      { planLog: '/server-owned/PLAN-LOG.md', read: (() => { throw new Error('journal boom'); }) as never },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'leader-replies-unreadable',
    });
    expect('replies' in result).toBe(false);
  });
});

describe('fleet_leader_replies MCP tool', () => {
  it('is advertised read-only in the catalog order with the window schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('readLeaderReplies');
    expect(tool?.description).toContain('is refused before any journal read');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: LEADER_REPLIES_MCP_LIMIT_MAX },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        since: { type: 'string' },
        before: { type: 'string' },
      },
    });
  });

  it.each([
    [{ file: '/tmp/plan-log.md' }], [{ planLog: '/tmp/x' }], [{ path: '/tmp/x' }],
    [{ root: '/tmp/fake-root' }], [{ cwd: '/tmp' }], [{ runsDir: '/tmp/x' }],
    [{ sync: true }], [{ owner: {} }],
    [{ since: 'bogus' }], [{ since: 5 }], [{ before: 'bogus' }], [{ before: 5 }],
    [{ limit: 0 }], [{ limit: 1.5 }], [{ limit: '50' }], [{ limit: 201 }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const leaderReplies = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderReplies });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(leaderReplies).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed window and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      schema: 'leader.replies.v1', version: 1, sourceState: 'healthy',
      replies: [{ at: '2026-01-01 10:00', text: 'deploy done', source: 'plan-log' }],
      entries: [{ at: '2026-01-01 10:00', heading: 'h', id: 'plan-abc', text: 'deploy done' }],
    };
    const leaderReplies = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderReplies });
    const { parsed } = await call(client, {
      limit: 10, contains: ' Deploy ', since: '2026-01-01T00:00:00.000Z',
    });
    expect(leaderReplies).toHaveBeenCalledWith({
      limit: 10, contains: 'deploy', sinceMs: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    expect(parsed).toEqual(payload);
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      leaderReplies: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_leader_replies` \|/m);
  });
});
