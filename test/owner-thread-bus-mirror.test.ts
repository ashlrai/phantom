import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OwnerChannelTransport, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { acceptOwnerInbound, postOwnerNotice, readOwnerCommsStatus, readOwnerMirrorPending, readOwnerThread, sendOwnerHello, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { readOwnerThreadHistory } from '../src/core/comms/owner-thread-archive.js';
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

/**
 * `badBus` resolves inside a regular file, so every bus append answers
 * `unavailable` — the same store outage a full or contended bus produces.
 * Flipping `options.busRoot` back to `goodBus` is the recovery.
 */
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'owner-mirror-'));
  roots.push(runsDir);
  const blocker = join(runsDir, 'blocker');
  writeFileSync(blocker, 'x');
  const goodBus = join(runsDir, 'bus');
  const badBus = join(blocker, 'bus');
  const delivers: string[] = [];
  const transport = (name: string): OwnerChannelTransport => ({
    async pull() { return []; },
    async deliver(input) { delivers.push(`${name}:${input.idempotencyKey}`); return { status: 'sent' as const, reason: 'ok' }; },
  });
  const now = () => 1_700_000_000_000;
  const options: OwnerThreadOptions = {
    runsDir, busRoot: goodBus, now,
    settings, halted: false, paused: false,
    transports: { desktop: transport('desktop'), telegram: transport('telegram'), email: transport('email'), imessage: transport('imessage'), slack: transport('slack') },
    mailbox: { async accept() { return { status: 'accepted' as const }; } },
  };
  return { options, delivers, goodBus, badBus, now };
}

function busIds(root: string, now: () => number): string[] {
  const page = listBusInboxAfter(0, 100, { root, now });
  if (page.status !== 'ok') throw new Error('bus unreadable');
  return page.messages.map(message => message.envelope.id);
}

describe('owner thread bus mirror', () => {
  it('commits reply send evidence while the bus is down and never re-delivers on retry', async () => {
    const { options, delivers, badBus, goodBus, now } = fixture();
    expect((await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'hi', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options)).status).toBe('accepted');
    options.busRoot = badBus;
    const first = await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    expect(first.status).toBe('sent');
    expect(readOwnerThread(options).messages.filter(message => message.direction === 'outbound')).toHaveLength(1);
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(1);
    const second = await sendOwnerReply({ text: 'answer', idempotencyKey: 'reply-owner-01' }, options);
    expect(second.status).toBe('duplicate');
    // The fanout went out exactly once per destination — the rollback that
    // used to lose the sent marks is gone.
    expect(delivers.filter(call => call.includes('reply-owner-01'))).toEqual([
      'telegram:reply-owner-01:telegram', 'desktop:reply-owner-01:desktop',
    ]);
    // Recovery: the next thread write retries the owed mirror.
    options.busRoot = goodBus;
    expect((await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'again', idempotencyKey: 'telegram-msg-2', at: 1_700_000_000_001 }, options)).status).toBe('accepted');
    expect(busIds(goodBus, now)).toContain('ot-reply-owner-01');
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(0);
  });

  it('sends the hello once per channel while the bus is down and mirrors every channel on recovery', async () => {
    const { options, delivers, badBus, goodBus, now } = fixture();
    options.busRoot = badBus;
    expect((await sendOwnerHello(options)).status).toBe('sent');
    expect((await sendOwnerHello(options)).status).toBe('duplicate');
    // The hello key belongs to this destination, not just to its channel.
    const hellos = (['telegram', 'email', 'imessage', 'slack'] as const).map(channel => {
      const owner = options.settings.owners[channel];
      const digest = createHash('sha256').update(JSON.stringify([channel, owner])).digest('hex');
      return { channel, key: `hello-${channel}-v2-${digest.slice(0, 40)}` };
    });
    const expectedDeliveries = hellos.map(({ channel, key }) => `${channel}:${key}:${channel}`);
    expect(delivers.filter(call => call.includes('hello-'))).toEqual(expectedDeliveries);
    options.busRoot = goodBus;
    expect((await sendOwnerHello(options)).status).toBe('duplicate');
    expect(delivers.filter(call => call.includes('hello-'))).toEqual(expectedDeliveries);
    const ids = busIds(goodBus, now);
    for (const { key } of hellos) expect(ids).toContain(`ot-${key}`);
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(0);
  });

  it('records inbound and notices while the bus is down and mirrors them on recovery', async () => {
    const { options, badBus, goodBus, now } = fixture();
    options.busRoot = badBus;
    expect((await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_000_000 }, options)).status).toBe('accepted');
    expect((await postOwnerNotice({ text: 'noted', idempotencyKey: 'notice-key-01' }, options)).status).toBe('accepted');
    expect(readOwnerThread(options).messages).toHaveLength(2);
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(2);
    options.busRoot = goodBus;
    await postOwnerNotice({ text: 'flush', idempotencyKey: 'notice-key-02' }, options);
    const ids = busIds(goodBus, now);
    expect(ids).toContain('ot-email-msg-0001');
    expect(ids).toContain('ot-notice-key-01');
    expect(ids).toContain('ot-notice-key-02');
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(0);
  });

  it('keeps pendingMirrors null when the thread cannot be read — unknown stays unknown', async () => {
    const { options } = fixture();
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), 'not json', { mode: 0o600 });
    const status = readOwnerCommsStatus(options);
    expect(status.pendingMirrors).toBeNull();
    expect(status.messages).toBeNull();
  });

  it('reads a corrupt pendingMirror list as an unavailable thread', async () => {
    const { options } = fixture();
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner', messages: [], deliveries: {}, pendingMirror: ['not a!! key'],
    }), { mode: 0o600 });
    expect(readOwnerThread(options)).toHaveProperty('unavailable', true);
    expect(readOwnerCommsStatus(options).pendingMirrors).toBeNull();
  });
});

describe('readOwnerMirrorPending', () => {
  it('lists each owed mirror key resolved to its live message, in recorded order', async () => {
    const { options, badBus } = fixture();
    options.busRoot = badBus;
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'first ping', idempotencyKey: 'telegram-msg-1', at: 1_700_000_000_000 }, options);
    await postOwnerNotice({ text: 'noted', idempotencyKey: 'notice-key-01' }, options);
    const read = readOwnerMirrorPending(options);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    // The entry count is exactly the pendingMirrors count the status read reports.
    expect(read.entries).toHaveLength(readOwnerCommsStatus(options).pendingMirrors ?? -1);
    expect(read.entries.map(entry => entry.idempotencyKey)).toEqual(['telegram-msg-1', 'notice-key-01']);
    expect(read.entries[0]!.message).toMatchObject({
      id: 'm1', channel: 'telegram', direction: 'inbound',
      at: new Date(1_700_000_000_000).toISOString(), text: 'first ping',
    });
    expect(read.entries[1]!.message).toMatchObject({
      id: 'm2', channel: 'desktop', direction: 'outbound', text: 'noted',
    });
  });

  it('resolves a key whose message rotated to the archives as message null', async () => {
    const { options } = fixture();
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner',
      messages: [{
        seq: 1, id: 'm1', idempotencyKey: 'live-msg-0001', channel: 'desktop',
        senderId: 'local-owner', direction: 'inbound', at: '2026-11-07T00:00:00.000Z', text: 'still live',
      }],
      deliveries: {}, pendingMirror: ['ghost-msg-0001', 'live-msg-0001'],
    }), { mode: 0o600 });
    const read = readOwnerMirrorPending(options);
    expect(read).toEqual({
      status: 'ok',
      entries: [
        { idempotencyKey: 'ghost-msg-0001', message: null },
        { idempotencyKey: 'live-msg-0001', message: {
          id: 'm1', channel: 'desktop', direction: 'inbound',
          at: '2026-11-07T00:00:00.000Z', text: 'still live',
        } },
      ],
    });
    // Two recorded keys — the count the status read reports, ghost included.
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(2);
  });

  it('reports an empty debt list on a verified-absent thread and unavailable on a corrupt one', async () => {
    const { options } = fixture();
    expect(readOwnerMirrorPending(options)).toEqual({ status: 'ok', entries: [] });
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), 'not json', { mode: 0o600 });
    expect(readOwnerMirrorPending(options)).toEqual({ status: 'unavailable' });
  });
});

describe('readOwnerThread mirrorPending mark', () => {
  it('marks live messages whose bus mirror still owes a post and slices to them', async () => {
    const { options, badBus, goodBus } = fixture();
    // The first inbound mirrors cleanly — no debt — before the bus goes down.
    await acceptOwnerInbound({ channel: 'telegram', senderId: 'telegram:100', text: 'delivered ping', idempotencyKey: 'telegram-msg-0', at: 1_700_000_000_000 }, options);
    options.busRoot = badBus;
    await acceptOwnerInbound({ channel: 'email', senderId: 'email:owner@example.com', text: 'owed ping', idempotencyKey: 'email-msg-0001', at: 1_700_000_000_001 }, options);
    await postOwnerNotice({ text: 'owed notice', idempotencyKey: 'notice-key-01' }, options);
    // The standing mark lists exactly the owed live messages, in thread order.
    const view = readOwnerThread(options);
    expect(view.mirrorPending).toEqual(['m2', 'm3']);
    // The slice keeps only those rows and reports the same mark inside it.
    const slice = readOwnerThread(options, 200, { mirrorPending: true });
    expect(slice.messages.map(message => message.id)).toEqual(['m2', 'm3']);
    expect(slice.mirrorPending).toEqual(['m2', 'm3']);
    expect(slice.matched).toBe(2);
    // The mark composes with the shared predicate and the other live-window slices.
    const inboundOnly = readOwnerThread(options, 200, { mirrorPending: true, direction: 'inbound' });
    expect(inboundOnly.messages.map(message => message.id)).toEqual(['m2']);
    expect(inboundOnly.mirrorPending).toEqual(['m2']);
    // Recovery: the next thread write retries the owed mirrors and clears the mark.
    options.busRoot = goodBus;
    await postOwnerNotice({ text: 'flush', idempotencyKey: 'notice-key-02' }, options);
    expect(readOwnerThread(options).mirrorPending).toEqual([]);
    expect(readOwnerThread(options, 200, { mirrorPending: true }).messages).toEqual([]);
  });

  it('reports mirrorPending null when the thread cannot be read — unknown stays unknown', async () => {
    const { options } = fixture();
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), 'not json', { mode: 0o600 });
    const view = readOwnerThread(options);
    expect(view).toHaveProperty('unavailable', true);
    expect(view).toHaveProperty('mirrorPending', null);
  });

  it('answers a mirrorPending archive page honestly empty', async () => {
    const { options } = fixture();
    const dir = join(options.runsDir, 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread-archive-1-1.json'), JSON.stringify({
      v: 1, threadId: 'owner',
      messages: [{ seq: 1, id: 'm1', idempotencyKey: 'archived-key-01', channel: 'desktop', senderId: 'local-owner', direction: 'inbound', at: '2023-11-14T22:13:20.000Z', text: 'archived ping' }],
    }), { mode: 0o600 });
    writeFileSync(join(dir, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner', base: 1,
      messages: [{ seq: 2, id: 'm2', idempotencyKey: 'live-msg-0001', channel: 'desktop', senderId: 'local-owner', direction: 'inbound', at: '2023-11-14T22:14:00.000Z', text: 'live ping' }],
      deliveries: {}, pendingMirror: ['live-msg-0001'],
    }), { mode: 0o600 });
    // The archived page is not empty in general — only the mirror-pending slice is.
    expect(readOwnerThreadHistory({ runsDir: options.runsDir }).messages.map(message => message.seq)).toEqual([1]);
    const page = readOwnerThreadHistory({ runsDir: options.runsDir }, { mirrorPending: true });
    expect(page.messages).toEqual([]);
    expect(page.matched).toBe(0);
  });
});
