/**
 * RQ-OWNERLIVEN22WQ8: owner-live.status.v1 names why each phone channel is
 * off, and the newest leader reply goes out once an hour, once per text,
 * only to a channel that is on.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyOwnerSettings, type OwnerChannelTransport, type OwnerDelivery, type OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { sendLeaderReplyToPhone, OWNER_LIVE_REPLY_INTERVAL_MS } from '../src/core/comms/owner-live-reply.js';
import { ownerLivePhoneReplyStatus, ownerLiveReplyStatus, readOwnerLiveStatus, PHONE_CHANNELS, type OwnerLivePhoneReplyStatus } from '../src/core/comms/owner-live-status.js';
import { ownerLiveReplyDestinationHash, readOwnerLiveReplyLedger } from '../src/core/comms/owner-live-reply-ledger.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { cmdOwnerLiveStatus } from '../src/cli/fleet-owner-live.js';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
const none = { halted: false, paused: false };

const onSettings: OwnerThreadSettings = {
  ...emptyOwnerSettings(),
  owners: { imessage: 'owner-phone' },
  imessageBridge: 'loopback',
  confirmed: true,
  team: [{ channel: 'imessage', id: 'owner-phone' }],
};

function fixture(settings: OwnerThreadSettings, clock: { t: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'owner-live-'));
  roots.push(dir);
  const sent: OwnerDelivery[] = [];
  const transport: OwnerChannelTransport = { async pull() { return []; }, async deliver(input) { sent.push(input); return { status: 'sent', reason: 'sent' }; } };
  const options: OwnerThreadOptions = { runsDir: dir, settings, now: () => clock.t, transports: { imessage: transport } };
  return { options, sent };
}
const reply = (text: string) => [{ at: '2026-11-21 07:00', text, source: 'plan-log' as const }];
const run = (options: OwnerThreadOptions, text: string) => sendLeaderReplyToPhone(options, {
  apply: true,
  replies: reply(text),
  ...none,
  // Exercise the send path using the fixture's policy, not the host's live owner config.
  readCurrentPolicy: () => ({ settings: options.settings, ...none }),
});

describe('owner-live status', () => {
  it('gives four plain reasons naming the deciding key when everything is off', () => {
    const status = readOwnerLiveStatus(emptyOwnerSettings(), none);
    expect(status.schema).toBe('owner-live.status.v1');
    expect(status.channels.map(c => c.channel)).toEqual(['telegram', 'email', 'imessage', 'slack']);
    for (const c of status.channels) {
      expect(c.state).toBe('not-set-up');
      expect(c.reason).not.toBe('disabled');
      expect(c.nextStep).toBeTruthy();
      expect(c.decidedBy.every(d => d.value === 'not set')).toBe(true);
    }
    expect(status.channels.find(c => c.channel === 'imessage')?.decidedBy.map(d => d.key).join()).toContain('bridge');
    expect(status.line).toBe('Phone updates: off (iMessage not set up)');
  });

  it('never prints the owner id', () => {
    expect(JSON.stringify(readOwnerLiveStatus(onSettings, none))).not.toContain('owner-phone');
  });

  it('is on only with a confirmed, team-bound owner', () => {
    expect(readOwnerLiveStatus(onSettings, none).channels[2]?.state).toBe('on');
    expect(readOwnerLiveStatus({ ...onSettings, confirmed: false }, none).channels[2]?.state).toBe('off');
    expect(readOwnerLiveStatus({ ...onSettings, team: [] }, none).channels[2]?.nextStep).toContain('[team]');
    expect(readOwnerLiveStatus(onSettings, { halted: false, paused: true }).channels[2]?.state).toBe('off');
  });

  it('embeds the reply ledger leg only when the caller read it', () => {
    const bare = readOwnerLiveStatus(onSettings, none);
    expect(bare.reply).toBeUndefined();
    const reply = { state: 'ok' as const, pending: 2 };
    expect(readOwnerLiveStatus(onSettings, none, undefined, reply).reply).toEqual(reply);
  });
});

describe('owner-live reply ledger status', () => {
  it('keeps the ledger verdict honest: missing is a real 0, unavailable stays unknown', () => {
    expect(ownerLiveReplyStatus({ status: 'missing' })).toEqual({ state: 'missing', pending: 0 });
    expect(ownerLiveReplyStatus({ status: 'ok', pending: ['plan-aaaaaaaaaaaaaaaa', 'plan-bbbbbbbbbbbbbbbb'], keys: 2 }))
      .toEqual({ state: 'ok', pending: 2 });
    expect(ownerLiveReplyStatus({ status: 'unavailable' })).toEqual({ state: 'unavailable', pending: null });
  });

  it('cmdOwnerLiveStatus reports unconfirmed plan-reply sends on the same surface', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-live-status-'));
    roots.push(dir);
    mkdirSync(join(dir, 'leader'), { recursive: true });
    writeFileSync(join(dir, 'leader', 'owner-reply.json'), JSON.stringify({
      'plan-aaaaaaaaaaaaaaaa': 'pending', 'plan-bbbbbbbbbbbbbbbb': 'sent',
    }));
    const options: OwnerThreadOptions = { runsDir: dir, settings: emptyOwnerSettings(), now: () => 1_700_000_000_000 };
    const out: string[] = [];
    const code = await cmdOwnerLiveStatus(['--json'], { options, output: t => out.push(t), error: () => {} });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('\n')) as { reply?: { state: string; pending: number | null } };
    expect(report.reply).toEqual({ state: 'ok', pending: 1 });
  });

  it('cmdOwnerLiveStatus names an unreadable reply ledger instead of an empty one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-live-status-'));
    roots.push(dir);
    mkdirSync(join(dir, 'leader'), { recursive: true });
    writeFileSync(join(dir, 'leader', 'owner-reply.json'), 'not json');
    const options: OwnerThreadOptions = { runsDir: dir, settings: emptyOwnerSettings(), now: () => 1_700_000_000_000 };
    const out: string[] = [];
    const code = await cmdOwnerLiveStatus(['--json'], { options, output: t => out.push(t), error: () => {} });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('\n')) as { reply?: { state: string; pending: number | null } };
    expect(report.reply).toEqual({ state: 'unavailable', pending: null });
  });
});

describe('owner-live reply send', () => {
  it('sends a new reply once, and the same reply an hour later sends nothing', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { options, sent } = fixture(onSettings, clock);
    expect((await run(options, 'All quiet.')).reason).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.ownerId).toBe('owner-phone');
    clock.t += OWNER_LIVE_REPLY_INTERVAL_MS + 1;
    expect((await run(options, 'All  quiet.')).reason).toBe('already-sent');
    expect(sent).toHaveLength(1);
  });

  it('sends at most one message per hour', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { options, sent } = fixture(onSettings, clock);
    await run(options, 'First.');
    clock.t += 60_000;
    expect((await run(options, 'Second.')).reason).toBe('too-soon');
    clock.t += OWNER_LIVE_REPLY_INTERVAL_MS;
    expect((await run(options, 'Second.')).reason).toBe('sent');
    expect(sent).toHaveLength(2);
  });

  it('sends nothing without a binding', async () => {
    const { options, sent } = fixture({ ...onSettings, owners: {}, team: [] }, { t: 1_700_000_000_000 });
    const result = await run(options, 'Hello.');
    expect(result.reason).toBe('no-channel-on');
    expect(result.skipped).toHaveLength(4);
    expect(sent).toHaveLength(0);
  });

  it('plans but does not send on a dry run', async () => {
    const { options, sent } = fixture(onSettings, { t: 1_700_000_000_000 });
    const result = await sendLeaderReplyToPhone(options, { apply: false, replies: reply('Plan.'), ...none });
    expect(result.reason).toBe('planned');
    expect(sent).toHaveLength(0);
  });
});

describe('owner-live phone reply ledger', () => {
  const ledgerDir = () => { const d = mkdtempSync(join(tmpdir(), 'owner-live-ledger-')); roots.push(d); return d; };
  const writePhoneLedger = (dir: string, state: unknown) => {
    mkdirSync(join(dir, 'leader'), { recursive: true });
    writeFileSync(join(dir, 'leader', 'owner-live-reply.json'), typeof state === 'string' ? state : JSON.stringify(state));
  };

  it('reads missing, ok and unavailable under the send path\'s own shape rule', () => {
    const dir = ledgerDir();
    expect(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS)).toEqual({ status: 'missing' });
    writePhoneLedger(dir, { lastSentAt: 1_000, hashes: ['aaa'], delivered: { aaa: ['imessage'] }, recoveryAt: 900 });
    const ok = readOwnerLiveReplyLedger(dir, PHONE_CHANNELS);
    expect(ok.status).toBe('ok');
    if (ok.status === 'ok') {
      expect(ok.state.lastSentAt).toBe(1_000);
      expect(ok.state.hashes).toEqual(['aaa']);
      expect(ok.state.delivered).toEqual({ aaa: ['imessage'] });
      expect(ok.state.recoveryAt).toBe(900);
    }
    writePhoneLedger(dir, 'not json');
    expect(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS)).toEqual({ status: 'unavailable' });
    // A receipt naming neither a phone channel nor a destination fingerprint
    // is not this ledger's shape — the same verdict the sender's readState gives.
    writePhoneLedger(dir, { lastSentAt: 1, hashes: ['aaa'], delivered: { aaa: ['carrier-pigeon'] } });
    expect(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS)).toEqual({ status: 'unavailable' });
  });

  it('shapes missing as proven-empty and unavailable as unknown, never invented', () => {
    expect(ownerLivePhoneReplyStatus({ status: 'missing' }, onSettings, ['imessage']))
      .toEqual({ state: 'missing', lastSentAt: null, tracked: 0, recoveryAt: null, delivered: [], pending: [] });
    expect(ownerLivePhoneReplyStatus({ status: 'unavailable' }, onSettings, ['imessage']))
      .toEqual({ state: 'unavailable', lastSentAt: null, tracked: null, recoveryAt: null, delivered: null, pending: null });
  });

  it('covers a channel by name or destination fingerprint on the newest tracked hash only', () => {
    const dir = ledgerDir();
    const dest = ownerLiveReplyDestinationHash('imessage', 'owner-phone');
    writePhoneLedger(dir, {
      lastSentAt: 5_000, recoveryAt: 4_000,
      hashes: ['old', 'new'],
      delivered: { old: ['slack'], new: [dest] },
    });
    const status = ownerLivePhoneReplyStatus(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS), onSettings, ['imessage']);
    expect(status).toEqual({ state: 'ok', lastSentAt: 5_000, tracked: 2, recoveryAt: 4_000, delivered: ['imessage'], pending: [] });
  });

  it('lists on-channels still owed a confirmed receipt as pending', () => {
    const dir = ledgerDir();
    writePhoneLedger(dir, { lastSentAt: 5_000, hashes: ['new'], delivered: { new: [] } });
    const status = ownerLivePhoneReplyStatus(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS), onSettings, ['imessage']);
    expect(status.delivered).toEqual([]);
    expect(status.pending).toEqual(['imessage']);
    // A ledger tracking no reply yet owes nothing.
    writePhoneLedger(dir, { lastSentAt: 0, hashes: [], delivered: {} });
    const empty = ownerLivePhoneReplyStatus(readOwnerLiveReplyLedger(dir, PHONE_CHANNELS), onSettings, ['imessage']);
    expect(empty.delivered).toEqual([]);
    expect(empty.pending).toEqual([]);
  });

  it('embeds the phoneReply leg on the status read only when the caller consulted the ledger', () => {
    expect(readOwnerLiveStatus(onSettings, none).phoneReply).toBeUndefined();
    const dir = ledgerDir();
    writePhoneLedger(dir, { lastSentAt: 5_000, hashes: ['new'], delivered: { new: ['imessage'] } });
    const report = readOwnerLiveStatus(onSettings, none, undefined, undefined, readOwnerLiveReplyLedger(dir, PHONE_CHANNELS));
    expect(report.phoneReply?.state).toBe('ok');
    expect(report.phoneReply?.delivered).toEqual(['imessage']);
    expect(report.phoneReply?.pending).toEqual([]);
  });

  it('cmdOwnerLiveStatus reports the phone-push ledger the sender wrote, without ids or fingerprints', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { options } = fixture(onSettings, clock);
    expect((await run(options, 'All quiet.')).reason).toBe('sent');
    const out: string[] = [];
    const code = await cmdOwnerLiveStatus(['--json'], { options, output: t => out.push(t), error: () => {} });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('\n')) as { phoneReply?: OwnerLivePhoneReplyStatus };
    expect(report.phoneReply?.state).toBe('ok');
    expect(report.phoneReply?.tracked).toBe(1);
    expect(report.phoneReply?.delivered).toEqual(['imessage']);
    expect(report.phoneReply?.pending).toEqual([]);
    expect(out.join('\n')).not.toContain('owner-phone');
    expect(out.join('\n')).not.toContain('sha256:');
  });

  it('cmdOwnerLiveStatus names phone channels still owed a confirmed reply', async () => {
    const dir = ledgerDir();
    writePhoneLedger(dir, { lastSentAt: 5_000, hashes: ['new'], delivered: { new: [] } });
    const options: OwnerThreadOptions = { runsDir: dir, settings: onSettings, now: () => 1_700_000_000_000 };
    const out: string[] = [];
    const code = await cmdOwnerLiveStatus([], { options, output: t => out.push(t), error: () => {} });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('leader replies to phone: newest reply unconfirmed on imessage');
  });

  it('cmdOwnerLiveStatus names an unreadable phone ledger instead of an empty one', async () => {
    const dir = ledgerDir();
    writePhoneLedger(dir, '{bad');
    const options: OwnerThreadOptions = { runsDir: dir, settings: onSettings, now: () => 1_700_000_000_000 };
    const out: string[] = [];
    await cmdOwnerLiveStatus([], { options, output: t => out.push(t), error: () => {} });
    expect(out.join('\n')).toContain('leader replies to phone: delivery ledger unreadable');
  });
});
