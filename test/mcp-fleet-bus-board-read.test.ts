/**
 * fleet_bus_board_read: the shared task board's scoped reads over the
 * isolated fleet MCP server — the same BusBoard methods `phm bus thread
 * list|read|pending|hops|receipts`, `phm bus task list` and single-peer
 * `phm bus board pending` dispatch through the shared
 * `src/core/agents/bus-board-read-mcp.ts` adapter the native
 * `ashlr_agent_bus_board_read` runs identically, with `op` required and
 * every per-op filter validated before any store read.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned read
 * payloads, no board store, fleet queue or config access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetBusBoardReadArgs, readFleetBusBoardRead, type FleetBusBoardReadArgs } from '../src/mcp/fleet-bus-board-read.js';
import type { BusBoard } from '../src/core/fleet/bus-board.js';

const connections: Client[] = [];

const okRead = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: '2026-01-01T00:00:00.000Z',
  status: 'ok', op: 'threads', peer: 'nova', result: [], ...over,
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
  const client = new Client({ name: 'bus-board-read-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callRead(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_bus_board_read', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_bus_board_read argument parsing', () => {
  it('requires a known op and accepts the peer/thread scope args', () => {
    expect(parseFleetBusBoardReadArgs({ op: 'threads' })).toEqual({ op: 'threads' });
    expect(parseFleetBusBoardReadArgs({ op: 'thread', thread: 't-1', peer: 'ghost', limit: 10 }))
      .toEqual({ op: 'thread', thread: 't-1', peer: 'ghost', limit: 10 });
    expect(parseFleetBusBoardReadArgs({ op: 'pending', job: 'item-1', from: 'nova', excludeFrom: 'atlas' }))
      .toEqual({ op: 'pending', job: 'item-1', from: 'nova', excludeFrom: 'atlas' });
  });

  it('maps the shared filters onto the parsed request', () => {
    expect(parseFleetBusBoardReadArgs({
      op: 'thread', thread: 't-1', peer: 'ghost',
      contains: '  Review  ', since: '2h', before: '1h', id: 'env-9',
    })).toEqual({
      op: 'thread', thread: 't-1', peer: 'ghost', contains: 'review',
      since: expect.any(Number), before: expect.any(Number), id: 'env-9',
    });
    expect(parseFleetBusBoardReadArgs({ op: 'thread-receipts', thread: 't', since: '2026-01-01T00:00:00.000Z' }))
      .toEqual({ op: 'thread-receipts', thread: 't', since: Date.parse('2026-01-01T00:00:00.000Z') });
    expect(parseFleetBusBoardReadArgs({ op: 'tasks', thread: 't', job: 'item-1', limit: 1000 }))
      .toEqual({ op: 'tasks', thread: 't', job: 'item-1', limit: 1000 });
  });

  it('rejects a missing or unknown op, caller roots and out-of-scope filters before any read', () => {
    for (const bad of [
      {}, { op: 'bogus' }, { op: 5 }, { op: null },
      { op: 'threads', root: '/tmp/fake' }, { op: 'threads', path: '/tmp/x' }, { op: 'threads', cwd: '/tmp' },
      { op: 'threads', busRoot: '/tmp/bus' }, { op: 'threads', extra: 1 }, { op: 'threads', all: true },
      // thread is required on the scoped ops and refused on pending/threads.
      { op: 'thread' }, { op: 'tasks' }, { op: 'pending', thread: 't' }, { op: 'threads', thread: 't' },
      // Per-op filter scope mirrors the CLI's per-command sets.
      { op: 'threads', since: '1h' }, { op: 'tasks', thread: 't', before: '1h' },
      { op: 'thread-receipts', thread: 't', contains: 'x' },
      { op: 'threads', from: 'nova' }, { op: 'tasks', thread: 't', excludeFrom: 'nova' },
      { op: 'thread-receipts', thread: 't', from: 'nova' },
      { op: 'threads', id: 'env-1' }, { op: 'tasks', thread: 't', id: 'env-1' },
      { op: 'thread', thread: 't', job: 'item-1' }, { op: 'pending', limit: 5 },
      // capacity takes no filter and no thread — every key is refused on it.
      { op: 'capacity', thread: 't' }, { op: 'capacity', contains: 'x' }, { op: 'capacity', limit: 5 },
      { op: 'capacity', job: 'item-1' }, { op: 'capacity', id: 'env-1' }, { op: 'capacity', since: '1h' },
      { op: 'capacity', before: '1h' }, { op: 'capacity', from: 'nova' }, { op: 'capacity', excludeFrom: 'nova' },
      // Malformed values.
      { op: 'threads', peer: 'has space' }, { op: 'threads', peer: '' }, { op: 'threads', peer: 5 },
      { op: 'thread', thread: 'has space', peer: 'nova' }, { op: 'thread', thread: 5, peer: 'nova' },
      { op: 'thread', thread: 't', peer: 'nova', from: 'has space' }, { op: 'thread', thread: 't', peer: 'nova', excludeFrom: '' },
      { op: 'pending', job: 'has space' }, { op: 'pending', job: '' }, { op: 'pending', id: 5 },
      { op: 'threads', contains: '' }, { op: 'threads', contains: '   ' }, { op: 'threads', contains: 'x'.repeat(513) },
      { op: 'thread', thread: 't', peer: 'nova', since: 'bogus' }, { op: 'thread', thread: 't', peer: 'nova', before: 5 },
      { op: 'thread', thread: 't', peer: 'nova', since: '1969-12-31T23:59:59.000Z' },
      { op: 'threads', limit: 0 }, { op: 'threads', limit: 1001 }, { op: 'threads', limit: 1.5 }, { op: 'threads', limit: 'x' },
    ]) expect(parseFleetBusBoardReadArgs(bad)).toBeNull();
  });
});

describe('fleet_bus_board_read reader', () => {
  it('dispatches the op to the matching BusBoard method under the resolved peer and filters', async () => {
    const hops = vi.fn(() => [{ envelopeId: 'env-1', threadId: 't-1', sender: 'nova', recipient: 'ghost', createdAt: 'x' }]);
    const board = {
      pending: vi.fn(), listThreads: vi.fn(), readThread: vi.fn(), hops,
      receipts: vi.fn(), listTasks: vi.fn(),
    };
    const open = () => ({
      status: 'ok' as const, board: board as unknown as BusBoard, fleetRoot: '/fleet', defaultPeer: 'host-peer',
    });
    const result = await readFleetBusBoardRead(
      { op: 'thread-hops', thread: 't-1', peer: 'ghost', since: 1_700_000_000_000, id: 'env-9' }, { open });
    expect(hops).toHaveBeenCalledWith('ghost', 't-1', {
      sinceMs: 1_700_000_000_000, id: 'env-9',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', op: 'thread-hops', peer: 'ghost',
      result: [{ envelopeId: 'env-1' }],
    });
  });

  it('dispatches capacity to inspect and projects the write-wall counts — never pendingDeliveries', async () => {
    const inspect = vi.fn(() => ({
      threads: 2, tasks: 1, deliveries: 3, receipts: 1, pendingDeliveries: 2, bytes: 4096,
    }));
    const board = {
      pending: vi.fn(), listThreads: vi.fn(), readThread: vi.fn(), hops: vi.fn(),
      receipts: vi.fn(), listTasks: vi.fn(), inspect,
    };
    const open = () => ({
      status: 'ok' as const, board: board as unknown as BusBoard, fleetRoot: '/fleet', defaultPeer: 'host-peer',
    });
    const result = await readFleetBusBoardRead({ op: 'capacity' }, { open });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: 'ok', op: 'capacity', peer: 'host-peer',
      result: { bytes: 4096, threads: 2, tasks: 1, deliveries: 3, receipts: 1 },
    });
    expect(result.status === 'ok' && result.result).not.toHaveProperty('pendingDeliveries');
  });

  it('reports capacity missing when inspect proves the board absent', async () => {
    const board = {
      pending: vi.fn(), listThreads: vi.fn(), readThread: vi.fn(), hops: vi.fn(),
      receipts: vi.fn(), listTasks: vi.fn(), inspect: vi.fn(() => null),
    };
    const open = () => ({
      status: 'ok' as const, board: board as unknown as BusBoard, fleetRoot: '/fleet', defaultPeer: 'host-peer',
    });
    const result = await readFleetBusBoardRead({ op: 'capacity' }, { open });
    expect(result).toMatchObject({ status: 'missing' });
    expect(result).not.toHaveProperty('result');
  });

  it('defaults the peer to the configured machineId-or-hostname label the open reports', async () => {
    const listThreads = vi.fn(() => []);
    const board = {
      pending: vi.fn(), listThreads, readThread: vi.fn(), hops: vi.fn(),
      receipts: vi.fn(), listTasks: vi.fn(),
    };
    const open = () => ({
      status: 'ok' as const, board: board as unknown as BusBoard, fleetRoot: '/fleet', defaultPeer: 'host-peer',
    });
    const result = await readFleetBusBoardRead({ op: 'threads' }, { open });
    expect(listThreads).toHaveBeenCalledWith('host-peer', undefined, undefined);
    expect(result).toMatchObject({ status: 'ok', op: 'threads', peer: 'host-peer', result: [] });
  });
});

describe('fleet_bus_board_read MCP tool', () => {
  it('is advertised read-only beside the board digest with the op-dispatched schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_board_read');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('caller root, path or cwd');
    expect(tool?.description).toContain('BusBoard.pending');
    expect(tool?.description).toContain('never posts, acknowledges');
    expect(tool?.description).toContain('fleet_bus_board');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['pending', 'threads', 'thread', 'thread-pending', 'thread-hops', 'thread-receipts', 'tasks', 'capacity'] },
        peer: { type: 'string' }, thread: { type: 'string' },
        job: { type: 'string' }, id: { type: 'string' }, contains: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['op'],
      additionalProperties: false,
    });
  });

  it.each([
    [{}], [{ op: 'bogus' }], [{ op: 5 }],
    [{ op: 'threads', root: '/tmp/fake-root' }], [{ op: 'threads', path: '/tmp/x' }], [{ op: 'threads', cwd: '/tmp' }],
    [{ op: 'threads', busRoot: '/tmp/bus' }], [{ op: 'threads', extra: 1 }], [{ op: 'threads', all: true }],
    [{ op: 'thread' }], [{ op: 'tasks' }], [{ op: 'pending', thread: 't' }], [{ op: 'threads', thread: 't' }],
    [{ op: 'threads', since: '1h' }], [{ op: 'tasks', thread: 't', before: '1h' }],
    [{ op: 'thread-receipts', thread: 't', contains: 'x' }],
    [{ op: 'threads', from: 'nova' }], [{ op: 'tasks', thread: 't', excludeFrom: 'nova' }],
    [{ op: 'thread-receipts', thread: 't', from: 'nova' }],
    [{ op: 'threads', id: 'env-1' }], [{ op: 'tasks', thread: 't', id: 'env-1' }],
    [{ op: 'thread', thread: 't', job: 'item-1' }], [{ op: 'pending', limit: 5 }],
    [{ op: 'capacity', thread: 't' }], [{ op: 'capacity', contains: 'x' }], [{ op: 'capacity', limit: 5 }],
    [{ op: 'capacity', job: 'item-1' }], [{ op: 'capacity', since: '1h' }], [{ op: 'capacity', from: 'nova' }],
    [{ op: 'threads', peer: 'has space' }], [{ op: 'thread', thread: 'has space', peer: 'nova' }],
    [{ op: 'thread', thread: 't', peer: 'nova', since: 'bogus' }], [{ op: 'thread', thread: 't', peer: 'nova', before: 5 }],
    [{ op: 'threads', limit: 0 }], [{ op: 'threads', limit: 1001 }], [{ op: 'threads', limit: 1.5 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const busBoardRead = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busBoardRead });
    await expect(client.callTool({ name: 'fleet_bus_board_read', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(busBoardRead).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed op and filters and returns its projection', async () => {
    const payload = okRead({
      op: 'thread', peer: 'ghost',
      result: [{ id: 'del-1', threadId: 't-1', sender: 'nova', recipient: 'ghost' }],
      matched: 2, omitted: 1,
    });
    const busBoardRead = vi.fn(async (_args: FleetBusBoardReadArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busBoardRead });
    const { parsed } = await callRead(client, {
      op: 'thread', thread: 't-1', peer: 'ghost', contains: 'review', since: '1d', limit: 1,
    });
    expect(busBoardRead).toHaveBeenCalledWith({
      op: 'thread', thread: 't-1', peer: 'ghost', contains: 'review',
      since: expect.any(Number), limit: 1,
    });
    const call = busBoardRead.mock.calls[0]![0];
    expect(Math.abs((call.since ?? 0) - (Date.now() - 86_400_000))).toBeLessThan(5_000);
    expect(parsed).toEqual(payload);
    expect(parsed.status).toBe('ok');
    expect(parsed.result).toEqual([{ id: 'del-1', threadId: 't-1', sender: 'nova', recipient: 'ghost' }]);
  });

  it('passes degraded statuses through untouched — missing, unavailable and refused keep their own verdict', async () => {
    for (const status of ['missing', 'unavailable', 'refused'] as const) {
      const busBoardRead = vi.fn(async () => ({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        generatedAt: 'x', status, ...(status === 'refused' ? { reason: 'Thread missing or peer has not joined' } : {}),
      }));
      const client = await connect({ status: async () => ({}), loop: async () => ({}), busBoardRead });
      const { parsed } = await callRead(client, { op: 'thread', thread: 't-1', peer: 'ghost' });
      expect(parsed.status).toBe(status);
      expect(parsed).not.toHaveProperty('result');
      await client.close();
      connections.splice(connections.indexOf(client), 1);
    }
  });
});
