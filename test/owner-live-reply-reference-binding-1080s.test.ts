import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { emptyOwnerSettings, OWNER_SECRET_HANDLES, type OwnerChannelTransport } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import { readOwnerThread, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { OWNER_THREAD_ID } from '../src/core/comms/leader-mailbox.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
type Entry = { channel: 'slack' | 'telegram'; senderId: string; direction?: 'inbound' | 'outbound'; channelRef: string };
function fixture(entries: Entry[], refuse = false) {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-ref-binding-')); roots.push(runsDir);
  let now = 1_700_000_000_000;
  const calls: { ownerId: string; channelRef?: string }[] = [];
  const transport: OwnerChannelTransport = { async pull() { return []; }, async deliver(input) {
    calls.push(input);
    return refuse ? { status: 'refused', reason: 'missing reference' } : { status: 'sent', reason: 'sent' };
  } };
  const options: OwnerThreadOptions = { runsDir, now: () => now, settings: {
    ...emptyOwnerSettings(), owners: { slack: 'fake-current-owner' }, confirmed: true,
    secretHandles: { slack: OWNER_SECRET_HANDLES.slack }, team: [{ channel: 'slack', id: 'fake-current-owner' }],
  }, transports: { slack: transport } };
  mkdirSync(join(runsDir, 'leader'));
  writeFileSync(join(runsDir, 'leader', 'owner-thread.json'), JSON.stringify({ v: 1, threadId: OWNER_THREAD_ID, deliveries: {},
    messages: entries.map((entry, i) => ({ ...entry, direction: entry.direction ?? 'inbound', seq: i + 1, id: `message-${i}`, idempotencyKey: `message-key-${i}`, at: '2026-11-21T00:00:00Z', text: 'Fake message' })) }));
  expect(readOwnerThread(options).messages).toHaveLength(entries.length);
  const run = () => sendLeaderReplyToPhone(options, { apply: true, halted: false, paused: false, replies: [{ at: '2026-11-21', text: 'Fake reply', source: 'plan-log' }] });
  return { calls, run, advance: () => { now += OWNER_LIVE_REPLY_INTERVAL_MS; } };
}
const entry = (senderId: string, channelRef: string): Entry => ({ channel: 'slack', senderId, channelRef });

it('omits the previous owner reference and does not mark a refusal sent', async () => {
  const f = fixture([entry('fake-old-owner', 'old-ref')], true);
  expect((await f.run()).reason).toBe('not-delivered');
  expect(f.calls).toEqual([expect.objectContaining({ ownerId: 'fake-current-owner' })]);
  expect(f.calls[0]).not.toHaveProperty('channelRef');
  expect((await f.run()).reason).toBe('not-delivered');
  expect(f.calls).toHaveLength(2);
});

it('selects the latest current-owner inbound reference and deduplicates a successful send', async () => {
  const f = fixture([
    entry('fake-current-owner', 'first-ref'), entry('fake-current-owner', 'latest-ref'),
    entry('fake-old-owner', 'old-ref'),
    { ...entry('fake-current-owner', 'outbound-ref'), direction: 'outbound' },
    { channel: 'telegram', senderId: 'fake-current-owner', channelRef: 'other-channel-ref' },
  ]);
  expect((await f.run()).sent).toEqual(['slack']);
  expect(f.calls[0]).toMatchObject({ ownerId: 'fake-current-owner', channelRef: 'latest-ref' });
  f.advance(); expect((await f.run()).reason).toBe('already-sent');
  expect(f.calls).toHaveLength(1);
});
