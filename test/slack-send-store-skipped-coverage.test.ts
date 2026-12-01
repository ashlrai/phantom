/**
 * Slack send-store skipped coverage: readSlackSendReceipts counts the
 * damaged per-key rows its tolerant parse drops and reports the verified
 * count as `skipped`; the trace read and bridge status surface it as
 * `sendsSkipped` so a reply binding decided on partial receipt coverage
 * never passes as complete. Structural damage (unparseable, wrong-version
 * or oversized store) keeps 'degraded' with no count — per-row coverage is
 * unknown, never an invented zero.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readSlackSendReceipts } from '../src/core/agents/slack-send-receipts.js';
import { readSlackRequestTrace } from '../src/core/agents/slack-request-trace.js';
import { buildSlackBridgeStatus } from '../src/core/agents/slack-status.js';
import { recordSlackObservation } from '../src/core/agents/slack-journal.js';
import { cmdFleetSlackTrace } from '../src/cli/fleet-slack-trace.js';
import { createFleetCommsStatusApi, VERSE_FLEET_COMMS_STATUS_PATH } from '../src/core/verse/fleet-comms-status-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

const CH = 'C0FAKE0001';
const THREAD = '1731000000.000100';
const MSG = '1731000010.000100';
const REPLY = '1731000050.000100';
const AT = '2025-11-07T17:00:00.000Z';
const NOW = new Date('2025-11-07T18:00:00.000Z');
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);

const roots: string[] = [];
const connections: Client[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(connections.splice(0).map((c) => c.close()));
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'slack-send-skipped-'));
  roots.push(dir);
  return { dir, runsDir: join(dir, 'runs'), stateRoot: join(dir, 'state') };
}

type StoreMessages = Record<string, unknown>;
function writeStore(stateRoot: string, messages: StoreMessages): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateRoot, 'messages.json'), JSON.stringify({ version: 1, messages }), { mode: 0o600 });
}
const validRow = (over: Record<string, unknown> = {}) => ({ ...storeRow({ channel: CH, thread: THREAD, state: 'sent', ts: REPLY }), ...over });

describe('readSlackSendReceipts skipped coverage', () => {
  it('a clean store reports ok with no skipped field', () => {
    const p = setup();
    writeStore(p.stateRoot, { [KEY_A]: validRow() });
    const read = readSlackSendReceipts({ stateRoot: p.stateRoot });
    expect(read.state).toBe('ok');
    expect(read.receipts).toHaveLength(1);
    expect('skipped' in read).toBe(false);
  });

  it('counts every damaged row the per-key parse drops and keeps verified receipts', () => {
    const p = setup();
    writeStore(p.stateRoot, {
      [KEY_A]: validRow(),
      // Damaged: key is not 64-hex.
      shortkey: validRow(),
      // Damaged: row is not a record.
      [KEY_B]: 'garbage',
      // Damaged: sent receipt with no ts.
      [KEY_C]: validRow({ ts: undefined }),
      // Damaged: state outside attempted|sent.
      ['d'.repeat(64)]: validRow({ state: 'delivered' }),
    });
    const read = readSlackSendReceipts({ stateRoot: p.stateRoot });
    expect(read.state).toBe('degraded');
    expect(read.skipped).toBe(4);
    expect(read.receipts).toHaveLength(1);
    expect(read.receipts[0]).toMatchObject({ key: KEY_A, channel: CH, state: 'sent', ts: REPLY });
  });

  it('a structurally damaged store stays degraded with no per-row count', () => {
    const p = setup();
    mkdirSync(p.stateRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(p.stateRoot, 'messages.json'), '{not json', { mode: 0o600 });
    const read = readSlackSendReceipts({ stateRoot: p.stateRoot });
    expect(read).toEqual({ state: 'degraded', receipts: [] });
    expect('skipped' in read).toBe(false);
  });

  it('a missing store stays missing with no skipped field', () => {
    const p = setup();
    const read = readSlackSendReceipts({ stateRoot: p.stateRoot });
    expect(read).toEqual({ state: 'missing', receipts: [] });
  });
});

describe('sendsSkipped propagation', () => {
  const damagedStore = (p: ReturnType<typeof setup>) => writeStore(p.stateRoot, {
    [KEY_A]: validRow(),
    [KEY_B]: 'garbage',
    [KEY_C]: validRow({ state: 'delivered' }),
  });

  it('readSlackRequestTrace carries sendsSkipped and keeps sources.sends degraded', () => {
    const p = setup();
    damagedStore(p);
    const trace = readSlackRequestTrace({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(trace.sources.sends).toBe('degraded');
    expect(trace.sendsSkipped).toBe(2);
  });

  it('readSlackRequestTrace omits sendsSkipped on a clean store', () => {
    const p = setup();
    writeStore(p.stateRoot, { [KEY_A]: validRow() });
    const trace = readSlackRequestTrace({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(trace.sources.sends).toBe('ok');
    expect('sendsSkipped' in trace).toBe(false);
  });

  it('buildSlackBridgeStatus carries replies.sendsSkipped over verified receipts only', () => {
    const p = setup();
    recordSlackObservation({ at: AT, decision: 'ingested', channelId: CH, messageTs: MSG, threadTs: THREAD,
      requestId: fakeRequestId(MSG), bus: 'posted' }, { runsDir: p.runsDir });
    // The request's own reply key is a damaged row: the verified receipts
    // cannot answer it, and the count says the coverage was partial.
    writeStore(p.stateRoot, {
      [replyKey(fakeRequestId(MSG))]: 'garbage',
      [KEY_A]: validRow({ ts: undefined }),
    });
    const { replies } = buildSlackBridgeStatus({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(replies.state).toBe('degraded');
    expect(replies.sendsSkipped).toBe(2);
    expect(replies.answered).toBe(0);
    expect(replies.unanswered).toBe(1);
  });

  it('buildSlackBridgeStatus omits replies.sendsSkipped on a clean store', () => {
    const p = setup();
    writeStore(p.stateRoot, { [KEY_A]: validRow() });
    const { replies } = buildSlackBridgeStatus({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(replies.state).toBe('ok');
    expect('sendsSkipped' in replies).toBe(false);
  });
});

describe('sendsSkipped surfaces', () => {
  it('fleet slack-trace prints the damaged-row note on human output', async () => {
    const p = setup();
    writeStore(p.stateRoot, { [KEY_A]: 'garbage', [KEY_B]: validRow() });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleetSlackTrace([], { runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(code).toBe(1);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toContain('sends=degraded');
    expect(lines).toContain('send store skipped 1 damaged row(s); reply binding covers verified receipts only.');
  });

  it('the verse comms-status slackReplies slice carries sendsSkipped', async () => {
    const api = createFleetCommsStatusApi({
      runsDir: await mkdtemp(join(tmpdir(), 'slack-sends-status-')),
      now: () => NOW,
      channelHealth: async () => ({ schemaVersion: 1, asOf: NOW.toISOString(), channels: [] }),
      slackReplies: () => ({
        replies: {
          state: 'degraded', answered: 0, unanswered: 1, oldestUnansweredAt: null, uncertainSends: 0,
          unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0, unansweredSample: [],
          busFailed: 0, busFailedSample: [], sendsSkipped: 2,
        },
      }),
    });
    let status = 404, text = '';
    const res = { writeHead(code: number) { status = code; return this; }, end(body: string) { text = body; } } as unknown as ServerResponse;
    await api({ cfg: {}, allowDispatch: true } as VerseApiContext, new PassThrough() as unknown as IncomingMessage, res, VERSE_FLEET_COMMS_STATUS_PATH, 'GET');
    expect(status).toBe(200);
    expect(JSON.parse(text).slackReplies.sendsSkipped).toBe(2);
  });

  it('fleet_slack_replies passes a reader-provided sendsSkipped through verbatim', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createFleetServer({ status: async () => ({}), loop: async () => ({}),
      slackReplies: async () => ({
        asOf: NOW.toISOString(), state: 'degraded', answered: 0, unanswered: 1, oldestUnansweredAt: null,
        uncertainSends: 0, unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0,
        unansweredSample: [], busFailed: 0, busFailedSample: [], sendsSkipped: 3,
      }) });
    const client = new Client({ name: 'slack-sends-mcp', version: '1.0.0' });
    connections.push(client);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'fleet_slack_replies', arguments: {} });
    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(parsed.sendsSkipped).toBe(3);
    expect(parsed.state).toBe('degraded');
  });
});
