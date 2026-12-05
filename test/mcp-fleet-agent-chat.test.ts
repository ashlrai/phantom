/**
 * fleet_agent_chat: the per-channel agent chat transcript over the
 * isolated fleet MCP server — the same `readAgentChat` projection `phm
 * agents chat list|read` serves, with channel/thread and every shared bus
 * filter validated before any store read, the two read modes (`thread`
 * absent answers the thread index, present pages one run:/outcome:
 * thread) kept exactly as the CLI verbs define them, and non-ok reads
 * passed through untouched.
 *
 * Hermetic: injected read/options deps, in-memory MCP transports, no bus
 * store or registry access.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_AGENT_CHAT_LIMIT_DEFAULT, FLEET_AGENT_CHAT_LIMIT_MAX,
  parseFleetAgentChatArgs, readFleetAgentChat, type FleetAgentChatArgs,
} from '../src/mcp/fleet-agent-chat.js';
import type { ChatQuery, ChatResult } from '../src/core/agents/chat.js';
import type { BusInboxOptions } from '../src/core/fleet/bus-inbox.js';

const connections: Client[] = [];

const okChat = (over: Record<string, unknown> = {}): ChatResult => ({
  status: 'ok', schema: 'agent-chat.v1', channel: 'engineering', asOf: 1_800_000_000_000,
  participants: [{
    agentId: 'agt_alice', handle: 'alice', displayName: 'Alice', engine: 'test-model',
    avatarColor: '#2563eb', state: 'unknown',
  }],
  threads: [{ id: 'run:one', messageCount: 2, lastCursor: 4 }],
  messages: [{
    id: 'm-1', cursor: 3, receivedAt: 1_800_000_000_000, thread: 'run:one',
    agentId: 'agt_alice', kind: 'message', text: 'hello',
  }],
  nextCursor: 4, hasMore: false, retention: 'live-retained-only', skipped: 0,
  matched: 1, omitted: 0, ...over,
} as ChatResult);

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
  const client = new Client({ name: 'agent-chat-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callChat(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_agent_chat', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_agent_chat argument parsing', () => {
  it('requires channel, defaults the page bounds and leaves thread absent for list mode', () => {
    expect(parseFleetAgentChatArgs({ channel: 'engineering' })).toEqual({
      channel: 'engineering', after: 0, limit: FLEET_AGENT_CHAT_LIMIT_DEFAULT,
    });
    expect(FLEET_AGENT_CHAT_LIMIT_DEFAULT).toBe(100);
    expect(FLEET_AGENT_CHAT_LIMIT_MAX).toBe(100);
  });

  it('rejects a missing or malformed channel before any read', () => {
    for (const bad of [
      {}, { channel: 5 }, { channel: '' }, { channel: 'Has Space' },
      { channel: 'UPPER' }, { channel: '-lead' }, { channel: 'x'.repeat(33) },
      { channel: null }, { channel: true },
    ]) expect(parseFleetAgentChatArgs(bad)).toBeNull();
  });

  it('accepts the shared run:/outcome: thread grammar and rejects the rest', () => {
    expect(parseFleetAgentChatArgs({ channel: 'engineering', thread: 'run:build-42' }))
      .toMatchObject({ thread: 'run:build-42' });
    expect(parseFleetAgentChatArgs({ channel: 'engineering', thread: 'outcome:goal-7' }))
      .toMatchObject({ thread: 'outcome:goal-7' });
    for (const bad of [
      { thread: 'other' }, { thread: 'run:' }, { thread: 'run:has space' },
      { thread: 'x'.repeat(200) }, { thread: 5 }, { thread: '' }, { thread: null },
    ]) expect(parseFleetAgentChatArgs({ channel: 'engineering', ...bad })).toBeNull();
  });

  it('accepts the cursor, limit and filter bounds and rejects the rest', () => {
    const parsed = parseFleetAgentChatArgs({
      channel: 'engineering', thread: 'run:one', after: 12, limit: 1,
      topic: 'standup', from: 'agent:alice', excludeFrom: 'agent:bob', with: 'agent:carol',
      contains: '  Deploy   Fix ', since: '15m', before: '2026-01-01T00:00:00.000Z',
      id: 'm-9', inReplyTo: 'm-0', priority: 'P0',
    });
    expect(parsed).toMatchObject({
      channel: 'engineering', thread: 'run:one', after: 12, limit: 1, topic: 'standup',
      from: 'agent:alice', excludeFrom: 'agent:bob', with: 'agent:carol',
      id: 'm-9', inReplyTo: 'm-0', priority: 'P0',
    });
    expect(parsed!.contains).toBe('deploy fix');
    expect(typeof parsed!.since).toBe('number');
    expect(typeof parsed!.before).toBe('number');
    for (const bad of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { topic: 'Has Space' }, { topic: '' }, { topic: 5 },
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 },
      { from: 5 }, { from: '' }, { from: 'has space' }, { excludeFrom: null },
      { with: 'has space' }, { with: '' }, { with: 5 },
      { id: 'has space' }, { id: '' }, { id: 5 },
      { inReplyTo: 'has space' }, { inReplyTo: 5 },
      { since: 'never' }, { since: 5 }, { before: 'never' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      expect(parseFleetAgentChatArgs({ channel: 'engineering', ...bad })).toBeNull();
    }
  });

  it('rejects unknown keys, caller roots and address-implied filters', () => {
    for (const bad of [
      { extra: 1 }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { home: '/tmp' }, { frame: 'cli' }, { matched: true },
      { to: 'agent:x' }, { channel: 'engineering', agent: 'alice' },
    ]) expect(parseFleetAgentChatArgs({ channel: 'engineering', ...bad })).toBeNull();
  });
});

describe('fleet_agent_chat reader', () => {
  it('runs the shared read with the parsed query and wraps it in MCP metadata', async () => {
    const read = vi.fn<(query: ChatQuery, options?: BusInboxOptions) => ChatResult>(() => okChat());
    const options = { root: '/tmp/fake-fleet', now: () => 42 };
    const result = await readFleetAgentChat(
      parseFleetAgentChatArgs({ channel: 'engineering', thread: 'run:one', after: 4, limit: 10, contains: '  Hello  ' })!,
      { read, options });
    expect(read).toHaveBeenCalledWith({
      channel: 'engineering', thread: 'run:one', after: 4, limit: 10, contains: 'hello',
    }, options);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', schema: 'agent-chat.v1', channel: 'engineering',
      threads: [{ id: 'run:one', messageCount: 2 }], matched: 1, omitted: 0,
      retention: 'live-retained-only', skipped: 0,
    });
    expect(result.messages).toHaveLength(1);
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('keeps list mode thread-free — the index read carries no matched pair', async () => {
    // The real list read omits matched/omitted keys entirely — the fixture
    // must too, since spreading `undefined` would still create the key.
    const read = vi.fn<(query: ChatQuery, options?: BusInboxOptions) => ChatResult>(() => ({
      status: 'ok', schema: 'agent-chat.v1', channel: 'engineering', asOf: 1_800_000_000_000,
      participants: [], threads: [{ id: 'run:one', messageCount: 2, lastCursor: 4 }],
      messages: [], nextCursor: 4, hasMore: false, retention: 'live-retained-only', skipped: 0,
    }));
    const result = await readFleetAgentChat(
      parseFleetAgentChatArgs({ channel: 'engineering' })!, { read });
    const query = read.mock.calls[0]![0];
    expect(query).not.toHaveProperty('thread');
    expect(query).toMatchObject({ channel: 'engineering', after: 0, limit: 100 });
    expect(result.status).toBe('ok');
    expect('matched' in result).toBe(false);
  });

  it.each([
    { chat: { status: 'invalid' } as const },
    { chat: { status: 'unknown-channel' } as const },
    { chat: { status: 'unavailable' } as const },
    { chat: { status: 'retryable' } as const },
  ])('passes a refused read through untouched with the channel echo: %j', async ({ chat }) => {
    const read = vi.fn<(query: ChatQuery, options?: BusInboxOptions) => ChatResult>(() => chat);
    const result = await readFleetAgentChat(
      parseFleetAgentChatArgs({ channel: 'engineering', thread: 'run:one' })!, { read });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: chat.status, channel: 'engineering',
    });
    expect(result.messages).toBeUndefined();
    expect(result.threads).toBeUndefined();
  });
});

describe('fleet_agent_chat MCP tool', () => {
  it('is advertised read-only beside the agent reads with the shared grammar', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_agent_chat');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('untrusted data the caller interprets');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false, required: ['channel'],
    });
    expect(tool?.inputSchema.properties?.['channel'])
      .toMatchObject({ type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' });
    expect(tool?.inputSchema.properties?.['thread'])
      .toMatchObject({ type: 'string', pattern: '^(outcome|run):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$' });
    expect(tool?.inputSchema.properties?.['limit'])
      .toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 100 });
    expect(tool?.inputSchema.properties?.['priority'])
      .toMatchObject({ type: 'string', enum: expect.arrayContaining(['P0', 'P3']) });
  });

  it.each([
    [{}], [{ channel: '' }], [{ channel: 'Has Space' }], [{ channel: 'UPPER' }], [{ channel: 5 }],
    [{ channel: 'engineering', thread: 'other' }], [{ channel: 'engineering', thread: 'run:' }],
    [{ channel: 'engineering', thread: 'run:has space' }], [{ channel: 'engineering', thread: 5 }],
    [{ channel: 'engineering', root: '/tmp/fake-root' }],
    [{ channel: 'engineering', path: '/tmp/x' }], [{ channel: 'engineering', cwd: '/tmp' }],
    [{ channel: 'engineering', frame: 'cli' }], [{ channel: 'engineering', matched: true }],
    [{ channel: 'engineering', limit: 0 }], [{ channel: 'engineering', limit: 101 }],
    [{ channel: 'engineering', limit: '5' }], [{ channel: 'engineering', after: -1 }],
    [{ channel: 'engineering', priority: 'P9' }], [{ channel: 'engineering', since: 'never' }],
    [{ channel: 'engineering', contains: '' }], [{ channel: 'engineering', contains: '   ' }],
    [{ channel: 'engineering', from: 'has space' }], [{ channel: 'engineering', id: 'has space' }],
    [{ channel: 'engineering', extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const agentChat = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentChat });
    await expect(client.callTool({ name: 'fleet_agent_chat', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(agentChat).not.toHaveBeenCalled();
  });

  it('passes validated arguments to the injected reader and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', status: 'ok', schema: 'agent-chat.v1',
      channel: 'engineering', asOf: 1_800_000_000_000,
      participants: [], threads: [{ id: 'run:one', messageCount: 1, lastCursor: 3 }],
      messages: [{
        id: 'm-1', cursor: 3, receivedAt: 1_800_000_000_000, thread: 'run:one',
        agentId: 'agt_alice', kind: 'message', text: 'hello',
      }],
      nextCursor: 3, hasMore: false, retention: 'live-retained-only', skipped: 0,
      matched: 1, omitted: 0,
    };
    const agentChat = vi.fn(async (_args: FleetAgentChatArgs) => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), agentChat });
    const { parsed } = await callChat(client, {
      channel: 'engineering', thread: 'run:one', after: 2, limit: 10, with: 'agent:bob',
    });
    expect(agentChat).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'engineering', thread: 'run:one', after: 2, limit: 10, with: 'agent:bob',
    }));
    expect(parsed).toEqual(payload);
  });
});
