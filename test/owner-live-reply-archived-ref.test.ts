import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { OwnerDelivery, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import { acceptOwnerInbound, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

// capacity.messages = 4 rotates the oldest third into the archives once the
// live window would pass four messages, leaving the two newest live.
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'hourly-archived-ref-')); roots.push(runsDir);
  const calls: OwnerDelivery[] = [];
  let now = 1_700_000_000_000;
  const settings: OwnerThreadSettings = {
    owners: { slack: 'U_FAKE_A' }, secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, imessageBridge: 'off', confirmed: true,
    team: [{ channel: 'slack', id: 'U_FAKE_A' }],
  };
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), capacity: { messages: 4, bytes: 1_048_576 },
    settings, now: () => now,
    transports: { slack: { async pull() { return []; }, async deliver(input) {
      calls.push(input); return { status: 'sent', reason: 'fake success' };
    } } },
    mailbox: { async accept(message) { return { status: 'accepted', requestId: message.idempotencyKey }; } },
  };
  const ingest = async (key: string, ref?: string) => {
    expect((await acceptOwnerInbound({ channel: 'slack', senderId: 'U_FAKE_A', idempotencyKey: key,
      ...(ref ? { channelRef: ref } : {}), text: 'Fake question', at: now }, options)).status).toBe('accepted');
  };
  const run = (text = 'Fake update') => sendLeaderReplyToPhone(options, { readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }), apply: true, halted: false, paused: false,
    replies: [{ at: '2026-11-21', text, source: 'plan-log' }] });
  return { options, calls, ingest, run, advance: () => { now += OWNER_LIVE_REPLY_INTERVAL_MS; } };
}

it('keeps the Slack DM ref after the inbound that carried it rotates into the archives', async () => {
  const f = fixture();
  await f.ingest('fake-slack-refd', 'D_FAKE_A1');
  // Newer ref-less inbounds push the ref'd one out of the live window.
  for (const key of ['fake-slack-2', 'fake-slack-3', 'fake-slack-4', 'fake-slack-5']) await f.ingest(key);
  expect(await f.run()).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({ ownerId: 'U_FAKE_A', channelRef: 'D_FAKE_A1' });
});

it('prefers a live ref over an archived one and the newest archived ref over older ones', async () => {
  const f = fixture();
  await f.ingest('fake-slack-old', 'D_FAKE_OLD');
  await f.ingest('fake-slack-new', 'D_FAKE_NEW');
  for (const key of ['fake-slack-3', 'fake-slack-4', 'fake-slack-5']) await f.ingest(key);
  expect(await f.run('Fake update one')).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls[0]).toMatchObject({ channelRef: 'D_FAKE_NEW' });
  // A ref'd inbound still live wins over anything the archives hold.
  await f.ingest('fake-slack-live', 'D_FAKE_LIVE');
  f.advance();
  expect(await f.run('Fake update two')).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls[1]).toMatchObject({ channelRef: 'D_FAKE_LIVE' });
});

it('attempts the send without a ref when neither the live window nor the archives carry one', async () => {
  const f = fixture();
  for (const key of ['fake-slack-1', 'fake-slack-2', 'fake-slack-3', 'fake-slack-4', 'fake-slack-5']) await f.ingest(key);
  expect(await f.run()).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).not.toHaveProperty('channelRef');
});
