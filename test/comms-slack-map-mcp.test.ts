/**
 * ashlr_comms_slack_map: the offline Slack bridge mapping dry-run over
 * the native MCP surface — the same `buildSlackMapReport` projection
 * `phm channels slack map --json` and the isolated fleet server's
 * `fleet_slack_map` serve (through the `src/mcp/fleet-slack-map.ts`
 * shim re-exporting the shared `src/core/comms/slack-map-mcp.ts`
 * adapter), where `ashlr_comms_slack_status` reports the whole bridge
 * report, `ashlr_comms_slack_evidence` one thread's durable
 * sent-receipt bundle and `ashlr_comms_slack_replies` the
 * reply-binding counters — none answers "which Slack channel does this
 * bus topic route to and would the audience gates plus send policy
 * admit a post" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the topic/snapshot-only rule that refuses every other key, caller
 * root, path, cwd or option before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: agent-network.toml and comms.toml under `<home>/.ashlr`,
 * the same server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed per
 * test into a mkdtemp root; fixtures are written through the same
 * on-disk shapes the collectors read. No Slack, transport or provider
 * calls; the report stays offline and dry-run — `dryRun` is always
 * true, `config.path` leaves as a basename only, and a snapshot is
 * caller-supplied metadata, never a credential or message text.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_SLACK_MAP_SNAPSHOT_MAX_BYTES, COMMS_SLACK_MAP_TIMEOUT_MS,
  handleCommsSlackMapTool, parseCommsSlackMapArgs, projectCommsSlackMapReport,
  readCommsSlackMap,
} from '../src/core/comms/slack-map-mcp.js';
import {
  FLEET_SLACK_MAP_TIMEOUT_MS, projectFleetSlackMapReport, readFleetSlackMap,
} from '../src/mcp/fleet-slack-map.js';
import type { SlackMapReport } from '../src/core/agents/slack-status.js';

const TOOL_NAME = 'ashlr_comms_slack_map';
const CHANNEL = 'C0AGENTNET';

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

/** A fully team-bound, allowlisted audience: the two team identities plus the bridge itself. */
const POSTABLE_SNAPSHOT = {
  conversation: { id: CHANNEL },
  members: [
    { id: 'U0TEAMHUMAN', team_id: 'T0WORKSPACE' },
    { id: 'B0TEMAGENT', team_id: 'T0WORKSPACE', is_bot: true },
    { id: 'U0BRIDGEBOT', team_id: 'T0WORKSPACE' },
    { id: 'B0BRIDGEBOT', team_id: 'T0WORKSPACE', is_bot: true },
  ],
};

let home: string;
let ashlarHome: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-slack-map-mcp-'));
  ashlarHome = join(home, '.ashlr');
  vi.stubEnv('ASHLR_HOME', ashlarHome);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_RUNS_DIR', join(home, '.ashlr-runs'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Same on-disk shapes under the stubbed HOME for the real native read. */
function writeHomeFixture(opts: { toml?: string; comms?: string } = {}): void {
  if (opts.toml !== undefined || opts.comms !== undefined) {
    mkdirSync(ashlarHome, { recursive: true, mode: 0o700 });
  }
  if (opts.toml !== undefined) writeFileSync(join(ashlarHome, 'agent-network.toml'), opts.toml, { mode: 0o600 });
  if (opts.comms !== undefined) writeFileSync(join(ashlarHome, 'comms.toml'), opts.comms, { mode: 0o600 });
}

describe('ashlr_comms_slack_map registration', () => {
  it('is a read-class native tool with the topic/snapshot-only closed schema', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        topic: expect.objectContaining({ type: 'string' }),
        snapshot: expect.objectContaining({ type: 'object' }),
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the empty call, topic alone and topic plus a valid snapshot', () => {
    expect(parseCommsSlackMapArgs({})).toEqual({});
    expect(parseCommsSlackMapArgs({ topic: 'leaders' })).toEqual({ topic: 'leaders' });
    expect(parseCommsSlackMapArgs({ snapshot: POSTABLE_SNAPSHOT })).toEqual({ snapshot: POSTABLE_SNAPSHOT });
    const both = parseCommsSlackMapArgs({ topic: 'leaders', snapshot: POSTABLE_SNAPSHOT });
    expect(both).toEqual({ topic: 'leaders', snapshot: POSTABLE_SNAPSHOT });
    // `complete` is the optional partial-membership flag the live observer sets.
    expect(parseCommsSlackMapArgs({ snapshot: { ...POSTABLE_SNAPSHOT, complete: false } }))
      .toEqual({ snapshot: { ...POSTABLE_SNAPSHOT, complete: false } });
  });

  it('refuses every other key — roots, paths, cwd, clocks and action options', () => {
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { commsPath: '/tmp/x.toml' },
      { home: '/tmp' }, { busRoot: '/tmp' }, { snapshotPath: '/tmp/x.json' },
      { snapshotFile: '/tmp/x.json' }, { file: '/tmp/x.json' },
      { send: true }, { enqueue: true }, { claim: true }, { probe: true }, { run: true },
      { limit: 5 }, { timeoutMs: 1 }, { now: 'x' }, { channel: 'C0AGENTNET' }, { extra: 1 },
    ]) expect(parseCommsSlackMapArgs(bad)).toBeNull();
  });

  it('refuses a blank or non-string topic under the CLI --topic rule', () => {
    for (const topic of ['', '   ', '\t\n', 42, null, true, [], {}]) {
      expect(parseCommsSlackMapArgs({ topic })).toBeNull();
    }
    // A non-blank topic the config cannot map is honest unmapped-topic, not a parse refusal.
    expect(parseCommsSlackMapArgs({ topic: 'no such topic' })).toEqual({ topic: 'no such topic' });
  });

  it('refuses malformed snapshots under the --snapshot file read\'s own structural rule', () => {
    for (const snapshot of [
      null, 42, 'x', [], {}, { conversation: null, members: [] },
      { conversation: {}, members: 'x' }, { conversation: {}, members: [42] },
      { conversation: {}, members: [[]] }, { conversation: {}, members: [null] },
      { conversation: {}, members: [], complete: 'yes' }, { members: [] },
      { conversation: 'x', members: [] },
    ]) {
      expect(parseCommsSlackMapArgs({ snapshot }), JSON.stringify(snapshot)).toBeNull();
    }
    // The same 1 MiB bound the CLI's --snapshot file read caps at.
    const oversized = { conversation: {}, members: [], pad: 'x'.repeat(COMMS_SLACK_MAP_SNAPSHOT_MAX_BYTES) };
    expect(parseCommsSlackMapArgs({ snapshot: oversized })).toBeNull();
  });
});

describe('adapter readers [comms-slack-map-mcp]', () => {
  it('keeps the five-second bound the status sibling has always applied', () => {
    expect(COMMS_SLACK_MAP_TIMEOUT_MS).toBe(5_000);
    expect(FLEET_SLACK_MAP_TIMEOUT_MS).toBe(COMMS_SLACK_MAP_TIMEOUT_MS);
  });

  it('serves an injected report verbatim inside the same bound', async () => {
    const report = { v: 1, dryRun: true, marker: 'injected-report' };
    await expect(readCommsSlackMap({}, { map: async () => report })).resolves.toBe(report);
  });

  it('degrades a throwing read to fixed unknown evidence, never raw detail', async () => {
    const result = await readCommsSlackMap({}, {
      map: async () => { throw new Error('private-detail /secret/path sk-live-token'); },
    });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-map-unavailable' });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsSlackMap({}, { map: () => new Promise(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-map-timeout' });
  });
});

describe('path projection', () => {
  const report: SlackMapReport = {
    v: 1,
    dryRun: true,
    at: '2026-01-01T00:00:00.000Z',
    config: { path: '/Users/someone/.ashlr/agent-network.toml', state: 'ok' },
    bridge: { id: 'slack', teamId: 'T0WORKSPACE' },
    mappings: [{ topic: 'leaders', channel: CHANNEL, threadRefExample: 'slack:T0WORKSPACE:C0AGENTNET:<root_ts>' }],
    audienceGates: ['conversations.info:not-im-or-mpim'],
    comms: { confirmedByMason: true },
    memberCap: 512,
    note: 'dry run only',
  };

  it('reduces config.path to its basename and keeps every other field verbatim', () => {
    const projected = projectCommsSlackMapReport(report);
    expect(projected.config.path).toBe('agent-network.toml');
    expect(projected.config.state).toBe('ok');
    expect(projected.mappings).toEqual(report.mappings);
    expect(projected.audienceGates).toEqual(report.audienceGates);
    expect(projected.comms).toEqual(report.comms);
    expect(projected.note).toBe(report.note);
    expect(projectFleetSlackMapReport(report)).toEqual(projected);
  });
});

describe('ashlr_comms_slack_map argument gates', () => {
  it('refuses every argument outside topic/snapshot before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { home: '/tmp' },
      { snapshotPath: '/tmp/x.json' }, { send: true }, { probe: true }, { limit: 5 },
      { channel: 'C0AGENTNET' }, { extra: 1 }, { topic: '' }, { topic: '  ' },
      { snapshot: { members: [] } }, { snapshot: 'x' },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(ashlarHome, { recursive: true });
    writeFileSync(join(ashlarHome, 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['v']).toBe(1);
  });
});

describe('ashlr_comms_slack_map read', () => {
  it('reports a verified-absent config as missing state — never an invented route', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['dryRun']).toBe(true);
    expect(page['config']).toEqual({ path: 'agent-network.toml', state: 'missing' });
    expect(page['bridge']).toBeNull();
    expect(page['mappings']).toEqual([]);
    expect(page['comms']).toEqual({ confirmedByMason: false });
    expect(page['memberCap']).toBe(512);
    expect(page['route']).toBeUndefined();
    expect(page['audience']).toBeUndefined();
    expect(page['sendPolicy']).toBeUndefined();
    expect(String(page['note'])).toContain('dry run only');
    expect(JSON.stringify(page)).not.toContain(home);
  });

  it('serves the configured mappings and resolves a mapped topic route', async () => {
    writeHomeFixture({ toml: TOML, comms: 'confirmedByMason = true\n' });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['config']).toEqual({ path: 'agent-network.toml', state: 'ok' });
    expect(page['bridge']).toEqual({ id: 'slack', teamId: 'T0WORKSPACE' });
    expect(page['mappings']).toEqual([{
      topic: 'leaders', channel: CHANNEL,
      threadRefExample: 'slack:T0WORKSPACE:C0AGENTNET:<root_ts>',
    }]);
    expect(page['comms']).toEqual({ confirmedByMason: true });
    expect(Array.isArray(page['audienceGates'])).toBe(true);
    expect((page['audienceGates'] as string[]).length).toBeGreaterThan(0);
    expect(page['route']).toBeUndefined();

    const routed = payload(await callNativeTool(TOOL_NAME, { topic: 'leaders' }));
    expect(routed['route']).toEqual({ topic: 'leaders', ok: true, channel: CHANNEL });
    const unmapped = payload(await callNativeTool(TOOL_NAME, { topic: 'no-such-topic' }));
    expect(unmapped['route']).toEqual({ topic: 'no-such-topic', ok: false, reason: 'unmapped-topic' });
    const serialized = JSON.stringify([page, routed, unmapped]);
    for (const forbidden of [home, ashlarHome]) expect(serialized).not.toContain(forbidden);
  });

  it('evaluates the audience gates and send policy only when topic resolves to a mapped channel', async () => {
    writeHomeFixture({ toml: TOML, comms: 'confirmedByMason = true\n' });
    const evaluated = payload(await callNativeTool(TOOL_NAME, { topic: 'leaders', snapshot: POSTABLE_SNAPSHOT }));
    expect(evaluated['route']).toEqual({ topic: 'leaders', ok: true, channel: CHANNEL });
    expect(evaluated['audience']).toEqual({ status: 'postable', memberCount: 4, external: false });
    expect(evaluated['sendPolicy']).toEqual({
      status: 'sent', reason: 'Team recipients and communication approval are confirmed.',
    });

    // The CLI rule verbatim: a snapshot without a resolvable topic evaluates nothing.
    const noTopic = payload(await callNativeTool(TOOL_NAME, { snapshot: POSTABLE_SNAPSHOT }));
    expect(noTopic['audience']).toBeUndefined();
    expect(noTopic['sendPolicy']).toBeUndefined();
    const unmappedTopic = payload(await callNativeTool(TOOL_NAME, { topic: 'other', snapshot: POSTABLE_SNAPSHOT }));
    expect(unmappedTopic['route']).toEqual({ topic: 'other', ok: false, reason: 'unmapped-topic' });
    expect(unmappedTopic['audience']).toBeUndefined();
    expect(unmappedTopic['sendPolicy']).toBeUndefined();
  });

  it('reports a refused audience honestly — an external member never passes the gates', async () => {
    writeHomeFixture({ toml: TOML, comms: 'confirmedByMason = true\n' });
    const external = {
      conversation: { id: CHANNEL },
      members: [
        ...POSTABLE_SNAPSHOT.members,
        { id: 'U0OUTSIDER', team_id: 'T0OTHERWORKSPACE' },
      ],
    };
    const page = payload(await callNativeTool(TOOL_NAME, { topic: 'leaders', snapshot: external }));
    expect(page['audience']).toMatchObject({ status: 'refused', reason: 'external-member', memberCount: 5, external: true });
    expect(page['sendPolicy']).toEqual({
      status: 'refused', reason: 'audience evaluation did not prove a team-only channel',
    });
  });
});

describe('handleCommsSlackMapTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsSlackMapTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackMapTool({ snapshotPath: '/tmp/x.json' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackMapTool({ topic: '' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackMapTool({ snapshot: { members: 'x' } })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackMapTool({})).resolves.toMatchObject({ v: 1, dryRun: true, config: { state: 'missing' } });
  });
});

describe('fleet shim parity [comms-slack-map-mcp]', () => {
  it('serves the identical report through the fleet-facing reader shapes', async () => {
    writeHomeFixture({ toml: TOML, comms: 'confirmedByMason = true\n' });
    const input = { topic: 'leaders', snapshot: POSTABLE_SNAPSHOT };
    const report = { v: 1, dryRun: true, marker: 'parity' };
    const viaDeps = await readCommsSlackMap(input, { map: async () => report });
    const viaBareFn = await readFleetSlackMap(input, async () => report);
    const viaFleetDeps = await readFleetSlackMap(input, { map: async () => report });
    expect(viaBareFn).toBe(report);
    expect(viaFleetDeps).toBe(report);
    expect(viaDeps).toBe(report);
    // The default read resolves the same server-owned roots on both
    // surfaces — identical apart from the per-call `at` stamp.
    const native = await readCommsSlackMap(input) as Record<string, unknown>;
    const fleet = await readFleetSlackMap(input) as Record<string, unknown>;
    const { at: _na, ...nativeRest } = native;
    const { at: _fa, ...fleetRest } = fleet;
    expect(fleetRest).toEqual(nativeRest);
    expect(fleet).toMatchObject({
      v: 1, dryRun: true,
      route: { topic: 'leaders', ok: true, channel: CHANNEL },
      audience: { status: 'postable' },
      sendPolicy: { status: 'sent' },
      config: { path: 'agent-network.toml', state: 'ok' },
    });
  });

  it('keeps the fleet degraded verdicts identical to the native read', async () => {
    const throwing = { map: async () => { throw new Error('boom'); } };
    const nativeThrow = await readCommsSlackMap({}, throwing);
    const fleetThrow = await readFleetSlackMap({}, throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({ status: 'unknown', reason: 'slack-map-unavailable' });

    const deps = { map: () => new Promise(() => {}), timeoutMs: 20 };
    const nativeTimeout = await readCommsSlackMap({}, deps);
    const fleetTimeout = await readFleetSlackMap({}, deps);
    expect(fleetTimeout).toEqual(nativeTimeout);
    expect(fleetTimeout).toEqual({ status: 'unknown', reason: 'slack-map-timeout' });
    // The bare-reader + positional-bound shape tests may inject.
    const fleetPositional = await readFleetSlackMap({}, () => new Promise(() => {}), 20);
    expect(fleetPositional).toEqual({ status: 'unknown', reason: 'slack-map-timeout' });
  });
});
