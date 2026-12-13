/**
 * `ashlr fleet channels [overview|status]` — the fleet-CLI spellings of the
 * owner comms-channel reads `phm channels` and `phm channels status` serve
 * and the fleet_channels_overview/fleet_channels_status MCP tools answer.
 * The suite pins the registration and usage-error matrix, the deps-injected
 * dispatch (the overview/status seams), the honest unknown/floor rendering
 * and byte-level parity against the channels spelling over one seeded HOME —
 * the surfaces can never disagree because they render through the same core
 * projections and the one shared line formatter. Fixtures are plainly fake.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdChannels } from '../src/cli/channels.js';
import { cmdFleetChannels, type FleetChannelsDeps } from '../src/cli/fleet-channels.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import type { ChannelsStatus } from '../src/core/fleet/channels.js';
import type { ChannelsOverview } from '../src/core/fleet/channels-overview.js';

const STATUS: ChannelsStatus = {
  v: 1,
  at: '2026-12-13T00:00:00.000Z',
  inbox: 'healthy',
  channels: [
    { kind: 'email', configured: true, credential: 'file', paired: true, received: 4, lastSeenAt: '2026-12-12T00:00:00.000Z', pendingOutbound: 2, ready: true },
    { kind: 'telegram', configured: false, credential: 'missing', paired: false, received: 'unknown', lastSeenAt: 'unknown', pendingOutbound: 'unknown', ready: false, next: 'phm channels add telegram <chat-id>' },
  ],
};

const OVERVIEW: ChannelsOverview = {
  schema: 'phantom.channels.v1',
  version: 1,
  at: '2026-12-13T00:00:00.000Z',
  counts: { connected: 1, 'not-set-up': 1, failing: 0, unknown: 0 },
  channels: [
    { channel: 'email', label: 'Email', state: 'connected', reason: null, lastInboundAt: '2026-12-12T00:00:00.000Z', lastOutboundAt: null, messages24h: 3, pendingOutbound: 2, verifiedSenders: 1, address: 'a***@x.com', next: null },
    { channel: 'telegram', label: 'Telegram', state: 'not-set-up', reason: null, lastInboundAt: null, lastOutboundAt: 'unknown', messages24h: 'unknown', pendingOutbound: 'unknown', verifiedSenders: 0, address: null, next: 'phm channels add telegram <chat-id>' },
  ],
};

let home: string;
let ashlarHome: string;

const log = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const err = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
/** Every stdout line the verb printed joined back into one document. */
const printed = (spy: ReturnType<typeof log>): string =>
  spy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-channels-'));
  ashlarHome = join(home, '.ashlr');
  vi.stubEnv('ASHLR_HOME', ashlarHome);
  vi.stubEnv('ASHLR_RUNS_DIR', join(home, '.ashlr-runs'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('fleet channels registration and usage', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channels')).toEqual({
      module: './fleet-channels.js', exportName: 'cmdFleetChannels' });
    expect(FLEET_SUBCOMMAND_LOADERS['channels']).toBeDefined();
  });

  it('prints usage for --help/-h anywhere and exits 0', async () => {
    const out = log();
    const errors = err();
    expect(await cmdFleetChannels(['--help'])).toBe(0);
    expect(String(out.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet channels');
    expect(await cmdFleetChannels(['status', '--help'])).toBe(0);
    expect(await cmdFleetChannels(['overview', '-h'])).toBe(0);
    expect(errors).not.toHaveBeenCalled();
    out.mockRestore();
    errors.mockRestore();
  });

  it('refuses unknown flags and stray operands as usage errors', async () => {
    const errors = err();
    const out = log();
    for (const args of [
      ['--bogus'], ['status', '--bogus'], ['status', '--watch'], ['status', 'extra'],
      ['overview', '--bogus'], ['bogus-operand'], ['add', 'telegram', '123'],
      ['reply-state', 'req-1'], ['slack', 'status'],
    ]) {
      expect(await cmdFleetChannels(args), args.join(' ')).toBe(2);
    }
    errors.mockRestore();
    out.mockRestore();
  });
});

describe('fleet channels overview', () => {
  it('prints the deps-injected matrix as the shared human lines and --json verbatim', async () => {
    const seen: string[] = [];
    const deps: FleetChannelsDeps = { overview: async () => { seen.push('read'); return OVERVIEW; } };
    const out = log();
    expect(await cmdFleetChannels([], deps)).toBe(0);
    expect(seen).toEqual(['read']);
    const lines = printed(out);
    expect(lines).toContain('channel');
    expect(lines).toContain('Email');
    expect(lines).toContain('Telegram');
    expect(lines).toContain('not set up');
    expect(lines).toContain('phm channels add telegram <chat-id>');
    out.mockClear();
    expect(await cmdFleetChannels(['--json'], deps)).toBe(0);
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toEqual(OVERVIEW);
    out.mockClear();
    expect(await cmdFleetChannels(['overview'], deps)).toBe(0);
    expect(lines).toBe(printed(out));
    out.mockRestore();
  });

  it('answers the same report and lines the channels spelling serves', async () => {
    const fleetJson = log();
    expect(await cmdFleetChannels(['--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleetJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetJson.mockRestore();
    const chanJson = log();
    expect(await cmdChannels(['--json'])).toBe(0);
    const chanWire = JSON.parse(String(chanJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    chanJson.mockRestore();
    // `at` is each read's own clock stamp; every other field must agree.
    delete fleetWire['at'];
    delete chanWire['at'];
    expect(fleetWire).toEqual(chanWire);

    const fleetText = log();
    expect(await cmdFleetChannels([])).toBe(0);
    const fleetLines = printed(fleetText);
    fleetText.mockRestore();
    const chanText = log();
    expect(await cmdChannels([])).toBe(0);
    const chanLines = printed(chanText);
    chanText.mockRestore();
    expect(fleetLines).toBe(chanLines);
  });
});

describe('fleet channels status', () => {
  it('prints the deps-injected rollup as the shared human lines and --json verbatim', async () => {
    const seen: string[] = [];
    const deps: FleetChannelsDeps = { status: async () => { seen.push('read'); return STATUS; } };
    const out = log();
    expect(await cmdFleetChannels(['status'], deps)).toBe(0);
    expect(seen).toEqual(['read']);
    const lines = printed(out);
    expect(lines).toContain('inbox: healthy');
    expect(lines).toContain('email');
    expect(lines).toContain('telegram');
    expect(lines).toContain('phm channels add telegram <chat-id>');
    out.mockClear();
    expect(await cmdFleetChannels(['status', '--json'], deps)).toBe(0);
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toEqual(STATUS);
    out.mockRestore();
  });

  it('answers the same report and lines the channels status spelling serves', async () => {
    const fleetJson = log();
    expect(await cmdFleetChannels(['status', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleetJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetJson.mockRestore();
    const chanJson = log();
    expect(await cmdChannels(['status', '--json'])).toBe(0);
    const chanWire = JSON.parse(String(chanJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    chanJson.mockRestore();
    delete fleetWire['at'];
    delete chanWire['at'];
    expect(fleetWire).toEqual(chanWire);

    const fleetText = log();
    expect(await cmdFleetChannels(['status'])).toBe(0);
    const fleetLines = printed(fleetText);
    fleetText.mockRestore();
    const chanText = log();
    expect(await cmdChannels(['status'])).toBe(0);
    const chanLines = printed(chanText);
    chanText.mockRestore();
    expect(fleetLines).toBe(chanLines);
  });
});
