/**
 * fleet_comms_agent_drafts: the Comms role's reply-draft read over the
 * isolated fleet MCP server — the same commsDrafts projection
 * `phm comms-agent drafts --json` and the native
 * `ashlr_comms_agent_drafts` tool serve under the shared argument rule:
 * status/transport/to/contains/since/before/id/messageId/limit filters,
 * the createdAt [since, before) window honesty (a record whose stamp does
 * not parse proves no membership) and matched/truncated/skipped coverage.
 * fleet_comms_agent_status reports only the pending-draft count,
 * fleet_comms_inbox flattens only PENDING comms-agent drafts into ranked
 * items and fleet_drafts reads the cos store — which rememberDraft
 * mirrors into only for email recipients — so the draft log itself, sent
 * replies included, had no fleet read.
 *
 * Hermetic: injected readers and crafted comms-agent stores under temp
 * dirs — never the real home, runs dir or standing-approvals file.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetCommsAgentDraftsArgs, readFleetCommsAgentDrafts } from '../src/mcp/fleet-comms-agent-drafts.js';
import { commsDrafts, type CommsDraftsResult } from '../src/core/comms-agent/run.js';
import { appendDraft, type CommsDraft } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_drafts';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp runs root holding a crafted `<root>/comms-agent/` store. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-drafts-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function draft(id: string, over: Partial<CommsDraft> = {}): CommsDraft {
  return {
    id,
    status: 'pending',
    transport: 'email',
    recipient: 'ada@example.com',
    subject: 'Reply',
    body: 'Thanks for the update.',
    messageId: 'mail-1',
    createdAt: '2026-01-02T00:00:00.000Z',
    ...over,
  };
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-drafts-test', version: '1.0.0' });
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

describe('fleet_comms_agent_drafts argument parsing', () => {
  it('parses the shared filter set into the commsDrafts filter', () => {
    expect(parseFleetCommsAgentDraftsArgs({})).toEqual({});
    expect(parseFleetCommsAgentDraftsArgs({
      status: 'sent', transport: 'imessage', to: 'person@example.com',
      contains: 'needle', id: 'c-1', messageId: 'mail-9', limit: 5,
      since: '2026-01-01T00:00:00.000Z', before: '15m',
    })).toEqual({
      status: 'sent', transport: 'imessage', to: 'person@example.com',
      contains: 'needle', id: 'c-1', messageId: 'mail-9', limit: 5,
      since: Date.parse('2026-01-01T00:00:00.000Z'), before: expect.any(Number),
    });
  });

  it('rejects unknown keys and every malformed value before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { status: 'bogus' }, { transport: 'bogus' }, { to: '' }, { to: '   ' },
      { contains: '' }, { id: '' }, { messageId: '' },
      { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { since: 'bogus' }, { before: 12 }, { class: 'owner' }, { from: 'x@y.z' }, { extra: 1 },
    ]) expect(parseFleetCommsAgentDraftsArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_drafts reader', () => {
  it('hands the parsed filter and resolved runs root to the shared read', async () => {
    const seen: Array<{ dir: string; filter: unknown }> = [];
    const result = await readFleetCommsAgentDrafts(
      { status: 'all', transport: 'bus', messageId: 'mail-7' },
      {
        runsDir: () => '/tmp/agent-runs',
        drafts: (dir, filter) => {
          seen.push({ dir, filter });
          return Promise.resolve({ ok: true as const, drafts: [], matched: 0, truncated: false, skipped: 0 });
        },
      },
    );
    expect(seen).toEqual([{ dir: '/tmp/agent-runs', filter: { status: 'all', transport: 'bus', messageId: 'mail-7' } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, matched: 0, truncated: false, skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted stores report pending by default, sent under status, with window and limit honesty', async () => {
    const root = runsDir();
    // Append order is the store's page order: the older sent record first.
    await appendDraft(root, draft('c-sent', {
      status: 'sent', transport: 'imessage', recipient: '+15550100',
      resolvedAt: '2026-01-03T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
    }));
    await appendDraft(root, draft('c-pending'));
    // A damaged row could be a pending approval: skipped names it, never silent.
    writeFileSync(join(root, 'comms-agent', 'drafts.jsonl'), '{ not json\n', { flag: 'a', mode: 0o600 });

    const drafts = (filter = {}) => readFleetCommsAgentDrafts(filter, {
      runsDir: () => root,
      drafts: (dir, f) => commsDrafts(dir, f),
    });

    // Default status is pending: the sent record stays out of the page.
    const pending = await drafts();
    expect(pending).toMatchObject({ ok: true, matched: 1, truncated: false, skipped: 1 });
    expect((pending as { drafts: Array<{ id: string }> }).drafts.map(row => row.id)).toEqual(['c-pending']);

    const all = await drafts({ status: 'all' });
    expect(all).toMatchObject({ matched: 2, truncated: false, skipped: 1 });
    const rows = (all as { drafts: Array<{ id: string; status: string; resolvedAt?: string }> }).drafts;
    // Store order is oldest-first; the sent row carries its resolution stamp.
    expect(rows.map(row => row.id)).toEqual(['c-sent', 'c-pending']);
    expect(rows.find(row => row.id === 'c-sent')).toMatchObject({ status: 'sent', resolvedAt: '2026-01-03T00:00:00.000Z' });

    // status=sent lists delivered replies only.
    const sent = await drafts({ status: 'sent' });
    expect(sent).toMatchObject({ matched: 1 });
    expect((sent as { drafts: Array<{ id: string }> }).drafts.map(row => row.id)).toEqual(['c-sent']);

    // transport/to/id/messageId compose conjunctively on the same records.
    const narrow = await drafts({ status: 'all', transport: 'imessage', to: '+15550100', messageId: 'mail-1' });
    expect(narrow).toMatchObject({ matched: 1 });
    expect((narrow as { drafts: Array<{ id: string }> }).drafts.map(row => row.id)).toEqual(['c-sent']);
    const byId = await drafts({ status: 'all', id: 'c-pending' });
    expect(byId).toMatchObject({ matched: 1 });

    // since/before window on createdAt under [since, before) — bounds as
    // epoch ms; resolvedAt is never the window field.
    const windowed = await drafts({
      status: 'all',
      since: Date.parse('2026-01-01T12:00:00.000Z'),
      before: Date.parse('2026-01-03T00:00:00.000Z'),
    });
    expect(windowed).toMatchObject({ matched: 1 });
    expect((windowed as { drafts: Array<{ id: string }> }).drafts.map(row => row.id)).toEqual(['c-pending']);

    // limit clips the page while matched keeps the true filtered total.
    const clipped = await drafts({ status: 'all', limit: 1 });
    expect(clipped).toMatchObject({ matched: 2, truncated: true });
    expect((clipped as { drafts: unknown[] }).drafts).toHaveLength(1);
  });

  it('reports an absent store as an honest empty page', async () => {
    const root = runsDir();
    const result = await readFleetCommsAgentDrafts({}, {
      runsDir: () => root,
      drafts: (dir, f) => commsDrafts(dir, f),
    });
    expect(result).toMatchObject({ ok: true, matched: 0, truncated: false, skipped: 0 });
    expect((result as { drafts: unknown[] }).drafts).toEqual([]);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentDrafts(
      {},
      {
        runsDir: () => '/tmp/agent-runs',
        drafts: () => Promise.reject(new Error('fake private exception /secret/path')),
      },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-drafts-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_drafts over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const result: CommsDraftsResult = {
      ok: true,
      drafts: [draft('c-1', { body: 'Reply to ada@example.com about the deploy' })],
      matched: 1, truncated: false, skipped: 0,
    };
    const client = await connect({
      commsAgentDrafts: filter => readFleetCommsAgentDrafts(filter, { drafts: () => Promise.resolve(result) }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: {
        status: { enum: ['pending', 'sent', 'all'] },
        transport: { type: 'string' },
        to: { type: 'string' },
        messageId: { type: 'string' },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    });
    const { parsed } = await call(client, { status: 'all', transport: 'email', limit: 10 });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject({ ok: true, matched: 1, truncated: false, skipped: 0 });
    const drafts = (parsed as { drafts: Array<{ id: string; recipient: string; body: string }> }).drafts;
    expect(drafts.map(row => row.id)).toEqual(['c-1']);
    // The server's uniform private-text scrub redacts the recipient
    // address and the feeder address inside the body exactly as every
    // other fleet read serializes private text.
    expect(drafts[0]!.recipient).toBe('[REDACTED]');
    expect(drafts[0]!.body).not.toContain('ada@example.com');
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { status: 'bogus' })).rejects.toThrow();
    await expect(call(client, { limit: 0 })).rejects.toThrow();
    await expect(call(client, { messageId: '' })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentDrafts: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_drafts` \|/m);
  });
});
