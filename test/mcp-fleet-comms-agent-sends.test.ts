/**
 * fleet_comms_agent_sends: the Comms role's send-log read over the
 * isolated fleet MCP server — the same commsSends projection
 * `phm comms-agent sends --json` and the native
 * `ashlr_comms_agent_sends` tool serve under the shared argument rule:
 * transport/to/contains narrow the page, since/before window each
 * record's at stamp in one [since, before) window, limit caps the page
 * while matched keeps the true filtered total, truncated marks a clipped
 * page and skipped counts the damaged send-log.jsonl rows.
 * fleet_comms_agent_status reports only sendsLogged — the count — and
 * fleet_comms_agent_runs keeps per-pass outcome counts, never the flat
 * per-send ledger, so the delivery audit had no fleet read.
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
import { parseFleetCommsAgentSendsArgs, readFleetCommsAgentSends } from '../src/mcp/fleet-comms-agent-sends.js';
import { commsSends, type CommsSendsResult } from '../src/core/comms-agent/run.js';
import { appendSendLog, type SendLogEntry } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_sends';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp runs root holding a crafted `<root>/comms-agent/` store. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-sends-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function sendEntry(at: string, transport: SendLogEntry['transport'], recipient: string, credentialHandle: string | null = null): SendLogEntry {
  return { at, transport, recipient, credentialHandle, result: 'sent' };
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-sends-test', version: '1.0.0' });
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

describe('fleet_comms_agent_sends argument parsing', () => {
  it('parses the shared filter set into the commsSends filter', () => {
    expect(parseFleetCommsAgentSendsArgs({})).toEqual({});
    expect(parseFleetCommsAgentSendsArgs({
      transport: 'email', to: ' ada@example.com ', contains: 'example',
      since: '2026-01-01T00:00:00.000Z', before: '15m', limit: 5,
    })).toEqual({
      transport: 'email', to: 'ada@example.com', contains: 'example',
      since: Date.parse('2026-01-01T00:00:00.000Z'), before: expect.any(Number), limit: 5,
    });
  });

  it('rejects unknown keys and every malformed value before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { transport: 'pigeon' }, { to: '   ' }, { contains: '' },
      { since: 'bogus' }, { before: 12 }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { status: 'sent' }, { id: 'x' }, { class: 'owner' }, { from: 'a@b.c' }, { frame: 'devin' },
      { messageId: 'm-1' }, { extra: 1 },
    ]) expect(parseFleetCommsAgentSendsArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_sends reader', () => {
  it('hands the parsed filter and resolved runs root to the shared read', async () => {
    const seen: Array<{ dir: string; filter: unknown }> = [];
    const result = await readFleetCommsAgentSends(
      { transport: 'email', since: 1700000000000, limit: 3 },
      {
        runsDir: () => '/tmp/agent-runs',
        sends: (dir, filter) => {
          seen.push({ dir, filter });
          return Promise.resolve({
            ok: true as const, schema: 'comms-agent.sends.v1' as const,
            matched: 0, truncated: false, skipped: 0, sends: [],
          });
        },
      },
    );
    expect(seen).toEqual([{ dir: '/tmp/agent-runs', filter: { transport: 'email', since: 1700000000000, limit: 3 } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, schema: 'comms-agent.sends.v1', matched: 0, truncated: false, skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted journals page newest-first with the filters and window honesty', async () => {
    const root = runsDir();
    await appendSendLog(root, sendEntry('2026-01-01T00:00:00.000Z', 'email', 'ada@example.com', 'phm_test_handle'));
    await appendSendLog(root, sendEntry('2026-01-02T00:00:00.000Z', 'imessage', '+15551234567'));
    await appendSendLog(root, sendEntry('2026-01-03T00:00:00.000Z', 'email', 'grace@example.com'));
    // A damaged row could be a confirmed send: skipped names it, never silent.
    writeFileSync(join(root, 'comms-agent', 'send-log.jsonl'), '{ not json\n', { flag: 'a', mode: 0o600 });

    const sends = (filter = {}) => readFleetCommsAgentSends(filter, {
      runsDir: () => root,
      sends: (dir, f) => commsSends(dir, f),
    });

    const all = await sends();
    expect(all).toMatchObject({
      schemaVersion: 1, ok: true, schema: 'comms-agent.sends.v1',
      matched: 3, truncated: false, skipped: 1,
    });
    const rows = (all as { sends: Array<{ at: string; transport: string; recipient: string; result: string }> }).sends;
    // Newest first; each entry is the send's own routing fields — never
    // the stored credentialHandle.
    expect(rows.map(row => row.at)).toEqual([
      '2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ]);
    expect(rows[0]).toMatchObject({ transport: 'email', recipient: 'grace@example.com', result: 'sent' });
    expect(JSON.stringify(all)).not.toContain('phm_test_handle');
    expect(JSON.stringify(all)).not.toContain('credentialHandle');

    // transport/to/contains narrow the page under the shared rules.
    const emailOnly = await sends({ transport: 'email' });
    expect(emailOnly).toMatchObject({ matched: 2, truncated: false });
    const exact = await sends({ to: 'ada@example.com' });
    expect((exact as { sends: Array<{ at: string }> }).sends.map(row => row.at)).toEqual(['2026-01-01T00:00:00.000Z']);
    const partial = await sends({ contains: 'EXAMPLE' });
    expect(partial).toMatchObject({ matched: 2 });

    // limit clips the page while matched keeps the true filtered total.
    const clipped = await sends({ limit: 2 });
    expect(clipped).toMatchObject({ matched: 3, truncated: true });
    expect((clipped as { sends: unknown[] }).sends).toHaveLength(2);

    // since/before window on the send's at stamp under [since, before) —
    // the same rule the CLI's --since/--before applies, bounds as epoch ms.
    const windowed = await sends({
      since: Date.parse('2026-01-02T00:00:00.000Z'),
      before: Date.parse('2026-01-03T00:00:00.000Z'),
    });
    expect(windowed).toMatchObject({ matched: 1, truncated: false });
    expect((windowed as { sends: Array<{ at: string }> }).sends.map(row => row.at)).toEqual(['2026-01-02T00:00:00.000Z']);
  });

  it('reports an absent log as an honest empty page', async () => {
    const root = runsDir();
    const result = await readFleetCommsAgentSends({}, {
      runsDir: () => root,
      sends: (dir, f) => commsSends(dir, f),
    });
    expect(result).toMatchObject({ ok: true, schema: 'comms-agent.sends.v1', matched: 0, skipped: 0 });
    expect((result as { sends: unknown[] }).sends).toEqual([]);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentSends(
      {},
      {
        runsDir: () => '/tmp/agent-runs',
        sends: () => Promise.reject(new Error('fake private exception /secret/path')),
      },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-sends-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_sends over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const result: CommsSendsResult = {
      ok: true,
      schema: 'comms-agent.sends.v1',
      matched: 1, truncated: false, skipped: 0,
      sends: [{ at: '2026-01-03T00:00:00.000Z', transport: 'email', recipient: 'ada@example.com', result: 'sent' }],
    };
    const client = await connect({
      commsAgentSends: filter => readFleetCommsAgentSends(filter, { sends: () => Promise.resolve(result) }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: {
        transport: { type: 'string' }, to: { type: 'string' }, contains: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' }, limit: { type: 'integer' },
      },
      additionalProperties: false,
    });
    const { parsed } = await call(client, { transport: 'email', since: '2026-01-01T00:00:00.000Z', limit: 10 });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject({
      ok: true, schema: 'comms-agent.sends.v1', matched: 1, truncated: false, skipped: 0,
    });
    const sends = (parsed as { sends: Array<{ at: string; transport: string; recipient: string }> }).sends;
    expect(sends.map(row => row.at)).toEqual(['2026-01-03T00:00:00.000Z']);
    // The server's uniform private-text scrub redacts the recipient
    // address exactly as every other fleet read serializes private text.
    expect(sends[0]!.recipient).not.toContain('ada@example.com');
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { transport: 'pigeon' })).rejects.toThrow();
    await expect(call(client, { since: 'bogus' })).rejects.toThrow();
    await expect(call(client, { limit: 0 })).rejects.toThrow();
    await expect(call(client, { status: 'sent' })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentSends: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_sends` \|/m);
  });
});
