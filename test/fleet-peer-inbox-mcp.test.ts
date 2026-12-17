import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseAgentBusPeerInboxArgs, type AgentBusPeerInboxResult,
} from '../src/core/agents/bus-peer-inbox-mcp.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const FLEET_TOOL = 'fleet_peer_inbox';
const PEER_AT = 1_800_000_000_000;
const LIVE_MS = 86_400_000;

const connections: Client[] = [];
let home: string;
let fleetRoot: string;
let agentnetDir: string;
let peerClient: Client | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-peer-inbox-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.spyOn(Date, 'now').mockReturnValue(PEER_AT);
  peerClient = undefined;
  fleetRoot = join(home, '.ashlr', 'fleet');
  agentnetDir = join(home, '.ashlr', 'agentnet');
});
afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'fleet-peer-inbox-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: FLEET_TOOL, arguments: args });
  expect(result.isError).toBeUndefined();
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text) as AgentBusPeerInboxResult;
}

const peerId = (n: number) => `peer-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const queueId = (c: string) => `peer-work-${c.repeat(32)}`;
const receiptId = (c: string) => `pw-${c.repeat(32)}`;

function register(...handles: string[]): void {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
  }
}

function writeBindings(peers: Array<Record<string, unknown>>): void {
  mkdirSync(agentnetDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(agentnetDir, 'bindings.json'), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
}

const liveBinding = (over: Record<string, unknown> = {}) => ({
  callsign: 'agent1', lane: 'atlas', sessionId: 'session-1',
  sessionHash: 'a'.repeat(64), expiresAt: PEER_AT + LIVE_MS,
  teamId: 'TTEAM', userId: 'UAGENT1', botId: 'BAGENT1', topic: 'mesh', ...over });

function postPeerMail(input: {
  id: string; from?: string; to?: string; text?: string; at?: number;
  admit?: boolean; body?: BusEnvelope['body']; priority?: BusEnvelope['priority'];
}): void {
  const at = input.at ?? PEER_AT;
  const from = input.from ?? 'agent0', to = input.to ?? 'agent1';
  const envelope: BusEnvelope = { id: input.id, from, to,
    priority: input.priority ?? 'P2', ttl: LIVE_MS,
    body: input.body ?? { kind: 'peer.message', peer: { fromAgent: from, toAgent: to,
      kind: 'task', text: input.text ?? 'peer mail', refs: [], threadId: input.id,
      origin: input.id, hopCount: 1 } } };
  if (input.admit !== false) {
    const digest = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
    const directory = join(fleetRoot, 'agentnet');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'coordination.json');
    const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown[] : [];
    rows.push({ id: input.id, fromAgent: from, target: to, origin: input.id, hopCount: 1,
      threadId: input.id, at, digest });
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
  }
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

const workResultReceipt = (over: Record<string, unknown> = {}) => ({
  kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: `queue:${queueId('a')}`,
  queueId: queueId('a'), receiptId: receiptId('b'), outcome: 'complete',
  peer: 'agent1', consumer: 'agent0', digest: 'c'.repeat(64),
  at: PEER_AT, sent: 'complete', ...over });

function writeJournal(receipts: unknown[]): void {
  const directory = join(fleetRoot, 'agentnet');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, 'work-dispatch.json'),
    JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
}

async function read(args: Record<string, unknown> = {}): Promise<AgentBusPeerInboxResult> {
  peerClient ??= await connect();
  return call(peerClient, { agent: 'atlas', ...args });
}

describe('fleet_peer_inbox argument parsing', () => {
  it('accepts the page bounds, matched flag and the full peers read filter set', () => {
    expect(parseAgentBusPeerInboxArgs({ agent: 'atlas' }))
      .toMatchObject({ agent: 'atlas', after: 0, limit: 50, matched: false });
    const parsed = parseAgentBusPeerInboxArgs({
      agent: 'atlas', after: 10, limit: 100, matched: true,
      from: 'agent0', excludeFrom: 'agent7', to: 'agent1', with: 'agent7',
      since: '2h', before: '1h', contains: 'needle', id: 'env-1',
      kind: 'peer.message', bodyKind: 'peer.message', priority: 'P1',
      peerKind: 'task', thread: 'conv-1', replyTo: 'env-0', job: 'RQ-1',
      result: 'complete', repo: 'a/b', key: 'repo:a/b',
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.filters).toMatchObject({
      from: 'agent0', excludeFrom: 'agent7', to: 'agent1', with: 'agent7',
      since: '2h', before: '1h', contains: 'needle', id: 'env-1',
      kind: 'peer.message', bodyKind: 'peer.message', priority: 'P1',
      peerKind: 'task', thread: 'conv-1', replyTo: 'env-0', job: 'RQ-1',
      result: 'complete', repo: 'a/b', key: 'repo:a/b',
    });
  });

  it('rejects a missing or malformed agent ref', () => {
    for (const value of [undefined, null, 5, true, '', 'has space', 'x'.repeat(129)]) {
      expect(parseAgentBusPeerInboxArgs(value === undefined ? {} : { agent: value }),
        JSON.stringify(value)).toBeNull();
    }
  });

  it('rejects caller roots, runs dirs, clocks, sessions and unknown keys', () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'busRoot',
      'session', 'sessionId', 'sessionToken', 'extra']) {
      expect(parseAgentBusPeerInboxArgs({ agent: 'atlas', [key]: '/tmp/evil' }), key).toBeNull();
    }
  });

  it('rejects malformed page bounds and filter values before any store read', () => {
    for (const extra of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { from: 5 }, { from: '' }, { from: 'has space' }, { excludeFrom: null },
      { to: 'has space' }, { to: '' }, { with: 'has space' }, { with: '' },
      { with: 'agent0' }, // `with` requires `to` — the shared pairwise refusal
      { kind: 'has space' }, { kind: '' }, { bodyKind: 'has space' }, { bodyKind: 5 },
      { kind: 'note', bodyKind: 'peer.message' }, // the two spellings must agree
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 },
      { peerKind: 'bogus' }, { peerKind: 'TASK' }, { peerKind: '' },
      { result: 'bogus' }, { result: 'released' }, { result: '' }, { result: 5 },
      { thread: 'has space' }, { thread: '' }, { replyTo: 'has space' }, { replyTo: 5 },
      { job: 'has space' }, { job: '' }, { id: 'has space' }, { id: '' },
      { key: 'not-a-key' }, { key: 'repo:' }, { key: 'queue:' }, { key: '' }, { key: 5 }, { key: null },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      expect(parseAgentBusPeerInboxArgs({ agent: 'atlas', ...extra }),
        JSON.stringify(extra)).toBeNull();
    }
  });
});

describe('fleet_peer_inbox persisted reads', () => {
  it('serves scrubbed admitted envelopes with callsigns and store coverage', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    postPeerMail({ id: peerId(1), text: 'please review the parser with alice@example.com', at: PEER_AT - 1_000 });
    // On the bus and addressed to agent1 but carrying no admission proof.
    postPeerMail({ id: peerId(2), text: 'unproven mail', admit: false });
    // Admitted for a callsign this agent does not denote: never listed.
    postPeerMail({ id: peerId(3), to: 'agent2', text: 'for another peer' });

    const page = await read();
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('unreachable');
    expect(page.agent).toBe('atlas');
    expect(page.callsigns).toEqual(['agent1']);
    expect(page.coordination).toBe('available');
    expect(page.workResults).toBe('missing');
    expect(page.bus).toBe('available');
    expect(page.skipped).toBe(0);
    expect(page.messages).toHaveLength(1);
    const row = page.messages[0]!;
    expect(row.cursor).toBeGreaterThan(0);
    expect(row.receivedAt).toBe(PEER_AT - 1_000);
    expect(row.admittedFor).toEqual(['agent1']);
    expect(row.envelope.id).toBe(peerId(1));
    expect(JSON.stringify(row.envelope.body)).not.toContain('alice@example.com');
    // The emitted envelope carries the remaining TTL — never a renewed one.
    expect(row.envelope.ttl).toBe(LIVE_MS - 1_000);
    expect(typeof page.nextCursor).toBe('number');
    expect('matched' in page).toBe(false);
  });

  it('answers a verified-empty page for an agent denoting no live callsign', async () => {
    register('atlas', 'nova');
    // No bindings file at all is a verified-empty peer plane.
    const absent = await read();
    expect(absent).toMatchObject({ status: 'ok', agent: 'atlas', callsigns: [],
      messages: [], nextCursor: 0 });

    // A registered agent no live binding denotes is equally verified-empty,
    // and `matched` reports a proven 0, never an unknown.
    writeBindings([liveBinding({ expiresAt: PEER_AT })]);
    postPeerMail({ id: peerId(4), text: 'expired binding mail' });
    const empty = await read({ agent: 'nova', matched: true });
    expect(empty).toMatchObject({ status: 'ok', callsigns: [], messages: [],
      nextCursor: 0, matched: 0, omitted: 0 });
    // An unregistered ref keeps exact-label matching — 'ghost' names no
    // binding lane or callsign, so the scope is still verified-empty.
    const ghost = await read({ agent: 'ghost' });
    expect(ghost).toMatchObject({ status: 'ok', callsigns: [], messages: [] });
  });

  it('admits work.result mail through the dispatch journal and degrades honestly when it is unreadable', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    const receipt = workResultReceipt();
    writeJournal([receipt]);
    const body = { kind: 'work.result', jobId: receipt.jobId, claimKey: receipt.claimKey,
      queueId: receipt.queueId, receiptId: receipt.receiptId, outcome: receipt.outcome };
    postPeerMail({ id: `${receipt.receiptId}-complete`, body, admit: false });
    // Ledger-admitted peer mail rides the same page beside it.
    postPeerMail({ id: peerId(20), text: 'alongside the result' });

    const page = await read({ agent: 'atlas', matched: true });
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('unreachable');
    expect(page.workResults).toBe('available');
    const resultId = `${receipt.receiptId}-complete`;
    expect(page.messages.map(row => row.envelope.id)).toEqual([resultId, peerId(20)]);
    const result = page.messages[0]!;
    expect(result.admittedFor).toEqual(['agent1']);
    expect(result.envelope.body).toMatchObject({ kind: 'work.result', outcome: 'complete' });
    expect(page.matched).toBe(2);
    expect(page.omitted).toBe(0);

    // An unreadable journal proves only the work.result half: the
    // ledger-admitted page still serves, coverage names the gap and the
    // matched count reports null — never an undercount passed off as total.
    writeFileSync(join(fleetRoot, 'agentnet', 'work-dispatch.json'), '{not json', { mode: 0o600 });
    const degraded = await read({ agent: 'atlas', matched: true });
    expect(degraded.status).toBe('ok');
    if (degraded.status !== 'ok') throw new Error('unreachable');
    expect(degraded.workResults).toBe('unavailable');
    expect(degraded.messages.map(row => row.envelope.id)).toEqual([peerId(20)]);
    expect(degraded.matched).toBeNull();
    expect(degraded.omitted).toBeNull();
  });

  it('pages with after/limit and reports matched/omitted only when asked', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    for (const n of [30, 31, 32]) {
      postPeerMail({ id: peerId(n), text: `page post ${n}`, at: PEER_AT - (40 - n) });
    }
    postPeerMail({ id: peerId(33), text: 'outside the filter', at: PEER_AT });

    const plain = await read({ limit: 2, contains: 'page post' });
    expect(plain.status).toBe('ok');
    if (plain.status !== 'ok') throw new Error('unreachable');
    expect(plain.messages).toHaveLength(2);
    expect('matched' in plain).toBe(false);

    const counted = await read({ limit: 2, matched: true, contains: 'page post' });
    expect(counted.status).toBe('ok');
    if (counted.status !== 'ok') throw new Error('unreachable');
    expect(counted.matched).toBe(3);
    expect(counted.omitted).toBe(1);
    // Under matched nextCursor is the newest shown row's cursor, never the
    // store's end — resuming there reaches the unshown match.
    const shown = counted.messages.map(row => row.cursor);
    expect(counted.nextCursor).toBe(Math.max(...shown));

    const rest = await read({ after: counted.nextCursor, contains: 'page post' });
    expect(rest.status).toBe('ok');
    if (rest.status !== 'ok') throw new Error('unreachable');
    expect(rest.messages.map(row => row.envelope.id)).toEqual([peerId(32)]);
  });

  it('reports each store\'s own failure — never an invented empty page', async () => {
    register('atlas');
    // An unreadable bindings file proves nothing about enrollment.
    mkdirSync(agentnetDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir, 'bindings.json'), '{not json', { mode: 0o600 });
    expect(await read()).toMatchObject({ status: 'unavailable',
      reason: 'peer-bindings-unavailable' });
    rmSync(join(agentnetDir, 'bindings.json'), { force: true });

    // An unreadable coordination ledger leaves every non-work.result
    // admission unprovable — the whole read fails unavailable.
    writeBindings([liveBinding()]);
    postPeerMail({ id: peerId(40), text: 'ledger mail' });
    writeFileSync(join(fleetRoot, 'agentnet', 'coordination.json'), '{not json', { mode: 0o600 });
    expect(await read()).toMatchObject({ status: 'unavailable',
      reason: 'peer-ledger-unavailable', coordination: 'unavailable' });
  });
});

describe('fleet_peer_inbox MCP tool', () => {
  it('is advertised read-only in the catalog order with the shared grammar', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === FLEET_TOOL);
    expect(tool).toBeDefined();
    expect(tool!.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool!.description).toContain('peers read');
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
      properties: {
        agent: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        to: { type: 'string' }, with: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        id: { type: 'string' }, kind: { type: 'string' }, bodyKind: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        peerKind: { enum: ['task', 'review', 'handoff', 'query', 'social'] },
        thread: { type: 'string' }, replyTo: { type: 'string' }, job: { type: 'string' },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        repo: { type: 'string' }, key: { type: 'string' },
      },
    });
  });

  it.each([
    [{}], // agent is required
    [{ agent: 'has space' }], [{ agent: '' }], [{ agent: 5 }], [{ agent: null }],
    [{ agent: 'atlas', root: '/tmp/fake-root' }], [{ agent: 'atlas', path: '/tmp/x' }],
    [{ agent: 'atlas', cwd: '/tmp' }], [{ agent: 'atlas', runsDir: '/tmp/x' }],
    [{ agent: 'atlas', now: 1 }], [{ agent: 'atlas', session: 'x' }],
    [{ agent: 'atlas', extra: 1 }],
    [{ agent: 'atlas', after: -1 }], [{ agent: 'atlas', after: '3' }],
    [{ agent: 'atlas', limit: 0 }], [{ agent: 'atlas', limit: 101 }], [{ agent: 'atlas', limit: '5' }],
    [{ agent: 'atlas', matched: 'yes' }],
    [{ agent: 'atlas', with: 'agent0' }], // `with` requires `to`
    [{ agent: 'atlas', kind: 'note', bodyKind: 'peer.message' }],
    [{ agent: 'atlas', priority: 'P9' }], [{ agent: 'atlas', peerKind: 'bogus' }],
    [{ agent: 'atlas', result: 'released' }], [{ agent: 'atlas', key: 'not-a-key' }],
    [{ agent: 'atlas', repo: 'not-a-repo' }],
    [{ agent: 'atlas', since: 'bogus' }], [{ agent: 'atlas', contains: '' }],
  ])('rejects invalid arguments before invoking the reader: %j', async toolArgs => {
    const peerInbox = vi.fn();
    const client = await connect({ peerInbox });
    await expect(client.callTool({ name: FLEET_TOOL, arguments: toolArgs }))
      .rejects.toMatchObject({ code: -32602 });
    expect(peerInbox).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed args and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      status: 'ok', agent: 'atlas', callsigns: ['agent1'],
      coordination: 'available', workResults: 'missing', bus: 'available', skipped: 0,
      messages: [{ cursor: 7, receivedAt: PEER_AT, admittedFor: ['agent1'],
        envelope: { id: 'peer-1', from: 'agent0', to: 'agent1', priority: 'P2', ttl: 1000, body: null } }],
      nextCursor: 7,
    };
    const peerInbox = vi.fn(async () => payload);
    const client = await connect({ peerInbox });
    const parsed = await call(client, {
      agent: 'atlas', after: 3, limit: 10, matched: true,
      from: 'agent0', to: 'agent1', with: 'agent7', contains: 'needle',
    });
    expect(peerInbox).toHaveBeenCalledWith({
      agent: 'atlas', after: 3, limit: 10, matched: true,
      filters: expect.objectContaining({
        from: 'agent0', to: 'agent1', with: 'agent7', contains: 'needle',
      }),
    });
    expect(parsed).toEqual(payload);
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      peerInbox: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: FLEET_TOOL, arguments: { agent: 'atlas' } });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in both MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_peer_inbox` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_peer_inbox` \|/m);
  });
});
