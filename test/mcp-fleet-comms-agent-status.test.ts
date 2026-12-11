/**
 * fleet_comms_agent_status: the Comms role's status read over the isolated
 * fleet MCP server — the same commsStatus projection `phm comms-agent
 * status --json` and the native `ashlr_comms_agent_status` tool serve:
 * kill/pause verdicts, pending inbox/draft/send/notice/archive depths,
 * registered channel adapters, the standing-approvals trust verdict
 * (counts only —
 * handles never leave the file), the last completed pass and per-store
 * skipped coverage. fleet_comms_status reports the owner-thread reply
 * path, fleet_comms_health the transport poller and fleet_comms_inbox's
 * comms-mail/drafts sources name pending counts; none answers "is the
 * Comms role completing passes and is its owner file trusted" in one
 * call.
 *
 * Hermetic: injected readers and crafted comms-agent stores under temp
 * dirs — never the real home, runs dir, standing-approvals file or
 * channel adapters.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetCommsAgentStatusArgs, readFleetCommsAgentStatus } from '../src/mcp/fleet-comms-agent-status.js';
import { commsStatus } from '../src/core/comms-agent/run.js';
import type { OwnerApprovals } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_status';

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

/** A temp runs root holding a crafted `<root>/comms-agent/` store set. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-status-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function writeStore(root: string, name: string, lines: readonly string[]): void {
  writeFileSync(join(root, 'comms-agent', name), `${lines.join('\n')}\n`);
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-status-test', version: '1.0.0' });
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

describe('fleet_comms_agent_status argument parsing', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseFleetCommsAgentStatusArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/x' }, { dir: '/tmp/x' }, { configDir: '/tmp/x' }, { limit: 1 },
      { lanes: 'claude' }, { extra: 1 }, { json: true },
    ]) expect(parseFleetCommsAgentStatusArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_status reader', () => {
  it('spreads the shared projection beside the envelope metadata', async () => {
    const status = {
      ok: true as const,
      schema: 'comms-agent.status.v1' as const,
      role: { id: 'comms' },
      kill: 'inactive' as const,
      paused: false,
      inbox: 3,
      drafts: 1,
      sendsLogged: 2,
      ownerNotices: 1,
      archived: 4,
      adapters: ['bus'],
      standingApprovals: { accepted: true, reason: 'ok' as const, approvalCount: 1, ownerCount: 1 },
      lastRun: { source: 'missing' as const, run: null },
      skipped: { drafts: 0, sendLog: 0, runJournal: 0, ownerNotices: 0, archive: 0 },
    };
    const seen: string[] = [];
    const result = await readFleetCommsAgentStatus({
      runsDir: () => '/tmp/agent-runs',
      status: dir => { seen.push(dir); return Promise.resolve(status as never); },
    });
    expect(seen).toEqual(['/tmp/agent-runs']);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ...status,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted stores report verified counts and the last pass', async () => {
    const root = runsDir();
    writeFileSync(join(root, 'comms-agent', 'inbox.json'), `${JSON.stringify({
      messages: [
        { id: 'm-1', transport: 'email', from: 'owner@example.com', subject: 'Hello', body: 'Hi there' },
        { id: 'm-2', transport: 'imessage', from: 'person@example.com', subject: 'Question', body: 'Can you check?', receivedAt: '2026-11-22T11:00:00.000Z' },
      ],
    }, null, 2)}\n`);
    writeStore(root, 'drafts.jsonl', [
      JSON.stringify({ id: 'd-1', status: 'pending', transport: 'email', recipient: 'person@example.com', subject: 'Re: Question', body: 'Draft reply.', messageId: 'm-2', createdAt: '2026-11-22T12:05:00.000Z' }),
      '{"broken":',
    ]);
    writeStore(root, 'send-log.jsonl', [
      JSON.stringify({ at: '2026-11-22T12:06:00.000Z', transport: 'email', recipient: 'known@example.com', credentialHandle: 'phm_mail_token', result: 'sent' }),
      'not json',
    ]);
    writeStore(root, 'runs.jsonl', [
      JSON.stringify({
        at: '2026-11-22T12:07:00.000Z', schema: 'comms-agent.run.v1', lane: 'claude', laneReason: 'router picked claude',
        triage: { kept: 2, archived: 0, drafted: 1, deleted: 0 },
        sends: [
          { transport: 'email', recipient: 'known@example.com', status: 'sent', reason: 'delivered' },
          { transport: 'imessage', recipient: 'person@example.com', status: 'drafted', reason: 'no approval' },
        ],
        summaries: [{ id: 'm-1', class: 'owner', summary: 'owner: Hello' }],
      }),
    ]);
    writeStore(root, 'owner-thread.jsonl', [
      JSON.stringify({ at: '2026-11-22T12:05:00.000Z', kind: 'draft', draftId: 'd-1', transport: 'email', recipient: 'person@example.com' }),
    ]);
    writeStore(root, 'archive.jsonl', [
      JSON.stringify({ id: 'm-archived', transport: 'email', from: 'bot@example.com', subject: 'Resolved notice', body: 'Filed away.' }),
      '{"torn":',
    ]);

    const result = await readFleetCommsAgentStatus({
      runsDir: () => root,
      status: dir => commsStatus(dir, { readApprovals: async () => APPROVALS }),
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, schema: 'comms-agent.status.v1',
      kill: 'inactive', paused: false,
      inbox: 2, drafts: 1, sendsLogged: 1, ownerNotices: 1, archived: 1,
      standingApprovals: { accepted: true, reason: 'ok', approvalCount: 1, ownerCount: 1 },
      skipped: { drafts: 1, sendLog: 1, runJournal: 0, ownerNotices: 0, archive: 1 },
    });
    if (!('ok' in result)) throw new Error('status read reported unavailable');
    expect(result.lastRun).toMatchObject({
      source: 'available',
      run: {
        at: '2026-11-22T12:07:00.000Z', lane: 'claude',
        kept: 2, archived: 0, drafted: 1,
        sendOutcomes: { sent: 1, drafted: 1, refused: 0 },
      },
    });
    // The verdict carries counts only: approval and owner handles never
    // leave the standing-approvals file into the projection.
    expect(JSON.stringify(result)).not.toContain('known@example.com');
    expect(JSON.stringify(result)).not.toContain('owner@example.com');
    expect(Array.isArray((result as { adapters?: unknown }).adapters)).toBe(true);
  });

  it('reports verified-empty stores and a missing run journal honestly', async () => {
    const root = runsDir();
    const result = await readFleetCommsAgentStatus({
      runsDir: () => root,
      status: dir => commsStatus(dir, { readApprovals: async () => APPROVALS }),
    });
    expect(result).toMatchObject({
      inbox: 0, drafts: 0, sendsLogged: 0, ownerNotices: 0, archived: 0,
      lastRun: { source: 'missing', run: null },
      skipped: { drafts: 0, sendLog: 0, runJournal: 0, ownerNotices: 0, archive: 0 },
    });
  });

  it('keeps an unreadable inbox unknown — null depth, never an empty inbox', async () => {
    const root = runsDir();
    writeFileSync(join(root, 'comms-agent', 'inbox.json'), '{not json');
    const result = await readFleetCommsAgentStatus({
      runsDir: () => root,
      status: dir => commsStatus(dir, { readApprovals: async () => APPROVALS }),
    });
    if (!('ok' in result)) throw new Error('status read reported unavailable');
    expect(result.inbox).toBeNull();
    expect(result.drafts).toBe(0);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentStatus({
      runsDir: () => '/tmp/agent-runs',
      status: () => Promise.reject(new Error('fake private exception /secret/path')),
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-status-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_status over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const status = {
      ok: true as const,
      schema: 'comms-agent.status.v1' as const,
      role: { id: 'comms', parentRole: 'leader' },
      kill: 'inactive' as const,
      paused: false,
      inbox: 0,
      drafts: 0,
      sendsLogged: 0,
      ownerNotices: 0,
      archived: 0,
      adapters: null,
      standingApprovals: null,
      lastRun: { source: 'missing' as const, run: null },
      skipped: { drafts: null, sendLog: null, runJournal: null, ownerNotices: null, archive: null },
    };
    const client = await connect({ commsAgentStatus: () => readFleetCommsAgentStatus({ status: () => Promise.resolve(status as never) }) });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({ properties: {}, additionalProperties: false });
    const { parsed } = await call(client, {});
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject(status);
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentStatus: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_status` \|/m);
  });
});
