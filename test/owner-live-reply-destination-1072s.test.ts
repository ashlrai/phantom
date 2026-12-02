import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { emptyOwnerSettings, OWNER_SECRET_HANDLES, type OwnerChannelTransport } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, replyHash, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture(two = false) {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-destination-')); roots.push(runsDir);
  const clock = { t: 1_700_000_000_000 };
  const calls: string[] = [];
  let fail = false;
  const transport: OwnerChannelTransport = { async pull() { return []; }, async deliver(input) {
    calls.push(input.ownerId);
    return fail ? { status: 'refused', reason: 'failed' } : { status: 'sent', reason: 'sent' };
  } };
  const settings = { ...emptyOwnerSettings(), owners: { imessage: 'fake-owner-A', ...(two ? { telegram: 'fake-owner-T' } : {}) },
    imessageBridge: 'loopback' as const, secretHandles: two ? { telegram: OWNER_SECRET_HANDLES.telegram } : {}, confirmed: true,
    team: [{ channel: 'imessage' as const, id: 'fake-owner-A' }, ...(two ? [{ channel: 'telegram' as const, id: 'fake-owner-T' }] : [])] };
  const options: OwnerThreadOptions = { runsDir, now: () => clock.t, settings, transports: { imessage: transport, telegram: transport } };
  const state = join(runsDir, 'leader', 'owner-live-reply.json');
  const run = (apply = true) => sendLeaderReplyToPhone(options, { readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }), apply, halted: false, paused: false, replies: [{ at: '2026-11-21', text: 'Reply', source: 'plan-log' }] });
  return { settings, state, runsDir, calls, run, advance: () => { clock.t += OWNER_LIVE_REPLY_INTERVAL_MS; },
    bindB: () => { settings.owners.imessage = 'fake-owner-B'; settings.team[0]!.id = 'fake-owner-B'; },
    setFail: (value: boolean) => { fail = value; } };
}

it('sends once per verified binding and preserves earlier receipts after failure', async () => {
  const f = fixture();
  expect((await f.run()).reason).toBe('sent');
  f.advance(); f.bindB(); f.setFail(true);
  expect((await f.run()).reason).toBe('not-delivered');
  f.setFail(false); expect((await f.run()).reason).toBe('sent');
  f.advance(); expect((await f.run()).reason).toBe('already-sent');
  f.settings.owners.imessage = 'fake-owner-A'; f.settings.team[0]!.id = 'fake-owner-A';
  expect((await f.run()).reason).toBe('already-sent');
  expect(f.calls).toEqual(['fake-owner-A', 'fake-owner-B', 'fake-owner-B']);
  const ledger = readFileSync(f.state, 'utf8');
  expect(ledger).not.toContain('fake-owner-A'); expect(ledger).not.toContain('fake-owner-B');
});

it('tracks destinations independently across channels', async () => {
  const f = fixture(true); expect((await f.run()).sent).toEqual(expect.arrayContaining(['imessage', 'telegram']));
  f.advance(); f.bindB(); expect((await f.run()).sent).toEqual(['imessage']);
  expect(f.calls.filter(id => id === 'fake-owner-T')).toHaveLength(1);
  expect(readFileSync(f.state, 'utf8')).not.toContain('fake-owner-T');
});

it('dry runs create no files or sends', async () => {
  const f = fixture(); expect((await f.run(false)).reason).toBe('planned');
  expect(f.calls).toEqual([]); expect(existsSync(join(f.runsDir, 'leader'))).toBe(false);
});

it('retains legacy channel evidence after a binding change', async () => {
  const f = fixture(); mkdirSync(join(f.runsDir, 'leader'));
  writeFileSync(f.state, JSON.stringify({ lastSentAt: 0, hashes: [replyHash('Reply')], delivered: { [replyHash('Reply')]: ['imessage'] } }));
  f.bindB(); expect((await f.run()).reason).toBe('already-sent'); expect(f.calls).toEqual([]);
});

it('refuses malformed destination evidence without overwriting it', async () => {
  const f = fixture(); mkdirSync(join(f.runsDir, 'leader'));
  const body = JSON.stringify({ lastSentAt: 0, hashes: [replyHash('Reply')], delivered: { [replyHash('Reply')]: ['sha256:broken'] } });
  writeFileSync(f.state, body);
  expect((await f.run(false)).reason).toBe('not-delivered'); expect((await f.run()).reason).toBe('not-delivered');
  expect(f.calls).toEqual([]); expect(readFileSync(f.state, 'utf8')).toBe(body);
});
