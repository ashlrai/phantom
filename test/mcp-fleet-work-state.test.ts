/**
 * fleet_work_state: the one reply-state read over the isolated fleet MCP
 * server — the same readReplyState projection `phm work state <id>` and
 * `phm channels reply-state <id>` serve, with the id validated before any
 * store read and the whole phantom.channels.reply-state.v1 projection
 * passed through beside the MCP envelope metadata.
 *
 * Hermetic: injected readers, in-memory MCP transports, canned reply
 * states, no bus store, claims table or coordination ledger access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetWorkStateArgs, readFleetWorkState } from '../src/mcp/fleet-work-state.js';
import type { ReplyState } from '../src/core/comms/reply-state.js';

const connections: Client[] = [];

const replyState = (over: Record<string, unknown> = {}): ReplyState => ({
  schema: 'phantom.channels.reply-state.v1',
  requestId: 'req-1', id: 'req-1', duplicateOf: null,
  state: 'RECEIVED', owner: null, claim: null,
  evidence: { running: null, blocked: null, verified: null },
  missing: ['owner claim'], asOf: '2026-01-01T00:00:00.000Z', source: 'bus-inbox',
  records: { inbox: 'found', claims: 'available', coordination: 'available' },
  text: 'RECEIVED (as of 00:00 UTC, source: bus-inbox)\nno owner yet',
  ...over,
} as ReplyState);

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
  const client = new Client({ name: 'work-state-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callWorkState(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_work_state', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_work_state argument parsing', () => {
  it('requires id and accepts the printable routing-label rule', () => {
    expect(parseFleetWorkStateArgs({ id: 'req-1' })).toEqual({ id: 'req-1' });
    expect(parseFleetWorkStateArgs({ id: 'x'.repeat(128) })).toEqual({ id: 'x'.repeat(128) });
  });

  it('rejects a missing or malformed id before any read', () => {
    for (const bad of [{}, { id: 5 }, { id: '' }, { id: 'has space' },
      { id: 'x'.repeat(129) }, { id: null }, { id: true }, { id: 'line\nbreak' }]) {
      expect(parseFleetWorkStateArgs(bad)).toBeNull();
    }
  });

  it('rejects unknown keys and caller roots', () => {
    for (const bad of [
      { id: 'req-1', extra: 1 }, { id: 'req-1', root: '/tmp/fake' }, { id: 'req-1', path: '/tmp/x' },
      { id: 'req-1', cwd: '/tmp' }, { id: 'req-1', runsDir: '/tmp' }, { id: 'req-1', home: '/tmp' },
      { id: 'req-1', limit: 5 }, { id: 'req-1', state: 'RUNNING' },
    ]) expect(parseFleetWorkStateArgs(bad)).toBeNull();
  });
});

describe('fleet_work_state reader', () => {
  it('runs the shared reply-state read with the parsed id and reports the envelope metadata', async () => {
    const seen: string[] = [];
    const read = (id: string): ReplyState => {
      seen.push(id);
      return replyState();
    };
    const result = await readFleetWorkState(parseFleetWorkStateArgs({ id: 'req-1' })!, { read });
    expect(seen).toEqual(['req-1']);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.channels.reply-state.v1',
      requestId: 'req-1', id: 'req-1', state: 'RECEIVED',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes a thread-duplicate verdict through with its canonical id and postable text', async () => {
    const read = (): ReplyState => replyState({
      requestId: 'req-repeat', id: 'req-first', duplicateOf: 'req-first',
      state: 'ASSIGNED', owner: 'agent:worker', claim: 'bus-claim:req-first:7:1800000000000',
      records: { inbox: 'found', claims: 'available', coordination: 'available', inboxSkipped: 2 },
      text: 'ASSIGNED (as of 00:00 UTC, source: bus-inbox)\nowner agent:worker, claim bus-claim:req-first:7:1800000000000; repeat of req-first',
    });
    const result = await readFleetWorkState(parseFleetWorkStateArgs({ id: 'req-repeat' })!, { read });
    expect(result).toMatchObject({
      requestId: 'req-repeat', id: 'req-first', duplicateOf: 'req-first',
      state: 'ASSIGNED', owner: 'agent:worker',
      claim: 'bus-claim:req-first:7:1800000000000',
      records: { inboxSkipped: 2 },
    });
    expect(result.text).toContain('repeat of req-first');
  });

  it('passes an honest no-record RECEIVED verdict through untouched', async () => {
    const read = (): ReplyState => replyState({
      requestId: 'ghost', id: 'ghost',
      records: { inbox: 'missing', claims: 'missing', coordination: 'missing' },
      missing: [], text: 'RECEIVED (as of 00:00 UTC, source: none)\nno owner yet',
    });
    const result = await readFleetWorkState(parseFleetWorkStateArgs({ id: 'ghost' })!, { read });
    expect(result).toMatchObject({
      state: 'RECEIVED', owner: null, claim: null, id: 'ghost', duplicateOf: null,
      records: { inbox: 'missing', claims: 'missing', coordination: 'missing' },
    });
  });

  it('stamps generatedAt from the injected clock', async () => {
    const read = (): ReplyState => replyState();
    const result = await readFleetWorkState(parseFleetWorkStateArgs({ id: 'req-1' })!,
      { read, now: () => Date.parse('2026-06-01T12:00:00.000Z') });
    expect(result.generatedAt).toBe('2026-06-01T12:00:00.000Z');
  });
});

describe('fleet_work_state MCP tool', () => {
  it('is advertised read-only beside the work reads with the id schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_work_state');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('phantom.channels.reply-state.v1');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, required: ['id'] });
    expect(tool?.inputSchema.properties?.['id'])
      .toMatchObject({ type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' });
  });

  it.each([
    [{}], [{ id: '' }], [{ id: 'has space' }], [{ id: 'x'.repeat(129) }], [{ id: 5 }], [{ id: null }],
    [{ id: 'req-1', root: '/tmp/fake-root' }], [{ id: 'req-1', path: '/tmp/x' }], [{ id: 'req-1', cwd: '/tmp' }],
    [{ id: 'req-1', limit: 5 }], [{ id: 'req-1', extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const workState = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workState });
    await expect(client.callTool({ name: 'fleet_work_state', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(workState).not.toHaveBeenCalled();
  });

  it('passes the validated id to the injected reader and returns its reply state', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      ...replyState({ state: 'RUNNING', owner: 'agent:bot', claim: 'bus-claim:req-1:3:1800000000000' }),
    };
    const workState = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), workState });
    const { parsed } = await callWorkState(client, { id: 'req-1' });
    expect(workState).toHaveBeenCalledWith({ id: 'req-1' });
    expect(parsed).toEqual(payload);
  });

  it('reports a throwing reader as the sanitized fleet observation error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      workState: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: 'fleet_work_state', arguments: { id: 'req-1' } });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_work_state` \|/m);
  });
});
