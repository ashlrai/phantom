import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { emptyOwnerSettings, type OwnerChannelTransport } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS as interval, replyHash, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-clock-')); roots.push(runsDir);
  const clock = { now: 1_700_000_000_000 };
  const calls: string[] = [];
  let fail = false;
  const transport: OwnerChannelTransport = { async pull() { return []; }, async deliver(input) {
    calls.push(input.text);
    return fail ? { status: 'refused', reason: 'fake failure' } : { status: 'sent', reason: 'sent' };
  } };
  const options: OwnerThreadOptions = { runsDir, now: () => clock.now,
    settings: { ...emptyOwnerSettings(), owners: { imessage: 'fake-owner' }, imessageBridge: 'loopback',
      confirmed: true, team: [{ channel: 'imessage', id: 'fake-owner' }] }, transports: { imessage: transport } };
  const state = join(runsDir, 'leader', 'owner-live-reply.json');
  mkdirSync(join(runsDir, 'leader'));
  const old = replyHash('Old update');
  const seed = (lastSentAt: number) => writeFileSync(state, JSON.stringify({ lastSentAt, hashes: [old], delivered: { [old]: ['imessage'] } }));
  const run = (text = 'New update', apply = true) => sendLeaderReplyToPhone(options, {
    readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }),
    apply, halted: false, paused: false, replies: [{ at: '2026-11-21', text, source: 'plan-log' }],
  });
  return { clock, calls, state, seed, run, old, setFail: (value: boolean) => { fail = value; } };
}

it('recovers after rollback without sliding the anchor or replaying delivery evidence', async () => {
  const f = fixture(); const start = f.clock.now; f.seed(start + 10 * interval);
  const before = readFileSync(f.state, 'utf8');
  expect((await f.run('New update', false)).reason).toBe('too-soon');
  expect(readFileSync(f.state, 'utf8')).toBe(before);
  expect((await f.run()).reason).toBe('too-soon');
  const anchored = JSON.parse(readFileSync(f.state, 'utf8'));
  expect(anchored).toMatchObject({ lastSentAt: start + 10 * interval, recoveryAt: start, hashes: [f.old], delivered: { [f.old]: ['imessage'] } });
  f.clock.now += interval - 1;
  expect((await f.run()).reason).toBe('too-soon');
  expect(JSON.parse(readFileSync(f.state, 'utf8')).recoveryAt).toBe(start);
  f.clock.now++;
  expect((await f.run()).reason).toBe('sent');
  f.clock.now += interval;
  expect((await f.run('Old update')).reason).toBe('already-sent');
  expect(f.calls).toEqual(['New update']);
});

it('reanchors a repeated rollback and recovers one interval after the new anchor', async () => {
  const f = fixture(); const start = f.clock.now; f.seed(start + 10 * interval);
  await f.run(); f.clock.now = start - 100;
  expect((await f.run()).reason).toBe('too-soon');
  expect(JSON.parse(readFileSync(f.state, 'utf8')).recoveryAt).toBe(start - 100);
  f.clock.now += interval - 1; expect((await f.run()).reason).toBe('too-soon');
  f.clock.now++; expect((await f.run()).reason).toBe('sent');
});

it('keeps normal cooldown and does not fabricate success on a failed recovery delivery', async () => {
  const f = fixture(); const start = f.clock.now; f.seed(start - interval + 1);
  expect((await f.run()).reason).toBe('too-soon');
  f.seed(start + 10 * interval); await f.run(); f.clock.now += interval; f.setFail(true);
  expect((await f.run()).reason).toBe('not-delivered');
  const failed = JSON.parse(readFileSync(f.state, 'utf8'));
  expect(failed.lastSentAt).toBe(start + 10 * interval);
  expect(failed.recoveryAt).toBe(start);
  expect(failed.delivered[replyHash('New update')]).toEqual([]);
  f.setFail(false); expect((await f.run()).reason).toBe('sent');
});

it('refuses malformed recovery anchors without changing history', async () => {
  const f = fixture(); f.seed(f.clock.now + interval);
  const state = JSON.parse(readFileSync(f.state, 'utf8')); state.recoveryAt = 'invalid';
  const body = JSON.stringify(state); writeFileSync(f.state, body);
  expect((await f.run()).reason).toBe('not-delivered');
  expect(readFileSync(f.state, 'utf8')).toBe(body); expect(f.calls).toEqual([]);
});
