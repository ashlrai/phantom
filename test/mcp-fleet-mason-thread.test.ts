/**
 * fleet_mason_thread: the merged cross-channel owner thread over the
 * isolated fleet MCP server — the same readMasonThread projection
 * `phm mason thread`, the Verse mason-thread API and the native
 * `ashlr_comms_mason_thread` tool serve, off the one shared adapter in
 * `src/core/comms/mason-thread-mcp.ts`. fleet_comms_thread reads only
 * the single owner thread's live window; fleet_owner_history the
 * archived pages; fleet_comms_inbox the ranked pending items — none
 * answers "what did Mason send across every channel, deduplicated into
 * one item per request, and where does each stand" in one call.
 *
 * Hermetic: injected readers and crafted owner-thread fixtures under
 * temp runs dirs — never the real home, config, owner thread or
 * pause/kill stores.
 */
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetMasonThreadArgs, readFleetMasonThread,
} from '../src/mcp/fleet-mason-thread.js';
import { readMasonThread } from '../src/core/comms/mason-thread.js';
import type { MasonThread } from '../src/core/comms/mason-thread-model.js';

const connections: Client[] = [];
const TOOL = 'fleet_mason_thread';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) , ...extra });
  const client = new Client({ name: 'mason-thread-test', version: '1.0.0' });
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

const view = (over: Partial<MasonThread> = {}): MasonThread => ({
  schema: 'phantom.mason.thread.v1',
  as_of: '2026-11-19T12:00:00.000Z',
  since: '2026-11-18T12:00:00.000Z',
  items: [],
  gaps: [],
  ...over,
});

describe('fleet_mason_thread argument parsing', () => {
  it('defaults since to 1d and accepts the six view dimensions', () => {
    const parsed = parseFleetMasonThreadArgs({});
    expect(parsed).toEqual({ sinceMs: expect.any(Number) });
    expect(parseFleetMasonThreadArgs({ channel: 'telegram' })).toMatchObject({ channel: 'telegram' });
    expect(parseFleetMasonThreadArgs({ direction: 'inbound' })).toMatchObject({ direction: 'inbound' });
    expect(parseFleetMasonThreadArgs({ direction: 'outbound' })).toMatchObject({ direction: 'outbound' });
    expect(parseFleetMasonThreadArgs({ contains: 'deploy fix' })).toMatchObject({ contains: 'deploy fix' });
    expect(parseFleetMasonThreadArgs({ job: 'RQ-ONE' })).toMatchObject({ job: 'RQ-ONE' });
    const bounded = parseFleetMasonThreadArgs({ before: '1h' })!;
    expect(bounded.beforeMs).toBeGreaterThan(bounded.sinceMs);
  });

  it('rejects malformed values, unknown keys and caller paths before any read runs', () => {
    for (const bad of [
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(33) }, { channel: 5 }, { channel: null },
      { direction: 'sideways' }, { direction: 1 }, { direction: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' }, { busRoot: '/tmp/x' },
      { owner: {} }, { trace: () => {} }, { extra: 1 }, { json: true },
    ]) expect(parseFleetMasonThreadArgs(bad)).toBeNull();
  });
});

describe('fleet_mason_thread reader', () => {
  it('forwards the resolved window and filters to the shared read beside the envelope metadata', async () => {
    const seen: unknown[] = [];
    const read: typeof readMasonThread = async opts => {
      seen.push(opts);
      return view();
    };
    const result = await readFleetMasonThread(
      { sinceMs: 111, beforeMs: 222, channel: 'telegram', direction: 'inbound', contains: 'deploy', job: 'RQ-ONE' },
      { runsDir: '/server-owned', busRoot: '/server-bus', now: 333, read },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      runsDir: '/server-owned', busRoot: '/server-bus', now: 333,
      sinceMs: 111, beforeMs: 222, channel: 'telegram', direction: 'inbound', contains: 'deploy', job: 'RQ-ONE',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.mason.thread.v1', items: [], gaps: [],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reports a throwing read as unavailable — never an invented empty or complete thread', async () => {
    const result = await readFleetMasonThread(
      { sinceMs: 1 },
      { read: (() => { throw new Error('thread store unreadable'); }) as typeof readMasonThread },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'mason-thread-unreadable',
    });
    expect('items' in result).toBe(false);
    expect('gaps' in result).toBe(false);
  });
});

describe('fleet_mason_thread MCP tool', () => {
  it('is advertised read-only in the catalog order with the window schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('readMasonThread');
    expect(tool?.description).toContain('is refused before the read runs');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        since: { type: 'string' },
        before: { type: 'string' },
        channel: { type: 'string', pattern: '^[a-z0-9._-]{1,32}$' },
        direction: { type: 'string', enum: ['inbound', 'outbound'] },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        job: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
      },
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ runsDir: '/tmp/x' }], [{ busRoot: '/tmp/x' }], [{ owner: {} }],
    [{ since: 'bogus' }], [{ since: 5 }], [{ before: 'bogus' }], [{ before: 5 }],
    [{ channel: 'Bad Channel' }], [{ channel: 'x'.repeat(33) }], [{ channel: 5 }],
    [{ direction: 'sideways' }], [{ direction: 1 }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }],
    [{ job: '' }], [{ job: 'has space' }], [{ job: 'x'.repeat(129) }], [{ job: 5 }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const masonThread = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), masonThread });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(masonThread).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed window and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      schema: 'phantom.mason.thread.v1',
      as_of: '2026-01-01T00:00:00.000Z', since: '2025-12-31T00:00:00.000Z',
      items: [{ at: '2026-01-01T00:00:00.000Z', dir: 'in', channel: 'imessage', text: 'hi', state: 'RECEIVED', job_ids: [], also_on: [] }],
      gaps: [],
    };
    const masonThread = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), masonThread });
    const { parsed } = await call(client, { channel: 'imessage', direction: 'inbound', contains: 'hi', job: 'RQ-ONE' });
    expect(masonThread).toHaveBeenCalledWith({
      sinceMs: expect.any(Number), channel: 'imessage', direction: 'inbound', contains: 'hi', job: 'RQ-ONE',
    });
    expect(parsed).toEqual(payload);
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      masonThread: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_mason_thread` \|/m);
  });
});
