/** The work-item evidence read scans past damaged retained bus rows: one
 * torn row in `bus-inbox/messages.json` no longer fails the whole scan the
 * way the strict paged read did — the collector, work board, reply state,
 * work trace, Slack status receipt and mason thread all keep the intact
 * receipts, count the skipped row as coverage and still classify — while a
 * wholly unreadable store still reports unavailable with no verified zero.
 * Real durable stores in a private tmp root; labels grant no authority. */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import {
  collectBusWorkItemEvidence, readBusInboxEvidence,
} from '../src/core/comms/work-item-bus-evidence.js';
import { listWorkBoard } from '../src/core/comms/work-board.js';
import { readReplyState } from '../src/core/comms/reply-state.js';
import { readSlackStatusReceipt } from '../src/core/comms/slack-status-receipt.js';
import { readMasonThread } from '../src/core/comms/mason-thread.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import type { OrderTraceV1 } from '../src/core/fleet/order-trace.js';
import { cmdFleetWorkBoard } from '../src/cli/fleet-work-board.js';
import { cmdFleetWorkTrace } from '../src/cli/fleet-work-trace.js';

let root: string, now: number;
const ID = 'fake-request-a';
const inboxFile = () => join(root, 'bus-inbox', 'messages.json');
const post = (id: string, body: unknown = { kind: 'work' }) => {
  expect(appendBusInbox({ id, from: 'fake-requester', to: 'fake-lane', priority: 'P1', ttl: 10_000_000,
    body }, { root, now: () => now }).status).toBe('posted');
};
/** Tear one retained row's envelope: valid JSON, valid snapshot header, one
 * damaged row — exactly what the tolerant scan skips and counts. */
const damageRow = (index: number) => {
  const file = inboxFile();
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<{ envelope: unknown }> };
  snapshot.rows[index]!.envelope = {};
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
};
const breakInbox = () => writeFileSync(inboxFile(), 'invalid', { mode: 0o600 });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-item-evidence-damaged-'));
  chmodSync(root, 0o700);
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('work-item evidence past a damaged retained row', { timeout: 60_000 }, () => {
  it('the settled scan skips and counts the torn row while the strict page read still fails', () => {
    post(ID);
    post('fake-note-b', { kind: 'note', text: 'opaque traffic' });
    damageRow(1);
    // The strict paged read still fails the whole store — the tolerant scan
    // is what lets every work-item surface see past the torn row.
    expect(listBusInboxAfter(0, 50, { root, now: () => now }).status).toBe('unavailable');
    const read = readBusInboxEvidence(root);
    expect(read.status).toBe('ok');
    expect(read.skipped).toBe(1);
    expect(read.receipts.map(row => row.envelope.id)).toEqual([ID]);
  });

  it('collect, board, reply state, trace, receipt and mason thread all report the same coverage', async () => {
    post(ID);
    post('fake-note-b', { kind: 'note', text: 'opaque traffic' });
    // The claim write path verifies the store strictly — a claim never
    // proceeds on a snapshot it could not verify — so it lands before the
    // row is torn; every read surface below then scans past the damage.
    expect(mutateBusWorkClaim({ action: 'acquire', id: ID, owner: 'fake-owner', leaseMs: 600_000, root }).status)
      .toBe('acquired');
    damageRow(1);

    const { evidence, sources } = collectBusWorkItemEvidence(ID, { root, now });
    expect(sources).toEqual({ inbox: 'found', inboxSkipped: 1, claims: 'available', coordination: 'available' });
    expect(evidence.owner).toBe('fake-owner');
    expect(evidence.claimReceipt).toBe(`bus-claim:${ID}:1:${now}`);

    const board = listWorkBoard({ root, now });
    expect(board.inbox).toBe('ok');
    expect(board.skipped).toBe(1);
    expect(board.items.map(item => item.id)).toEqual([ID]);
    expect(board.items[0]).toMatchObject({ state: 'RUNNING', owner: 'fake-owner' });

    const reply = readReplyState(ID, { root, now });
    expect(reply.state).toBe('RUNNING');
    expect(reply.records).toMatchObject({ inbox: 'found', inboxSkipped: 1 });

    const receipt = readSlackStatusReceipt(ID, { root, now });
    expect(receipt).toMatchObject({ state: 'RUNNING', receiptId: ID, inboxSkipped: 1 });

    const runsDir = mkdtempSync(join(tmpdir(), 'mason-thread-damaged-'));
    try {
      const owner: OwnerThreadOptions = {
        runsDir, busRoot: root, now: () => now,
        settings: { owners: { imessage: 'mason', desktop: 'mason' }, secretHandles: {}, imessageBridge: 'loopback', confirmed: true, team: [{ channel: 'bus', id: 'mason' }] },
        mailbox: { async accept() { return { status: 'accepted' }; } },
        transports: { desktop: { async pull() { return []; }, async deliver() { return { status: 'sent', reason: 'ok' }; } } },
      };
      const trace = async (): Promise<OrderTraceV1> => ({ v: 1, generatedAt: '',
        sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy' }, orders: [] });
      const thread = await readMasonThread({ runsDir, busRoot: root, owner, sinceMs: now - 86_400_000, now, trace });
      expect(thread.gaps.join(' ')).toContain('skipped 1 damaged row');
    } finally { rmSync(runsDir, { recursive: true, force: true }); }
  });

  it('work-trace text and JSON carry the skipped count only when coverage was partial', async () => {
    post(ID);
    post('fake-note-b', { kind: 'note', text: 'opaque traffic' });
    damageRow(1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetWorkTrace(['--id', ID, '--root', root])).toBe(0);
    expect(String(log.mock.calls.at(-1)![0])).toContain('inboxSkipped=1');
    expect(await cmdFleetWorkTrace(['--id', ID, '--root', root, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ id: ID, inbox: 'found', inboxSkipped: 1 });

    expect(await cmdFleetWorkBoard(['--root', root])).toBe(0);
    expect(String(log.mock.calls.at(-1)![0])).toContain('skipped=1');
    expect(await cmdFleetWorkBoard(['--root', root, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ inbox: 'ok', skipped: 1 });
  });

  it('a clean scan reports a verified zero and a missing store settles empty', () => {
    post(ID);
    expect(readBusInboxEvidence(root)).toMatchObject({ status: 'ok', skipped: 0 });
    expect(collectBusWorkItemEvidence(ID, { root, now }).sources).toMatchObject({ inbox: 'found', inboxSkipped: 0 });
    const clean = listWorkBoard({ root, now });
    expect(clean.inbox).toBe('ok');
    expect(clean.skipped).toBe(0);

    const empty = mkdtempSync(join(tmpdir(), 'work-item-evidence-empty-'));
    try {
      expect(readBusInboxEvidence(empty)).toMatchObject({ status: 'ok', skipped: 0, receipts: [] });
      expect(listWorkBoard({ root: empty, now })).toMatchObject({ inbox: 'ok', skipped: 0, items: [] });
    } finally { rmSync(empty, { recursive: true, force: true }); }
  });

  it('a wholly unreadable store still reports unavailable with no verified zero', () => {
    post(ID);
    breakInbox();
    const read = readBusInboxEvidence(root);
    expect(read.status).toBe('unavailable');
    expect(read.skipped).toBeUndefined();
    const board = listWorkBoard({ root, now });
    expect(board.inbox).toBe('unavailable');
    expect(board.skipped).toBeUndefined();
    const { sources } = collectBusWorkItemEvidence(ID, { root, now });
    expect(sources.inbox).toBe('unavailable');
    expect(sources.inboxSkipped).toBeUndefined();
    const reply = readReplyState(ID, { root, now });
    expect(reply.records.inbox).toBe('unavailable');
    expect(reply.records.inboxSkipped).toBeUndefined();
  });
});
