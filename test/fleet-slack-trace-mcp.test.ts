/**
 * fleet_slack_trace: per-request Slack trace via the isolated fleet MCP
 * server, through the shared readSlackTraceView composition at
 * server-owned roots — the same document `phm fleet slack-trace --json`
 * prints. Hermetic: temp roots, fake ids, in-memory transports; rows are
 * ids and timestamps only, never message text, author ids, request ids or
 * paths, and `answered` is reply transport evidence, never delivery proof.
 */
import { fakeRequestId, replyKey } from './helpers/slack-causal.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import {
  parseFleetSlackTraceArgs, readFleetSlackTrace, type FleetSlackTraceDeps,
} from '../src/mcp/fleet-slack-trace.js';
import { recordSlackObservation, type SlackObservation } from '../src/core/agents/slack-journal.js';
import { readSlackTraceView } from '../src/core/comms/slack-trace-view.js';
import type { SlackTraceClaim } from '../src/core/comms/slack-trace-work-items.js';

const connections: Client[] = [];
const CH = 'C0FAKE0001';
const CH_B = 'C0FAKE0002';
const T1 = '1731000000.000100';
const T2 = '1731002000.000100';
const MSG1 = '1731000010.000100';
const MSG2 = '1731000020.000100';
const REPLY = '1731000050.000100';
const NOW = () => new Date('2025-11-07T18:00:00.000Z');
const AT1 = '2025-11-07T17:00:00.000Z';
const AT2 = '2025-11-07T17:01:00.000Z';
const DIGEST = 'a'.repeat(64);
const CLIENT = '11111111-1111-1111-1111-111111111111';

let root: string;

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  vi.restoreAllMocks();
});
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'fleet-slack-trace-mcp-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

async function connect(readers: Partial<Pick<FleetReaders, 'slackTrace'>> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...readers });
  const client = new Client({ name: 'slack-trace-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
const parse = (result: unknown) => JSON.parse(((result as { content: Array<{ text: string }> }).content)[0]!.text);
const realReader = (deps: FleetSlackTraceDeps): FleetReaders['slackTrace'] =>
  async input => readFleetSlackTrace(input, deps);

/** Temp runs/state roots wired through the real adapter and real view. */
function fixture() {
  const base = mkdtempSync(join(root, `fx-`));
  return { runsDir: join(base, 'runs'), stateRoot: join(base, 'state'), now: NOW };
}

const ingest = (deps: { runsDir: string }, at: string, messageTs: string, threadTs = T1,
  extra: Partial<SlackObservation> = {}) => {
  recordSlackObservation({ at, decision: 'ingested', channelId: CH, messageTs, threadTs,
    requestId: fakeRequestId(messageTs), bus: 'posted', authorId: 'UFAKE', ...extra },
    { runsDir: deps.runsDir });
};

function writeStore(stateRoot: string, rows: Array<{ channel: string; thread?: string; state: 'attempted' | 'sent'; ts?: string; for?: string }>): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const messages: Record<string, unknown> = {};
  rows.forEach(({ for: forMessage, ...row }, i) => {
    const key = forMessage === undefined ? String(i).padStart(64, '0') : replyKey(fakeRequestId(forMessage));
    messages[key] = { digest: DIGEST, clientId: CLIENT, expiresAt: 9e12, ...row };
  });
  writeFileSync(join(stateRoot, 'messages.json'), JSON.stringify({ version: 1, messages }), { mode: 0o600 });
}

/** Sorted relative file list plus contents — proves the read wrote nothing. */
function snapshot(dir: string): string {
  const walk = (d: string, prefix: string): string[] => readdirSync(d, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(join(d, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}:${readFileSync(join(d, e.name), 'utf8')}`]);
  return walk(dir, '').sort().join('\n');
}

const answeredFixture = () => {
  const deps = fixture();
  ingest(deps, AT1, MSG1);
  writeStore(deps.stateRoot, [{ channel: CH, thread: T1, state: 'sent', ts: REPLY, for: MSG1 }]);
  return deps;
};

describe('fleet_slack_trace over MCP', () => {
  it('is advertised read-only with optional thread, channelId, messageTs and workState', async () => {
    const tool = (await (await connect()).listTools()).tools.find(t => t.name === 'fleet_slack_trace');
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.inputSchema).toMatchObject({ additionalProperties: false });
    expect(tool?.inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(['channelId', 'messageTs', 'thread', 'workState']);
  });

  it('dispatches validated args to the injected reader', async () => {
    const reader = vi.fn(async (input: unknown) => ({ input }));
    const client = await connect({ slackTrace: reader });
    expect(parse(await client.callTool({ name: 'fleet_slack_trace', arguments: {} }))).toEqual({ input: {} });
    expect(parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { thread: T1, channelId: CH, workState: true } })))
      .toEqual({ input: { thread: T1, channelId: CH, workState: true } });
    expect(reader).toHaveBeenCalledTimes(2);
    expect(parseFleetSlackTraceArgs({})).toEqual({});
    expect(parseFleetSlackTraceArgs({ thread: T1, messageTs: MSG1, channelId: CH })).toEqual({ thread: T1, channelId: CH, messageTs: MSG1 });
  });

  it('returns the CLI --json trace document verbatim through the real view', async () => {
    const deps = answeredFixture();
    const client = await connect({ slackTrace: realReader(deps) });
    const result = await client.callTool({ name: 'fleet_slack_trace', arguments: {} });
    expect(result.isError).not.toBe(true);
    const out = parse(result);
    const expected = await readSlackTraceView({}, deps);
    expect(out).toEqual(expected.doc);
    expect(out).toMatchObject({
      asOf: NOW().toISOString(),
      sources: { journal: 'ok', sends: 'ok' },
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      scope: expect.stringContaining('does not prove current runtime reachability'),
      collectionScope: {},
    });
    expect(out.rows).toEqual([expect.objectContaining({
      channelId: CH, threadTs: T1, messageTs: MSG1, ingress: 'posted', outcome: 'answered', replyTs: REPLY,
    })]);
    const serialized = JSON.stringify(result);
    for (const forbidden of ['UFAKE', fakeRequestId(MSG1), DIGEST, CLIENT, root]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('applies the thread, channel and message post-filters and echoes collectionScope', async () => {
    const deps = fixture();
    ingest(deps, AT1, MSG1, T1);
    ingest(deps, AT2, MSG2, T2);
    ingest(deps, AT2, '1731000030.000100', T1, { channelId: CH_B });
    writeStore(deps.stateRoot, [{ channel: CH, thread: T1, state: 'sent', ts: REPLY, for: MSG1 }]);
    const client = await connect({ slackTrace: realReader(deps) });

    const all = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: {} }));
    expect(all.counts).toMatchObject({ total: 3 });
    expect(all.collectionScope).toEqual({});

    const scoped = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { thread: T1, channelId: CH } }));
    expect(scoped.collectionScope).toEqual({ thread: T1, channelId: CH });
    expect(scoped.rows).toHaveLength(1);
    expect(scoped.rows[0]).toMatchObject({ messageTs: MSG1, outcome: 'answered' });
    expect(scoped.counts).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });

    const one = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { thread: T1, channelId: CH, messageTs: MSG1 } }));
    expect(one.collectionScope).toEqual({ thread: T1, channelId: CH, messageTs: MSG1 });
    expect(one.rows).toHaveLength(1);

    // Decimal-tolerant message compare, the CLI --message rule.
    const decimal = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { thread: T1, channelId: CH, messageTs: '1731000010.0001' } }));
    expect(decimal.rows).toHaveLength(1);
    expect(decimal.rows[0].messageTs).toBe(MSG1);
  });

  it('workState adds the per-row reporting state and claimSources verdicts', async () => {
    const deps = answeredFixture();
    const claims: SlackTraceClaim[] = [{ claimId: 'claim-fake-1', repo: 'fake/repo', agent: 'fake-agent', threadKey: `slack:T0FAKE0001:${CH}:${T1}` }];
    const client = await connect({ slackTrace: async input => readFleetSlackTrace(input, { ...deps, readClaims: () => claims }) });
    const out = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { workState: true } }));
    expect(out.claimSources).toEqual({ board: 'ok', bindings: 'ok' });
    expect(out.rows[0]).toMatchObject({ state: 'ASSIGNED', stateAsOf: AT1 });
    expect(out.rows[0].stateMissing).toEqual([]);

    const plain = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: {} }));
    expect(plain.claimSources).toBeUndefined();
    expect(plain.rows[0].state).toBeUndefined();
  });

  it('keeps unavailable ownership sources honest under workState', async () => {
    const deps = answeredFixture();
    const client = await connect({ slackTrace: async input => readFleetSlackTrace(input, {
      ...deps,
      readClaimsState: () => ({ claims: [], sources: { board: 'unavailable', bindings: 'unavailable' } }),
    }) });
    const out = parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { workState: true } }));
    expect(out.claimSources).toEqual({ board: 'unavailable', bindings: 'unavailable' });
    expect(out.rows[0].state).toBe('RECEIVED');
    expect(out.rows[0].stateMissing).toEqual(expect.arrayContaining(['named owner', 'durable claim receipt', 'ownership source unavailable: board', 'ownership source unavailable: bindings']));
  });

  it.each([
    { thread: 'not-a-ts' }, { thread: '123' }, { thread: '1.2.3' }, { thread: null },
    { channelId: 'bad-channel' }, { channelId: null },
    { messageTs: MSG1 }, { thread: T1, messageTs: MSG1 }, { channelId: CH, messageTs: MSG1 },
    { thread: T1, channelId: CH, messageTs: 'bad' }, { thread: T1, channelId: CH, messageTs: null },
    { workState: 'yes' }, { workState: 1 }, { workState: null },
    { thread: T1, root: '/tmp' }, { thread: T1, path: '/tmp' }, { thread: T1, cwd: '/tmp' },
    { thread: T1, runsDir: '/tmp' }, { thread: T1, stateRoot: '/tmp' }, { thread: T1, now: 'x' },
    { thread: T1, send: true }, { thread: T1, enqueue: true }, { thread: T1, claim: true }, { thread: T1, probe: true },
    { thread: T1, extra: 1 },
  ])('rejects arguments before invoking the reader: %j', async (args) => {
    const reader = vi.fn(async () => ({}));
    const client = await connect({ slackTrace: reader });
    await expect(client.callTool({ name: 'fleet_slack_trace', arguments: args })).rejects.toMatchObject({ code: -32602 });
    expect(reader).not.toHaveBeenCalled();
  });

  it('returns the fixed degraded document when the collector throws, never raw detail', async () => {
    const deps = answeredFixture();
    const throwing = { ...deps, readTrace: () => { throw new Error('private-collector-detail /secret/path'); } };
    const client = await connect({ slackTrace: realReader(throwing) });
    const result = await client.callTool({ name: 'fleet_slack_trace', arguments: { thread: T1 } });
    expect(result.isError).not.toBe(true);
    const out = parse(result);
    expect(out).toMatchObject({
      asOf: NOW().toISOString(), rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
      collectionScope: { thread: T1 },
    });
    expect(JSON.stringify(result)).not.toContain('private-collector-detail');
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it('reports a never-resolving read as the timeout verdict', async () => {
    const deps = fixture();
    const hanging = { ...deps, readTrace: () => new Promise<never>(() => {}), timeoutMs: 20 };
    const out = await readFleetSlackTrace({}, hanging);
    expect(out).toEqual({ status: 'unknown', reason: 'slack-trace-timeout' });
  });

  it('leaves the runs/state tree untouched (read-only)', async () => {
    const deps = answeredFixture();
    const before = snapshot(root);
    const client = await connect({ slackTrace: realReader(deps) });
    expect(parse(await client.callTool({ name: 'fleet_slack_trace', arguments: { workState: true } })).rows).toHaveLength(1);
    expect(snapshot(root)).toBe(before);
  });
});
