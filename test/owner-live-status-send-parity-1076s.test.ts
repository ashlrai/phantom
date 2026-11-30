import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { busIdentity, emptyOwnerSettings, OWNER_SECRET_HANDLES, type OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { PHONE_CHANNELS, readOwnerLiveStatus, type PhoneChannel } from '../src/core/comms/owner-live-status.js';
import { acceptOwnerInbound, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function configured(channel: PhoneChannel): OwnerThreadSettings {
  const settings = emptyOwnerSettings();
  settings.owners[channel] = `fake-${channel}`;
  if (channel === 'imessage') settings.imessageBridge = 'loopback';
  else settings.secretHandles[channel] = OWNER_SECRET_HANDLES[channel];
  settings.confirmed = true;
  settings.team = [busIdentity(channel, settings.owners[channel]!)];
  return settings;
}

const cases = ['ready', 'missing-team', 'unconfirmed', 'paused', 'kill', 'unconfigured'] as const;
describe.each(PHONE_CHANNELS)('%s status agrees with reply routing', channel => {
  it.each(cases)('%s', async scenario => {
    const runsDir = mkdtempSync(join(tmpdir(), 'owner-status-parity-'));
    roots.push(runsDir);
    const settings = configured(channel);
    const calls: string[] = [];
    const transport = {
      async pull() { return []; },
      async deliver() { calls.push(channel); return { status: 'sent' as const, reason: 'fake delivery' }; },
    };
    const options: OwnerThreadOptions = {
      runsDir, busRoot: join(runsDir, 'bus'), settings,
      transports: { [channel]: transport },
      mailbox: { async accept() { return { status: 'accepted', requestId: 'fake-request' }; } },
    };
    const inbound = await acceptOwnerInbound({ channel, senderId: `fake-${channel}`, text: 'Hello', idempotencyKey: 'fake-inbound-0001', at: 1_700_000_000_000 }, options);
    expect(inbound.status).toBe('accepted');

    if (scenario === 'missing-team') settings.team = [];
    if (scenario === 'unconfirmed') settings.confirmed = false;
    if (scenario === 'paused') options.paused = true;
    if (scenario === 'kill') options.halted = true;
    if (scenario === 'unconfigured') {
      delete settings.owners[channel];
      // Another enabled row must not mask this channel's disabled row.
      const other = channel === 'slack' ? 'telegram' : 'slack';
      const otherSettings = configured(other);
      Object.assign(settings.owners, otherSettings.owners);
      Object.assign(settings.secretHandles, otherSettings.secretHandles);
      settings.team = [...settings.team, ...otherSettings.team];
    }
    const status = readOwnerLiveStatus(settings, { halted: options.halted === true, paused: options.paused === true });
    const row = status.channels.find(item => item.channel === channel)!;
    const reply = await sendOwnerReply({ text: 'Reply', replyTo: 'fake-inbound-0001', idempotencyKey: 'fake-reply-000001' }, options);
    const expectedOn = scenario === 'ready';
    expect(row.state === 'on').toBe(expectedOn);
    expect(calls.length > 0).toBe(expectedOn);
    expect(calls).toHaveLength(expectedOn ? 1 : 0);
    if (scenario === 'unconfigured') {
      expect(status.anyOn).toBe(true);
      expect(row.state).toBe('not-set-up');
    } else {
      expect(status.anyOn).toBe(expectedOn);
    }
    if (scenario === 'paused' || scenario === 'kill') expect(reply.status).toBe('halted');
  });
});
