import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { sendOwnerLiveNotices } from '../src/core/comms/owner-live-notice.js';
import { acceptOwnerInbound, readOwnerThread, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import type { OwnerChannelTransport, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { recordDelivery } from '../src/core/leader/delivery-receipts.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const settings: OwnerThreadSettings = {
  owners: { desktop: 'fake-desktop', slack: 'fake-slack' },
  secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, imessageBridge: 'off', confirmed: true,
  team: [{ channel: 'bus', id: 'fake-desktop' }, { channel: 'slack', id: 'fake-slack' }],
};
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'notice-truth-'));
  roots.push(runsDir);
  const calls: string[] = [];
  const transport = (channel: string): OwnerChannelTransport => ({
    async pull() { return []; },
    async deliver() { calls.push(channel); return { status: 'refused' }; },
  });
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), settings, halted: false, paused: false,
    transports: { slack: transport('slack'), desktop: transport('desktop') },
    mailbox: { async accept() { return { status: 'accepted', requestId: 'fake-request' }; } },
  };
  return { options, calls };
}

it.each(['delivered', 'missing', 'failed', 'other-channel'] as const)(
  'reports %s receipt evidence through the real thread reader', async evidence => {
    const { options, calls } = fixture();
    await acceptOwnerInbound({ channel: 'slack', senderId: 'fake-slack', text: 'hello', idempotencyKey: 'fake-inbound-0001', at: Date.now() }, options);
    await sendOwnerReply({ text: 'earlier', replyTo: 'fake-inbound-0001', idempotencyKey: 'fake-reply-00001' }, options);
    const outbound = readOwnerThread(options).messages.find(row => row.direction === 'outbound')!;
    rmSync(join(options.runsDir, 'leader', 'delivery-receipts.jsonl'), { force: true });
    if (evidence !== 'missing') recordDelivery(options.runsDir, outbound.id, evidence === 'other-channel' ? 'desktop' : 'slack', evidence === 'failed' ? 'failed' : 'delivered');
    const before = readOwnerThread(options);
    calls.length = 0;
    const dry = await sendOwnerLiveNotices(options, { apply: false });
    expect(readOwnerThread(options)).toEqual(before);
    expect(calls).toEqual([]);
    if (evidence === 'delivered') {
      expect(dry.planned).toEqual([]);
      expect(dry.skipped.find(row => row.channel === 'slack')?.reason).toBe('already-replied');
      const applied = await sendOwnerLiveNotices(options, { apply: true });
      expect(applied.sent).toEqual([]);
      expect(calls).toEqual([]);
    } else if (evidence === 'failed') {
      expect(dry.planned).toEqual(['slack']);
      expect(dry.skipped.some(row => row.channel === 'slack')).toBe(false);
      const applied = await sendOwnerLiveNotices(options, { apply: true });
      expect(applied.planned).toEqual(['slack']);
      expect(applied.sent).toEqual([]);
      expect(applied.failed).toMatchObject([{ channel: 'slack', reason: 'refused' }]);
      expect(applied.skipped.some(row => row.channel === 'slack')).toBe(false);
      expect(calls).toContain('slack');
    } else {
      // Missing or wrong-channel receipt: delivery history is unknown, so the
      // notice is withheld (fail closed) on both dry and apply runs.
      const skip = { channel: 'slack', reason: 'unavailable', detail: 'Prior outbound delivery history is unknown; automatic notice withheld.' };
      expect(dry.planned).toEqual([]);
      expect(dry.skipped.find(row => row.channel === 'slack')).toEqual(skip);
      const applied = await sendOwnerLiveNotices(options, { apply: true });
      expect(applied.planned).toEqual([]);
      expect(applied.sent).toEqual([]);
      expect(applied.failed).toEqual([]);
      expect(applied.skipped.find(row => row.channel === 'slack')).toEqual(skip);
      expect(calls).toEqual([]);
      expect(readOwnerThread(options)).toEqual(before);
    }
  },
);

it('reports no inbound without attempting delivery', async () => {
  const { options, calls } = fixture();
  const report = await sendOwnerLiveNotices(options, { apply: true });
  expect(report.planned).toEqual([]);
  expect(report.skipped.find(row => row.channel === 'slack')?.reason).toBe('no-inbound');
  expect(calls).toEqual([]);
});
