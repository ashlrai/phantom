/**
 * `ashlr fleet slack <status|map|replies>` — the fleet-CLI spellings of the
 * offline Slack bridge reads `phm channels slack status|map` and the
 * slack-status/slack-map/slack-replies MCP tools serve. The suite pins the
 * registration and usage-error matrix, the deps-injected dispatch (the
 * status/map/replies seams), the frame block, the honest unknown replies
 * verdict and byte-level parity against the channels spelling over one
 * seeded agent-network.toml — the surfaces can never disagree because they
 * render through the same core projections and line helpers. Fixtures are
 * plainly fake; credential strings are `phm_` reference NAMES, never values.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdChannelsSlack } from '../src/cli/channels-slack.js';
import { cmdFleetSlack, type FleetSlackDeps } from '../src/cli/fleet-slack.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import type { SlackBridgeStatus, SlackMapReport } from '../src/core/agents/slack-status.js';
import type { CommsSlackRepliesEvidence } from '../src/core/comms/slack-replies-mcp.js';

const TOML = `[team]
identities = [
  { channel = "slack", id = "U0TEAMHUMAN" },
  { channel = "slack", id = "B0TEMAGENT" },
]

[slack]
team_id = "T0WORKSPACE"
own_user_id = "U0BRIDGEBOT"
own_bot_id = "B0BRIDGEBOT"
bot_token_ref = "phm_SLACK_AGENTNET_BOT_TOKEN"
app_token_ref = "phm_SLACK_AGENTNET_APP_TOKEN"

[[slack.map]]
topic = "leaders"
channel = "C0AGENTNET"
`;

const POSTABLE_SNAPSHOT = {
  conversation: { id: 'C0AGENTNET' },
  members: [
    { id: 'U0TEAMHUMAN', team_id: 'T0WORKSPACE' },
    { id: 'B0TEMAGENT', team_id: 'T0WORKSPACE', is_bot: true },
    { id: 'U0BRIDGEBOT', team_id: 'T0WORKSPACE' },
    { id: 'B0BRIDGEBOT', team_id: 'T0WORKSPACE', is_bot: true },
  ],
};

const REPLIES_DOC: CommsSlackRepliesEvidence = {
  asOf: '2026-12-12T00:00:00.000Z',
  state: 'ok',
  answered: 3,
  unanswered: 1,
  oldestUnansweredAt: '2026-12-11T23:00:00.000Z',
  uncertainSends: 0,
  unverified: 1,
  uncertainRequests: 0,
  rejected: 0,
  futureDated: 0,
  unansweredSample: [{ channelId: 'C0AGENTNET', threadTs: '1700000000.000100', messageTs: '1700000000.000200', at: '2026-12-11T23:00:00.000Z' }],
  busFailed: 0,
  busFailedSample: [],
};

let home: string;
let ashlarHome: string;
let savedAshlrHome: string | undefined;
let savedRunsDir: string | undefined;

const log = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const err = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
/** Every stdout line the verb printed joined back into one document. */
const printed = (spy: ReturnType<typeof log>): string =>
  spy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');

function writeFixture(opts: { toml?: string } = {}): void {
  mkdirSync(ashlarHome, { recursive: true, mode: 0o700 });
  if (opts.toml !== undefined) writeFileSync(join(ashlarHome, 'agent-network.toml'), opts.toml, { mode: 0o600 });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-slack-'));
  ashlarHome = join(home, '.ashlr');
  savedAshlrHome = process.env.ASHLR_HOME;
  savedRunsDir = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_HOME = ashlarHome;
  process.env.ASHLR_RUNS_DIR = join(home, '.ashlr-runs');
  process.env.HOME = home;
  process.env.PHM_AGENT_ID = '';
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (savedAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = savedAshlrHome;
  if (savedRunsDir === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = savedRunsDir;
  rmSync(home, { recursive: true, force: true });
});

describe('fleet slack registration and usage', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('slack')).toEqual({
      module: './fleet-slack.js', exportName: 'cmdFleetSlack' });
    expect(FLEET_SUBCOMMAND_LOADERS['slack']).toBeDefined();
  });

  it('prints usage for --help/-h anywhere and refuses unknown subs and live verbs', async () => {
    const out = log();
    const errors = err();
    expect(await cmdFleetSlack(['--help'])).toBe(0);
    expect(String(out.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet slack <status|map|replies>');
    expect(await cmdFleetSlack(['status', '--help'])).toBe(0);
    expect(await cmdFleetSlack(['bogus'])).toBe(2);
    // probe/run authenticate and drive the live transport — never fleet reads.
    expect(await cmdFleetSlack(['probe'])).toBe(2);
    expect(await cmdFleetSlack(['run', '--seconds', '60'])).toBe(2);
    expect(await cmdFleetSlack([])).toBe(2);
    expect(errors).toHaveBeenCalled();
    out.mockRestore();
    errors.mockRestore();
  });

  it('refuses malformed flags on every subcommand as usage errors', async () => {
    const errors = err();
    const out = log();
    for (const args of [
      ['status', '--bogus'], ['status', '--frame'], ['status', '--frame', 'gemini'],
      ['status', 'stray'], ['map', '--bogus'], ['map', '--topic'],
      ['map', '--topic', '   '], ['map', 'positional'], ['map', '--snapshot'],
      ['replies', '--bogus'], ['replies', '--watch'], ['replies', 'extra', '--json'],
    ]) {
      expect(await cmdFleetSlack(args), args.join(' ')).toBe(2);
    }
    errors.mockRestore();
    out.mockRestore();
  });
});

describe('fleet slack status', () => {
  it('prints the deps-injected report as the shared human lines', async () => {
    writeFixture({ toml: TOML });
    const status = (await import('../src/core/agents/slack-status.js')).buildSlackBridgeStatus();
    const seen: string[] = [];
    const deps: FleetSlackDeps = { status: () => { seen.push('read'); return status; } };
    const out = log();
    expect(await cmdFleetSlack(['status'], deps)).toBe(0);
    expect(seen).toEqual(['read']);
    const lines = printed(out);
    expect(lines).toContain('config: ok');
    expect(lines).toContain('slack section: ok');
    expect(lines).toContain('bridge: ');
    expect(lines).toContain('leaders -> C0AGENTNET');
    expect(lines).toContain('transport: health=unknown');
    expect(lines).not.toContain('BEGIN UNTRUSTED SLACK BRIDGE STATUS');
    out.mockRestore();
  });

  it('prints --json as the pretty report and --frame as the bounded untrusted block', async () => {
    writeFixture({ toml: TOML });
    const out = log();
    expect(await cmdFleetSlack(['status', '--json'])).toBe(0);
    const wire = JSON.parse(String(out.mock.calls.at(-1)?.[0])) as SlackBridgeStatus;
    expect(wire.v).toBe(1);
    expect(wire.config.state).toBe('ok');
    expect(wire.mappings).toEqual([{ topic: 'leaders', channel: 'C0AGENTNET' }]);
    expect(wire.transport.health).toBe('unknown');
    out.mockClear();
    expect(await cmdFleetSlack(['status', '--frame', 'claude'])).toBe(0);
    const framed = String(out.mock.calls.at(-1)?.[0]);
    expect(framed.startsWith('BEGIN UNTRUSTED SLACK BRIDGE STATUS')).toBe(true);
    expect(framed).toContain('config: ok');
    expect(framed.endsWith('END UNTRUSTED SLACK BRIDGE STATUS')).toBe(true);
    out.mockClear();
    expect(await cmdFleetSlack(['status', '--frame', 'grok', '--json'])).toBe(0);
    const withFrame = JSON.parse(String(out.mock.calls.at(-1)?.[0])) as { framed?: string };
    expect(withFrame.framed).toContain('BEGIN UNTRUSTED SLACK BRIDGE STATUS');
    out.mockRestore();
  });

  it('answers the same report and lines the channels spelling serves', async () => {
    writeFixture({ toml: TOML });
    const fleetJson = log();
    expect(await cmdFleetSlack(['status', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleetJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetJson.mockRestore();
    const chanJson = log();
    expect(await cmdChannelsSlack(['status', '--json'])).toBe(0);
    const chanWire = JSON.parse(String(chanJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    chanJson.mockRestore();
    // `at`/`work.readAt` are each read's own clock stamps; every other
    // field — config, journal, replies, work items — must agree.
    for (const wire of [fleetWire, chanWire]) {
      delete wire['at'];
      const work = wire['work'] as Record<string, unknown> | undefined;
      if (work) delete work['readAt'];
    }
    expect(fleetWire).toEqual(chanWire);

    const fleetText = log();
    expect(await cmdFleetSlack(['status'])).toBe(0);
    const fleetLines = printed(fleetText);
    fleetText.mockRestore();
    const chanText = log();
    expect(await cmdChannelsSlack(['status'])).toBe(0);
    const chanLines = printed(chanText);
    chanText.mockRestore();
    expect(fleetLines).toBe(chanLines);
  });
});

describe('fleet slack map', () => {
  it('passes --topic/--snapshot through to the shared map read and prints its lines', async () => {
    writeFixture({ toml: TOML });
    const snapshotFile = join(home, 'snapshot.json');
    writeFileSync(snapshotFile, JSON.stringify(POSTABLE_SNAPSHOT), { mode: 0o600 });
    const calls: { topic?: string; snapshot?: unknown }[] = [];
    const deps: FleetSlackDeps = {
      map: (input) => {
        calls.push(input);
        return {
          v: 1, dryRun: true, at: '2026-12-12T00:00:00.000Z',
          config: { path: '/x/agent-network.toml', state: 'ok' },
          bridge: { id: 'fake-bridge', teamId: 'T0WORKSPACE' },
          mappings: [{ topic: 'leaders', channel: 'C0AGENTNET', threadRefExample: 'slack://T0WORKSPACE/C0AGENTNET/<root_ts>' }],
          route: { topic: 'leaders', ok: true, channel: 'C0AGENTNET' },
          audienceGates: ['gate-a'],
          audience: { status: 'postable', memberCount: 4, external: false },
          sendPolicy: { status: 'drafted', reason: 'fake-reason' },
          comms: { confirmedByMason: false },
          memberCap: 512,
          note: 'dry run only',
        } as SlackMapReport;
      },
    };
    const out = log();
    expect(await cmdFleetSlack(['map', '--topic', 'leaders', '--snapshot', snapshotFile], deps)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.topic).toBe('leaders');
    expect(calls[0]!.snapshot).toEqual(POSTABLE_SNAPSHOT);
    const lines = printed(out);
    expect(lines).toContain('route: leaders -> C0AGENTNET');
    expect(lines).toContain('audience: postable members=4');
    expect(lines).toContain('send policy: drafted (fake-reason)');
    expect(lines).toContain('dry run only');
    out.mockClear();
    expect(await cmdFleetSlack(['map', '--topic', 'leaders', '--snapshot', snapshotFile, '--json'], deps)).toBe(0);
    const wire = JSON.parse(String(out.mock.calls.at(-1)?.[0])) as SlackMapReport;
    expect(wire.route).toEqual({ topic: 'leaders', ok: true, channel: 'C0AGENTNET' });
    out.mockRestore();
  });

  it('refuses an unreadable or malformed snapshot file with the shared error', async () => {
    const bad = join(home, 'missing.json');
    const malformed = join(home, 'bad.json');
    writeFileSync(malformed, '{not json', { mode: 0o600 });
    const out = log();
    const errors = err();
    expect(await cmdFleetSlack(['map', '--snapshot', bad, '--json'])).toBe(1);
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toMatchObject({ ok: false });
    out.mockClear();
    expect(await cmdFleetSlack(['map', '--snapshot', malformed])).toBe(1);
    expect(String(errors.mock.calls.at(-1)?.[0])).toContain('snapshot is not readable');
    out.mockRestore();
    errors.mockRestore();
  });

  it('answers the same report the channels spelling serves over a seeded config', async () => {
    writeFixture({ toml: TOML });
    const fleetJson = log();
    expect(await cmdFleetSlack(['map', '--topic', 'leaders', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleetJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetJson.mockRestore();
    const chanJson = log();
    expect(await cmdChannelsSlack(['map', '--topic', 'leaders', '--json'])).toBe(0);
    const chanWire = JSON.parse(String(chanJson.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    chanJson.mockRestore();
    delete fleetWire['at'];
    delete chanWire['at'];
    expect(fleetWire).toEqual(chanWire);
    expect(fleetWire['route']).toEqual({ topic: 'leaders', ok: true, channel: 'C0AGENTNET' });
  });
});

describe('fleet slack replies', () => {
  it('prints the evidence document as --json and the shared counters as lines', async () => {
    const deps: FleetSlackDeps = { replies: async () => REPLIES_DOC };
    const out = log();
    expect(await cmdFleetSlack(['replies', '--json'], deps)).toBe(0);
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toEqual(REPLIES_DOC);
    out.mockClear();
    expect(await cmdFleetSlack(['replies'], deps)).toBe(0);
    const lines = printed(out);
    expect(lines).toContain('as of 2026-12-12T00:00:00.000Z');
    expect(lines).toContain('state: ok answered=3 unanswered=1');
    expect(lines).toContain('unanswered C0AGENTNET/1700000000.000100/1700000000.000200 at 2026-12-11T23:00:00.000Z');
    out.mockRestore();
  });

  it('reports a degraded bounded read as unknown, never an invented count', async () => {
    const deps: FleetSlackDeps = { replies: async () => ({ status: 'unknown', reason: 'slack-replies-unavailable' }) };
    const out = log();
    expect(await cmdFleetSlack(['replies'], deps)).toBe(1);
    expect(String(out.mock.calls.at(-1)?.[0])).toBe('slack replies: unknown (slack-replies-unavailable)');
    out.mockClear();
    expect(await cmdFleetSlack(['replies', '--json'], deps)).toBe(1);
    expect(JSON.parse(String(out.mock.calls.at(-1)?.[0]))).toEqual({ status: 'unknown', reason: 'slack-replies-unavailable' });
    out.mockRestore();
  });
});
