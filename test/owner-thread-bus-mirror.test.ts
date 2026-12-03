import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OwnerChannelTransport, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { acceptOwnerInbound, postOwnerNotice, readOwnerCommsStatus, readOwnerThread, sendOwnerHello, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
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
