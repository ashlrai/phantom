/**
 * fleet_leader_thread: the merged Leader conversation over the isolated
 * fleet MCP server — the same readLeaderThread projection `phm leader
 * thread`, GET /api/verse/leader/thread/merged and the native
 * `ashlr_comms_leader_thread` tool serve, off the one shared adapter in
 * `src/core/comms/leader-thread-mcp.ts`. fleet_mason_thread answers the
 * deduplicated request view; fleet_comms_thread the single owner
 * thread's live window; fleet_owner_history the archived owner pages —
 * none answers "what is the whole Leader↔Mason conversation across the
 * inbox, outbox and plan-log journals, oldest first" in one call.
 *
 * Hermetic: injected readers and crafted journal fixtures under temp
 * runs dirs — never the real home, config, owner thread or pause/kill
 * stores.
 */
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetLeaderThreadArgs, readFleetLeaderThread,
} from '../src/mcp/fleet-leader-thread.js';
import { readLeaderThread } from '../src/core/fleet/leader-thread-merge.js';
import type { LeaderThreadRead } from '../src/core/fleet/leader-thread-merge.js';

const connections: Client[] = [];
const TOOL = 'fleet_leader_thread';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) , ...extra });
  const client = new Client({ name: 'leader-thread-test', version: '1.0.0' });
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

const view = (over: Partial<LeaderThreadRead> = {}): LeaderThreadRead => ({
  schema: 'leader.thread.v1',
  generatedAt: '2026-11-19T18:00:00.000Z',
  sources: { inbox: 'healthy', outbox: 'healthy', planLog: 'healthy' },
  thread: [],
  ...over,
});

describe('fleet_leader_thread argument parsing', () => {
  it('accepts the six view dimensions and no window by default', () => {
    expect(parseFleetLeaderThreadArgs({})).toEqual({});
    expect(parseFleetLeaderThreadArgs({ limit: 50 })).toEqual({ limit: 50 });
    expect(parseFleetLeaderThreadArgs({ from: 'leader' })).toEqual({ from: 'leader' });
    expect(parseFleetLeaderThreadArgs({ channel: 'telegram' })).toEqual({ channel: 'telegram' });
    expect(parseFleetLeaderThreadArgs({ contains: 'deploy fix' })).toEqual({ contains: 'deploy fix' });
    const windowed = parseFleetLeaderThreadArgs({ before: '1h' })!;
    expect(windowed.beforeAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('rejects malformed values, unknown keys and caller paths before any read runs', () => {
    for (const bad of [
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '50' }, { limit: 10000 }, { limit: null },
      { from: 'sideways' }, { from: 'MASON' }, { from: 1 }, { from: null },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(33) }, { channel: 5 }, { channel: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { contains: '--help' },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { owner: {} }, { extra: 1 }, { json: true },
    ]) expect(parseFleetLeaderThreadArgs(bad)).toBeNull();
  });
});

describe('fleet_leader_thread reader', () => {
  it('forwards the resolved window and filters to the shared read beside the envelope metadata', async () => {
    const seen: unknown[] = [];
    const read: typeof readLeaderThread = async opts => {
      seen.push(opts);
      return view();
    };
    const result = await readFleetLeaderThread(
      { sinceAt: '2026-11-19T10:00:00.000Z', beforeAt: '2026-11-19T11:00:00.000Z', limit: 5, from: 'mason', channel: 'telegram', contains: 'deploy' },
      { runsDir: '/server-owned', now: 333, read },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      runsDir: '/server-owned', nowMs: 333,
      sinceAt: '2026-11-19T10:00:00.000Z', beforeAt: '2026-11-19T11:00:00.000Z',
      limit: 5, from: 'mason', channel: 'telegram', contains: 'deploy',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'leader.thread.v1', sources: { inbox: 'healthy', outbox: 'healthy', planLog: 'healthy' }, thread: [],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('omits runsDir when none is injected so the read resolves the CLI roots', async () => {
    const seen: unknown[] = [];
    const read: typeof readLeaderThread = async opts => {
      seen.push(opts);
      return view();
    };
    await readFleetLeaderThread({}, { now: 333, read });
    expect(seen[0]).not.toHaveProperty('runsDir');
    expect(seen[0]).toMatchObject({ nowMs: 333 });
  });

  it('reports a throwing read as unavailable — never an invented empty or complete thread', async () => {
    const result = await readFleetLeaderThread(
      {},
      { read: (() => { throw new Error('thread store unreadable'); }) as typeof readLeaderThread },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'leader-thread-unreadable',
    });
    expect('thread' in result).toBe(false);
    expect('sources' in result).toBe(false);
  });
});

describe('fleet_leader_thread MCP tool', () => {
  it('is advertised read-only in the catalog order with the window schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('readLeaderThread');
    expect(tool?.description).toContain('is refused before the read runs');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        since: { type: 'string' },
        before: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 9999 },
        from: { type: 'string', enum: ['mason', 'leader', 'teammate', 'unknown'] },
        channel: { type: 'string', pattern: '^[a-z0-9._-]{1,32}$' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
      },
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ runsDir: '/tmp/x' }], [{ owner: {} }],
    [{ since: 'bogus' }], [{ since: 5 }], [{ before: 'bogus' }], [{ before: 5 }],
    [{ limit: 0 }], [{ limit: 1.5 }], [{ limit: '50' }], [{ limit: 10000 }],
    [{ from: 'sideways' }], [{ from: 'MASON' }], [{ from: 1 }],
    [{ channel: 'Bad Channel' }], [{ channel: 'x'.repeat(33) }], [{ channel: 5 }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }],
    [{ contains: '--help' }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const leaderThread = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderThread });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(leaderThread).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed window and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      schema: 'leader.thread.v1',
      sources: { inbox: 'healthy', outbox: 'missing', planLog: 'healthy' },
      thread: [{ at: '2026-01-01T00:00:00.000Z', from: 'mason', channel: 'telegram', text: 'hi', source: 'inbox', refs: [] }],
    };
    const leaderThread = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderThread });
    const { parsed } = await call(client, { channel: 'telegram', from: 'mason', contains: 'hi', limit: 10 });
    expect(leaderThread).toHaveBeenCalledWith({
      channel: 'telegram', from: 'mason', contains: 'hi', limit: 10,
    });
    expect(parsed).toEqual(payload);
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      leaderThread: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_leader_thread` \|/m);
  });
});
