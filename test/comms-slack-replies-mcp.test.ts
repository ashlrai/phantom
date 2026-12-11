/**
 * ashlr_comms_slack_replies: the Slack reply-binding evidence over the
 * native MCP surface — the same `replies` slice of
 * `buildSlackBridgeStatus` the isolated fleet server's
 * `fleet_slack_replies` serves (through the
 * `src/mcp/fleet-slack-replies.ts` shim re-exporting the shared
 * `src/core/comms/slack-replies-mcp.ts` adapter), where
 * `ashlr_comms_channel_health` reports only the Slack bridge's one
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdict with its request-coverage
 * proof, `ashlr_comms_slack_evidence` one thread's durable
 * sent-receipt bundle and `ashlr_comms_slack_status` the whole offline
 * bridge report with the same counters nested under `replies` — none
 * serves the standalone "which ingested Slack requests still lack a
 * same-thread sent receipt" document in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument-free rule that refuses every key, caller root, path,
 * cwd or option before any store read, the read-class KILL exemption
 * and the shared secret scrub every native result passes — while the
 * read itself runs against the hermetic HOME exactly as `phm` resolves
 * it: the Slack journal under `<home>/.ashlr-runs/slack-bridge/
 * journal.jsonl` and the send store under `<home>/.ashlr/fleet/
 * slack-transport/messages.json`, the same server-owned roots the
 * fleet read joins.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed per
 * test into a mkdtemp root; fixtures are written through the same
 * on-disk shapes the collectors read. No Slack, transport or provider
 * calls; the read stays offline and a `sent` receipt is recorded send
 * evidence, never delivery proof.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_SLACK_REPLIES_TIMEOUT_MS, handleCommsSlackRepliesTool,
  parseCommsSlackRepliesArgs, projectCommsSlackReplies, readCommsSlackReplies,
} from '../src/core/comms/slack-replies-mcp.js';
import {
  FLEET_SLACK_REPLIES_TIMEOUT_MS, projectFleetSlackReplies, readFleetSlackReplies,
} from '../src/mcp/fleet-slack-replies.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';
import type { SlackBridgeStatus } from '../src/core/agents/slack-status.js';

const TOOL_NAME = 'ashlr_comms_slack_replies';
const CHANNEL = 'C0AGENTNET';

let home: string;
let ashlarHome: string;
let runsDir: string;
let stateDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-slack-replies-mcp-'));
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
function writeHomeFixture(opts: { journal?: string; messages?: Record<string, unknown> } = {}): void {
  if (opts.journal !== undefined) {
    mkdirSync(join(runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'slack-bridge', 'journal.jsonl'), opts.journal, { mode: 0o600 });
  }
  if (opts.messages !== undefined) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir, 'messages.json'), JSON.stringify({ version: 1, messages: opts.messages }), { mode: 0o600 });
  }
}

const answeredRequestId = fakeRequestId('comms-slack-replies-answered');
const unansweredRequestId = fakeRequestId('comms-slack-replies-unanswered');
const ingestedRow = (extra: object) => JSON.stringify({
  at: '2026-01-01T00:00:00.000Z', decision: 'ingested', bus: 'posted',
  channelId: CHANNEL, authorId: 'U0TEAMHUMAN', ...extra,
});
const answeredRow = ingestedRow({
  at: '2026-01-01T00:00:00.000Z', threadTs: '1731000000.000100', messageTs: '1731000000.000100', requestId: answeredRequestId,
});
const unansweredRow = ingestedRow({
  at: '2026-01-01T00:10:00.000Z', threadTs: '1731000100.000100', messageTs: '1731000100.000100', requestId: unansweredRequestId,
});
const sentReceipt = storeRow({ channel: CHANNEL, thread: '1731000000.000100', state: 'sent', ts: '1731000050.000100' });

/** A mixed journal plus one sent receipt: one answered, one unanswered request. */
function writeMixedHome(): void {
  writeHomeFixture({
    journal: `${answeredRow}\n${unansweredRow}\n`,
    messages: { [replyKey(answeredRequestId)]: sentReceipt },
  });
}

describe('ashlr_comms_slack_replies registration', () => {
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

describe('adapter argument parsing', () => {
  it('accepts the empty argument set and refuses every key', () => {
    expect(parseCommsSlackRepliesArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { commsPath: '/tmp/x.toml' },
      { home: '/tmp' }, { busRoot: '/tmp' }, { send: true }, { enqueue: true },
      { claim: true }, { probe: true }, { limit: 5 }, { timeoutMs: 1 },
      { replies: 'x' }, { now: 'x' }, { extra: 1 },
    ]) expect(parseCommsSlackRepliesArgs(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('keeps the five-second bound the fleet server has always applied', () => {
    expect(COMMS_SLACK_REPLIES_TIMEOUT_MS).toBe(5_000);
    expect(FLEET_SLACK_REPLIES_TIMEOUT_MS).toBe(COMMS_SLACK_REPLIES_TIMEOUT_MS);
  });

  it('serves an injected document verbatim inside the same bound', async () => {
    const document = { asOf: '2026-01-01T00:00:00.000Z', state: 'ok', answered: 2, unanswered: 0 };
    await expect(readCommsSlackReplies({ replies: async () => document })).resolves.toBe(document);
  });

  it('degrades a throwing read to fixed unknown evidence, never raw detail', async () => {
    const result = await readCommsSlackReplies({
      replies: async () => { throw new Error('private-detail /secret/path sk-live-token'); },
    });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-replies-unavailable' });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsSlackReplies({ replies: () => new Promise(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-replies-timeout' });
  });
});

describe('replies projection', () => {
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
    journal: { state: 'ok', ingested: 3, ignored: 1, lastAt: '2026-01-01T00:00:00.000Z', ignoredReasons: [], ignoredReasonsOmitted: 0, projectionOmitted: true, skipped: 2 },
    outbound: {
      state: 'degraded', lastAt: '2026-01-01T00:05:00.000Z', skipped: 1,
      deliveries: { sent: 1, duplicate: 0, uncertain: 0, refused: 2 },
      noticePasses: { completed: 1, degraded: 0, dryRun: 0, boardUnavailable: 0, ledgerUnavailable: 0, bindingsUnavailable: 1, prevUnavailable: 0, error: 0 },
    },
    replies: {
      state: 'degraded', answered: 1, unanswered: 2, oldestUnansweredAt: '2026-01-01T00:10:00.000Z',
      uncertainSends: 1, unverified: 3, uncertainRequests: 2, rejected: 1, futureDated: 1,
      unansweredSample: [{ channelId: CHANNEL, threadTs: '1731000100.000100', messageTs: '1731000100.000100', at: '2026-01-01T00:10:00.000Z' }],
      busFailed: 2, busFailedSample: [{ channelId: CHANNEL, threadTs: '1731000200.000100', messageTs: '1731000200.000100', at: '2026-01-01T00:20:00.000Z' }],
      sendsSkipped: 4,
    },
    work: { asOf: null, readAt: '2026-01-01T00:00:00.000Z', inbox: 'ok', truncated: false, items: [] },
    ready: true,
    transport: { health: 'unknown', observedAt: null, probeCommand: 'phm channels slack probe --json' },
    next: 'mapping is ready',
  };

  it('flattens asOf plus the replies fields and hoists the journal coverage flags', () => {
    const projected = projectCommsSlackReplies(status);
    expect(projected).toEqual({
      asOf: status.at,
      state: 'degraded', answered: 1, unanswered: 2, oldestUnansweredAt: '2026-01-01T00:10:00.000Z',
      uncertainSends: 1, unverified: 3, uncertainRequests: 2, rejected: 1, futureDated: 1,
      unansweredSample: status.replies.unansweredSample,
      busFailed: 2, busFailedSample: status.replies.busFailedSample,
      journalProjectionOmitted: true, journalSkipped: 2, sendsSkipped: 4,
    });
    expect(projectFleetSlackReplies(status)).toEqual(projected);
  });

  it('omits the coverage flags the bounded reads did not earn', () => {
    const clean = {
      ...status,
      journal: { ...status.journal, projectionOmitted: undefined, skipped: undefined },
      replies: { ...status.replies, sendsSkipped: undefined },
    } as SlackBridgeStatus;
    const projected = projectCommsSlackReplies(clean);
    expect(projected).not.toHaveProperty('journalProjectionOmitted');
    expect(projected).not.toHaveProperty('journalSkipped');
    expect(projected).not.toHaveProperty('sendsSkipped');
    expect(projected.asOf).toBe(status.at);
    expect(projected.answered).toBe(1);
  });
});

describe('ashlr_comms_slack_replies argument gates', () => {
  it('refuses every argument before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' }, { home: '/tmp' },
      { busRoot: '/tmp' }, { send: true }, { enqueue: true }, { claim: true },
      { probe: true }, { limit: 5 }, { timeoutMs: 1 }, { replies: 'x' }, { extra: 1 },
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
    expect(payload(result)['state']).toBe('missing');
  });
});

describe('ashlr_comms_slack_replies read', () => {
  it('reports a verified-absent journal and send store as missing state — never an invented tally', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(typeof page['asOf']).toBe('string');
    expect(page['state']).toBe('missing');
    expect(page['answered']).toBe(0);
    expect(page['unanswered']).toBe(0);
    expect(page['oldestUnansweredAt']).toBeNull();
    expect(page['unansweredSample']).toEqual([]);
    expect(page['busFailedSample']).toEqual([]);
    expect(page).not.toHaveProperty('journalProjectionOmitted');
    expect(page).not.toHaveProperty('journalSkipped');
    expect(page).not.toHaveProperty('sendsSkipped');
    expect(JSON.stringify(page)).not.toContain(home);
  });

  it('serves answered/unanswered counts with the capped sample and no private detail', async () => {
    writeMixedHome();
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['state']).toBe('ok');
    expect(page['answered']).toBe(1);
    expect(page['unanswered']).toBe(1);
    expect(page['oldestUnansweredAt']).toBe('2026-01-01T00:10:00.000Z');
    expect(page['uncertainSends']).toBe(0);
    expect(page['unansweredSample']).toEqual([{
      channelId: CHANNEL, threadTs: '1731000100.000100', messageTs: '1731000100.000100', at: '2026-01-01T00:10:00.000Z',
    }]);
    const serialized = JSON.stringify(page);
    for (const forbidden of [home, ashlarHome, runsDir, stateDir, answeredRequestId, unansweredRequestId, sentReceipt.digest, sentReceipt.clientId]) {
      expect(serialized).not.toContain(forbidden);
    }
  });
});

describe('handleCommsSlackRepliesTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsSlackRepliesTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackRepliesTool({ limit: 5 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackRepliesTool({ configPath: '/tmp/x.toml' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackRepliesTool({})).resolves.toMatchObject({ state: 'missing', answered: 0, unanswered: 0 });
  });
});

describe('fleet shim parity', () => {
  it('serves the identical document through the fleet-facing reader shapes', async () => {
    writeMixedHome();
    const document = { asOf: '2026-01-01T00:00:00.000Z', state: 'ok', answered: 3, unanswered: 1 };
    const viaDeps = await readCommsSlackReplies({ replies: async () => document });
    const viaBareFn = await readFleetSlackReplies(async () => document);
    const viaFleetDeps = await readFleetSlackReplies({ replies: async () => document });
    expect(viaBareFn).toBe(document);
    expect(viaFleetDeps).toBe(document);
    expect(viaDeps).toBe(document);
    // The default read resolves the same server-owned roots on both
    // surfaces — identical apart from the per-call `asOf` stamp.
    const native = await readCommsSlackReplies() as Record<string, unknown>;
    const fleet = await readFleetSlackReplies() as Record<string, unknown>;
    const { asOf: _na, ...nativeRest } = native;
    const { asOf: _fa, ...fleetRest } = fleet;
    expect(fleetRest).toEqual(nativeRest);
    expect(fleet).toMatchObject({ state: 'ok', answered: 1, unanswered: 1 });
  });

  it('keeps the fleet degraded verdicts identical to the native read', async () => {
    const throwing = { replies: async () => { throw new Error('boom'); } };
    const nativeThrow = await readCommsSlackReplies(throwing);
    const fleetThrow = await readFleetSlackReplies(throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({ status: 'unknown', reason: 'slack-replies-unavailable' });

    const deps = { replies: () => new Promise(() => {}), timeoutMs: 20 };
    const nativeTimeout = await readCommsSlackReplies(deps);
    const fleetTimeout = await readFleetSlackReplies(deps);
    expect(fleetTimeout).toEqual(nativeTimeout);
    expect(fleetTimeout).toEqual({ status: 'unknown', reason: 'slack-replies-timeout' });
    // The bare-reader + positional-bound shape the fleet server slot takes.
    const fleetPositional = await readFleetSlackReplies(() => new Promise(() => {}), 20);
    expect(fleetPositional).toEqual({ status: 'unknown', reason: 'slack-replies-timeout' });
  });
});
