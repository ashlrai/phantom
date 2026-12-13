/**
 * `ashlr fleet channels-overview` — the fleet-CLI spelling of `phm channels
 * [--json]`, the owner-channel matrix (`readChannelsOverview`, the
 * `phantom.channels.v1` projection). Both spellings run the one core read
 * and the one `channelsOverviewLines` renderer, so the surfaces can never
 * disagree: same object under --json, same table by default, same
 * masked-address and unknown-stays-unknown honesty. The gap this closes:
 * an agent confined to `ashlr fleet` had the per-bridge
 * `fleet channel-health` verdicts and the owner-thread
 * `fleet comms-status` rollup but no fleet spelling for the channel
 * matrix itself, while `fleet_channels_overview` and
 * `ashlr_comms_channels` already serve the identical projection over MCP.
 *
 * Hermetic: injected overview reads and crafted ChannelFacts fixtures —
 * never the real home, config, inbox, bridge health, device registry or
 * delivery-receipts stores.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import {
  cmdFleetChannelsOverview,
  type FleetChannelsOverviewDeps,
} from '../src/cli/fleet-channels-overview.js';
import { cmdChannelsOverview } from '../src/cli/channels.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  channelsOverviewLines,
  CHANNELS_OVERVIEW_SCHEMA,
  CHANNELS_OVERVIEW_VERSION,
  readChannelsOverview,
  type ChannelFacts,
  type ChannelsOverview,
  type ChannelOverviewRow,
} from '../src/core/fleet/channels-overview.js';
import type { ChannelHealth } from '../src/core/fleet/channel-health.js';
import type { ChannelStatusRow, ChannelsStatus } from '../src/core/fleet/channels.js';

const NOW = new Date('2026-11-17T18:00:00.000Z');
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3_600_000).toISOString();
/** Inbox `at` is the local wall clock "YYYY-MM-DD HH:MM". */
const inboxAt = (h: number): string => {
  const d = new Date(NOW.getTime() - h * 3_600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

afterEach(() => vi.restoreAllMocks());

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

/** Facts where every channel is connected, with traffic and raw addresses the builder must mask. */
function connectedFacts(): ChannelFacts {
  const status: ChannelsStatus = {
    v: 1, at: NOW.toISOString(), inbox: 'healthy',
    channels: [
      statusRow('email', { credential: 'file', paired: true, lastSeenAt: inboxAt(2), pendingOutbound: 1 }),
      statusRow('telegram', { credential: 'environment', paired: true, lastSeenAt: inboxAt(1), pendingOutbound: 3 }),
      statusRow('imessage', { pendingOutbound: 2 }),
      statusRow('mobile'), statusRow('desktop', { lastSeenAt: inboxAt(30) }), statusRow('page'), statusRow('cli'),
    ],
  };
  return {
    now: NOW,
    status,
    inbox: [
      { at: inboxAt(1), source: 'telegram' },
      { at: inboxAt(3), source: 'telegram' },
      { at: inboxAt(2), source: 'email' },
      { at: inboxAt(30), source: 'Phantom desktop' },
    ],
    health: { schemaVersion: 1, asOf: NOW.toISOString(), channels: [health('slack'), health('imessage')] },
    relay: {
      slack: { inbound: [hoursAgo(5), hoursAgo(1), hoursAgo(26)], replies: [hoursAgo(0.5)] },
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

/** A crafted overview row; counts stay 'unknown' unless a test proves them. */
function row(patch: Partial<ChannelOverviewRow> = {}): ChannelOverviewRow {
  return {
    channel: 'cli', label: 'Terminal', state: 'unknown', reason: 'probe never ran',
    lastInboundAt: 'unknown', lastOutboundAt: 'unknown',
    messages24h: 'unknown', pendingOutbound: 'unknown',
    verifiedSenders: null, address: null, next: null,
    ...patch,
  };
}

const overview = (over: Partial<ChannelsOverview> = {}): ChannelsOverview => ({
  schema: CHANNELS_OVERVIEW_SCHEMA,
  version: CHANNELS_OVERVIEW_VERSION,
  at: NOW.toISOString(),
  counts: { connected: 0, 'not-set-up': 0, failing: 0, unknown: 1 },
  channels: [row()],
  ...over,
});

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetChannelsOverviewDeps = {}) =>
  capture(() => cmdFleetChannelsOverview(args, d));

describe('fleet channels-overview', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('channels-overview')).toEqual({
      module: './fleet-channels-overview.js', exportName: 'cmdFleetChannelsOverview' });
    expect('channels-overview' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    // --help through the real dispatcher prints usage and exits 0 — the
    // convention path hands argv to the module before the generic scan.
    const { code, out } = await capture(() => cmdFleet(['channels-overview', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet channels-overview');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(async () => overview());
    const { code, out, err } = await fleet(['--json', '--help'], { overview: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet channels-overview');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const short = await fleet(['-h'], { overview: spy });
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet channels-overview');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(async () => overview());
    for (const args of [['--bogus'], ['status'], ['add'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x'], ['--frame', 'claude']]) {
      const { code, out, err } = await fleet(args, { overview: spy });
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet channels-overview');
      expect(spy).not.toHaveBeenCalled();
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet channels-overview');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'channels-overview', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet channels-overview --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet channels-overview');
  });

  it('prints the phantom.channels.v1 object under --json and the shared human lines by default', async () => {
    const doc = overview({
      counts: { connected: 1, 'not-set-up': 0, failing: 0, unknown: 0 },
      channels: [row({
        channel: 'slack', label: 'Slack', state: 'connected', reason: null,
        lastInboundAt: hoursAgo(1), lastOutboundAt: hoursAgo(0.5),
        messages24h: 2, pendingOutbound: 'unknown', verifiedSenders: 3,
        address: '••••ABCD', next: null,
      })],
    });
    const d = { overview: async () => doc };
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(doc);
    expect(JSON.parse(json.out[0]!).schema).toBe(CHANNELS_OVERVIEW_SCHEMA);
    const human = await fleet([], d);
    expect(human.code).toBe(0);
    expect(human.err).toHaveLength(0);
    expect(human.out).toHaveLength(1);
    expect(human.out[0]).toBe(channelsOverviewLines(doc).join('\n'));
    expect(human.out[0]).toContain('Slack');
    expect(human.out[0]).toContain('connected');
  });

  it('keeps unknown cells unknown — never an invented zero — in both spellings', async () => {
    const doc = overview();
    const d = { overview: async () => doc };
    const { code, out } = await fleet([], d);
    expect(code).toBe(0);
    expect(out[0]).toContain('unknown: probe never ran');
    // Every measured cell on this row is 'unknown' — the table carries the
    // word five times (state reason, last in, last out, 24h, pending) and
    // no fabricated 0 anywhere.
    expect(out[0]!.match(/unknown/g)).toHaveLength(5);
    expect(out[0]).not.toMatch(/\b0\b/);
    const json = await fleet(['--json'], d);
    expect(JSON.parse(json.out[0]!).channels[0].messages24h).toBe('unknown');
    expect(JSON.parse(json.out[0]!).channels[0].pendingOutbound).toBe('unknown');
  });

  it('is byte-identical to `phm channels --json` and its table for the same facts', async () => {
    const facts = connectedFacts();
    const reader = async () => facts;
    const commsJson = await capture(() => cmdChannelsOverview(['--json'], reader));
    const fleetJson = await fleet(['--json'], { overview: () => readChannelsOverview(reader) });
    expect(fleetJson.code).toBe(0);
    expect(commsJson.code).toBe(0);
    // The --json spellings print the same phantom.channels.v1 object byte
    // for byte.
    expect(fleetJson.out).toEqual(commsJson.out);
    expect(JSON.parse(fleetJson.out[0]!)).toMatchObject({
      schema: CHANNELS_OVERVIEW_SCHEMA, version: CHANNELS_OVERVIEW_VERSION,
    });
    // And the human spellings print the same channelsOverviewLines table —
    // `phm channels` logs one line per row, the fleet spelling joins them.
    const commsHuman = await capture(() => cmdChannelsOverview([], reader));
    const fleetHuman = await fleet([], { overview: () => readChannelsOverview(reader) });
    expect(fleetHuman.code).toBe(0);
    expect(fleetHuman.out).toEqual([commsHuman.out.join('\n')]);
    expect(fleetHuman.out[0]).toContain('Slack');
    expect(fleetHuman.out[0]).not.toContain('T0123ABCD');
    expect(fleetHuman.out[0]).not.toContain('123456789');
    expect(fleetHuman.out[0]).not.toContain('mason@example.com');
  });
});
