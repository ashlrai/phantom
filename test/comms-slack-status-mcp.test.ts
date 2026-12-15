/**
 * ashlr_comms_slack_status: the full offline Slack bridge status report
 * over the native MCP surface — the same `buildSlackBridgeStatus`
 * projection `phm channels slack status --json` and the isolated fleet
 * server's `fleet_slack_status` serve (through the
 * `src/mcp/fleet-slack-status.ts` shim re-exporting the shared
 * `src/core/comms/slack-status-mcp.ts` adapter), where
 * `ashlr_comms_channel_health` reports only the Slack bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage proof,
 * `ashlr_comms_slack_evidence` one thread's durable sent-receipt bundle
 * (its description already named this read) and `ashlr_comms_channels`
 * the owner-channel matrix row — none answers "is the Slack bridge
 * configured and mapped, what did its journal and reply binding record,
 * which work items carry Slack receipts, and what is the one next step"
 * in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument-free rule that refuses every key, caller root, path, cwd
 * or option before any store read, the read-class KILL exemption and
 * the shared secret scrub every native result passes — while the read
 * itself runs against the hermetic HOME exactly as `phm` resolves it:
 * agent-network.toml and comms.toml under `<home>/.ashlr`, the Slack
 * journal under `<home>/.ashlr-runs/slack-bridge/journal.jsonl`, the
 * send store under `<home>/.ashlr/fleet/slack-transport/messages.json`
 * and the work board under `<home>/.ashlr/fleet`, the same
 * server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed per
 * test into a mkdtemp root; fixtures are written through the same
 * on-disk shapes the collectors read. No Slack, transport or provider
 * calls; the report stays offline — `transport.health` is always
 * `unknown`, a `phm_` credential entry is a reference name never a
 * value, and `config.path` leaves as a basename only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_SLACK_STATUS_TIMEOUT_MS, handleCommsSlackStatusTool,
  parseCommsSlackStatusArgs, projectCommsSlackBridgeStatus, readCommsSlackStatus,
} from '../src/core/comms/slack-status-mcp.js';
import {
  FLEET_SLACK_STATUS_TIMEOUT_MS, projectFleetSlackBridgeStatus, readFleetSlackStatus,
} from '../src/mcp/fleet-slack-status.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';
import type { SlackBridgeStatus } from '../src/core/agents/slack-status.js';

const TOOL_NAME = 'ashlr_comms_slack_status';
const CHANNEL = 'C0AGENTNET';
const THREAD = '1731000000.000100';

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

let home: string;
let ashlarHome: string;
let runsDir: string;
let stateDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-slack-status-mcp-'));
  ashlarHome = join(home, '.ashlr');
  runsDir = join(home, '.ashlr-runs');
  stateDir = join(ashlarHome, 'fleet', 'slack-transport');
  vi.stubEnv('ASHLR_HOME', ashlarHome);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Same on-disk shapes under the stubbed HOME for the real native read. */
function writeHomeFixture(opts: { toml?: string; comms?: string; journal?: string; messages?: Record<string, unknown> } = {}): void {
  if (opts.toml !== undefined) {
    mkdirSync(ashlarHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(ashlarHome, 'agent-network.toml'), opts.toml, { mode: 0o600 });
  }
  if (opts.comms !== undefined) {
    mkdirSync(ashlarHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(ashlarHome, 'comms.toml'), opts.comms, { mode: 0o600 });
  }
  if (opts.journal !== undefined) {
    mkdirSync(join(runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'slack-bridge', 'journal.jsonl'), opts.journal, { mode: 0o600 });
  }
  if (opts.messages !== undefined) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'messages.json'), JSON.stringify({ version: 1, messages: opts.messages }), { mode: 0o600 });
  }
}

const answeredRequestId = fakeRequestId('comms-slack-status-answered');
const unansweredRequestId = fakeRequestId('comms-slack-status-unanswered');
const ingestedRow = (extra: object) => JSON.stringify({
  at: '2026-01-01T00:00:00.000Z', decision: 'ingested', bus: 'posted',
  channelId: CHANNEL, authorId: 'U0TEAMHUMAN', ...extra,
});
const answeredRow = ingestedRow({
  threadTs: THREAD, messageTs: THREAD, requestId: answeredRequestId,
});
const unansweredRow = ingestedRow({
  threadTs: '1731000100.000100', messageTs: '1731000100.000100', requestId: unansweredRequestId,
});
const ignoredRow = JSON.stringify({
  at: '2026-01-01T00:05:00.000Z', decision: 'ignored', reason: 'unmapped-topic',
});
const sentReceipt = storeRow({ channel: CHANNEL, thread: THREAD, state: 'sent', ts: '1731000050.000100' });

/** A complete configured fixture: ok config, confirmed comms, mixed journal, one sent receipt. */
function writeConfiguredHome(): void {
  writeHomeFixture({
    toml: TOML,
    comms: 'confirmedByMason = true\n',
    journal: `${answeredRow}\n${unansweredRow}\n${ignoredRow}\n`,
    messages: { [replyKey(answeredRequestId)]: sentReceipt },
  });
}

describe('ashlr_comms_slack_status registration', () => {
  it('is a read-class native tool with the shared empty, closed input schema', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing [comms-slack-status-mcp]', () => {
  it('accepts the empty argument set and refuses every key', () => {
    expect(parseCommsSlackStatusArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { commsPath: '/tmp/x.toml' },
      { home: '/tmp' }, { busRoot: '/tmp' }, { send: true }, { enqueue: true },
      { claim: true }, { probe: true }, { limit: 5 }, { timeoutMs: 1 },
      { status: 'x' }, { now: 'x' }, { extra: 1 },
    ]) expect(parseCommsSlackStatusArgs(bad)).toBeNull();
  });
});

describe('adapter readers [comms-slack-status-mcp]', () => {
  it('keeps the five-second bound the fleet server has always applied', () => {
    expect(COMMS_SLACK_STATUS_TIMEOUT_MS).toBe(5_000);
    expect(FLEET_SLACK_STATUS_TIMEOUT_MS).toBe(COMMS_SLACK_STATUS_TIMEOUT_MS);
  });

  it('serves an injected report verbatim inside the same bound', async () => {
    const report = { v: 1, marker: 'injected-report' };
    await expect(readCommsSlackStatus({ status: async () => report })).resolves.toBe(report);
  });

  it('degrades a throwing read to fixed unknown evidence, never raw detail', async () => {
    const result = await readCommsSlackStatus({
      status: async () => { throw new Error('private-detail /secret/path sk-live-token'); },
    });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-status-unavailable' });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsSlackStatus({ status: () => new Promise(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-status-timeout' });
  });
});

describe('path projection [comms-slack-status-mcp]', () => {
  const status: SlackBridgeStatus = {
    v: 1,
    at: '2026-01-01T00:00:00.000Z',
    config: { path: '/Users/someone/.ashlr/agent-network.toml', state: 'ok' },
    slackSection: 'ok',
    bridge: { id: 'slack', teamId: 'T0WORKSPACE', ownUserId: 'U0BRIDGEBOT', ownBotId: 'B0BRIDGEBOT' },
    credentials: { custody: 'phantom-secrets', botTokenRef: 'phm_SLACK_AGENTNET_BOT_TOKEN', appTokenRef: 'phm_SLACK_AGENTNET_APP_TOKEN' },
    mappings: [{ topic: 'leaders', channel: CHANNEL }],
    teamIdentities: { slack: 2, total: 2 },
    comms: { confirmedByMason: true },
    journal: { state: 'ok', ingested: 3, ignored: 1, lastAt: '2026-01-01T00:00:00.000Z', ignoredReasons: [], ignoredReasonsOmitted: 0 },
    outbound: {
      state: 'degraded', lastAt: '2026-01-01T00:05:00.000Z', skipped: 1,
      deliveries: { sent: 2, duplicate: 1, uncertain: 0, refused: 1 },
      noticePasses: { completed: 3, degraded: 1, dryRun: 0, boardUnavailable: 0,
        ledgerUnavailable: 0, bindingsUnavailable: 0, prevUnavailable: 0, error: 0 },
    },
    replies: {
      state: 'ok', answered: 1, unanswered: 1, oldestUnansweredAt: null,
      uncertainSends: 0, unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0,
      unansweredSample: [], busFailed: 0, busFailedSample: [],
    },
    work: { asOf: null, readAt: '2026-01-01T00:00:00.000Z', inbox: 'ok', truncated: false, items: [] },
    ready: true,
    transport: { health: 'unknown', observedAt: null, probeCommand: 'phm channels slack probe --json' },
    next: 'mapping is ready',
  };

  it('reduces config.path to its basename and keeps every other field verbatim', () => {
    const projected = projectCommsSlackBridgeStatus(status);
    expect(projected.config.path).toBe('agent-network.toml');
    expect(projected.config.state).toBe('ok');
    expect(projected.journal).toEqual(status.journal);
    expect(projected.outbound).toEqual(status.outbound);
    expect(projected.replies).toEqual(status.replies);
    expect(projected.work).toEqual(status.work);
    expect(projected.credentials).toEqual(status.credentials);
    expect(projected.mappings).toEqual(status.mappings);
    expect(projected.transport).toEqual(status.transport);
    expect(projected.next).toBe(status.next);
    expect(projectFleetSlackBridgeStatus(status)).toEqual(projected);
  });
});

describe('ashlr_comms_slack_status argument gates', () => {
  it('refuses every argument before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { home: '/tmp' },
      { busRoot: '/tmp' }, { send: true }, { enqueue: true }, { claim: true },
      { probe: true }, { limit: 5 }, { timeoutMs: 1 }, { status: 'x' }, { extra: 1 },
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

describe('ashlr_comms_slack_status read', () => {
  it('reports a verified-absent config as missing state — never an invented ready report', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['config']).toEqual({ path: 'agent-network.toml', state: 'missing' });
    expect(page['slackSection']).toBe('absent');
    expect(page['bridge']).toBeNull();
    expect(page['credentials']).toEqual({ custody: 'phantom-secrets', botTokenRef: null, appTokenRef: null });
    expect(page['mappings']).toEqual([]);
    expect(page['teamIdentities']).toEqual({ slack: 0, total: 0 });
    expect(page['comms']).toEqual({ confirmedByMason: false });
    expect(page['journal']).toMatchObject({ state: 'missing', ingested: 0, ignored: 0 });
    expect(page['replies']).toMatchObject({ state: 'missing', answered: 0, unanswered: 0 });
    expect(page['ready']).toBe(false);
    expect(page['transport']).toEqual({ health: 'unknown', observedAt: null, probeCommand: 'phm channels slack probe --json' });
    expect(String(page['next'])).toContain('agent-network.toml');
    expect(JSON.stringify(page)).not.toContain(home);
  });

  it('serves the configured report with receipt-backed replies and basename-only paths', async () => {
    writeConfiguredHome();
    const envelopeId = 'fixture-outbound-envelope';
    const outboundRow = { at: '2026-01-01T00:05:00.000Z', kind: 'delivery', status: 'refused', envelopeId };
    writeFileSync(join(runsDir, 'slack-bridge', 'outbound.jsonl'), `${JSON.stringify(outboundRow)}\n`, { mode: 0o600 });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['config']).toEqual({ path: 'agent-network.toml', state: 'ok' });
    expect(page['slackSection']).toBe('ok');
    expect(page['bridge']).toEqual({
      id: 'slack', teamId: 'T0WORKSPACE', ownUserId: 'U0BRIDGEBOT', ownBotId: 'B0BRIDGEBOT',
    });
    expect(page['credentials']).toEqual({
      custody: 'phantom-secrets',
      botTokenRef: 'phm_SLACK_AGENTNET_BOT_TOKEN',
      appTokenRef: 'phm_SLACK_AGENTNET_APP_TOKEN',
    });
    expect(page['mappings']).toEqual([{ topic: 'leaders', channel: CHANNEL }]);
    expect(page['teamIdentities']).toEqual({ slack: 2, total: 2 });
    expect(page['comms']).toEqual({ confirmedByMason: true });
    expect(page['journal']).toMatchObject({ state: 'ok', ingested: 2, ignored: 1, lastAt: '2026-01-01T00:05:00.000Z' });
    expect(page['journal']).toMatchObject({ ignoredReasons: [{ reason: 'unmapped-topic', count: 1, lastAt: '2026-01-01T00:05:00.000Z' }] });
    expect(page['outbound']).toMatchObject({ state: 'ok', lastAt: outboundRow.at, deliveries: { refused: 1 } });
    expect(page['replies']).toMatchObject({ state: 'ok', answered: 1, unanswered: 1 });
    expect(page['ready']).toBe(true);
    expect(page['transport']).toMatchObject({ health: 'unknown', observedAt: null });
    expect(String(page['next'])).toContain('probe');
    const serialized = JSON.stringify(page);
    for (const forbidden of [home, ashlarHome, runsDir, stateDir, answeredRequestId, unansweredRequestId, sentReceipt.digest, sentReceipt.clientId, envelopeId]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe('handleCommsSlackStatusTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsSlackStatusTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackStatusTool({ limit: 5 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackStatusTool({ configPath: '/tmp/x.toml' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackStatusTool({})).resolves.toMatchObject({ v: 1, config: { state: 'missing' } });
  });
});

describe('fleet shim parity [comms-slack-status-mcp]', () => {
  it('serves the identical report through the fleet-facing reader shapes', async () => {
    writeConfiguredHome();
    const report = { v: 1, marker: 'parity' };
    const viaDeps = await readCommsSlackStatus({ status: async () => report });
    const viaBareFn = await readFleetSlackStatus(async () => report);
    const viaFleetDeps = await readFleetSlackStatus({ status: async () => report });
    expect(viaBareFn).toBe(report);
    expect(viaFleetDeps).toBe(report);
    expect(viaDeps).toBe(report);
    // The default read resolves the same server-owned roots on both
    // surfaces — identical apart from the per-call `at`/`readAt` stamps.
    const native = await readCommsSlackStatus() as Record<string, unknown>;
    const fleet = await readFleetSlackStatus() as Record<string, unknown>;
    const { at: _na, ...nativeRest } = native;
    const { at: _fa, ...fleetRest } = fleet;
    const strip = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(strip);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>)
          .filter(([key]) => key !== 'readAt').map(([key, child]) => [key, strip(child)]));
      }
      return value;
    };
    expect(strip(fleetRest)).toEqual(strip(nativeRest));
    expect(fleet).toMatchObject({ v: 1, config: { path: 'agent-network.toml', state: 'ok' } });
  });

  it('keeps the fleet degraded verdicts identical to the native read', async () => {
    const throwing = { status: async () => { throw new Error('boom'); } };
    const nativeThrow = await readCommsSlackStatus(throwing);
    const fleetThrow = await readFleetSlackStatus(throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({ status: 'unknown', reason: 'slack-status-unavailable' });

    const deps = { status: () => new Promise(() => {}), timeoutMs: 20 };
    const nativeTimeout = await readCommsSlackStatus(deps);
    const fleetTimeout = await readFleetSlackStatus(deps);
    expect(fleetTimeout).toEqual(nativeTimeout);
    expect(fleetTimeout).toEqual({ status: 'unknown', reason: 'slack-status-timeout' });
    // The bare-reader + positional-bound shape the fleet server slot takes.
    const fleetPositional = await readFleetSlackStatus(() => new Promise(() => {}), 20);
    expect(fleetPositional).toEqual({ status: 'unknown', reason: 'slack-status-timeout' });
  });
});
