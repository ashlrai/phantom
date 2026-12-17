/**
 * `ashlr fleet channels-overview` - the fleet spelling of `phm channels`
 * (the phantom.channels.v1 owner-reachability overview). Both run the one
 * `readChannelsOverview` projection and `channelsOverviewLines` renderer,
 * so same rows, same words, same exit codes (0 read, 2 usage).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdChannelsOverview } from '../src/cli/channels.js';
import { cmdFleetChannelsOverview } from '../src/cli/fleet-channels-overview.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { ChannelHealth } from '../src/core/fleet/channel-health.js';
import type { ChannelStatusRow, ChannelsStatus } from '../src/core/fleet/channels.js';
import type { ChannelFacts } from '../src/core/fleet/channels-overview.js';

const NOW = new Date('2026-11-17T18:00:00.000Z');
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function statusRow(kind: ChannelStatusRow['kind'], patch: Partial<ChannelStatusRow> = {}): ChannelStatusRow {
  return {
    kind, configured: true, credential: 'none-needed', paired: null, received: 0, lastSeenAt: null,
    pendingOutbound: 0, ready: true, ...patch,
  };
}

function health(channel: 'slack' | 'imessage', patch: Partial<ChannelHealth> = {}): ChannelHealth {
  return {
    channel, configured: true, processAlive: true, runtimeHost: 'host', lastInboundAt: null, lastReplyAt: null,
    unansweredCount: 0, proof: { requestCoverage: 'idle', futureDatedCount: 0 }, state: 'LIVE', missing: [],
    asOf: NOW.toISOString(), ...patch,
  };
}

function facts(): ChannelFacts {
  const status: ChannelsStatus = {
    v: 1, at: NOW.toISOString(), inbox: 'healthy',
    channels: [
      statusRow('email', { credential: 'file', paired: true, lastSeenAt: '2026-11-17 16:00', pendingOutbound: 1 }),
      statusRow('telegram', { credential: 'environment', paired: true, lastSeenAt: '2026-11-17 17:00', pendingOutbound: 3 }),
      statusRow('imessage', { pendingOutbound: 2 }),
      statusRow('mobile'), statusRow('desktop'), statusRow('page'), statusRow('cli'),
    ],
  };
  return {
    now: NOW,
    status,
    inbox: [
      { at: '2026-11-17 17:00', source: 'telegram' },
      { at: '2026-11-17 15:00', source: 'telegram' },
      { at: '2026-11-17 16:00', source: 'email' },
    ],
    health: { schemaVersion: 1, asOf: NOW.toISOString(), channels: [health('slack'), health('imessage')] },
    relay: {
      slack: { inbound: [hoursAgo(5), hoursAgo(1)], replies: [hoursAgo(0.5)] },
      imessage: { inbound: [hoursAgo(4)], replies: [hoursAgo(3)] },
    },
    verified: { email: 2, mobile: 1, slack: 3, imessage: 1 },
    emailConfig: 'ok',
    addresses: {
      telegram: ['123456789'],
      email: ['mason@example.com', 'ops@example.com'],
      imessage: ['+15551234567'],
      slack: ['T0123ABCD'],
    },
  };
}

afterEach(() => { vi.restoreAllMocks(); });

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  return { code: await run(), out, err };
}

const fleet = (args: string[], reader: () => Promise<ChannelFacts> = async () => facts()) =>
  capture(() => cmdFleetChannelsOverview(args, { reader }));
const comms = (args: string[]) => capture(() => cmdChannelsOverview(args, async () => facts()));

describe('fleet channels-overview', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channels-overview')).toEqual({
      module: './fleet-channels-overview.js', exportName: 'cmdFleetChannelsOverview' });
    expect(FLEET_SUBCOMMAND_LOADERS['channels-overview']).toBeTypeOf('function');
  });

  it('prints usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const boom = async (): Promise<ChannelFacts> => { throw new Error('must not run'); };
    const { code, out, err } = await fleet(['--json', '--help'], boom);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet channels-overview');
    expect(err).toHaveLength(0);
    expect((await fleet(['-h'], boom)).code).toBe(0);
  });

  it('rejects unknown tokens as usage - exit 2, usage on stderr, typed envelope under --json', async () => {
    for (const args of [['bogus'], ['status'], ['--bogus'], ['--root', '/tmp'], ['--json', '--bogus']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet channels-overview');
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!)).toMatchObject({ command: 'channels-overview', readOnly: true, error: { code: 'usage' } });
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('serves the phantom.channels.v1 document under --json with addresses masked', async () => {
    const { code, out, err } = await fleet(['--json']);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    const overview = JSON.parse(out.join('\n'));
    expect(overview.schema).toBe('phantom.channels.v1');
    expect(overview.channels).toHaveLength(8);
    expect(overview.counts).toEqual({ connected: 8, 'not-set-up': 0, failing: 0, unknown: 0 });
    const text = JSON.stringify(overview);
    for (const raw of ['123456789', '15551234567', 'mason@example.com', 'T0123ABCD']) expect(text).not.toContain(raw);
  });

  it('prints the table and --json byte-identical to `phm channels` for the same facts', async () => {
    const f = await fleet([]);
    const c = await comms([]);
    expect(f.code).toBe(0);
    expect(f.out).toEqual(c.out);
    expect(f.out[0]).toMatch(/^channel\s+state\s+last in\s+last out\s+24h\s+pending\s+verified\s+address$/);
    expect(f.out.join('\n')).toContain('Slack');
    expect((await fleet(['--json'])).out).toEqual((await comms(['--json'])).out);
  });

  it('keeps unknown honest - a degraded inbox never renders a fabricated zero', async () => {
    const degraded = facts();
    degraded.status.inbox = 'degraded';
    degraded.inbox = null;
    const { out } = await fleet([], async () => degraded);
    expect(out.join('\n')).toContain('unknown');
  });
});
