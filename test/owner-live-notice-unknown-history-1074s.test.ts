import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { sendOwnerLiveNotices, planOwnerLiveNotices } from '../src/core/comms/owner-live-notice.js';
import { acceptOwnerInbound, readOwnerThread, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { recordDelivery } from '../src/core/leader/delivery-receipts.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'notice-unknown-'));
  roots.push(runsDir);
  const calls: string[] = [];
  const transport = (channel: string) => ({ async pull() { return []; }, async deliver() { calls.push(channel); return { status: 'refused' as const, reason: 'refused' }; } });
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), halted: false, paused: false,
    settings: { owners: { desktop: 'fake-desktop', slack: 'fake-slack' }, secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, imessageBridge: 'off', confirmed: true, team: [{ channel: 'bus', id: 'fake-desktop' }, { channel: 'slack', id: 'fake-slack' }] },
    transports: { slack: transport('slack'), desktop: transport('desktop') },
    mailbox: { async accept() { return { status: 'accepted', requestId: 'fake-request' }; } },
  };
  return { options, calls };
}
async function inbound(options: OwnerThreadOptions) {
  await acceptOwnerInbound({ channel: 'slack', senderId: 'fake-slack', text: 'hello', idempotencyKey: 'fake-inbound-0001', at: Date.now() }, options);
}
async function reply(options: OwnerThreadOptions, key: string) {
  await sendOwnerReply({ text: 'earlier', replyTo: 'fake-inbound-0001', idempotencyKey: key }, options);
  return readOwnerThread(options).messages.find(row => row.idempotencyKey === key)!;
}
it('withholds a notice when a recorded outbound has no receipt', async () => {
  const { options, calls } = fixture();
  await inbound(options);
  await reply(options, 'fake-reply-00001');
  rmSync(join(options.runsDir, 'leader', 'delivery-receipts.jsonl'), { force: true });
  calls.length = 0;
  const report = await sendOwnerLiveNotices(options, { apply: true });
  expect(calls).toEqual([]);
  expect(report.skipped).toContainEqual(expect.objectContaining({ channel: 'slack', reason: 'unavailable', detail: expect.stringContaining('unknown') }));
});
it('withholds when failed and unknown candidates coexist, and when delivery is proven', async () => {
  const { options, calls } = fixture();
  await inbound(options);
  const first = await reply(options, 'fake-reply-00001');
  const second = await reply(options, 'fake-reply-00002');
  rmSync(join(options.runsDir, 'leader', 'delivery-receipts.jsonl'), { force: true });
  recordDelivery(options.runsDir, first.id, 'slack', 'failed');
  calls.length = 0;
  expect((await sendOwnerLiveNotices(options, { apply: true })).planned).toEqual([]);
  expect(calls).toEqual([]);
  recordDelivery(options.runsDir, second.id, 'slack', 'delivered');
  expect((await sendOwnerLiveNotices(options, { apply: true })).skipped).toContainEqual(expect.objectContaining({ channel: 'slack', reason: 'already-replied' }));
});
it('ignores desktop-only outbound history for a first remote notice', async () => {
  const { options } = fixture();
  await inbound(options);
  const thread = readOwnerThread(options);
  const inboundMessage = thread.messages[0];
  const desktop = { ...inboundMessage, id: 'desktop-out', direction: 'outbound' as const, channel: 'desktop' as const, fanout: ['desktop' as const] };
  const status: Parameters<typeof planOwnerLiveNotices>[1] = [{
    id: 'slack', configured: true, enabled: true, halted: false,
    secretHandle: 'phm_SLACK_BOT_TOKEN', reason: 'Owner identity and secret handle are configured.', nextStep: null,
  }];
  expect(planOwnerLiveNotices([inboundMessage, desktop], status)).toHaveLength(1);
});
