/**
 * `ashlr fleet channels` — the fleet spelling of `phm channels` (the
 * phantom.channels.v1 owner-reachability overview) and `phm channels
 * status` (the per-kind inbound rollup). The fleet CLI, `phm channels`,
 * `phm channels status` and the four MCP tools (`fleet_channels_overview`,
 * `ashlr_comms_channels`, `fleet_channels_status`,
 * `ashlr_comms_channels_status`) all run the one shared projections and
 * `channelsOverviewLines`/`channelsStatusLines` renderers, so the
 * surfaces can never disagree: same rows, same words, same exit codes
 * (0 read, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running either read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout
 *   - bare `fleet channels` serves the overview: --json prints the
 *     phantom.channels.v1 document verbatim, the human view prints the
 *     same channelsOverviewLines `phm channels` prints — byte-identical
 *     for the same facts
 *   - `fleet channels status` serves the rollup: --json prints the
 *     {v:1} document, the human view prints the same channelsStatusLines
 *     `phm channels status` prints — byte-identical for the same stores
 *   - the status read loads config read-only: a missing config file is
 *     never bootstrapped by the verb
 *   - unknown stays unknown: a degraded inbox reports 'unknown' counts,
 *     never a fabricated zero; masked addresses never leak raw values
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdChannels, cmdChannelsOverview } from '../src/cli/channels.js';
import { cmdFleetChannels, type FleetChannelsDeps } from '../src/cli/fleet-channels.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { ChannelHealth } from '../src/core/fleet/channel-health.js';
import type { ChannelStatusRow, ChannelsStatus } from '../src/core/fleet/channels.js';
import type { ChannelFacts } from '../src/core/fleet/channels-overview.js';
import type { AshlrConfig } from '../src/core/types.js';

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

/** Every owner channel connected, with traffic and raw addresses the overview must mask. */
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

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), 'fleet-channels-'));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  rmSync(tmpHome, { recursive: true, force: true });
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

const fleet = (args: string[], d: FleetChannelsDeps = {}) =>
  capture(() => cmdFleetChannels(args, d));
const commsOverview = (args: string[]) =>
  capture(() => cmdChannelsOverview(args, async () => facts()));
const comms = (args: string[]) => capture(() => cmdChannels(args));

describe('fleet channels', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channels')).toEqual({
      module: './fleet-channels.js', exportName: 'cmdFleetChannels' });
    expect(FLEET_SUBCOMMAND_LOADERS['channels']).toBeTypeOf('function');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running either read', async () => {
    const d: FleetChannelsDeps = {
      reader: async () => { throw new Error('must not run'); },
      status: { homeDir: tmpHome, runsDir: join(tmpHome, '.ashlr-runs'), cfg: {} as AshlrConfig },
    };
    const { code, out, err } = await fleet(['status', '--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet channels');
    expect(err).toHaveLength(0);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet channels');
  });

  it('rejects unknown verbs and options as usage — exit 2, usage on stderr', async () => {
    for (const args of [['bogus'], ['overview'], ['add', 'telegram'], ['--bogus'], ['status', '--bogus'], ['status', '--root', '/tmp'], ['--json', '--bogus']]) {
      const { code, out, err } = await fleet(args, { reader: async () => facts() });
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet channels');
      if (args.includes('--json')) {
        // --json anywhere in a refused argv still answers the typed
        // envelope — a --json consumer never parses prose on stderr.
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['status', '--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet channels');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'channels', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet channels --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet channels');
  });

  it('serves the phantom.channels.v1 overview under --json — one row per owner channel, addresses masked', async () => {
    const { code, out, err } = await fleet(['--json'], { reader: async () => facts() });
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const overview = JSON.parse(out[0]!);
    expect(overview.schema).toBe('phantom.channels.v1');
    expect(overview.version).toBe(1);
    expect(overview.at).toBe(NOW.toISOString());
    expect(overview.channels).toHaveLength(8);
    expect(overview.counts).toEqual({ connected: 8, 'not-set-up': 0, failing: 0, unknown: 0 });
    // Raw addresses never leave the projection — masked or absent only.
    const text = JSON.stringify(overview);
    expect(text).not.toContain('123456789');
    expect(text).not.toContain('15551234567');
    expect(text).not.toContain('mason@example.com');
    expect(text).not.toContain('T0123ABCD');
  });

  it('prints the overview table byte-identical to `phm channels` for the same facts', async () => {
    const fleetRun = await fleet([], { reader: async () => facts() });
    const commsRun = await commsOverview([]);
    expect(fleetRun.code).toBe(0);
    expect(commsRun.code).toBe(0);
    expect(fleetRun.out).toEqual(commsRun.out);
    expect(fleetRun.out[0]).toMatch(/^channel\s+state\s+last in\s+last out\s+24h\s+pending\s+verified\s+address$/);
    expect(fleetRun.out.join('\n')).toContain('Slack');
    expect(fleetRun.out.join('\n')).toContain('connected');
  });

  it('prints the overview --json byte-identical to `phm channels --json` for the same facts', async () => {
    const fleetRun = await fleet(['--json'], { reader: async () => facts() });
    const commsRun = await commsOverview(['--json']);
    expect(fleetRun.code).toBe(0);
    expect(commsRun.code).toBe(0);
    expect(fleetRun.out).toEqual(commsRun.out);
  });

  it('serves the per-kind status rollup under `status` — --json prints the {v:1} document', async () => {
    const runsDir = join(tmpHome, '.ashlr-runs');
    const { code, out, err } = await fleet(['status', '--json'], {
      status: { homeDir: tmpHome, runsDir, cfg: {} as AshlrConfig },
    });
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const status = JSON.parse(out[0]!);
    expect(status.v).toBe(1);
    expect(status.channels.map((c: { kind: string }) => c.kind))
      .toEqual(['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli']);
  });

  it('prints the status table byte-identical to `phm channels status` for the same stores', async () => {
    const runsDir = join(tmpHome, '.ashlr-runs');
    // The comms spelling bootstraps the missing config through loadConfig;
    // run it first so both spellings resolve the identical stored config.
    const commsRun = await comms(['status']);
    expect(commsRun.code).toBe(0);
    const fleetRun = await fleet(['status'], {
      status: { homeDir: tmpHome, runsDir },
    });
    expect(fleetRun.code).toBe(0);
    expect(fleetRun.out).toEqual(commsRun.out);
    expect(fleetRun.out[0]).toMatch(/^inbox: /);
    expect(fleetRun.out[1]).toMatch(/^channel\s+ready\s+credential\s+paired\s+received\s+pending\s+last seen$/);
  });

  it('never bootstraps the config file — the status read stays read-only', async () => {
    const runsDir = join(tmpHome, '.ashlr-runs');
    const { code } = await fleet(['status', '--json'], {
      status: { homeDir: tmpHome, runsDir },
    });
    expect(code).toBe(0);
    // loadConfigReadOnly returns firstRunConfig without the mkdir+write
    // loadConfig performs — a read-only verb must leave no config behind.
    expect(existsSync(join(tmpHome, '.ashlr', 'config.json'))).toBe(false);
  });

  it('keeps unknown honest — a degraded inbox reports unknown counts, never a fabricated zero', async () => {
    const runsDir = join(tmpHome, '.ashlr-runs');
    const { code, out } = await fleet(['status'], {
      status: {
        homeDir: tmpHome, runsDir, cfg: {} as AshlrConfig,
        inbox: { sourceState: 'degraded', entries: [] },
      },
    });
    expect(code).toBe(0);
    const telegram = out.find((line) => line.startsWith('telegram '));
    expect(telegram).toBeDefined();
    expect(telegram).toContain('unknown');
    // The overview side reports the same honesty through its own rows.
    const degraded = facts();
    degraded.status.inbox = 'degraded';
    degraded.inbox = null;
    const { out: over } = await fleet([], { reader: async () => degraded });
    expect(over.join('\n')).toContain('unknown');
  });
});
