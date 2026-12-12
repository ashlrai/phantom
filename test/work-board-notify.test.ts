/** Board → source-thread notifier: only meaningful state changes post —
 * ASSIGNED with a named owner and claim receipt, BLOCKED naming its
 * dependency, VERIFIED citing a PR, head or test artifact. RUNNING and
 * RECEIVED never post; the durable JSONL ledger makes every
 * (itemId, to-state) pair once-only; a failed send writes no ledger row
 * but is journaled to attempts.jsonl. All
 * fixtures are plainly fake and no real message ever leaves a sender:
 * channel senders are injected spies, and the one real transport
 * (postBusReply) lands only in the private tmp bus root. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { postBusReply } from '../src/core/fleet/bus-reply-post.js';
import { listWorkBoard } from '../src/core/comms/work-board.js';
import { collectBusWorkItemEvidence } from '../src/core/comms/work-item-bus-evidence.js';
import { cmdFleetBoardNotify } from '../src/cli/fleet-board-notify.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  appendBoardNotifyAttempts, appendBoardNotifyLedger, boardNotifyAttemptRow, boardNotifyAttemptRows,
  boardNotifyAttemptsPath, boardNotifyDir, boardNotifyLedgerKey, boardNotifyLedgerPath, boardNotifySnapshotPath,
  boardNoticeText, diffBoard, planNotifications, readBoardNotifyAttemptsJournal, readBoardNotifySent, readBoardNotifySnapshot,
  sendNotifications, snapshotAfterSend, snapshotBoard, writeBoardNotifySnapshot,
  type BoardNotice, type BoardNotifyLedgerRow, type BoardSnapshotItem, type BoardTransition,
} from '../src/core/fleet/work-board-notify.js';

const TS_A = 'T0FAKEWS/C0FAKECH/1700000000.000001';
const TS_B = 'T0FAKEWS/C0FAKECH/1700000000.000002';
const AT = '2026-11-13T22:00:00.000Z';

const snap = (over: Partial<BoardSnapshotItem>): BoardSnapshotItem => ({
  id: 'req-fake-1', state: 'RECEIVED', asOf: AT, source: 'receivedAt',
  owner: null, claimReceipt: null, channel: 'slack', channelRef: TS_A,
  blocker: null, verified: null, ...over,
});

const transition = (over: Partial<BoardTransition>): BoardTransition => ({
  itemId: 'req-fake-1', from: 'RECEIVED', to: 'ASSIGNED',
  evidence: { asOf: AT, source: 'claim:bus-claim:req-fake-1:4:1700' },
  sourceChannel: 'slack', sourceThread: TS_A, ...over,
});

describe('diffBoard', () => {
  it('emits a transition for a new item and for a state change, none for an unchanged state', () => {
    const received = snap({ id: 'a' });
    expect(diffBoard([], [received])).toHaveLength(1);
    const t = diffBoard([], [received])[0]!;
    expect(t).toMatchObject({ itemId: 'a', from: null, to: 'RECEIVED', sourceChannel: 'slack', sourceThread: TS_A });
    expect(diffBoard([received], [snap({ id: 'a' })])).toEqual([]);
    const blocked = snap({ id: 'a', state: 'BLOCKED', asOf: '2026-11-13T22:05:00.000Z', source: 'bus-reply:rb-1',
      blocker: { dependency: 'fake-dep', source: 'bus-reply:rb-1', at: '2026-11-13T22:05:00.000Z' } });
    const change = diffBoard([received], [blocked]);
    expect(change).toHaveLength(1);
    expect(change[0]).toMatchObject({ itemId: 'a', from: 'RECEIVED', to: 'BLOCKED' });
    expect(change[0]!.evidence.dependency).toBe('fake-dep');
  });

  it('carries owner, claim and verification evidence into the transition', () => {
    const item = snap({ id: 'v', state: 'VERIFIED', source: 'bus-reply:rb-9',
      verified: { pr: 1234, head: 'fakeheadsha', source: 'bus-reply:rb-9', at: AT } });
    const t = diffBoard([], [item])[0]!;
    expect(t.evidence).toMatchObject({ pr: 1234, head: 'fakeheadsha', source: 'bus-reply:rb-9', asOf: AT });
    const assigned = snap({ id: 'w', state: 'ASSIGNED', owner: 'fake-owner', claimReceipt: 'bus-claim:w:4:1' });
    expect(diffBoard([], [assigned])[0]!.evidence).toMatchObject({ owner: 'fake-owner', claimReceipt: 'bus-claim:w:4:1' });
  });
});

describe('planNotifications', () => {
  it('drops ASSIGNED without a durable claim receipt and logs why', () => {
    const log = vi.fn();
    const noReceipt = transition({ evidence: { asOf: AT, source: 'claim:none', owner: 'fake-owner' } });
    const noOwner = transition({ itemId: 'req-fake-2', evidence: { asOf: AT, source: 'claim:x', claimReceipt: 'bus-claim:x:1:1' } });
    const plan = planNotifications([noReceipt, noOwner], new Set(), log);
    expect(plan.notices).toEqual([]);
    expect(plan.dropped).toHaveLength(2);
    expect(plan.dropped[0]!.reason).toBe('ASSIGNED dropped: no durable claim receipt');
    expect(plan.dropped[1]!.reason).toBe('ASSIGNED dropped: no named owner');
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('keeps ASSIGNED with owner and claim receipt, one line naming both', () => {
    const plan = planNotifications([transition({
      evidence: { asOf: AT, source: 'claim:bus-claim:req-fake-1:4:1700', owner: 'fake-owner', claimReceipt: 'bus-claim:req-fake-1:4:1700' },
    })], new Set());
    expect(plan.dropped).toEqual([]);
    expect(plan.notices).toHaveLength(1);
    expect(plan.notices[0]!.text).toBe(`ASSIGNED req-fake-1 as of ${AT} — fake-owner (claim bus-claim:req-fake-1:4:1700) (source: claim:bus-claim:req-fake-1:4:1700)`);
  });

  it('drops BLOCKED without a named dependency and VERIFIED without an artifact', () => {
    const blocked = transition({ to: 'BLOCKED', evidence: { asOf: AT, source: 'bus-reply:rb-1' } });
    const verified = transition({ itemId: 'req-fake-3', to: 'VERIFIED', evidence: { asOf: AT, source: 'bus-reply:rb-3' } });
    const plan = planNotifications([blocked, verified], new Set());
    expect(plan.notices).toEqual([]);
    expect(plan.dropped.map(d => d.reason)).toEqual([
      'BLOCKED dropped: no dependency named', 'VERIFIED dropped: no PR, head or test artifact']);
  });

  it('keeps BLOCKED with a dependency and VERIFIED with each accepted artifact form', () => {
    const blocked = transition({ to: 'BLOCKED', evidence: { asOf: AT, source: 'bus-reply:rb-1', dependency: 'fake-dep-123' } });
    const verified = transition({ itemId: 'req-fake-2', to: 'VERIFIED',
      evidence: { asOf: AT, source: 'bus-reply:rb-2', pr: 4321, head: 'fakeheadsha' } });
    const plan = planNotifications([blocked, verified], new Set());
    expect(plan.notices.map(n => n.text)).toEqual([
      `BLOCKED req-fake-1 as of ${AT} — fake-dep-123 (evidence date: unknown; evidence source: unknown) (source: bus-reply:rb-1)`,
      `VERIFIED req-fake-2 as of ${AT} — PR #4321 head fakeheadsha (evidence date: unknown; evidence source: unknown) (source: bus-reply:rb-2)`]);
  });

  it('never posts RUNNING or RECEIVED transitions', () => {
    const running = transition({ to: 'RUNNING', evidence: { asOf: AT, source: 'bus-work-claims lease-until x' } });
    const received = transition({ itemId: 'req-fake-4', to: 'RECEIVED', evidence: { asOf: AT, source: 'receivedAt' } });
    const plan = planNotifications([running, received], new Set());
    expect(plan.notices).toEqual([]);
    expect(plan.dropped).toEqual([]);
  });

  it('dedupes (itemId, to-state) against the sent ledger', () => {
    const t = transition({ evidence: { asOf: AT, source: 's', owner: 'o', claimReceipt: 'r' } });
    const sent = new Set([boardNotifyLedgerKey('req-fake-1', 'ASSIGNED')]);
    const plan = planNotifications([t], sent);
    expect(plan.notices).toEqual([]);
    expect(plan.dropped[0]!.reason).toContain('already notified');
  });
});

describe('sendNotifications', () => {
  const notice = (over: Partial<BoardNotice>): BoardNotice => ({
    itemId: 'req-fake-1', state: 'BLOCKED', asOf: AT, delta: 'fake-digest-1', detail: 'fake-dep', source: 'bus-reply:rb-1',
    text: `BLOCKED req-fake-1 as of ${AT} — fake-dep (source: bus-reply:rb-1)`,
    sourceChannel: 'slack', sourceThread: TS_A, ...over,
  });

  it('replies through the sender for the source channel and thread, not another channel', async () => {
    const slack = vi.fn().mockResolvedValue({ status: 'sent', receipt: 'fake-ts-1' });
    const bus = vi.fn().mockResolvedValue({ status: 'sent' });
    const appended: BoardNotifyLedgerRow[] = [];
    const results = await sendNotifications([notice({})], {
      senders: { slack, bus }, appendLedger: row => appended.push(row),
    });
    expect(slack).toHaveBeenCalledTimes(1);
    expect(slack.mock.calls[0]![0]).toMatchObject({ sourceChannel: 'slack', sourceThread: TS_A });
    expect(bus).not.toHaveBeenCalled();
    expect(results[0]!.status).toBe('sent');
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ v: 1, itemId: 'req-fake-1', state: 'BLOCKED', channel: 'slack', thread: TS_A, receipt: 'fake-ts-1' });
  });

  it('reports no-sender for a channel without one and writes no ledger row', async () => {
    const appended: BoardNotifyLedgerRow[] = [];
    const results = await sendNotifications([notice({})], { senders: { bus: vi.fn() }, appendLedger: row => appended.push(row) });
    expect(results[0]!.status).toBe('no-sender');
    expect(appended).toEqual([]);
  });

  it('a failed send does not write the ledger', async () => {
    const appended: BoardNotifyLedgerRow[] = [];
    const refused = vi.fn().mockResolvedValue({ status: 'refused', reason: 'fake-refusal' });
    const threw = vi.fn().mockRejectedValue(new Error('fake-transport-down'));
    const results = await sendNotifications([notice({}), notice({ itemId: 'req-fake-2' })], {
      senders: { slack: refused }, appendLedger: row => appended.push(row),
    });
    expect(results.map(r => r.status)).toEqual(['refused', 'refused']);
    expect(appended).toEqual([]);
    const second = await sendNotifications([notice({})], { senders: { slack: threw }, appendLedger: row => appended.push(row) });
    expect(second[0]!.status).toBe('unavailable');
    expect(appended).toEqual([]);
  });

  it('a duplicate receipt still counts as delivered and is ledgered once', async () => {
    const appended: BoardNotifyLedgerRow[] = [];
    const results = await sendNotifications([notice({})], {
      senders: { slack: vi.fn().mockResolvedValue({ status: 'duplicate', receipt: 'fake-dup-1' }) },
      appendLedger: row => appended.push(row),
    });
    expect(results[0]!.status).toBe('duplicate');
    expect(appended).toHaveLength(1);
  });
});

describe('durable state', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'board-notify-'));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('a replay posts nothing once the ledger holds the (itemId, state) pair', async () => {
    const ledgerPath = boardNotifyLedgerPath(dir);
    expect(readBoardNotifySent(ledgerPath)).toEqual(new Set());
    const slack = vi.fn().mockResolvedValue({ status: 'sent', receipt: 'fake-ts-1' });
    const t = transition({ to: 'BLOCKED', evidence: { asOf: AT, source: 'bus-reply:rb-1', dependency: 'fake-dep' } });
    const plan = planNotifications([t], readBoardNotifySent(ledgerPath)!);
    expect(plan.notices).toHaveLength(1);
    await sendNotifications(plan.notices, { senders: { slack }, ledgerPath });
    expect(slack).toHaveBeenCalledTimes(1);
    // Second pass over the same transition: deduped, sender untouched.
    const replay = planNotifications([t], readBoardNotifySent(ledgerPath)!);
    expect(replay.notices).toEqual([]);
    expect(replay.dropped[0]!.reason).toContain('already notified');
    const rows = readBoardNotifySent(ledgerPath)!;
    expect(rows.has(boardNotifyLedgerKey('req-fake-1', 'BLOCKED'))).toBe(true);
  });

  it('keeps an undelivered item out of the persisted snapshot so the transition retries', () => {
    const received = snap({ id: 'a', state: 'RECEIVED' });
    const blocked = snap({ id: 'a', state: 'BLOCKED', blocker: { dependency: 'd', source: 's', at: AT } });
    const kept = snapshotAfterSend([received], [blocked], new Set(['a']));
    expect(kept).toEqual([received]);
    // A brand-new item with a failed send is absent again next pass: the
    // null→BLOCKED transition re-fires and the send retries.
    expect(snapshotAfterSend([], [blocked], new Set(['a']))).toEqual([]);
    expect(diffBoard(kept, [blocked])).toHaveLength(1);
  });

  it('round-trips the snapshot and refuses a corrupt file by baselining', () => {
    const items = [snap({ id: 'a' }), snap({ id: 'b', state: 'VERIFIED',
      verified: { pr: 9, head: 'h', source: 's', at: AT } })];
    writeBoardNotifySnapshot(dir, items);
    expect(readBoardNotifySnapshot(dir)).toEqual(items);
    appendBoardNotifyLedger(boardNotifyLedgerPath(dir), { v: 1, at: AT, itemId: 'a', state: 'VERIFIED', channel: 'slack', thread: TS_A, receipt: 'r' });
    writeFileSync(boardNotifySnapshotPath(dir), '{"v":1,"items":[{"id":5}]}');
    expect(readBoardNotifySnapshot(dir)).toBeNull();
  });
});

describe('attempt journal', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'board-notify-attempts-'));
    chmodSync(dir, 0o700);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('boardNotifyAttemptRow bounds, scrubs and normalizes; unusable input yields null', () => {
    const row = boardNotifyAttemptRow({
      at: '2026-11-13T22:00:00.000Z', itemId: 'req-fake-1', state: 'BLOCKED',
      channel: 'slack', thread: TS_A, stage: 'send', outcome: 'refused',
      reason: 'thread-ref-unusable',
    });
    expect(row).toEqual({
      v: 1, at: '2026-11-13T22:00:00.000Z', itemId: 'req-fake-1', state: 'BLOCKED',
      channel: 'slack', thread: TS_A, stage: 'send', outcome: 'refused', reason: 'thread-ref-unusable',
    });
    expect(boardNotifyAttemptRow({
      at: 'not-a-date', itemId: 'x', state: 'BLOCKED', channel: 'slack',
      thread: null, stage: 'send', outcome: 'refused', reason: '',
    })).toBeNull();
    expect(boardNotifyAttemptRow({
      at: AT, itemId: '  ', state: 'BLOCKED', channel: 'slack',
      thread: null, stage: 'send', outcome: 'refused', reason: '',
    })).toBeNull();
    // Untrusted strings are scrubbed and capped before they are journaled.
    const dirty = boardNotifyAttemptRow({
      at: AT, itemId: 'req\nfake', state: 'BLOCKED', channel: 'sl ack',
      thread: null, stage: 'send', outcome: 'refused',
      reason: 'token 123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ\nsecond line',
    })!;
    expect(dirty.itemId).toBe('req fake');
    expect(dirty.channel).toBe('sl ack');
    expect(dirty.reason).not.toContain('AAAABBBB');
    expect(dirty.reason).not.toContain('\n');
    expect(dirty.reason.length).toBeLessThanOrEqual(256);
  });

  it('boardNotifyAttemptRows journals plan drops and non-delivered sends only', () => {
    const plan = planNotifications([
      transition({ evidence: { asOf: AT, source: 'claim:none', owner: 'fake-owner' } }),
      transition({ itemId: 'req-fake-2', to: 'BLOCKED', evidence: { asOf: AT, source: 's', dependency: 'fake-dep' } }),
    ], new Set());
    expect(plan.dropped).toHaveLength(1);
    expect(plan.notices).toHaveLength(1);
    const results = [
      { notice: plan.notices[0]!, status: 'sent' as const },
      { notice: plan.notices[0]!, status: 'duplicate' as const },
      { notice: plan.notices[0]!, status: 'refused' as const, reason: 'unmapped-channel' },
      { notice: plan.notices[0]!, status: 'unavailable' as const },
      { notice: plan.notices[0]!, status: 'no-sender' as const, reason: 'no sender for channel slack' },
    ];
    const rows = boardNotifyAttemptRows(plan, results, AT);
    // 'sent' and 'duplicate' are durable receipts sent.jsonl owns — never journaled.
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      stage: 'plan', outcome: 'drop', itemId: 'req-fake-1', state: 'ASSIGNED',
      channel: 'slack', thread: TS_A,
      reason: 'ASSIGNED dropped: no durable claim receipt',
    });
    expect(rows.slice(1).map(r => `${r.stage}:${r.outcome}`)).toEqual([
      'send:refused', 'send:unavailable', 'send:no-sender']);
    expect(rows[1]).toMatchObject({ itemId: 'req-fake-2', state: 'BLOCKED', channel: 'slack', thread: TS_A, reason: 'unmapped-channel' });
    expect(rows[2]!.reason).toBe('');
  });

  it('appendBoardNotifyAttempts writes private JSONL, creates the dir, and never throws', () => {
    const path = boardNotifyAttemptsPath(dir);
    expect(existsSync(path)).toBe(false);
    // Empty input writes nothing.
    expect(appendBoardNotifyAttempts(dir, [])).toEqual({ ok: true });
    expect(existsSync(path)).toBe(false);
    const row = boardNotifyAttemptRow({
      at: AT, itemId: 'req-fake-1', state: 'BLOCKED', channel: 'slack',
      thread: TS_A, stage: 'send', outcome: 'refused', reason: 'unmapped-channel',
    })!;
    expect(appendBoardNotifyAttempts(dir, [row, row])).toEqual({ ok: true });
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ v: 1, stage: 'send', outcome: 'refused' });
    // A second append adds a line; a non-directory state dir reports ok:false.
    expect(appendBoardNotifyAttempts(dir, [row])).toEqual({ ok: true });
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(3);
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(appendBoardNotifyAttempts(file, [row])).toEqual({ ok: false });
  });

  it('readBoardNotifyAttemptsJournal reports missing, reads newest-first and never throws', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'board-notify-runs-'));
    try {
      // A verified-absent journal is 'missing', never a fabricated empty ok.
      expect(await readBoardNotifyAttemptsJournal({ runsDir })).toEqual({ state: 'missing', entries: [] });
      const stateDir = boardNotifyDir(runsDir);
      const older = boardNotifyAttemptRow({
        at: '2026-11-13T21:00:00.000Z', itemId: 'req-fake-1', state: 'BLOCKED',
        channel: 'slack', thread: TS_A, stage: 'send', outcome: 'refused', reason: 'unmapped-channel',
      })!;
      const newer = boardNotifyAttemptRow({
        at: '2026-11-13T22:00:00.000Z', itemId: 'req-fake-2', state: 'VERIFIED',
        channel: 'bus', thread: null, stage: 'plan', outcome: 'drop',
        reason: 'VERIFIED dropped: no PR, head or test artifact',
      })!;
      expect(appendBoardNotifyAttempts(stateDir, [older, newer])).toEqual({ ok: true });
      const read = await readBoardNotifyAttemptsJournal({ runsDir });
      expect(read.state).toBe('ok');
      expect(read.entries.map(r => r.itemId)).toEqual(['req-fake-2', 'req-fake-1']);
      expect(read.skipped).toBe(0);
      expect(read.truncated).toBeUndefined();
      expect(read.projectionOmitted).toBe(false);
      // The projection limit keeps the newest rows and flags the omission.
      const capped = await readBoardNotifyAttemptsJournal({ runsDir, limit: 1 });
      expect(capped.state).toBe('ok');
      expect(capped.entries.map(r => r.itemId)).toEqual(['req-fake-2']);
      expect(capped.projectionOmitted).toBe(true);
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it('readBoardNotifyAttemptsJournal counts damaged and off-contract rows as skipped, never guesses', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'board-notify-runs-'));
    try {
      const stateDir = boardNotifyDir(runsDir);
      const good = boardNotifyAttemptRow({
        at: AT, itemId: 'req-fake-1', state: 'BLOCKED', channel: 'slack',
        thread: TS_A, stage: 'send', outcome: 'unavailable', reason: 'sender-timeout',
      })!;
      const path = boardNotifyAttemptsPath(stateDir);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      // A malformed line, a foreign version, a non-postable state, an
      // off-contract send outcome ('sent' is a receipt, never journaled)
      // and a torn final line all degrade the read; the good row survives.
      const lines = [
        JSON.stringify(good),
        '{not json',
        JSON.stringify({ ...good, v: 2 }),
        JSON.stringify({ ...good, state: 'RUNNING' }),
        JSON.stringify({ ...good, outcome: 'sent' }),
        JSON.stringify({ ...good, stage: 'plan', outcome: 'refused' }),
      ];
      writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
      const read = await readBoardNotifyAttemptsJournal({ runsDir });
      expect(read.state).toBe('degraded');
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0]).toMatchObject({ itemId: 'req-fake-1', outcome: 'unavailable' });
      expect(read.skipped).toBe(5);
      // A torn final line (no trailing newline) is damaged evidence too.
      writeFileSync(path, `${JSON.stringify(good)}\n${JSON.stringify(good).slice(0, 40)}`, { mode: 0o600 });
      const torn = await readBoardNotifyAttemptsJournal({ runsDir });
      expect(torn.state).toBe('degraded');
      expect(torn.entries).toHaveLength(1);
      expect(torn.skipped).toBe(1);
      // An unreadable path reports degraded, never throws.
      const file = join(runsDir, 'not-a-dir');
      writeFileSync(file, 'x');
      expect(await readBoardNotifyAttemptsJournal({ runsDir: file })).toEqual({ state: 'degraded', entries: [] });
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });
});

describe('boardNoticeText', () => {
  it('renders the required one-line shape', () => {
    expect(boardNoticeText('VERIFIED', 'req-fake-9', '2026-11-14T01:00:00.000Z', 'PR #5555', 'bus-reply:rb-1'))
      .toBe('VERIFIED req-fake-9 as of 2026-11-14T01:00:00.000Z — PR #5555 (source: bus-reply:rb-1)');
  });

  it('redacts the evidence source before truncation cuts through the value', () => {
    const prefix = 'fake '.repeat(22);
    const notice = boardNoticeText('BLOCKED', 'req-fake-1', AT, 'fake dependency', 'fake-source', {
      evidenceAt: AT, evidenceSource: `${prefix}token=fake-fake-fake`,
    });
    expect(notice).toContain(`evidence source: ${prefix}token=[RED`);
    expect(notice).not.toContain('token=fake');
  });
});

const TTL = 10_000_000;
const slackRequest = (id: string, ref: string): BusEnvelope => ({
  id, from: 'fake-peer-agent', to: 'fake-lane', priority: 'P2', ttl: TTL,
  channel: 'slack', channel_ref: ref,
  sender: { agent_id: 'fake-peer-agent', vendor: 'fake-vendor', human: false, team: true },
  external: false,
  body: { kind: 'slack-coordination', text: 'fake request text' },
});
const busRequest = (id: string): BusEnvelope => ({
  id, from: 'fake-requester', to: 'fake-lane', priority: 'P1', ttl: TTL,
  body: { kind: 'work' },
});

describe('cmdFleetBoardNotify on real durable stores', { timeout: 60_000 }, () => {
  let root: string, dir: string, now: number;
  const post = (envelope: BusEnvelope) => expect(appendBusInbox(envelope, { root, now: () => now }).status).toBe('posted');
  const board = () => snapshotBoard(listWorkBoard({ root, now }), id => collectBusWorkItemEvidence(id, { root, now }).evidence);
  const lastJson = (log: ReturnType<typeof vi.spyOn>) => JSON.parse(String(log.mock.calls.at(-1)![0]));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'board-notify-bus-'));
    dir = mkdtempSync(join(tmpdir(), 'board-notify-state-'));
    chmodSync(root, 0o700);
    chmodSync(dir, 0o700);
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('is registered under the convention name', () => {
    expect(resolveFleetSubcommand('board-notify')).toEqual(
      { module: './fleet-board-notify.js', exportName: 'cmdFleetBoardNotify' });
  });

  it('baselines the first live pass, then posts a BLOCKED reply into the slack source thread only', async () => {
    post(slackRequest('slack-order-1', TS_A));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const slack = vi.fn().mockResolvedValue({ status: 'sent', receipt: 'fake-ts-9' });
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'baselined', items: 1 });
    expect(slack).not.toHaveBeenCalled();

    now += 60_000;
    expect(postBusReply('slack-order-1', 'fake-blocked-reply', { blocked: { dependency: 'fake-dep-123' } },
      { root, now: () => now }).outcome).toBe('posted');
    const item = board().find(i => i.id === 'slack-order-1')!;
    expect(item.state).toBe('BLOCKED');
    expect(item.blocker?.dependency).toBe('fake-dep-123');

    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'completed', planned: 1, sent: 1, pending: 0 });
    expect(slack).toHaveBeenCalledTimes(1);
    const notice = slack.mock.calls[0]![0] as BoardNotice;
    expect(notice.sourceChannel).toBe('slack');
    expect(notice.sourceThread).toBe(TS_A);
    const recordedAt = new Date(now).toISOString();
    expect(notice.text).toBe(`BLOCKED slack-order-1 as of ${recordedAt} — fake-dep-123 `
      + `(evidence date: ${recordedAt}; evidence source: bus-reply:fake-blocked-reply) (source: bus-reply:fake-blocked-reply)`);

    // Third pass: no transition, nothing sent.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'completed', transitions: 0, planned: 0, sent: 0 });
    expect(slack).toHaveBeenCalledTimes(1);
  });

  it('posts ASSIGNED in the bus source thread through the real bus reply sender, once', async () => {
    post(busRequest('bus-order-2'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { now: () => now })).toBe(0);
    const acquired = mutateBusWorkClaim({ action: 'acquire', id: 'bus-order-2', owner: 'fake-owner', leaseMs: 600_000, root });
    expect(acquired.status).toBe('acquired');
    const completed = mutateBusWorkClaim({ action: 'complete', id: 'bus-order-2', token: acquired.token!, root });
    expect(completed.status).toBe('completed');
    expect(board().find(i => i.id === 'bus-order-2')!.state).toBe('ASSIGNED');

    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'completed', planned: 1, sent: 1 });
    // The reply is a real durable bus envelope in-reply-to the request.
    const page = listBusInboxAfter(0, 100, { root, now: () => 0 });
    const reply = page.status === 'ok'
      ? page.messages.find(m => (m.envelope.body as Record<string, unknown>)?.['inReplyTo'] === 'bus-order-2')
      : undefined;
    expect(reply).toBeDefined();
    expect((reply!.envelope.body as Record<string, unknown>)['kind']).toBe('work-board-notify');
    expect(readBoardNotifySent(boardNotifyLedgerPath(dir))!.has(boardNotifyLedgerKey('bus-order-2', 'ASSIGNED'))).toBe(true);

    // Replay: ledger dedupes even if the transition somehow reappears.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ transitions: 0, planned: 0 });
  });

  it('halts sends under KILL without advancing the snapshot, and --dry-run sends and writes nothing', async () => {
    post(slackRequest('slack-order-3', TS_B));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const slack = vi.fn().mockResolvedValue({ status: 'sent', receipt: 'fake-ts-kill' });
    // Dry-run before any snapshot shows the plan but leaves no state.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--dry-run', '--json'], { senders: { slack }, now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'dry-run', baselined: true });
    expect(readBoardNotifySnapshot(dir)).toBeNull();
    expect(slack).not.toHaveBeenCalled();

    // Baseline, then a change while KILL is armed: halted, snapshot kept.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    now += 60_000;
    expect(postBusReply('slack-order-3', 'fake-blocked-2', { blocked: { dependency: 'fake-dep-9' } }, { root, now: () => now }).outcome).toBe('posted');
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now, killed: true })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'halted', planned: 1 });
    expect(slack).not.toHaveBeenCalled();
    // The transition was not consumed: the next unhalted pass still posts it.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'completed', planned: 1, sent: 1 });
    expect(slack).toHaveBeenCalledTimes(1);
  });

  it('journals failed sends and plan drops to attempts.jsonl beside the ledger', async () => {
    post(slackRequest('slack-order-7', TS_A));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const attemptsPath = boardNotifyAttemptsPath(dir);
    // Baseline and dry-run passes attempt nothing — no journal rows.
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack: vi.fn() }, now: () => now })).toBe(0);
    expect(existsSync(attemptsPath)).toBe(false);
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--dry-run', '--json'], { senders: { slack: vi.fn() }, now: () => now })).toBe(0);
    expect(existsSync(attemptsPath)).toBe(false);

    now += 60_000;
    expect(postBusReply('slack-order-7', 'fake-blocked-7', { blocked: { dependency: 'fake-dep-7' } },
      { root, now: () => now }).outcome).toBe('posted');

    // A refusing sender leaves the notification pending and journals the
    // failure. sent.jsonl records nothing for it.
    const slack = vi.fn().mockResolvedValue({ status: 'refused', reason: 'unmapped-channel' });
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'notifications-pending', sent: 0, pending: 1, attemptJournal: 'ok' });
    const readRows = () => readFileSync(attemptsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    expect(readRows()).toHaveLength(1);
    expect(readRows()[0]).toMatchObject({
      v: 1, stage: 'send', outcome: 'refused', reason: 'unmapped-channel',
      itemId: 'slack-order-7', state: 'BLOCKED', channel: 'slack', thread: TS_A,
    });
    expect([...readBoardNotifySent(boardNotifyLedgerPath(dir))!].some(k => k.includes('slack-order-7'))).toBe(false);

    // The failed send stays pending: the next pass retries and journals again.
    now += 60_000;
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(1);
    expect(readRows()).toHaveLength(2);
    expect(readRows()[1]).toMatchObject({ stage: 'send', outcome: 'refused', itemId: 'slack-order-7' });

    // A legacy (delta-less) sent row fences re-entry: the planner drops
    // the retried transition as already-notified, and that plan drop is
    // journaled too — the dedupe itself leaves a durable trace.
    writeFileSync(boardNotifyLedgerPath(dir), `${JSON.stringify({
      v: 1, at: new Date(now).toISOString(), itemId: 'slack-order-7', state: 'BLOCKED',
      channel: 'slack', thread: TS_A, receipt: 'fake-legacy-receipt',
    })}\n`);
    now += 60_000;
    expect(await cmdFleetBoardNotify(['--root', root, '--state-dir', dir, '--json'], { senders: { slack }, now: () => now })).toBe(0);
    const fenced = lastJson(log);
    expect(fenced).toMatchObject({ status: 'completed', planned: 0 });
    expect(fenced.dropped).toHaveLength(1);
    const rows = readRows();
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({
      stage: 'plan', outcome: 'drop', itemId: 'slack-order-7', state: 'BLOCKED',
      channel: 'slack', thread: TS_A, reason: 'BLOCKED dropped: already notified',
    });
    expect(slack).toHaveBeenCalledTimes(2);
  });

  it('exits 2 on bad flags and prints nothing on stdout', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetBoardNotify(['--bogus'])).toBe(2);
    expect(await cmdFleetBoardNotify(['--root', 'relative/path'])).toBe(2);
    expect(await cmdFleetBoardNotify(['--dry-run', '--dry-run'])).toBe(2);
    expect(await cmdFleetBoardNotify(['--limit', '0'])).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
  });
});
