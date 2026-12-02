import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { OwnerDelivery, OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import { acceptOwnerInbound, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'hourly-ref-')); roots.push(runsDir);
  const calls: OwnerDelivery[] = [];
  let now = 1_700_000_000_000;
  let fail = false;
  const settings = (owner: string): OwnerThreadSettings => ({
    owners: { slack: owner }, secretHandles: { slack: 'phm_SLACK_BOT_TOKEN' }, confirmed: true,
    team: [{ channel: 'slack', id: owner }],
  });
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), settings: settings('U_FAKE_A'), now: () => now,
    transports: { slack: { async pull() { return []; }, async deliver(input) {
      calls.push(input); return fail ? { status: 'refused', reason: 'fake failure' } : { status: 'sent', reason: 'fake success' };
    } } },
    mailbox: { async accept(message) { return { status: 'accepted', requestId: message.idempotencyKey }; } },
  };
  const bind = (owner: string) => { options.settings = settings(owner); };
  const ingest = async (owner: string, key: string, ref: string) => {
    bind(owner);
    expect((await acceptOwnerInbound({ channel: 'slack', senderId: owner, idempotencyKey: key,
      channelRef: ref, text: 'Fake question', at: now }, options)).status).toBe('accepted');
  };
  const run = () => sendLeaderReplyToPhone(options, { readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }), apply: true, halted: false, paused: false,
    replies: [{ at: '2026-11-21', text: 'Fake update', source: 'plan-log' }] });
  return { options, calls, bind, ingest, run, advance: () => { now += OWNER_LIVE_REPLY_INTERVAL_MS; },
    setFail: (value: boolean) => { fail = value; } };
}

it('never sends the former owner reference to a rebound owner and records only successful deliveries', async () => {
  const f = fixture();
  await f.ingest('U_FAKE_A', 'fake-inbound-a1', 'D_FAKE_A');
  expect(await f.run()).toMatchObject({ reason: 'sent', sent: ['slack'] });
  f.advance(); f.bind('U_FAKE_B'); f.setFail(true);
  expect(await f.run()).toMatchObject({ reason: 'not-delivered', sent: [] });
  expect(f.calls[1]).toMatchObject({ ownerId: 'U_FAKE_B' });
  expect(f.calls[1]).not.toHaveProperty('channelRef');
  f.setFail(false);
  expect(await f.run()).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls[2]).not.toHaveProperty('channelRef');
  f.advance(); expect(await f.run()).toMatchObject({ reason: 'already-sent', sent: [] });
  f.bind('U_FAKE_A'); expect((await f.run()).reason).toBe('already-sent');
  expect(f.calls).toHaveLength(3);
});

it('selects the newest current-owner inbound reference despite later foreign and outbound rows', async () => {
  const f = fixture();
  await f.ingest('U_FAKE_A', 'fake-inbound-a1', 'D_FAKE_A1');
  await f.ingest('U_FAKE_B', 'fake-inbound-b1', 'D_FAKE_B1');
  await f.ingest('U_FAKE_B', 'fake-inbound-b2', 'D_FAKE_B2');
  await f.ingest('U_FAKE_A', 'fake-inbound-a2', 'D_FAKE_A2');
  expect((await sendOwnerReply({ text: 'Fake response', replyTo: 'fake-inbound-a2' }, f.options)).status).not.toBe('unavailable');
  // Exercise exclusion even if a stored outbound row contains a reference.
  const path = join(f.options.runsDir, 'leader', 'owner-thread.json');
  const state = JSON.parse(readFileSync(path, 'utf8'));
  const outbound = state.messages.find((m: { direction: string }) => m.direction === 'outbound');
  expect(outbound).toBeDefined(); outbound.channelRef = 'D_FAKE_OUTBOUND'; outbound.senderId = 'U_FAKE_B';
  writeFileSync(path, JSON.stringify(state));
  f.calls.length = 0; f.bind('U_FAKE_B');
  expect(await f.run()).toMatchObject({ reason: 'sent', sent: ['slack'] });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({ ownerId: 'U_FAKE_B', channelRef: 'D_FAKE_B2' });
  f.advance(); expect((await f.run()).reason).toBe('already-sent');
  expect(f.calls).toHaveLength(1);
});
