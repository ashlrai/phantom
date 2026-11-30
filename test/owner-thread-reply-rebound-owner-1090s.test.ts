import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { OwnerDelivery, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { acceptOwnerInbound, readOwnerThread, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'owner-rebound-'));
  roots.push(runsDir);
  const calls: OwnerDelivery[] = [];
  const settings = (owner: string): OwnerThreadSettings => ({
    owners: { desktop: 'local-owner', slack: owner },
    secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, confirmed: true,
    team: [{ channel: 'bus', id: 'local-owner' }, { channel: 'slack', id: owner }],
  });
  const transport = { async pull() { return []; }, async deliver(input: OwnerDelivery) { calls.push(input); return { status: 'sent' as const, reason: 'ok' }; } };
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), settings: settings('U_FAKE_A'),
    now: () => 1_700_000_000_000, transports: { slack: transport, desktop: transport },
    mailbox: { async accept(message) { return { status: 'accepted', requestId: message.idempotencyKey }; } },
  };
  const ingest = (senderId: string, key: string, channelRef: string) => acceptOwnerInbound({
    channel: 'slack', senderId, idempotencyKey: key, channelRef, text: 'Fake question', at: 1_700_000_000_000,
  }, options);
  return { options, calls, settings, ingest };
}

it('refuses explicit and implicit replies after rebinding, then accepts the new owner', async () => {
  const { options, calls, settings, ingest } = fixture();
  expect((await ingest('U_FAKE_A', 'slack-old-0001', 'D_FAKE_OLD')).status).toBe('accepted');
  options.settings = settings('U_FAKE_B');
  for (const replyTo of ['slack-old-0001', undefined]) {
    expect(await sendOwnerReply({ text: 'Fake answer', replyTo }, options)).toMatchObject({
      status: 'refused', reason: 'Sender is not the configured owner for that channel.',
    });
  }
  expect(calls).toEqual([]);
  expect(readOwnerThread(options).messages).toHaveLength(1);
  expect(readOwnerThread(options).receipts).toEqual({});
  expect((await ingest('U_FAKE_B', 'slack-new-0001', 'D_FAKE_NEW')).status).toBe('accepted');
  expect((await sendOwnerReply({ text: 'New answer', replyTo: 'slack-new-0001' }, options)).status).toBe('sent');
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ ownerId: 'U_FAKE_B', channelRef: 'D_FAKE_NEW' });
  const outbound = readOwnerThread(options).messages.find(message => message.direction === 'outbound')!;
  expect(readOwnerThread(options).receipts[outbound.id]).toMatchObject({ slack: { state: 'delivered' }, desktop: { state: 'delivered' } });
});

it('keeps the original reference and deduplicates a same-owner retry', async () => {
  const { options, calls, ingest } = fixture();
  expect((await ingest('U_FAKE_A', 'slack-old-0001', 'D_FAKE_OLD')).status).toBe('accepted');
  const reply = { text: 'Fake answer', replyTo: 'slack-old-0001', idempotencyKey: 'reply-fake-0001' };
  expect((await sendOwnerReply(reply, options)).status).toBe('sent');
  expect((await sendOwnerReply(reply, options)).status).toBe('duplicate');
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ ownerId: 'U_FAKE_A', channelRef: 'D_FAKE_OLD' });
});
