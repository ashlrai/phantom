import { describe, expect, it } from 'vitest';
import { BUS_CHANNELS } from '../src/core/fleet/bus-envelope.js';
import { OWNER_CHANNELS, isOwnerChannel, ownerChannelToBus } from '../src/core/comms/leader-mailbox.js';

describe('leader mailbox owner channels', () => {
  it('recognizes exactly the declared owner channels', () => {
    for (const channel of OWNER_CHANNELS) expect(isOwnerChannel(channel)).toBe(true);
    for (const bad of ['', 'Slack', ' slack', 'slack ', 'bus', 'handoff', 'sms', 'constructor', '__proto__', 'toString']) {
      expect(isOwnerChannel(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('maps every owner channel to a real bus channel, desktop riding the plain bus', () => {
    expect(ownerChannelToBus('desktop')).toBe('bus');
    for (const channel of OWNER_CHANNELS) expect(BUS_CHANNELS).toContain(ownerChannelToBus(channel));
    for (const channel of ['telegram', 'email', 'imessage', 'slack'] as const) {
      expect(ownerChannelToBus(channel)).toBe(channel);
    }
  });
});
