/**
 * `ashlr fleet channels-overview` — the fleet spelling of `phm channels`,
 * the owner-channel reachability matrix (`readChannelsOverview` →
 * `phantom.channels.v1`). Both spellings run the one core projection and
 * print through the one `channelsOverviewLines` renderer, so the surfaces
 * can never disagree: same rows, same states, same masked addresses, same
 * lines, same exit codes (0 completed read, 1 unreadable, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout
 *   - --json prints the ChannelsOverview object the comms spelling
 *     prints — same schema, same rows; the human view prints the same
 *     table `phm channels` prints, byte-identical for the same facts
 *   - a throwing read answers unavailable — never an invented healthy
 *     matrix; masked addresses and redacted next steps never leak a raw
 *     handle, path or address
 */

import { describe, expect, it, vi } from 'vitest';

import {
  buildChannelsOverview,
  type ChannelFacts,
  type ChannelsOverview,
} from '../src/core/fleet/channels-overview.js';
import type { ChannelHealth } from '../src/core/fleet/channel-health.js';
import type { ChannelStatusRow, ChannelsStatus } from '../src/core/fleet/channels.js';
import { cmdChannelsOverview } from '../src/cli/channels.js';
import { cmdFleetChannelsOverview, type FleetChannelsOverviewDeps } from '../src/cli/fleet-channels-overview.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = new Date('2026-12-12T12:00:00.000Z');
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

/** A mixed-state fixture: connected rows, one failing relay, masked raw addresses. */
function overviewFacts(): ChannelFacts {
  const status: ChannelsStatus = {
    v: 1, at: NOW.toISOString(), inbox: 'healthy',
    channels: [
      statusRow('email', { credential: 'file', paired: true, lastSeenAt: hoursAgo(2), pendingOutbound: 1 }),
      statusRow('telegram', { credential: 'environment', paired: true, lastSeenAt: hoursAgo(1), pendingOutbound: 3 }),
      statusRow('imessage', { pendingOutbound: 2 }),
      statusRow('mobile'), statusRow('desktop'), statusRow('page'), statusRow('cli'),
    ],
  };
  return {
    now: NOW,
    status,
    inbox: [
      { at: hoursAgo(1), source: 'telegram' },
      { at: hoursAgo(3), source: 'telegram' },
      { at: hoursAgo(2), source: 'email' },
    ],
    health: {
      schemaVersion: 1, asOf: NOW.toISOString(),
      channels: [
        health('slack', { state: 'BLOCKED', configured: false, missing: ['slack config'] }),
        health('imessage', { state: 'DEGRADED', missing: ['imessage reply overdue'] }),
      ],
    },
    relay: {
      slack: { inbound: [], replies: [] },
      imessage: { inbound: [hoursAgo(4)], replies: [hoursAgo(3)] },
    },
    verified: { email: 2, mobile: 1, slack: 0, imessage: 1 },
    emailConfig: 'ok',
    addresses: {
      telegram: ['123456789'],
      email: ['mason@example.com'],
      imessage: ['+15551234567'],
      slack: ['T0123ABCD'],
    },
  };
}

const overview = (): ChannelsOverview => buildChannelsOverview(overviewFacts());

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
const channels = (args: string[], facts: ChannelFacts = overviewFacts()) =>
  capture(() => cmdChannelsOverview(args, async () => facts));

describe('fleet channels-overview', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channels-overview')).toEqual({
      module: './fleet-channels-overview.js', exportName: 'cmdFleetChannelsOverview' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    let ran = false;
    const d: FleetChannelsOverviewDeps = { read: async () => { ran = true; return overview(); } };
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet channels-overview');
    expect(err).toHaveLength(0);
    expect(ran).toBe(false);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet channels-overview');
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    for (const args of [['--bogus'], ['extra'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet channels-overview');
      // --json anywhere in a refused argv still answers the typed envelope —
      // a --json consumer never parses prose on stderr for the verdict.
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

  it('prints the phantom.channels.v1 projection verbatim under --json', async () => {
    const view = overview();
    const { code, out, err } = await fleet(['--json'], { read: async () => view });
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(view);
    expect(view.schema).toBe('phantom.channels.v1');
    expect(view.channels).toHaveLength(8);
  });

  it('prints the same table `phm channels` prints — byte-identical lines', async () => {
    const facts = overviewFacts();
    const fleetHuman = await fleet([], { read: async () => buildChannelsOverview(facts) });
    const channelsHuman = await channels([], facts);
    expect(fleetHuman.code).toBe(0);
    expect(channelsHuman.code).toBe(0);
    expect(fleetHuman.out).toEqual(channelsHuman.out);
    expect(fleetHuman.out.length).toBeGreaterThan(8);
    expect(fleetHuman.out[0]).toMatch(/^channel\s+state\s+last in\s+last out\s+24h\s+pending\s+verified\s+address$/);
    // Failing rows lead and carry their plain reason and next step.
    expect(fleetHuman.out.join('\n')).toContain('iMessage');
    expect(fleetHuman.out.join('\n')).toContain('imessage reply overdue');
    expect(fleetHuman.out.join('\n')).toContain('next:');
  });

  it('prints the same JSON object `phm channels --json` prints', async () => {
    const facts = overviewFacts();
    const fleetJson = await fleet(['--json'], { read: async () => buildChannelsOverview(facts) });
    const channelsJson = await channels(['--json'], facts);
    expect(fleetJson.code).toBe(0);
    expect(channelsJson.code).toBe(0);
    expect(JSON.parse(fleetJson.out[0]!)).toEqual(JSON.parse(channelsJson.out[0]!));
  });

  it('masks addresses — no raw handle, address or path leaves the read', async () => {
    const { code, out } = await fleet(['--json'], { read: async () => overview() });
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).not.toContain('15551234567');
    expect(text).not.toContain('123456789');
    expect(text).not.toContain('mason@example.com');
    expect(text).not.toContain('T0123ABCD');
    const human = await fleet([], { read: async () => overview() });
    const table = human.out.join('\n');
    expect(table).not.toContain('15551234567');
    expect(table).not.toContain('mason@example.com');
  });

  it('answers a throwing read unavailable — never an invented healthy matrix', async () => {
    const boom = async (): Promise<ChannelsOverview> => { throw new Error('store exploded'); };
    const json = await fleet(['--json'], { read: boom });
    expect(json.code).toBe(1);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual({ status: 'unavailable', reason: 'channels-overview-unreadable' });
    const human = await fleet([], { read: boom });
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: channels-overview-unreadable']);
    expect(human.err).toHaveLength(0);
  });
});
