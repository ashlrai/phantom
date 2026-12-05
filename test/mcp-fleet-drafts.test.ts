/**
 * fleet_drafts: the cos drafts-store read over the isolated fleet MCP
 * server — the same listDrafts projection `phm drafts list --json`
 * prints: every outbound email draft's decision state (pending,
 * approved, rejected) with metadata-only rows — never the body, matching
 * the CLI list contract — plus `total`/`matched` counts from one read.
 * fleet_comms_inbox's drafts source flattens only pending drafts into
 * ranked items, fleet_comms_agent_status reports only the pending count
 * and the native ashlr_comms_agent_drafts tool covers the comms-agent
 * reply store, not this one; none answers "which outbound drafts exist,
 * what is each one's decision state and when was it decided".
 *
 * Hermetic: injected readers and crafted stores under temp dirs — never
 * the real home, runs dir or drafts store.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetDraftsArgs, readFleetDrafts, type FleetDraftSummary } from '../src/mcp/fleet-drafts.js';
import { approveDraft, createDraft, rejectDraft, type Draft } from '../src/core/cos/drafts.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_drafts';
const ID = 'd-0123456789abcdef';

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-drafts-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'fleet-drafts-test', version: '1.0.0' });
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

const draft = (over: Partial<Draft> = {}): Draft => ({
  id: ID, status: 'pending', channel: 'email',
  to: 'someone@example.invalid', subject: 'Subject', body: 'Body text',
  source: 'outbox-1.eml', digest: 'a'.repeat(64),
  createdAt: '2026-11-01T00:00:00.000Z', ...over,
});

describe('fleet_drafts argument parsing', () => {
  it('accepts an empty object and each optional filter', () => {
    expect(parseFleetDraftsArgs({})).toEqual({});
    expect(parseFleetDraftsArgs({ status: 'pending' })).toEqual({ status: 'pending' });
    expect(parseFleetDraftsArgs({ status: 'approved' })).toEqual({ status: 'approved' });
    expect(parseFleetDraftsArgs({ status: 'rejected' })).toEqual({ status: 'rejected' });
    expect(parseFleetDraftsArgs({ id: ID })).toEqual({ id: ID });
    expect(parseFleetDraftsArgs({ status: 'pending', id: ID })).toEqual({ status: 'pending', id: ID });
  });

  it('rejects unknown keys, caller roots and malformed values before any read', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/x' }, { dir: '/tmp/x' }, { limit: 1 }, { json: true },
      { apply: true }, { approve: true }, { send: true },
      { status: 'sent' }, { status: 'all' }, { status: 1 }, { status: null }, { status: true },
      { id: 'x' }, { id: 'd-0123' }, { id: 'd-0123456789abcde' }, { id: 'd-0123456789abcdef0' },
      { id: 'D-0123456789ABCDEF' }, { id: 'd-0123456789abcdeg' }, { id: 42 }, { id: null },
      { status: 'pending', extra: 1 },
    ]) expect(parseFleetDraftsArgs(bad)).toBeNull();
  });
});

describe('fleet_drafts reader', () => {
  it('spreads the store read beside the envelope metadata, rows without body', async () => {
    const list = async () => [draft(), draft({ id: 'd-fedcba9876543210', status: 'approved', decidedAt: '2026-11-02T00:00:00.000Z' })];
    const result = await readFleetDrafts({}, { list, now: () => new Date('2026-11-03T00:00:00.000Z') });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'ok', total: 2, matched: 2,
      generatedAt: '2026-11-03T00:00:00.000Z',
    });
    if (result.status !== 'ok') throw new Error('drafts read reported unavailable');
    expect(result.drafts).toHaveLength(2);
    for (const row of result.drafts) {
      expect(row).not.toHaveProperty('body');
      expect(row.digest).toBe(`sha256:${'a'.repeat(24)}`);
    }
    expect(result.drafts[1]).toMatchObject({ id: 'd-fedcba9876543210', status: 'approved', decidedAt: '2026-11-02T00:00:00.000Z' });
  });

  it('filters by status and id conjunctively with honest counts', async () => {
    const rows = [
      draft(),
      draft({ id: 'd-1111111111111111', status: 'approved' }),
      draft({ id: 'd-2222222222222222', status: 'rejected' }),
    ];
    const list = async () => rows;
    const pending = await readFleetDrafts({ status: 'pending' }, { list });
    expect(pending).toMatchObject({ status: 'ok', total: 3, matched: 1 });
    if (pending.status === 'ok') expect(pending.drafts.map(d => d.id)).toEqual([ID]);
    const one = await readFleetDrafts({ id: 'd-2222222222222222' }, { list });
    expect(one).toMatchObject({ status: 'ok', total: 3, matched: 1 });
    if (one.status === 'ok') expect(one.drafts[0]).toMatchObject({ status: 'rejected' });
    const both = await readFleetDrafts({ status: 'approved', id: 'd-2222222222222222' }, { list });
    expect(both).toMatchObject({ status: 'ok', total: 3, matched: 0, drafts: [] });
    const none = await readFleetDrafts({ id: 'd-ffffffffffffffff' }, { list });
    expect(none).toMatchObject({ status: 'ok', total: 3, matched: 0, drafts: [] });
  });

  it('reads a real store: pending, approved and rejected drafts with decidedAt', async () => {
    const runsDir = tempRoot();
    const make = (n: number) => createDraft(
      { to: `someone${n}@example.invalid`, subject: `Subject ${n}`, body: `Body ${n}`, source: `outbox-${n}.eml` },
      runsDir, () => new Date(Date.UTC(2026, 10, n)),
    );
    const a = await make(1);
    const b = await make(2);
    const c = await make(3);
    await approveDraft(a.id, { runsDir, now: () => new Date(Date.UTC(2026, 10, 4)) });
    await rejectDraft(b.id, { runsDir, now: () => new Date(Date.UTC(2026, 10, 5)) });

    const all = await readFleetDrafts({}, { runsDir });
    expect(all).toMatchObject({ status: 'ok', total: 3, matched: 3 });
    if (all.status !== 'ok') throw new Error('drafts read reported unavailable');
    const byId = new Map(all.drafts.map(d => [d.id, d]));
    expect(byId.get(a.id)).toMatchObject({ status: 'approved', decidedAt: '2026-11-04T00:00:00.000Z' });
    expect(byId.get(b.id)).toMatchObject({ status: 'rejected', decidedAt: '2026-11-05T00:00:00.000Z' });
    expect(byId.get(c.id)).toMatchObject({ status: 'pending' });
    expect(byId.get(c.id)).not.toHaveProperty('decidedAt');
    for (const row of all.drafts) expect(row).not.toHaveProperty('body');
    // Digests are the sha256:-labeled 96-bit prefix so the content binding survives every wire scrubber.
    for (const row of all.drafts) expect(row.digest).toMatch(/^sha256:[0-9a-f]{24}$/);

    const pending = await readFleetDrafts({ status: 'pending' }, { runsDir });
    expect(pending).toMatchObject({ status: 'ok', total: 3, matched: 1 });
    if (pending.status === 'ok') expect(pending.drafts[0]!.id).toBe(c.id);
    const shown = await readFleetDrafts({ id: c.id }, { runsDir });
    expect(shown).toMatchObject({ status: 'ok', total: 3, matched: 1 });
  });

  it('keeps verified records only when the store carries damaged lines', async () => {
    const runsDir = tempRoot();
    await createDraft(
      { to: 'someone@example.invalid', subject: 'Subject', body: 'Body', source: 'outbox-1.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 1)),
    );
    const file = join(runsDir, 'drafts', 'drafts.jsonl');
    appendFileSync(file, 'not-json\n');
    appendFileSync(file, `${JSON.stringify(draft({ digest: 'b'.repeat(64) }))}\n`); // digest mismatch: dropped
    const result = await readFleetDrafts({}, { runsDir });
    expect(result).toMatchObject({ status: 'ok', total: 1, matched: 1 });
  });

  it('reports a verified-empty read for an absent store', async () => {
    const result = await readFleetDrafts({}, { runsDir: tempRoot() });
    expect(result).toMatchObject({ status: 'ok', total: 0, matched: 0, drafts: [] });
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetDrafts({}, {
      list: () => Promise.reject(new Error('fake private exception /secret/path')),
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'drafts-store-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_drafts over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const { body: _body, digest, ...rest } = draft();
    const rows: FleetDraftSummary[] = [{ ...rest, digest: `sha256:${digest.slice(0, 24)}` }];
    const client = await connect({
      drafts: async () => ({
        schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
        generatedAt: '2026-11-03T00:00:00.000Z', status: 'ok' as const, total: 1, matched: 1, drafts: rows,
      }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: {
        status: { enum: ['pending', 'approved', 'rejected'] },
        id: { pattern: '^d-[0-9a-f]{16}$' },
      },
      additionalProperties: false,
    });
    const { parsed } = await call(client, {});
    expect(parsed).toMatchObject({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none', status: 'ok', total: 1, matched: 1 });
    const drafts = parsed.drafts as Array<Record<string, unknown>>;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).not.toHaveProperty('body');
    expect(drafts[0]!.digest).toBe(`sha256:${'a'.repeat(24)}`);
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { status: 'bogus' })).rejects.toThrow();
    await expect(call(client, { id: 'not-an-id' })).rejects.toThrow();
  });

  it('serves a real store with the wire scrub: recipient redacted, digest labeled', async () => {
    const runsDir = tempRoot();
    const made = await createDraft(
      { to: 'someone@example.invalid', subject: 'Quarterly hello', body: 'Body text', source: 'outbox-1.eml' },
      runsDir, () => new Date(Date.UTC(2026, 10, 1)),
    );
    const client = await connect({ drafts: args => readFleetDrafts(args, { runsDir }) });
    const { parsed } = await call(client, { status: 'pending' });
    expect(parsed).toMatchObject({ status: 'ok', total: 1, matched: 1 });
    const row = (parsed.drafts as Array<Record<string, unknown>>)[0]!;
    expect(row.id).toBe(made.id);
    expect(row.status).toBe('pending');
    expect(row.channel).toBe('email');
    // The uniform private-text scrub redacts the recipient address on the
    // wire — the same posture fleet_comms_inbox's draft titles keep.
    expect(row.to).toBe('[REDACTED]');
    expect(row.subject).toBe('Quarterly hello');
    // The sha256: label keeps the content binding readable through the scrub.
    expect(row.digest).toBe(`sha256:${made.digest.slice(0, 24)}`);
    expect(row).not.toHaveProperty('body');
    expect(typeof row.createdAt).toBe('string');
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({
      drafts: async () => { throw new Error('secret-shaped detail /tmp/x'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_drafts` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_drafts` \|/m);
  });
});
