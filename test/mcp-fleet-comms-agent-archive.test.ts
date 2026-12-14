/**
 * fleet_comms_agent_archive: the Comms role's resolved-mail read over the
 * isolated fleet MCP server — the same commsArchive projection
 * `phm comms-agent archive --json` and the native
 * `ashlr_comms_agent_archive` tool serve under the shared argument rule:
 * transport/class/from/id/contains narrow each archived row's routing
 * fields, since/before window each row's receivedAt stamp in one
 * [since, before) window, limit caps the page while matched keeps the
 * true filtered total, truncated marks a clipped page and skipped counts
 * the damaged archive.jsonl rows. fleet_comms_agent_inbox lists only mail
 * still awaiting triage and fleet_comms_agent_status reports only pending
 * depth — neither pages archive.jsonl, where bulk and bot mail is filed
 * and every message a delivered reply answered moves, so "what mail did
 * the role resolve, and what became of message id X" had no fleet read.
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
import { parseFleetCommsAgentArchiveArgs, readFleetCommsAgentArchive } from '../src/mcp/fleet-comms-agent-archive.js';
import { commsArchive, type CommsArchiveResult } from '../src/core/comms-agent/run.js';
import { appendArchive } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_archive';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp runs root holding a crafted `<root>/comms-agent/` store. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-archive-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function archiveRow(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, transport: 'email', from: 'ada@example.com', subject: `Subj ${id}`, body: `Body ${id}.`, ...extra,
  };
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-archive-test', version: '1.0.0' });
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

describe('fleet_comms_agent_archive argument parsing', () => {
  it('parses the shared filter set into the commsArchive filter — literally the inbox rule', () => {
    expect(parseFleetCommsAgentArchiveArgs({})).toEqual({});
    expect(parseFleetCommsAgentArchiveArgs({
      transport: 'email', class: 'bulk', from: ' ada@example.com ', id: 'mail-1',
      contains: 'ada', since: '2026-01-01T00:00:00.000Z', before: '15m', limit: 5,
    })).toEqual({
      transport: 'email', class: 'bulk', from: 'ada@example.com', id: 'mail-1',
      contains: 'ada', since: Date.parse('2026-01-01T00:00:00.000Z'), before: expect.any(Number), limit: 5,
    });
  });

  it('rejects unknown keys and every malformed value before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { transport: 'pigeon' }, { class: 'bogus' }, { from: '   ' }, { from: 'x'.repeat(300) },
      { id: '' }, { contains: 'x'.repeat(600) },
      { since: 'bogus' }, { before: 12 }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { status: 'sent' }, { to: 'ada@example.com' }, { frame: 'claude' }, { extra: 1 },
    ]) expect(parseFleetCommsAgentArchiveArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_archive reader', () => {
  it('hands the parsed filter and resolved runs root to the shared read', async () => {
    const seen: Array<{ dir: string; filter: unknown }> = [];
    const result = await readFleetCommsAgentArchive(
      { id: 'mail-1', limit: 3 },
      {
        runsDir: () => '/tmp/agent-runs',
        archive: (dir, filter) => {
          seen.push({ dir, filter });
          return Promise.resolve({
            ok: true as const, schema: 'comms-agent.archive.v1' as const,
            archived: 0, matched: 0, truncated: false, skipped: 0,
            standingApprovals: null, messages: [],
          });
        },
      },
    );
    expect(seen).toEqual([{ dir: '/tmp/agent-runs', filter: { id: 'mail-1', limit: 3 } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, schema: 'comms-agent.archive.v1', archived: 0, matched: 0, truncated: false, skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted archives page newest-first with filter, window and limit honesty', async () => {
    const root = runsDir();
    // Append order is resolution order: bulk filed first, person mail answered
    // last — the page reverses it like runs and sends do.
    await appendArchive(root, archiveRow('ar-bulk', { labels: ['bulk'], receivedAt: '2026-01-01T00:00:00.000Z' }));
    await appendArchive(root, archiveRow('ar-person', { from: 'grace@example.com', subject: 'Re: hi', body: 'answered body', receivedAt: '2026-01-03T00:00:00.000Z' }));
    await appendArchive(root, archiveRow('ar-bot', { transport: 'imessage', from: '+15550001111', subject: '', body: 'automated', labels: ['bot'] }));
    // A damaged row could be resolved mail: skipped names it, never silent.
    writeFileSync(join(root, 'comms-agent', 'archive.jsonl'), '{ not json\n', { flag: 'a', mode: 0o600 });

    const archive = (filter = {}) => readFleetCommsAgentArchive(filter, {
      runsDir: () => root,
      archive: (dir, f) => commsArchive(dir, {}, f),
    });

    const all = await archive();
    expect(all).toMatchObject({
      schemaVersion: 1, ok: true, schema: 'comms-agent.archive.v1',
      archived: 3, matched: 3, truncated: false, skipped: 1,
    });
    const rows = (all as { messages: Array<{ id: string; transport: string; from: string; class: string; receivedAt: string | null; excerpt: string }> }).messages;
    // Newest first by append order reversed; each row is the scrubbed,
    // body-free projection — never the stored body.
    expect(rows.map(row => row.id)).toEqual(['ar-bot', 'ar-person', 'ar-bulk']);
    expect(rows[1]).toMatchObject({
      transport: 'email', from: 'grace@example.com', class: 'person',
      receivedAt: '2026-01-03T00:00:00.000Z', excerpt: 'answered body',
    });
    expect(rows[0]).toMatchObject({ transport: 'imessage', class: 'bot', receivedAt: null });
    expect(JSON.stringify(all)).not.toContain('Body ar-person.');

    // class keeps only messages the live owner file files under it — the
    // archive row stores no class, so bulk/bot keep their label classes.
    const bulkOnly = await archive({ class: 'bulk' });
    expect(bulkOnly).toMatchObject({ matched: 1, truncated: false });
    expect((bulkOnly as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['ar-bulk']);

    // transport and from narrow routing fields; from is the strict
    // sender match, never a case-folded or substring read.
    const imessage = await archive({ transport: 'imessage' });
    expect(imessage).toMatchObject({ matched: 1 });
    const exact = await archive({ from: 'grace@example.com' });
    expect(exact).toMatchObject({ matched: 1 });
    const substring = await archive({ from: 'grace' });
    expect(substring).toMatchObject({ matched: 0 });

    // id re-resolves a cited message id after resolution — the read
    // inbox --id cannot serve once the row leaves pending.
    const byId = await archive({ id: 'ar-person' });
    expect(byId).toMatchObject({ archived: 3, matched: 1 });
    expect((byId as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['ar-person']);

    // contains is the scrubbed case-insensitive substring read.
    const needle = await archive({ contains: 'ANSWERED' });
    expect(needle).toMatchObject({ matched: 1 });
    expect((needle as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['ar-person']);

    // limit clips the page while matched keeps the true filtered total.
    const clipped = await archive({ limit: 2 });
    expect(clipped).toMatchObject({ matched: 3, truncated: true });
    expect((clipped as { messages: unknown[] }).messages).toHaveLength(2);

    // since/before window the feeder receivedAt stamp under [since,
    // before) — the unstamped bot row proves no membership and stays out.
    const windowed = await archive({
      since: Date.parse('2026-01-02T00:00:00.000Z'),
      before: Date.parse('2026-01-04T00:00:00.000Z'),
    });
    expect(windowed).toMatchObject({ matched: 1, truncated: false });
    expect((windowed as { messages: Array<{ id: string }> }).messages.map(row => row.id)).toEqual(['ar-person']);
  });

  it('reports an absent archive as an honest empty page', async () => {
    const root = runsDir();
    const result = await readFleetCommsAgentArchive({}, {
      runsDir: () => root,
      archive: (dir, f) => commsArchive(dir, {}, f),
    });
    expect(result).toMatchObject({ ok: true, schema: 'comms-agent.archive.v1', archived: 0, matched: 0, skipped: 0 });
    expect((result as { messages: unknown[] }).messages).toEqual([]);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentArchive(
      {},
      {
        runsDir: () => '/tmp/agent-runs',
        archive: () => Promise.reject(new Error('fake private exception /secret/path')),
      },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-archive-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_archive over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const result: CommsArchiveResult = {
      ok: true,
      schema: 'comms-agent.archive.v1',
      archived: 1, matched: 1, truncated: false, skipped: 0,
      standingApprovals: null,
      messages: [{
        id: 'mail-1', transport: 'email', from: 'ada@example.com',
        subject: 'Subj mail-1', class: 'person', labels: [],
        receivedAt: '2026-01-03T00:00:00.000Z', excerpt: 'Body mail-1.',
      }],
    };
    const client = await connect({
      commsAgentArchive: filter => readFleetCommsAgentArchive(filter, { archive: () => Promise.resolve(result) }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: {
        transport: { type: 'string' }, class: { type: 'string' }, from: { type: 'string' },
        id: { type: 'string' }, contains: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' }, limit: { type: 'integer' },
      },
      additionalProperties: false,
    });
    const { parsed } = await call(client, { id: 'mail-1', since: '2026-01-01T00:00:00.000Z', limit: 10 });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject({
      ok: true, schema: 'comms-agent.archive.v1', archived: 1, matched: 1, truncated: false, skipped: 0,
    });
    const messages = (parsed as { messages: Array<{ id: string; excerpt: string }> }).messages;
    expect(messages.map(row => row.id)).toEqual(['mail-1']);
    // The server's uniform private-text scrub redacts sender and excerpt
    // exactly as every other fleet read serializes private text.
    expect(JSON.stringify(parsed)).not.toContain('ada@example.com');
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { transport: 'pigeon' })).rejects.toThrow();
    await expect(call(client, { class: 'bogus' })).rejects.toThrow();
    await expect(call(client, { since: 'bogus' })).rejects.toThrow();
    await expect(call(client, { limit: 0 })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentArchive: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_archive` \|/m);
  });
});
