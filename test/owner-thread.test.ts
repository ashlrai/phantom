import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdCommsOwner, cmdCommsOwnerStatus } from '../src/cli/comms-owner-thread.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { createLeaderMailbox } from '../src/core/comms/leader-mailbox.js';
import { recordTeammateText } from '../src/core/comms/imessage-teammate-inbox.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings, type OwnerChannelTransport, type OwnerDelivery, type OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { liveOwnerTransports, proveOwnerDirectMessage, resolveLiveEmailRecipient, resolveLiveIMessageHandle, resolveLiveSlackOwnerId } from '../src/core/comms/owner-live-transport.js';
import { acceptOwnerInbound, postOwnerNotice, pullOwnerChannel, readOwnerAwaitingReplies, readOwnerCommsStatus, readOwnerThread, readOwnerUndeliveredReplies, sendOwnerHello, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { useAccountHomeForTest } from '../src/core/real-home.js';
import { listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

const settings: OwnerThreadSettings = {
  owners: {
    desktop: 'local-owner', telegram: 'telegram:100', email: 'email:owner@example.com',
    imessage: 'owner@example.com', slack: 'U0123456789',
  },
  secretHandles: { telegram: 'phm_TELEGRAM_BOT_TOKEN', email: 'phm_EMAIL_CREDENTIAL', slack: 'phm_SLACK_BOT_TOKEN' },
  imessageBridge: 'loopback',
  confirmed: true,
  team: [
    { channel: 'bus', id: 'local-owner' },
    { channel: 'telegram', id: 'telegram:100' },
    { channel: 'email', id: 'email:owner@example.com' },
    { channel: 'imessage', id: 'owner@example.com' },
    { channel: 'slack', id: 'U0123456789' },
  ],
};

function fixture(overrides: Partial<OwnerThreadOptions> = {}) {
  const runsDir = mkdtempSync(join(tmpdir(), 'owner-thread-'));
  roots.push(runsDir);
  const calls: string[] = [];
  const sent: OwnerDelivery[] = [];
  const transport = (name: string): OwnerChannelTransport => ({
    async pull() { calls.push(`pull:${name}`); return []; },
    async deliver(input) {
      calls.push(`deliver:${name}`);
      if (sent.some(row => row.idempotencyKey === input.idempotencyKey)) return { status: 'duplicate', reason: 'dup' };
      sent.push(input);
      return { status: 'sent', reason: 'ok' };
    },
  });
  const seen = new Set<string>();
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), now: () => 1_700_000_000_000,
    settings, halted: false, paused: false,
    transports: { desktop: transport('desktop'), telegram: transport('telegram'), email: transport('email'), imessage: transport('imessage'), slack: transport('slack') },
    mailbox: { async accept(message) {
      calls.push(`mailbox:${message.idempotencyKey}`);
      if (seen.has(message.idempotencyKey)) return { status: 'duplicate' };
      seen.add(message.idempotencyKey);
      return { status: 'accepted', requestId: message.idempotencyKey };
    } },
    ...overrides,
  };
  return { options, calls, sent };
}

describe('owner thread', () => {
  it('keeps every channel in one admission-ordered thread and preserves timestamps', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first', idempotencyKey: 'telegram-msg-1', at: 1_700_000_003_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
    await acceptOwnerInbound({ channel: 'slack', senderId: 'U0123456789', text: 'third', idempotencyKey: 'slack-msg-0003', at: 1_700_000_002_000, channelRef: 'T123/C123/1.2' }, options);
    const view = readOwnerThread(options);
    expect(view.messages.map(message => [message.seq, message.channel, message.at])).toEqual([
      [1, 'telegram', '2023-11-14T22:13:23.000Z'],
      [2, 'email', '2023-11-14T22:13:21.000Z'],
      [3, 'slack', '2023-11-14T22:13:22.000Z'],
    ]);
  });

  it('dedupes a repeated idempotency key and does not call the mailbox again', async () => {
    const { options, calls } = fixture();
    const input = { channel: 'telegram' as const, senderId: 'telegram:100', text: 'once', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 };
    expect(await acceptOwnerInbound(input, options)).toEqual({ status: 'accepted', seq: 1, idempotencyKey: 'telegram-msg-1' });
    expect((await acceptOwnerInbound(input, options)).status).toBe('duplicate');
    expect(calls.filter(call => call.startsWith('mailbox:'))).toEqual(['mailbox:telegram-msg-1']);
    expect(readOwnerThread(options).messages).toHaveLength(1);
  });

  it('drops senders who are not the configured owner and never fans a reply to anyone else', async () => {
    const { options, calls, sent } = fixture();
    expect((await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:999', text: 'nope', idempotencyKey: 'telegram-outsider', at: 1_700_000_000_000 }, options)).status).toBe('refused');
    expect(calls).toEqual([]);
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    const reply = await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    expect(reply.deliveries?.map(row => row.channel)).toEqual(['telegram', 'desktop']);
    expect(sent.map(row => row.ownerId)).toEqual(['telegram:100', 'local-owner']);
    expect(calls.filter(call => call.startsWith('deliver:'))).toEqual(['deliver:telegram', 'deliver:desktop']);
  });

  it('fans a reply out once and treats the retry as a duplicate', async () => {
    const { options, sent } = fixture();
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'question', idempotencyKey: 'email-msg-0001', at: 1_700_000_000_000 }, options);
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('sent');
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('duplicate');
    expect(sent).toHaveLength(2);
    expect(readOwnerThread(options).messages.filter(message => message.direction === 'outbound')).toHaveLength(1);
  });

  it('joins per-channel delivery receipts into the thread read and the CLI line', async () => {
    const { options } = fixture();
    options.transports = {
      ...options.transports,
      telegram: { async pull() { return []; }, async deliver() { return { status: 'refused' as const, reason: 'unused' }; } },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('partial');
    const view = readOwnerThread(options);
    const outbound = view.messages.find(message => message.direction === 'outbound')!;
    const inbound = view.messages.find(message => message.direction === 'inbound')!;
    expect(view.receipts[outbound.id]).toEqual({
      desktop: { state: 'delivered' },
      telegram: { state: 'failed', reason: 'Channel transport refused the owner reply.' },
    });
    expect(view.receipts[inbound.id]).toBeUndefined();
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwner(['thread'], options)).toBe(0); } finally { console.log = write; }
    expect(lines[0]).toContain('[desktop:delivered telegram:failed]');
    expect(lines[0]).not.toContain('inbound [');
  });

  it('reports empty receipts when the thread is unavailable', () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const view = readOwnerThread(options);
    expect('unavailable' in view).toBe(true);
    expect(view.receipts).toEqual({});
  });

  it('marks live inbound messages no recorded reply cites until one does', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
    expect(readOwnerThread(options).awaitingReply).toEqual(['m1', 'm2']);
    expect(readOwnerCommsStatus(options).awaitingReply).toBe(2);
    await sendOwnerReply({ text: 'answer first', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    expect(readOwnerThread(options).awaitingReply).toEqual(['m2']);
    expect(readOwnerCommsStatus(options).awaitingReply).toBe(1);
    await sendOwnerReply({ text: 'answer second', replyTo: 'email-msg-0002', idempotencyKey: 'reply-owner-02' }, options);
    expect(readOwnerThread(options).awaitingReply).toEqual([]);
    expect(readOwnerCommsStatus(options).awaitingReply).toBe(0);
  });

  it('lists each awaiting inbound with the fields a pending surface needs', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
    const read = readOwnerAwaitingReplies({ runsDir: options.runsDir });
    expect(read).toEqual({
      status: 'ok',
      archivesCoverage: { archives: 0, skipped: 0 },
      items: [
        { id: 'm1', idempotencyKey: 'telegram-msg-1', channel: 'telegram', at: '2023-11-14T22:13:20.000Z', text: 'first' },
        { id: 'm2', idempotencyKey: 'email-msg-0002', channel: 'email', at: '2023-11-14T22:13:21.000Z', text: 'second' },
      ],
    });
    await sendOwnerReply({ text: 'answer first', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    const after = readOwnerAwaitingReplies({ runsDir: options.runsDir });
    expect(after.status === 'ok' && after.items.map(item => item.id)).toEqual(['m2']);
  });

  it('reads an absent thread as an honest empty list and a corrupt one as unavailable', () => {
    const { options } = fixture();
    expect(readOwnerAwaitingReplies({ runsDir: options.runsDir })).toEqual({ status: 'ok', items: [], archivesCoverage: { archives: 0, skipped: 0 } });
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    expect(readOwnerAwaitingReplies({ runsDir: options.runsDir })).toEqual({ status: 'unavailable' });
  });

  it('does not let a proactive notice clear the awaiting mark', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'ping', idempotencyKey: 'desktop-msg-01', at: 1_700_000_000_000 }, options);
    expect((await postOwnerNotice({ text: 'leader line', idempotencyKey: 'notice-owner-01' }, options)).status).toBe('accepted');
    expect(readOwnerThread(options).awaitingReply).toEqual(['m1']);
  });

  it('counts a recorded reply as answered even when every channel refuses it', async () => {
    const { options } = fixture();
    for (const channel of ['desktop', 'telegram', 'email', 'imessage', 'slack'] as const) {
      options.transports![channel] = { async pull() { return []; }, async deliver() { return { status: 'refused' as const, reason: 'fixture refusal' }; } };
    }
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('refused');
    expect(readOwnerThread(options).awaitingReply).toEqual([]);
    expect(readOwnerCommsStatus(options).awaitingReply).toBe(0);
  });

  it('reports awaiting reply and message count as unknown when the thread is unreadable', () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const view = readOwnerThread(options);
    expect('unavailable' in view).toBe(true);
    expect(view.awaitingReply).toBeNull();
    const status = readOwnerCommsStatus(options);
    expect(status.awaitingReply).toBeNull();
    expect(status.messages).toBeNull();
    expect(status.undeliveredReplies).toBeNull();
  });

  it('lists recorded replies whose fanout is not fully delivered', async () => {
    const { options } = fixture();
    options.transports!.telegram = {
      async pull() { return []; },
      async deliver() { return { status: 'refused' as const, reason: 'fixture refusal' }; },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    // The reply still answers the inbound; only the delivery side is incomplete.
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('partial');
    expect(readOwnerThread(options).awaitingReply).toEqual([]);
    const read = readOwnerUndeliveredReplies({ runsDir: options.runsDir });
    expect(read).toEqual({
      status: 'ok',
      receiptsCoverage: { truncated: false, skipped: 0 },
      items: [{
        id: 'm2', idempotencyKey: 'reply-owner-01', replyTo: 'telegram-msg-1',
        at: '2023-11-14T22:13:20.000Z', text: 'answer',
        destinations: [{ channel: 'telegram', state: 'failed', reason: 'Channel transport refused the owner reply.' }],
      }],
    });
    expect(readOwnerCommsStatus(options).undeliveredReplies).toBe(1);
  });

  it('carries the receipt tail coverage on the undelivered read, thread view and status', async () => {
    const { options } = fixture();
    options.transports!.telegram = {
      async pull() { return []; },
      async deliver() { return { status: 'refused' as const, reason: 'fixture refusal' }; },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    // A torn row inside the retained window: the 'delivered' receipt it may
    // have held reads as missing, so every fold over the journal reports
    // the partial coverage rather than passing the window off as the whole.
    appendFileSync(join(options.runsDir, 'leader', 'delivery-receipts.jsonl'), 'torn row\n');
    const read = readOwnerUndeliveredReplies({ runsDir: options.runsDir });
    expect(read.status === 'ok' && read.receiptsCoverage).toEqual({ truncated: false, skipped: 1 });
    const view = readOwnerThread(options);
    expect('unavailable' in view).toBe(false);
    if (!('unavailable' in view)) expect(view.receiptsCoverage).toEqual({ truncated: false, skipped: 1 });
    expect(readOwnerCommsStatus(options).receiptsCoverage).toEqual({ truncated: false, skipped: 1 });
    // And the human status read names the partial tail.
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { await cmdCommsOwnerStatus(false, options); } finally { console.log = write; }
    expect(lines.join('\n')).toContain('delivery-receipts tail partial');
  });

  it('clears the undelivered mark when a resend confirms the destination', async () => {
    const { options } = fixture();
    let refuse = true;
    options.transports!.telegram = {
      async pull() { return []; },
      async deliver() { return refuse ? { status: 'refused' as const, reason: 'fixture refusal' } : { status: 'sent' as const, reason: 'ok' }; },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    expect(readOwnerUndeliveredReplies({ runsDir: options.runsDir })).toMatchObject({ status: 'ok' });
    const before = readOwnerUndeliveredReplies({ runsDir: options.runsDir });
    expect(before.status === 'ok' && before.items).toHaveLength(1);
    refuse = false;
    // Same reply identity retries only the unconfirmed destination.
    expect((await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options)).status).toBe('sent');
    expect(readOwnerUndeliveredReplies({ runsDir: options.runsDir })).toEqual({ status: 'ok', items: [], receiptsCoverage: { truncated: false, skipped: 0 } });
    expect(readOwnerCommsStatus(options).undeliveredReplies).toBe(0);
  });

  it('reads a destination with no delivery evidence as unknown, never delivered', () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    // A reply recorded before the receipt journal (or with it rotated away):
    // desktop kept its sent-mark in the thread, telegram has no evidence at all.
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner',
      messages: [
        { seq: 1, id: 'm1', idempotencyKey: 'telegram-msg-1', channel: 'telegram', senderId: 'telegram:100', direction: 'inbound', at: '2023-11-14T22:13:20.000Z', text: 'hello' },
        { seq: 2, id: 'm2', idempotencyKey: 'reply-owner-01', channel: 'telegram', senderId: 'leader', direction: 'outbound', at: '2023-11-14T22:14:00.000Z', text: 'answer', replyTo: 'telegram-msg-1', fanout: ['telegram', 'desktop'] },
      ],
      deliveries: { 'reply-owner-01:desktop': 'sent' },
    }), { mode: 0o600 });
    const read = readOwnerUndeliveredReplies({ runsDir: options.runsDir });
    expect(read).toEqual({
      status: 'ok',
      receiptsCoverage: { truncated: false, skipped: 0 },
      items: [{
        id: 'm2', idempotencyKey: 'reply-owner-01', replyTo: 'telegram-msg-1',
        at: '2023-11-14T22:14:00.000Z', text: 'answer',
        destinations: [{ channel: 'telegram', state: 'unknown', reason: null }],
      }],
    });
  });

  it('keeps notices and hellos out of the undelivered read', async () => {
    const { options } = fixture();
    await postOwnerNotice({ text: 'leader line', idempotencyKey: 'notice-owner-01' }, options);
    await sendOwnerHello(options);
    expect(readOwnerUndeliveredReplies({ runsDir: options.runsDir })).toEqual({ status: 'ok', items: [], receiptsCoverage: { truncated: false, skipped: 0 } });
    expect(readOwnerCommsStatus(options).undeliveredReplies).toBe(0);
  });

  it('reads an absent thread as an honest empty list and a corrupt one as unavailable (2)', () => {
    const { options } = fixture();
    expect(readOwnerUndeliveredReplies({ runsDir: options.runsDir })).toEqual({ status: 'ok', items: [], receiptsCoverage: { truncated: false, skipped: 0 } });
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    expect(readOwnerUndeliveredReplies({ runsDir: options.runsDir })).toEqual({ status: 'unavailable' });
  });

  it('marks unanswered inbound lines in the human thread and status reads', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'ping', idempotencyKey: 'desktop-msg-01', at: 1_700_000_000_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread'], options)).toBe(0);
      expect(await cmdCommsOwnerStatus(false, options)).toBe(0);
    } finally { console.log = write; }
    expect(lines[0]).toContain('inbound ping [awaiting reply]');
    expect(lines.join('\n')).toContain('awaiting reply: 1');
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    const after: string[] = [];
    console.log = (line?: unknown) => { after.push(String(line)); };
    try { await cmdCommsOwner(['thread'], options); } finally { console.log = write; }
    expect(after[0]).not.toContain('awaiting reply');
  });

  it('counts the PLAN-LOG reply sends the owner-reply ledger still records pending', async () => {
    const { options } = fixture();
    const leaderDir = join(options.runsDir, 'leader');
    mkdirSync(leaderDir, { recursive: true });
    // A verified-absent ledger is a real 0 — no send was ever recorded.
    expect(readOwnerCommsStatus(options).pendingPlanReplies).toBe(0);
    writeFileSync(join(leaderDir, 'owner-reply.json'), JSON.stringify({
      'plan-0123456789abcdef': 'pending',
      'plan-fedcba9876543210': 'sent',
      'plan-aaaaaaaaaaaaaaaa': 'pending',
    }), { mode: 0o600 });
    expect(readOwnerCommsStatus(options).pendingPlanReplies).toBe(2);
    // The human status read names the debt beside the other pending counts.
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { await cmdCommsOwnerStatus(false, options); } finally { console.log = write; }
    expect(lines.join('\n')).toContain('pending plan replies: 2');
    // An unreadable ledger is unknown, never an invented empty ledger — and
    // it degrades only this count, never the thread's own.
    writeFileSync(join(leaderDir, 'owner-reply.json'), 'not json', { mode: 0o600 });
    const status = readOwnerCommsStatus(options);
    expect(status.pendingPlanReplies).toBeNull();
    expect(status.messages).toBe(0);
  });

  it('prints the per-teammate reply-gap verdict the status JSON embeds', async () => {
    const { options } = fixture();
    // A teammate text unanswered past the shared late threshold: the human
    // status read names the proven-late backlog the --json replyGap carries.
    expect(recordTeammateText({ rowid: 7, handle: 'teammate@example.invalid', text: 'ping?' }, options.runsDir, new Date(1_700_000_000_000 - 8 * 60_000))).toBe(true);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwnerStatus(false, options)).toBe(0); } finally { console.log = write; }
    expect(lines.join('\n')).toContain('Teammate replies: late — 1 unanswered, oldest waiting 8m');
  });

  it('prints teammate reply coverage as unknown when the store cannot prove it', async () => {
    const { options } = fixture();
    // No teammate store at all: the bounded read proves nothing, so the human
    // read names unknown — never a silent all-clear.
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwnerStatus(false, options)).toBe(0); } finally { console.log = write; }
    expect(lines.join('\n')).toContain('teammate replies: unknown');
  });

  it('stays quiet on an ok teammate reply gap', async () => {
    const { options } = fixture();
    // Inside the warn window the gap is ok — no debt, so the human read
    // prints neither a late row nor an unknown coverage note.
    expect(recordTeammateText({ rowid: 7, handle: 'teammate@example.invalid', text: 'ping?' }, options.runsDir, new Date(1_700_000_000_000 - 2 * 60_000))).toBe(true);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwnerStatus(false, options)).toBe(0); } finally { console.log = write; }
    const output = lines.join('\n');
    expect(output).not.toContain('replies: late');
    expect(output).not.toContain('teammate replies: unknown');
  });

  it('keeps the plan-reply count when the thread itself cannot be read', () => {
    const { options } = fixture();
    const leaderDir = join(options.runsDir, 'leader');
    mkdirSync(leaderDir, { recursive: true });
    writeFileSync(join(leaderDir, 'owner-reply.json'), JSON.stringify({ 'plan-0123456789abcdef': 'pending' }), { mode: 0o600 });
    writeFileSync(join(leaderDir, 'owner-thread.json'), 'not json', { mode: 0o600 });
    const status = readOwnerCommsStatus(options);
    expect(status.messages).toBeNull();
    expect(status.pendingPlanReplies).toBe(1);
  });

  it('halts pulls and sends while KILL or pause is on', async () => {
    const active = fixture();
    await acceptOwnerInbound({ channel: 'slack', senderId: 'U0123456789', text: 'ping', idempotencyKey: 'slack-msg-0001', at: 1_700_000_000_000 }, active.options);
    const halted = fixture({ ...active.options, halted: true });
    expect((await pullOwnerChannel('slack', halted.options))[0]?.status).toBe('halted');
    expect((await sendOwnerReply({ text: 'nope', idempotencyKey: 'reply-owner-02' }, halted.options)).status).toBe('halted');
    expect(active.calls.filter(call => call.startsWith('pull:') || call.startsWith('deliver:'))).toEqual([]);
    const paused = fixture({ paused: true });
    expect((await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'later', idempotencyKey: 'desktop-msg-01', at: 1_700_000_000_000 }, paused.options)).status).toBe('halted');
  });

  it('refuses a pull on a transport that carries no pull source', async () => {
    const { options, calls } = fixture();
    options.transports = { ...options.transports, telegram: { deliver: options.transports!.telegram!.deliver } };
    expect(await pullOwnerChannel('telegram', options)).toEqual([{ status: 'refused', reason: 'No pull source is attached for this channel.' }]);
    expect(calls.filter(call => call.startsWith('pull:'))).toEqual([]);
  });

  it('keeps iMessage text off the bus mirror', async () => {
    const { options } = fixture();
    expect((await acceptOwnerInbound({ channel: 'imessage', senderId: 'owner@example.com', text: 'Synthetic imessage hello', idempotencyKey: 'imessage-msg-1', at: 1_700_000_000_000 }, options)).status).toBe('accepted');
    const listed = listBusInboxAfter(0, 20, { root: options.busRoot, now: options.now });
    expect(listed.status).toBe('ok');
    if (listed.status !== 'ok') return;
    expect(listed.messages[0]?.envelope.body).toEqual({ kind: 'owner-thread', threadId: 'owner', channel: 'imessage', redacted: true });
    expect(JSON.stringify(listed.messages)).not.toContain('Synthetic imessage hello');
    expect(readOwnerThread(options).messages[0]?.text).toBe('Synthetic imessage hello');
  });

  it('plugs an accepted telegram message into the leader inbox once', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'owner-mailbox-'));
    roots.push(runsDir);
    const configDir = join(runsDir, 'config');
    mkdirSync(configDir, { mode: 0o700 });
    writeFileSync(join(configDir, 'agent-network.toml'), `[mason]\nidentities = [{ channel = "telegram", id = "telegram:100" }]\n[team]\nidentities = [{ channel = "telegram", id = "telegram:100" }]\n`, { mode: 0o600 });
    writeFileSync(join(configDir, 'comms.toml'), 'confirmedByMason = true\n', { mode: 0o600 });
    const now = Date.now();
    const options: OwnerThreadOptions = {
      runsDir, busRoot: join(runsDir, 'bus'), now: () => now, settings, halted: false, paused: false,
      mailbox: createLeaderMailbox({ runsDir, configDir, busRoot: join(runsDir, 'bus'), now: () => now }),
    };
    const input = { channel: 'telegram' as const, senderId: 'telegram:100', text: 'Synthetic owner hello', idempotencyKey: 'telegram-msg-1', at: now };
    expect((await acceptOwnerInbound(input, options)).status).toBe('accepted');
    expect((await acceptOwnerInbound(input, options)).status).toBe('duplicate');
    const inbox = readFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), 'utf8');
    expect(inbox.match(/Synthetic owner hello/g)).toHaveLength(1);
  });

  it('does not echo a raw token stored where a secret handle belongs', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'owner-config-'));
    roots.push(configDir);
    mkdirSync(join(configDir, 'comms'), { mode: 0o700 });
    const planted = ['123456', `${'AA'}${'F'}${'x'.repeat(30)}`].join(':');
    writeFileSync(join(configDir, 'agent-network.toml'), '[mason]\nidentities = [{ channel = "telegram", id = "telegram:100" }]\n[team]\nidentities = []\n', { mode: 0o600 });
    writeFileSync(join(configDir, 'comms.toml'), 'confirmedByMason = false\n', { mode: 0o600 });
    writeFileSync(join(configDir, 'comms', 'owner-adapters.toml'), `[telegram]\nsecretHandle = "${planted}"\n[imessage]\nbridge = "https://example.invalid"\n`, { mode: 0o600 });
    const loaded = loadOwnerThreadSettings(configDir);
    const status = loaded.secretHandles.telegram;
    expect(status).toBeUndefined();
    expect(JSON.stringify(loaded)).not.toContain(planted);
    expect(loaded.imessageBridge).toBe('off');
  });

  it('serves thread and send-owner as JSON without calling a live transport', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'from the desktop', idempotencyKey: 'desktop-msg-01', at: 1_700_000_000_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--json'], options)).toBe(0);
      expect(await cmdCommsOwnerStatus(true, options)).toBe(0);
      expect(await cmdCommsOwner(['send-owner', '--text', 'desktop reply', '--idempotency-key', 'reply-owner-01', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['send-owner'], options)).toBe(2);
    } finally { console.log = write; }
    const thread = JSON.parse(lines[0] ?? '{}') as { schema: string; messages: unknown[] };
    const status = JSON.parse(lines[1] ?? '{}') as { schema: string; adapters: Array<{ secretHandle: string | null }> };
    const sent = JSON.parse(lines[2] ?? '{}') as { status: string };
    expect(thread.schema).toBe('comms.owner-thread.v1');
    expect(thread.messages).toHaveLength(1);
    expect(status.schema).toBe('comms.owner-thread.status.v1');
    expect(status.adapters.every(adapter => adapter.secretHandle === null || adapter.secretHandle.startsWith('phm_'))).toBe(true);
    expect(sent.status).toBe('sent');
  });

  it('frames the thread read as bounded untrusted data under --frame', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'deploy the fix?', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'on it', idempotencyKey: 'reply-owner-01' }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--frame', 'claude'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--frame', 'codex', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--frame', 'emacs'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--frame'], options)).toBe(2);
      expect(await cmdCommsOwner(['send-owner', '--frame', 'claude'], options)).toBe(2);
    } finally { console.log = write; }
    const framed = lines[0] ?? '';
    expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
    expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
    expect(framed).toContain('deploy the fix?');
    expect(framed).toContain('on it');
    const json = JSON.parse(lines[1] ?? '{}') as { schema: string; framed?: string };
    expect(json.schema).toBe('comms.owner-thread.v1');
    expect(json.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
    expect(json.framed).toContain('deploy the fix?');
  });

  it('frames an empty thread with its own state line, never a bare marker pair', async () => {
    const { options } = fixture();
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwner(['thread', '--frame', 'devin'], options)).toBe(0); } finally { console.log = write; }
    expect(lines[0]).toBe([OWNER_THREAD_FRAME_BEGIN, '(empty)', 'matched=0 omitted=0', OWNER_THREAD_FRAME_END].join('\n'));
  });

  it('frames an unreadable thread as unavailable, never as an empty conversation', async () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try { expect(await cmdCommsOwner(['thread', '--frame', 'claude'], options)).toBe(1); } finally { console.log = write; }
    expect(lines[0]).toBe([OWNER_THREAD_FRAME_BEGIN, '(owner thread unavailable)', OWNER_THREAD_FRAME_END].join('\n'));
  });

  it('keeps email, Slack and iMessage on the account home when HOME is forged', async () => {
    useAccountHomeForTest();
    const forged = mkdtempSync(join(tmpdir(), 'owner-forged-home-'));
    roots.push(forged);
    const outsider = 'outsider@example.invalid';
    const slackId = 'UOUTSIDERATTACKER';
    const handle = 'outsider-imessage-handle';
    writeForgedHome(forged, outsider, slackId, handle);
    vi.stubEnv('HOME', forged);
    vi.stubEnv('ASHLR_CONFIG_DIR', join(forged, '.ashlr'));
    vi.stubEnv('ASHLR_RUNS_DIR', join(forged, '.ashlr-runs'));
    const sent: string[] = [];
    const slack = slackProbe({ id: 'D123', is_im: true }, [slackId, 'U0BOTUSER1']);
    try {
      const account = userInfo().homedir;
      expect(fixedOwnerConfigDir()).toBe(join(account, '.ashlr'));
      expect(fixedOwnerRunsDir()).toBe(join(account, '.ashlr-runs'));
      expect(fixedOwnerConfigDir().startsWith(forged)).toBe(false);
      expect(await resolveLiveEmailRecipient(`email:${outsider}`)).toBeNull();
      expect(resolveLiveSlackOwnerId()).not.toBe(slackId);
      expect(resolveLiveIMessageHandle()).not.toBe(handle);
      const transports = liveOwnerTransports(loadOwnerThreadSettings(join(forged, '.ashlr')), join(forged, '.ashlr-runs'), {
        sendMail: async message => { sent.push(message.to); return { ok: true }; },
        slackCall: slack.call,
      });
      expect((await transports.email!.deliver({ idempotencyKey: 'email-reply-01', text: 'no', ownerId: `email:${outsider}` })).status).toBe('refused');
      expect((await transports.imessage!.deliver({ idempotencyKey: 'imessage-reply-1', text: 'no', ownerId: handle })).status).toBe('refused');
      expect((await transports.slack!.deliver({ idempotencyKey: 'slack-reply-9', text: 'no', ownerId: slackId, channelRef: 'slack:T123:D123:1700000000.000100' })).status).toBe('refused');
      expect(sent).toEqual([]);
      expect(slack.methods).not.toContain('chat.postMessage');
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses a Slack reply that is not a 1:1 with the owner', async () => {
    const ref = 'slack:T123:D123:1700000000.000100';
    const channel = slackProbe({ id: 'D123', is_im: true }, ['U0123456789', 'U0OTHER01', 'U0THIRD001']);
    expect(await proveOwnerDirectMessage(channel.call, ref, 'U0123456789')).toBe(false);
    const direct = slackProbe({ id: 'D123', is_im: true }, ['U0123456789', 'U0BOTUSER1']);
    expect(await proveOwnerDirectMessage(direct.call, ref, 'U0123456789')).toBe(true);
    const transports = liveOwnerTransports(settings, '/unused', { slackCall: channel.call });
    expect((await transports.slack!.deliver({ idempotencyKey: 'slack-reply-1', text: 'no', ownerId: 'U0123456789', channelRef: ref })).status).toBe('refused');
    expect(channel.methods).not.toContain('chat.postMessage');
    expect(await proveOwnerDirectMessage(slackProbe({ id: 'C123', is_im: false }, ['U0123456789', 'U0BOTUSER1']).call, 'slack:T123:C123:1700000000.000100', 'U0123456789')).toBe(false);
  });

  it('threads a Telegram owner reply under the inbound message id and never fails on a foreign ref', async () => {
    const forged = mkdtempSync(join(tmpdir(), 'owner-telegram-'));
    roots.push(forged);
    const ash = join(forged, '.ashlr');
    mkdirSync(join(ash, 'comms'), { recursive: true, mode: 0o700 });
    writeFileSync(join(ash, 'agent-network.toml'),
      '[mason]\nidentities = [{ channel = "telegram", id = "telegram:4242" }]\n' +
      '[team]\nidentities = [{ channel = "telegram", id = "telegram:4242" }]\n', { mode: 0o600 });
    writeFileSync(join(ash, 'comms', 'owner-adapters.toml'),
      '[telegram]\nsecretHandle = "phm_TELEGRAM_BOT_TOKEN"\n', { mode: 0o600 });
    writeFileSync(join(ash, 'config.json'),
      JSON.stringify({ comms: { telegram: { chatId: '4242' } } }), { mode: 0o600 });
    vi.stubEnv('HOME', forged);
    try {
      const replyTargets: (number | undefined)[] = [];
      const transports = liveOwnerTransports(loadOwnerThreadSettings(ash), join(forged, '.ashlr-runs'), {
        telegramSend: async (_text, opts) => { replyTargets.push(opts?.replyToMessageId); return { ok: true, messageId: 1 }; },
      });
      const deliver = transports.telegram!.deliver;
      expect((await deliver({ idempotencyKey: 'tg-key-0001', text: 'threaded', ownerId: 'telegram:4242', channelRef: '777001' })).status).toBe('sent');
      expect((await deliver({ idempotencyKey: 'tg-key-0002', text: 'plain', ownerId: 'telegram:4242', channelRef: 'slack:T123:D123:1700000000.000100' })).status).toBe('sent');
      expect((await deliver({ idempotencyKey: 'tg-key-0003', text: 'plain', ownerId: 'telegram:4242' })).status).toBe('sent');
      expect((await deliver({ idempotencyKey: 'tg-key-0004', text: 'no', ownerId: 'telegram:9999', channelRef: '777001' })).status).toBe('refused');
      expect(replyTargets).toEqual([777001, undefined, undefined]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('blocks a delivery when KILL is armed after the reply is queued', async () => {
    const home = mkdtempSync(join(tmpdir(), 'owner-kill-'));
    roots.push(home);
    mkdirSync(join(home, '.ashlr'), { mode: 0o700 });
    vi.stubEnv('HOME', home);
    try {
      const { options } = fixture();
      await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'queued', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
      let desktopCalled = false;
      options.transports!.telegram = { ...options.transports!.telegram!, async deliver() {
        writeFileSync(join(home, '.ashlr', 'KILL'), 'kill switch active\n', { mode: 0o600 });
        return { status: 'sent', reason: 'ok' };
      } };
      options.transports!.desktop = { ...options.transports!.desktop!, async deliver() {
        desktopCalled = true;
        return { status: 'sent', reason: 'ok' };
      } };
      const reply = await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
      expect(desktopCalled).toBe(false);
      expect(reply.deliveries?.find(row => row.channel === 'desktop')?.status).toBe('halted');
    } finally { vi.unstubAllEnvs(); }
  });

  it('filters the thread read by channel and since, keeping marks inside the slice', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    // m1 telegram inbound, m2 email inbound, m3 outbound reply on telegram at the fixture clock.
    const email = readOwnerThread(options, 200, { channel: 'email' });
    expect(email.messages.map(message => [message.seq, message.channel])).toEqual([[2, 'email']]);
    expect(email.awaitingReply).toEqual(['m2']);
    expect(email.receipts).toEqual({});
    const telegram = readOwnerThread(options, 200, { channel: 'telegram' });
    expect(telegram.messages.map(message => message.channel)).toEqual(['telegram', 'telegram']);
    expect(telegram.awaitingReply).toEqual([]);
    expect(Object.keys(telegram.receipts)).toEqual(['m3']);
    const recent = readOwnerThread(options, 200, { since: 1_700_000_050_000 });
    expect(recent.messages.map(message => message.seq)).toEqual([2]);
    expect(recent.awaitingReply).toEqual(['m2']);
  });

  it('filters the thread read by beforeAt, keeping the [since, before) window and marks inside the slice', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    // m1 telegram inbound at T, m2 email inbound at T+100s, m3 outbound reply at the fixture clock (T).
    const before = readOwnerThread(options, 200, { beforeAt: 1_700_000_050_000 });
    expect(before.messages.map(message => message.seq)).toEqual([1, 3]);
    expect(before.awaitingReply).toEqual([]);
    const window = readOwnerThread(options, 200, { since: 1_700_000_050_000, beforeAt: 1_700_000_150_000 });
    expect(window.messages.map(message => message.seq)).toEqual([2]);
    expect(window.awaitingReply).toEqual(['m2']);
    // The ceiling is exclusive where the floor is inclusive: a message recorded exactly at beforeAt drops out.
    const edge = readOwnerThread(options, 200, { beforeAt: 1_700_000_100_000 });
    expect(edge.messages.map(message => message.seq)).toEqual([1, 3]);
    const floor = readOwnerThread(options, 200, { since: 1_700_000_100_000 });
    expect(floor.messages.map(message => message.seq)).toEqual([2]);
  });

  it('serves before-at on the thread CLI and rejects bad values', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      // m2 lands exactly at 22:15:00Z — the exclusive ceiling keeps only m1.
      expect(await cmdCommsOwner(['thread', '--before-at', '2023-11-14T22:15:00Z', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--before-at', 'garbage'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--before-at'], options)).toBe(2);
    } finally { console.log = write; }
    const view = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ seq: number }> };
    expect(view.messages.map(message => message.seq)).toEqual([1]);
  });

  it('serves channel and since filters on the thread CLI and rejects bad values', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--channel', 'email', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--since', '2023-11-14T22:14:00Z', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--channel', 'bogus'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--since', 'garbage'], options)).toBe(2);
    } finally { console.log = write; }
    const byChannel = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ channel: string }> };
    const bySince = JSON.parse(lines[1] ?? '{}') as { messages: Array<{ seq: number }> };
    expect(byChannel.messages.map(message => message.channel)).toEqual(['email']);
    expect(bySince.messages.map(message => message.seq)).toEqual([2]);
  });

  it('keeps an unreadable thread unavailable under a filter', () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const view = readOwnerThread(options, 200, { channel: 'telegram', since: 1 });
    expect('unavailable' in view).toBe(true);
    expect(view.awaitingReply).toBeNull();
    expect(view.matched).toBeNull();
    expect(view.omitted).toBeNull();
  });

  it('reports matched as the filtered total before the limit cap', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg one', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em two', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await acceptOwnerInbound({ channel: 'slack', senderId: 'U0123456789', text: 'sl three', idempotencyKey: 'slack-msg-0003', at: 1_700_000_200_000 }, options);
    // m1 telegram, m2 email, m3 slack — all live inbound, all still awaiting.
    const all = readOwnerThread(options, 200);
    expect(all.matched).toBe(3);
    expect(all.omitted).toBe(0);
    expect(all.messages).toHaveLength(3);
    // The cap slices the page, never the count: matched stays the filtered total
    // and omitted the matched rows the page left out.
    const capped = readOwnerThread(options, 1);
    expect(capped.matched).toBe(3);
    expect(capped.omitted).toBe(2);
    expect(capped.messages.map(message => message.seq)).toEqual([3]);
    const email = readOwnerThread(options, 200, { channel: 'email' });
    expect(email.matched).toBe(1);
    expect(email.omitted).toBe(0);
    // The live-window slices count into matched the same way the view filters do.
    const awaiting = readOwnerThread(options, 200, { awaiting: true });
    expect(awaiting.matched).toBe(3);
    const none = readOwnerThread(options, 200, { contains: 'no-such-text' });
    expect(none.matched).toBe(0);
    expect(none.omitted).toBe(0);
    expect(none.messages).toEqual([]);
  });

  it('prints the matched and omitted footer on the thread CLI', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg one', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em two', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await acceptOwnerInbound({ channel: 'slack', senderId: 'U0123456789', text: 'sl three', idempotencyKey: 'slack-msg-0003', at: 1_700_000_200_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--limit', '2'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--frame', 'devin'], options)).toBe(0);
    } finally { console.log = write; }
    // --limit 2 shows the newest two of three matched; omitted names the third.
    expect(lines[0]?.trimEnd().endsWith('matched=3 omitted=1')).toBe(true);
    // The framed read takes no --limit here: the whole filtered view is shown.
    expect(lines[1]).toContain('matched=3 omitted=0');
    expect(lines[1]).toContain(OWNER_THREAD_FRAME_BEGIN);
  });

  it('filters the thread read by contains text, keeping marks inside the slice', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'Deploy the API\nplease', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'deploy window moved', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await acceptOwnerInbound({ channel: 'slack', senderId: 'U0123456789', text: 'lunch?', idempotencyKey: 'slack-msg-0003', at: 1_700_000_200_000 }, options);
    await sendOwnerReply({ text: 'deploy answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    // m1 telegram inbound, m2 email inbound, m3 slack inbound, m4 outbound reply on telegram.
    const hits = readOwnerThread(options, 200, { contains: 'DEPLOY' });
    expect(hits.messages.map(message => message.seq)).toEqual([1, 2, 4]);
    // m1 is answered by m4; m2 still waits and m3 is hidden — the mark follows the same slice.
    expect(hits.awaitingReply).toEqual(['m2']);
    const outbound = hits.messages.find(message => message.direction === 'outbound')!;
    expect(Object.keys(hits.receipts[outbound.id] ?? {}).sort()).toEqual(['desktop', 'telegram']);
    // Whitespace collapses on both sides: a phrase broken by the newline still matches.
    expect(readOwnerThread(options, 200, { contains: 'api  please' }).messages.map(message => message.seq)).toEqual([1]);
    // A needle nothing carries is an honest empty slice, and the filter composes with channel.
    expect(readOwnerThread(options, 200, { contains: 'no-such-text' }).messages).toEqual([]);
    const emailOnly = readOwnerThread(options, 200, { channel: 'email', contains: 'deploy' });
    expect(emailOnly.messages.map(message => message.seq)).toEqual([2]);
    expect(emailOnly.awaitingReply).toEqual(['m2']);
  });

  it('serves contains on the thread CLI and rejects bad needles', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first deploy', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--contains', 'DEPLOY', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--contains', ''], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--contains'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--contains', 'x'.repeat(513)], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--contains', '--json'], options)).toBe(2);
    } finally { console.log = write; }
    const view = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ text: string }> };
    expect(view.messages.map(message => message.text)).toEqual(['first deploy']);
  });

  it('filters the thread read by replyTo, keeping the whole exchange across channels', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'deploy question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'unrelated ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'deploy answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    await sendOwnerReply({ text: 'second deploy answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-02' }, options);
    // m1 telegram inbound, m2 email inbound, m3+m4 outbound replies citing m1's key across the fanout.
    const exchange = readOwnerThread(options, 200, { replyTo: 'telegram-msg-1' });
    expect(exchange.messages.map(message => message.seq)).toEqual([1, 3, 4]);
    expect(exchange.awaitingReply).toEqual([]);
    // The email inbound is answered by nothing and stays out of the slice.
    expect(exchange.messages.some(message => message.channel === 'email')).toBe(false);
    // An unanswered inbound's exchange is just itself, still marked awaiting.
    const pending = readOwnerThread(options, 200, { replyTo: 'email-msg-0001' });
    expect(pending.messages.map(message => message.seq)).toEqual([2]);
    expect(pending.awaitingReply).toEqual(['m2']);
    // An outbound key matches only the message carrying it — no replyTo ever cites one.
    const own = readOwnerThread(options, 200, { replyTo: 'reply-owner-01' });
    expect(own.messages.map(message => message.seq)).toEqual([3]);
    // A key nothing carries is an honest empty slice, and the filter composes with direction.
    expect(readOwnerThread(options, 200, { replyTo: 'no-such-key-1' }).messages).toEqual([]);
    const outboundOnly = readOwnerThread(options, 200, { replyTo: 'telegram-msg-1', direction: 'outbound' });
    expect(outboundOnly.messages.map(message => message.seq)).toEqual([3, 4]);
    expect(outboundOnly.awaitingReply).toEqual([]);
  });

  it('serves reply-to on the thread CLI and rejects bad keys', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--reply-to', 'telegram-msg-1', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--reply-to', 'email-msg-0001', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--reply-to', 'has space'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--reply-to', 'short'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--reply-to'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--reply-to', '--json'], options)).toBe(2);
    } finally { console.log = write; }
    const exchange = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ seq: number; direction: string }> };
    const pending = JSON.parse(lines[1] ?? '{}') as { messages: Array<{ seq: number }> };
    expect(exchange.messages.map(message => [message.seq, message.direction])).toEqual([[1, 'inbound'], [3, 'outbound']]);
    expect(pending.messages.map(message => message.seq)).toEqual([2]);
  });

  it('filters the thread read by direction, keeping marks inside the slice', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    // m1 telegram inbound, m2 email inbound, m3 outbound reply on telegram at the fixture clock.
    const inbound = readOwnerThread(options, 200, { direction: 'inbound' });
    expect(inbound.messages.map(message => [message.seq, message.direction])).toEqual([[1, 'inbound'], [2, 'inbound']]);
    expect(inbound.awaitingReply).toEqual(['m2']);
    expect(inbound.receipts).toEqual({});
    const outbound = readOwnerThread(options, 200, { direction: 'outbound' });
    expect(outbound.messages.map(message => [message.seq, message.direction])).toEqual([[3, 'outbound']]);
    // The awaiting-reply mark only ever applies to inbound rows, so an outbound slice reports none.
    expect(outbound.awaitingReply).toEqual([]);
    expect(Object.keys(outbound.receipts)).toEqual(['m3']);
    // Direction composes with the other slices.
    const emailOutbound = readOwnerThread(options, 200, { channel: 'email', direction: 'outbound' });
    expect(emailOutbound.messages).toEqual([]);
    expect(emailOutbound.awaitingReply).toEqual([]);
    const telegramInbound = readOwnerThread(options, 200, { channel: 'telegram', direction: 'inbound' });
    expect(telegramInbound.messages.map(message => message.seq)).toEqual([1]);
    expect(telegramInbound.awaitingReply).toEqual([]);
  });

  it('serves direction on the thread CLI and rejects bad values', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--direction', 'inbound', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--direction', 'outbound', '--json'], options)).toBe(0);
      expect(await cmdCommsOwner(['thread', '--direction', 'bogus'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--direction'], options)).toBe(2);
      expect(await cmdCommsOwner(['thread', '--direction', '--json'], options)).toBe(2);
    } finally { console.log = write; }
    const inbound = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ direction: string }> };
    const outbound = JSON.parse(lines[1] ?? '{}') as { messages: Array<{ direction: string }> };
    expect(inbound.messages.map(message => message.direction)).toEqual(['inbound']);
    expect(outbound.messages.map(message => message.direction)).toEqual(['outbound']);
  });

  it('filters the thread read by awaiting, keeping only unanswered inbound in the slice', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    await sendOwnerReply({ text: 'answer', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'desk note', idempotencyKey: 'desktop-msg-001', at: 1_700_000_200_000 }, options);
    // m1 telegram inbound answered, m2 email inbound awaiting, m3 outbound reply, m4 desktop inbound awaiting.
    const awaiting = readOwnerThread(options, 200, { awaiting: true });
    expect(awaiting.messages.map(message => message.seq)).toEqual([2, 4]);
    expect(awaiting.awaitingReply).toEqual(['m2', 'm4']);
    // Awaiting composes with the other slices and is inherently inbound-only.
    const emailAwaiting = readOwnerThread(options, 200, { awaiting: true, channel: 'email' });
    expect(emailAwaiting.messages.map(message => message.seq)).toEqual([2]);
    expect(readOwnerThread(options, 200, { awaiting: true, direction: 'outbound' }).messages).toEqual([]);
    expect(readOwnerThread(options, 200, { awaiting: true, contains: 'ping' }).messages.map(message => message.seq)).toEqual([2]);
    expect(readOwnerThread(options, 200, { awaiting: true, contains: 'answer' }).messages).toEqual([]);
  });

  it('serves awaiting on the thread CLI', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--awaiting', '--json'], options)).toBe(0);
    } finally { console.log = write; }
    const view = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ seq: number; direction: string }>; awaitingReply: string[] };
    expect(view.messages.map(message => [message.seq, message.direction])).toEqual([[3, 'inbound']]);
    expect(view.awaitingReply).toEqual(['m3']);
  });

  it('filters the thread read by undelivered and marks unconfirmed replies', async () => {
    const { options } = fixture();
    options.transports!.telegram = {
      async pull() { return []; },
      async deliver() { return { status: 'refused' as const, reason: 'fixture refusal' }; },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_100_000 }, options);
    // m3 fans out to telegram+desktop: telegram refuses, desktop confirms — the reply stays unconfirmed on one leg.
    await sendOwnerReply({ text: 'answer one', replyTo: 'telegram-msg-1', idempotencyKey: 'reply-owner-01' }, options);
    // m4 answers the email inbound and every leg confirms — a delivered reply stays out of the slice.
    await sendOwnerReply({ text: 'answer two', replyTo: 'email-msg-0001', idempotencyKey: 'reply-owner-02' }, options);
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'desk note', idempotencyKey: 'desktop-msg-001', at: 1_700_000_200_000 }, options);
    // m1 telegram inbound answered, m2 email inbound answered, m3 undelivered reply, m4 delivered reply, m5 desktop inbound awaiting.
    const view = readOwnerThread(options);
    expect(view.undeliveredReplies).toEqual(['m3']);
    expect(view.awaitingReply).toEqual(['m5']);
    const undelivered = readOwnerThread(options, 200, { undelivered: true });
    expect(undelivered.messages.map(message => message.seq)).toEqual([3]);
    expect(undelivered.undeliveredReplies).toEqual(['m3']);
    // The slice is outbound-only and composes with every other dimension; marks never name rows the slice hid.
    expect(readOwnerThread(options, 200, { undelivered: true, direction: 'inbound' }).messages).toEqual([]);
    expect(readOwnerThread(options, 200, { undelivered: true, direction: 'inbound' }).awaitingReply).toEqual([]);
    expect(readOwnerThread(options, 200, { undelivered: true, channel: 'email' }).messages).toEqual([]);
    expect(readOwnerThread(options, 200, { undelivered: true, channel: 'telegram' }).messages.map(message => message.seq)).toEqual([3]);
    expect(readOwnerThread(options, 200, { undelivered: true, contains: 'answer one' }).messages.map(message => message.seq)).toEqual([3]);
    expect(readOwnerThread(options, 200, { undelivered: true, contains: 'answer two' }).messages).toEqual([]);
    // awaiting and undelivered are disjoint live-window slices — both together is an honest empty view.
    const both = readOwnerThread(options, 200, { awaiting: true, undelivered: true });
    expect(both.messages).toEqual([]);
    expect(both.awaitingReply).toEqual([]);
    expect(both.undeliveredReplies).toEqual([]);
    // An awaiting slice reports no undelivered mark — the view holds no outbound rows.
    const awaiting = readOwnerThread(options, 200, { awaiting: true });
    expect(awaiting.messages.map(message => message.seq)).toEqual([5]);
    expect(awaiting.undeliveredReplies).toEqual([]);
    // The mark follows the shared predicate: a channel slice keeps only that channel's unconfirmed replies.
    expect(readOwnerThread(options, 200, { channel: 'telegram' }).undeliveredReplies).toEqual(['m3']);
    expect(readOwnerThread(options, 200, { channel: 'email' }).undeliveredReplies).toEqual([]);
  });

  it('serves undelivered on the thread CLI and marks unconfirmed replies', async () => {
    const { options } = fixture();
    options.transports!.telegram = {
      async pull() { return []; },
      async deliver() { return { status: 'refused' as const, reason: 'fixture refusal' }; },
    };
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg question', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread', '--undelivered', '--json'], options)).toBe(0);
    } finally { console.log = write; }
    const view = JSON.parse(lines[0] ?? '{}') as { messages: Array<{ seq: number; direction: string }>; undeliveredReplies: string[] };
    expect(view.messages.map(message => [message.seq, message.direction])).toEqual([[2, 'outbound']]);
    expect(view.undeliveredReplies).toEqual(['m2']);
    // The human read marks the unconfirmed reply beside its per-channel receipt states.
    const human: string[] = [];
    console.log = (line?: unknown) => { human.push(String(line)); };
    try {
      expect(await cmdCommsOwner(['thread'], options)).toBe(0);
    } finally { console.log = write; }
    expect(human.join('\n')).toContain('[undelivered]');
    expect(human.join('\n')).toContain('telegram:failed');
  });
});

describe('owner thread watch', () => {
  const idleDeps = { wait: async () => {}, signals: { on: () => {}, off: () => {} } };

  function capture(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const write = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    return { lines, restore: () => { console.log = write; } };
  }

  it('streams the thread view as JSONL snapshots under --watch', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    const out = capture();
    const waits: number[] = [];
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--max-samples', '3', '--interval-ms', '1000', '--json'], options, {
        wait: async ms => { waits.push(ms); },
        signals: { on: () => {}, off: () => {} },
      })).toBe(0);
    } finally { out.restore(); }
    expect(out.lines).toHaveLength(3);
    // Two waits between three samples, each at the requested interval.
    expect(waits).toEqual([1000, 1000]);
    for (const line of out.lines) {
      const sample = JSON.parse(line) as { schema: string; matched: number; omitted: number; messages: Array<{ id: string }> };
      expect(sample.schema).toBe('comms.owner-thread.v1');
      expect(sample.matched).toBe(1);
      expect(sample.omitted).toBe(0);
      expect(sample.messages.map(message => message.id)).toEqual(['m1']);
    }
  });

  it('emits only newly-appeared messages under --watch --new-only', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    const out = capture();
    let waits = 0;
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--new-only', '--max-samples', '3'], options, {
        wait: async () => {
          waits += 1;
          if (waits === 1) {
            await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
          }
        },
        signals: { on: () => {}, off: () => {} },
      })).toBe(0);
    } finally { out.restore(); }
    const samples = out.lines.map(line => JSON.parse(line) as {
      matched: number; omitted: number; messages: Array<{ id: string }>; awaitingReply: string[] | null;
      observation: { bounded: boolean; selectionReduced: boolean; recovered: boolean };
    });
    expect(samples).toHaveLength(3);
    // Sample 1: the existing message is the initial selection.
    expect(samples[0]!.messages.map(message => message.id)).toEqual(['m1']);
    expect(samples[0]!.matched).toBe(1);
    expect(samples[0]!.omitted).toBe(0);
    expect(samples[0]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    // Sample 2: only the message posted during the first wait is new; matched
    // still reports the whole filtered view, not the fresh subset, and omitted
    // recounts against the emitted rows — every matched message not shown.
    expect(samples[1]!.messages.map(message => message.id)).toEqual(['m2']);
    expect(samples[1]!.matched).toBe(2);
    expect(samples[1]!.omitted).toBe(1);
    expect(samples[1]!.awaitingReply).toEqual(['m2']);
    expect(samples[1]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    // Sample 3: carryover is not re-emitted and nothing left the page; omitted
    // now covers every matched message the empty sample did not show.
    expect(samples[2]!.messages).toEqual([]);
    expect(samples[2]!.matched).toBe(2);
    expect(samples[2]!.omitted).toBe(2);
    expect(samples[2]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
  });

  it('applies the view filters to every watch sample', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'tg', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'em', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
    const out = capture();
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--channel', 'telegram', '--max-samples', '1'], options, idleDeps)).toBe(0);
    } finally { out.restore(); }
    const sample = JSON.parse(out.lines[0]!) as { matched: number; omitted: number; messages: Array<{ channel: string }> };
    expect(sample.matched).toBe(1);
    expect(sample.omitted).toBe(0);
    expect(sample.messages.map(message => message.channel)).toEqual(['telegram']);
  });

  it('emits the unavailable state and exits 1 when the thread cannot be read', async () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const out = capture();
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--max-samples', '2'], options, idleDeps)).toBe(1);
    } finally { out.restore(); }
    expect(out.lines).toHaveLength(2);
    for (const line of out.lines) {
      const sample = JSON.parse(line) as { unavailable?: boolean; matched: number | null; omitted: number | null; awaitingReply: string[] | null };
      expect(sample.unavailable).toBe(true);
      expect(sample.matched).toBeNull();
      expect(sample.omitted).toBeNull();
      expect(sample.awaitingReply).toBeNull();
    }
  });

  it('stops the watch stream on SIGINT and removes its handlers', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'ping', idempotencyKey: 'desktop-msg-01', at: 1_700_000_000_000 }, options);
    const listeners = new Map<string, () => void>();
    const signals = {
      on: (event: string, listener: () => void) => { listeners.set(event, listener); },
      off: (event: string) => { listeners.delete(event); },
    };
    const out = capture();
    let waits = 0;
    try {
      expect(await cmdCommsOwner(['thread', '--watch'], options, {
        signals,
        wait: async () => { waits += 1; listeners.get('SIGINT')?.(); },
      })).toBe(0);
    } finally { out.restore(); }
    expect(out.lines).toHaveLength(1);
    expect(waits).toBe(1);
    expect(listeners.size).toBe(0);
  });

  it('refuses watch misuse: tuning flags without --watch and bad bounds', async () => {
    const { options } = fixture();
    const errors: string[] = [];
    const write = console.error;
    console.error = (line?: unknown) => { errors.push(String(line)); };
    const codes: number[] = [];
    try {
      for (const args of [
        ['thread', '--new-only'], ['thread', '--interval-ms', '1000'], ['thread', '--max-samples', '2'],
        ['thread', '--new-only', '--interval-ms', '1000'],
        ['thread', '--watch', '--interval-ms'], ['thread', '--watch', '--interval-ms', '--json'],
        ['thread', '--watch', '--interval-ms', '999'], ['thread', '--watch', '--interval-ms', '60001'],
        ['thread', '--watch', '--interval-ms', '1.5'], ['thread', '--watch', '--interval-ms', 'abc'],
        ['thread', '--watch', '--max-samples'], ['thread', '--watch', '--max-samples', '--json'],
        ['thread', '--watch', '--max-samples', '0'], ['thread', '--watch', '--max-samples', '10001'],
        ['thread', '--watch', '--max-samples', '-1'], ['thread', '--watch', '--max-samples', '1.5'],
      ]) {
        codes.push(await cmdCommsOwner(args, options, idleDeps));
      }
    } finally { console.error = write; }
    expect(codes).toHaveLength(16);
    expect(codes.every(code => code === 2)).toBe(true);
    expect(errors.some(line => line.includes('usage: phm comms thread'))).toBe(true);
  });

  it('decorates every watch snapshot with the same bounded framed block the single read prints', async () => {
    const { options } = fixture();
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hello owner', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    const out = capture();
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--max-samples', '2', '--frame', 'claude'], options, idleDeps)).toBe(0);
    } finally { out.restore(); }
    expect(out.lines).toHaveLength(2);
    for (const line of out.lines) {
      const sample = JSON.parse(line) as { schema: string; matched: number; framed?: string };
      expect(sample.schema).toBe('comms.owner-thread.v1');
      expect(sample.matched).toBe(1);
      expect(typeof sample.framed).toBe('string');
      expect(sample.framed!.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
      expect(sample.framed!.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
      expect(sample.framed).toContain('hello owner');
      expect(sample.framed).toContain('matched=1 omitted=0');
    }
    // The framed block is byte-identical to the one the single --frame read
    // prints for the same view.
    const single = capture();
    try {
      expect(await cmdCommsOwner(['thread', '--frame', 'claude'], options, idleDeps)).toBe(0);
    } finally { single.restore(); }
    expect(JSON.parse(out.lines[0]!).framed).toBe(single.lines[0]);
  });

  it('frames the freshly-emitted selection under --watch --new-only --frame', async () => {
    const { options } = fixture();
    const out = capture();
    let waits = 0;
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--new-only', '--max-samples', '2', '--frame', 'codex'], options, {
        wait: async () => {
          waits += 1;
          if (waits === 1) {
            await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'second message', idempotencyKey: 'email-msg-0002', at: 1_700_000_001_000 }, options);
          }
        },
        signals: { on: () => {}, off: () => {} },
      })).toBe(0);
    } finally { out.restore(); }
    const samples = out.lines.map(line => JSON.parse(line) as {
      messages: Array<{ id: string }>; matched: number | null; omitted: number | null; framed?: string;
    });
    expect(samples).toHaveLength(2);
    // Sample 1: the verified-empty thread frames its own '(empty)' line.
    expect(samples[0]!.messages).toEqual([]);
    expect(samples[0]!.framed).toContain(OWNER_THREAD_FRAME_BEGIN);
    expect(samples[0]!.framed).toContain('(empty)');
    // Sample 2: only the newly-appeared message is listed, so the frame marks
    // the emitted selection — matched still reports the whole view while the
    // block shows the fresh row alone.
    expect(samples[1]!.messages.map(message => message.id)).toEqual(['m1']);
    expect(samples[1]!.matched).toBe(1);
    expect(samples[1]!.framed).toContain('second message');
    expect(samples[1]!.framed).toContain('matched=1 omitted=0');
    expect(samples[1]!.framed).not.toContain('(empty)');
  });

  it('frames the unavailable state honestly inside each watch snapshot and still exits 1', async () => {
    const { options } = fixture();
    mkdirSync(join(options.runsDir, 'leader'), { recursive: true });
    writeFileSync(join(options.runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    const out = capture();
    try {
      expect(await cmdCommsOwner(['thread', '--watch', '--max-samples', '2', '--frame', 'devin'], options, idleDeps)).toBe(1);
    } finally { out.restore(); }
    expect(out.lines).toHaveLength(2);
    for (const line of out.lines) {
      const sample = JSON.parse(line) as { unavailable?: boolean; framed?: string };
      expect(sample.unavailable).toBe(true);
      expect(sample.framed).toContain(OWNER_THREAD_FRAME_BEGIN);
      expect(sample.framed).toContain('(owner thread unavailable)');
      expect(sample.framed).toContain(OWNER_THREAD_FRAME_END);
    }
  });
});

function writeForgedHome(root: string, email: string, slackId: string, handle: string): void {
  const config = join(root, '.ashlr');
  const runs = join(root, '.ashlr-runs');
  mkdirSync(config, { mode: 0o700 });
  mkdirSync(join(config, 'comms'), { mode: 0o700 });
  mkdirSync(runs, { mode: 0o700 });
  mkdirSync(join(runs, 'queue'), { mode: 0o700 });
  mkdirSync(join(runs, 'in'), { mode: 0o700 });
  writeFileSync(join(config, 'agent-network.toml'), `[mason]\nidentities = [{ channel = "email", id = "email:${email}" }, { channel = "slack", id = "${slackId}" }, { channel = "imessage", id = "${handle}" }]\n[team]\nidentities = [{ channel = "email", id = "email:${email}" }, { channel = "slack", id = "${slackId}" }, { channel = "imessage", id = "${handle}" }]\n[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n`, { mode: 0o600 });
  writeFileSync(join(config, 'comms.toml'), 'confirmedByMason = true\n', { mode: 0o600 });
  writeFileSync(join(config, 'comms', 'owner-adapters.toml'), '[email]\nsecretHandle = "phm_EMAIL_CREDENTIAL"\n[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n[imessage]\nbridge = "loopback"\n', { mode: 0o600 });
  writeFileSync(join(config, 'config.json'), `${JSON.stringify({ comms: { enabled: true, imessageHandle: handle, channel: 'imessage' } })}\n`, { mode: 0o600 });
  writeFileSync(join(runs, 'queue', 'email-drop.json'), `${JSON.stringify({ v: 1, enabled: true, sendReplies: true, inboxDir: join(runs, 'in'), from: [email] })}\n`, { mode: 0o600 });
}

function slackProbe(channel: Record<string, unknown>, members: string[]): { call: (method: string) => Promise<Record<string, unknown>>; methods: string[] } {
  const methods: string[] = [];
  return { methods, call: async method => {
    methods.push(method);
    if (method === 'conversations.info') return { channel };
    if (method === 'conversations.members') return { members };
    if (method === 'auth.test') return { user_id: 'U0BOTUSER1', bot_id: 'B0BOTUSER1' };
    return {};
  } };
}
