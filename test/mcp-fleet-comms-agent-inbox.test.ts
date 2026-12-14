/**
 * fleet_comms_agent_inbox: the Comms role's pending-mail read over the
 * isolated fleet MCP server — the same commsInbox projection
 * `phm comms-agent inbox --json` and the native
 * `ashlr_comms_agent_inbox` tool serve under the shared argument rule:
 * transport/class/from/id/contains/since/before/limit filters, the
 * receivedAt window honesty (an unstamped message proves no membership),
 * pending/matched/truncated coverage and the standingApprovals trust
 * verdict. fleet_comms_agent_status reports only the pending depth and
 * fleet_comms_inbox flattens comms-agent mail into ranked unified-inbox
 * items, so the pending messages themselves had no fleet read.
 *
 * Hermetic: injected readers and crafted comms-agent stores under temp
 * dirs — never the real home, runs dir, standing-approvals file or
 * channel adapters.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetCommsAgentInboxArgs, readFleetCommsAgentInbox } from '../src/mcp/fleet-comms-agent-inbox.js';
import { commsInbox, type CommsInboxResult } from '../src/core/comms-agent/run.js';
import type { OwnerApprovals } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_inbox';

const APPROVALS: OwnerApprovals = {
  approvals: [{ transport: 'email', recipient: 'known@example.com' }],
  owners: ['owner@example.com'],
  accepted: true,
  reason: 'ok',
};

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp runs root holding a crafted `<root>/comms-agent/` store. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-inbox-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function writeInbox(root: string, messages: readonly Record<string, unknown>[]): void {
  writeFileSync(join(root, 'comms-agent', 'inbox.json'), `${JSON.stringify({ messages }, null, 2)}\n`);
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-inbox-test', version: '1.0.0' });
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

describe('fleet_comms_agent_inbox argument parsing', () => {
  it('parses the shared filter set into the commsInbox filter', () => {
    expect(parseFleetCommsAgentInboxArgs({})).toEqual({});
    expect(parseFleetCommsAgentInboxArgs({
      transport: 'email', class: 'owner', from: 'owner@example.com',
      id: 'm-1', contains: 'needle', limit: 5,
      since: '2026-01-01T00:00:00.000Z', before: '15m',
    })).toEqual({
      transport: 'email', class: 'owner', from: 'owner@example.com',
      id: 'm-1', contains: 'needle', limit: 5,
      since: Date.parse('2026-01-01T00:00:00.000Z'), before: expect.any(Number),
    });
  });

  it('rejects unknown keys and every malformed value before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { transport: 'bogus' }, { class: 'bogus' }, { from: '' }, { from: '   ' },
      { id: '' }, { contains: '' }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { since: 'bogus' }, { before: 12 }, { status: 'all' }, { extra: 1 },
    ]) expect(parseFleetCommsAgentInboxArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_inbox reader', () => {
  it('hands the parsed filter and resolved runs root to the shared read', async () => {
    const seen: Array<{ dir: string; filter: unknown }> = [];
    const result = await readFleetCommsAgentInbox(
      { class: 'owner', from: 'owner@example.com' },
      {
        runsDir: () => '/tmp/agent-runs',
        inbox: (dir, filter) => {
          seen.push({ dir, filter });
          return Promise.resolve({
            ok: true as const, schema: 'comms-agent.inbox.v1' as const,
            pending: 0, matched: 0, truncated: false,
            standingApprovals: null, messages: [],
          });
        },
      },
    );
    expect(seen).toEqual([{ dir: '/tmp/agent-runs', filter: { class: 'owner', from: 'owner@example.com' } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, schema: 'comms-agent.inbox.v1', pending: 0, matched: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted stores report verified messages, classes and the approvals verdict', async () => {
    const root = runsDir();
    writeInbox(root, [
      { id: 'm-owner', transport: 'email', from: 'owner@example.com', subject: 'Hello', body: 'Hi there', receivedAt: '2026-11-22T11:00:00.000Z' },
      { id: 'm-person', transport: 'imessage', from: 'person@example.com', subject: 'Question', body: 'Can you check?', receivedAt: '2026-11-22T12:00:00.000Z' },
      { id: 'm-unstamped', transport: 'email', from: 'bulk@example.com', subject: 'Newsletter', body: 'Unread' },
    ]);

    const inbox = (filter = {}) => readFleetCommsAgentInbox(filter, {
      runsDir: () => root,
      inbox: (dir, f) => commsInbox(dir, { readApprovals: async () => APPROVALS }, f),
    });

    const all = await inbox();
    expect(all).toMatchObject({
      schemaVersion: 1, ok: true, schema: 'comms-agent.inbox.v1',
      pending: 3, matched: 3, truncated: false,
      standingApprovals: { accepted: true, reason: 'ok' },
    });
    const rows = (all as { messages: Array<{ id: string; class: string; receivedAt: string | null }> }).messages;
    expect(rows.map(row => row.id).sort()).toEqual(['m-owner', 'm-person', 'm-unstamped']);
    expect(rows.find(row => row.id === 'm-owner')?.class).toBe('owner');
    expect(rows.find(row => row.id === 'm-unstamped')?.receivedAt).toBeNull();

    // The receivedAt window drops the unstamped message rather than
    // guessing it into the page — unknown stays out. The reader takes the
    // parsed filter, so bounds arrive as epoch ms.
    const windowed = await inbox({ since: Date.parse('2026-11-22T11:30:00.000Z') });
    expect(windowed).toMatchObject({ pending: 3, matched: 1 });
    expect((windowed as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['m-person']);

    const byId = await inbox({ id: 'm-owner' });
    expect(byId).toMatchObject({ pending: 3, matched: 1 });
    expect((byId as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['m-owner']);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentInbox(
      {},
      {
        runsDir: () => '/tmp/agent-runs',
        inbox: () => Promise.reject(new Error('fake private exception /secret/path')),
      },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-inbox-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_inbox over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const result: CommsInboxResult = {
      ok: true,
      schema: 'comms-agent.inbox.v1',
      pending: 1, matched: 1, truncated: false,
      standingApprovals: { accepted: true, reason: 'ok', approvalCount: 1, ownerCount: 1 },
      messages: [{
        id: 'm-1', transport: 'email', from: 'owner@example.com', subject: 'Hello',
        class: 'owner', labels: [], receivedAt: '2026-11-22T11:00:00.000Z', excerpt: 'Hi there',
      }],
    };
    const client = await connect({
      commsAgentInbox: filter => readFleetCommsAgentInbox(filter, { inbox: () => Promise.resolve(result) }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: { class: { enum: ['owner', 'person', 'bulk', 'bot', 'unknown'] } },
      additionalProperties: false,
    });
    const { parsed } = await call(client, { class: 'owner', transport: 'email', limit: 10 });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject({
      ok: true, schema: 'comms-agent.inbox.v1',
      pending: 1, matched: 1, truncated: false,
      standingApprovals: { accepted: true, reason: 'ok' },
    });
    const messages = (parsed as { messages: Array<{ id: string; from: string }> }).messages;
    expect(messages.map(row => row.id)).toEqual(['m-1']);
    // The server's uniform private-text scrub redacts the sender address
    // exactly as every other fleet read serializes it.
    expect(messages[0]!.from).toBe('[REDACTED]');
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { class: 'bogus' })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentInbox: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_inbox` \|/m);
  });
});
