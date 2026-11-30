import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { acceptOwnerInbound, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { readSlackStatusReceipt } from '../src/core/comms/slack-status-receipt.js';
import { postBusReply } from '../src/core/fleet/bus-reply-post.js';

it('replies to the original Slack thread with the newest structured result', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'recut-comms-n29a-'));
  const busRoot = join(runsDir, 'bus');
  const ownerId = 'U0FAKEOWNER';
  const channelRef = 'slack:T0FAKETEAM:D0FAKECHANNEL:1794522600.000001';
  const inboundKey = 'fake-slack-status-request';
  const requestId = `ot-${inboundKey}`;
  let now = Date.parse('2026-11-12T22:30:00Z');
  const slackDeliver = vi.fn(async () => ({ status: 'sent' as const, reason: 'fake Slack receipt' }));
  const desktopDeliver = vi.fn(async () => ({ status: 'sent' as const, reason: 'fake desktop receipt' }));
  const options: OwnerThreadOptions = {
    runsDir, busRoot, now: () => now, halted: false, paused: false,
    settings: {
      owners: { slack: ownerId, desktop: 'local-owner' },
      team: [{ channel: 'slack', id: ownerId }, { channel: 'bus', id: 'local-owner' }],
      secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, confirmed: true, imessageBridge: 'off',
    },
    mailbox: { async accept() { return { status: 'accepted', requestId }; } },
    transports: {
      slack: { async pull() { return []; }, deliver: slackDeliver },
      desktop: { async pull() { return []; }, deliver: desktopDeliver },
    },
  };
  try {
    expect(await acceptOwnerInbound({
      channel: 'slack', senderId: ownerId, channelRef, text: 'Phantom status',
      idempotencyKey: inboundKey, at: now,
    }, options)).toMatchObject({ status: 'accepted' });
    const status = () => readSlackStatusReceipt(requestId, { root: busRoot, now });
    expect(status()).toMatchObject({ state: 'RECEIVED', receiptId: requestId });

    const postResult = (id: string, result: Record<string, unknown>) => {
      now += 1_000;
      expect(postBusReply(requestId, id, result, { root: busRoot, now: () => now }).outcome).toBe('posted');
    };
    postResult('fake-first-verification', { verified: { tests: 'fake initial checks passed' } });
    expect(status()).toMatchObject({ state: 'VERIFIED', receiptId: requestId });
    postResult('fake-new-blocker', { blocked: { dependency: 'fake artifact review' } });
    postResult('fake-later-note', { text: 'fake progress update' });
    const blocked = status();
    expect(blocked).toMatchObject({ state: 'BLOCKED', receiptId: requestId });
    expect(blocked.text).toContain('missing dependency: fake artifact review');
    expect(blocked.source).toContain('bus-reply:fake-new-blocker');

    expect(await sendOwnerReply({ replyTo: inboundKey, text: blocked.text }, options)).toMatchObject({ status: 'sent' });
    expect(slackDeliver).toHaveBeenCalledTimes(1);
    expect(slackDeliver).toHaveBeenCalledWith(expect.objectContaining({ ownerId, channelRef, text: blocked.text }));
    expect(desktopDeliver).toHaveBeenCalledTimes(1);

    postResult('fake-final-verification', { verified: { tests: 'fake review checks passed' } });
    const verified = status();
    expect(verified).toMatchObject({ state: 'VERIFIED', receiptId: requestId });
    expect(verified.source).toContain('bus-reply:fake-final-verification');
    expect(verified.text).toContain('tests fake review checks passed');
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});
