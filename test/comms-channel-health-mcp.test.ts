/**
 * ashlr_comms_channel_health: the Slack/iMessage bridge health read over
 * the native MCP surface — the same `readChannelHealth` projection
 * `phm fleet channel-health`/`ashlr fleet channel-health`, the isolated
 * fleet server's `fleet_channel_health` and the comms-status API's
 * `channelHealth` field serve, so an MCP-connected agent can answer "is
 * the Slack bridge actually ingesting and answering, is the iMessage
 * path acking, and what proof backs each verdict" without shelling out
 * to `phm`. Where `ashlr_comms` reports only the enabled/transport/
 * request-count slice, `ashlr_comms_channels` each owner channel's
 * summary row state, `ashlr_comms_diagnose` the fixed-code rollup and
 * `ashlr_comms_thread`/`ashlr_comms_owner_history` the owner thread,
 * this tool is the deep per-bridge proof — LIVE/DEGRADED/BLOCKED/
 * UNKNOWN with requestCoverage, answeredCount, durableIngress and
 * futureDatedCount — in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the strict argument allowlist that refuses caller roots, runs dirs,
 * clocks and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: agent-network config, Slack journal and send receipts,
 * iMessage ack and last-send evidence all stay under the stubbed home
 * and every store root stays server-owned; the only host probe is the
 * bounded `pgrep` process check `readChannelHealth` itself runs.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; the default reader's stores are all empty, so the
 * report keeps its honest shape — configured:false rows whose states
 * are whatever the evidence proves (never an invented LIVE) — and the
 * deps seam pins the sanitize, bound and unknown-verdict contracts
 * deterministically.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import type { ChannelHealthReport } from '../src/core/fleet/channel-health.js';
import {
  handleCommsChannelHealthTool, readCommsChannelHealth,
} from '../src/core/comms/channel-health-mcp.js';
import {
  parseFleetChannelHealthArgs, readFleetChannelHealth,
} from '../src/mcp/fleet-channel-health.js';

const NAME = 'ashlr_comms_channel_health';
const STATES = ['LIVE', 'DEGRADED', 'BLOCKED', 'UNKNOWN'] as const;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-channel-health-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const report = (over: Partial<ChannelHealthReport> = {}): ChannelHealthReport => ({
  schemaVersion: 1,
  asOf: '2026-12-04T12:00:00.000Z',
  channels: [
    {
      channel: 'slack', configured: true, processAlive: true,
      runtimeHost: 'bridge-host', lastInboundAt: '2026-12-04T11:00:00.000Z',
      lastReplyAt: '2026-12-04T11:05:00.000Z', unansweredCount: 0,
      proof: { requestCoverage: 'verified', answeredCount: 2, futureDatedCount: 0 },
      state: 'LIVE', missing: [], asOf: '2026-12-04T12:00:00.000Z',
    },
    {
      channel: 'imessage', configured: false, processAlive: 'unknown',
      runtimeHost: null, lastInboundAt: null, lastReplyAt: null,
      unansweredCount: 0,
      proof: { requestCoverage: 'idle', futureDatedCount: 0 },
      state: 'BLOCKED', missing: ['imessage not configured'], asOf: '2026-12-04T12:00:00.000Z',
    },
  ],
  ...over,
});

describe('ashlr_comms_channel_health registration', () => {
  it('is a read-class native tool taking no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

describe('ashlr_comms_channel_health argument gates', () => {
  it('refuses every key — the read takes no caller input', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'env', 'channel', 'timeoutMs', 'health', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    const wrongType = await callNativeTool(NAME, { unexpected: 5 });
    expect(wrongType.isError).toBe(true);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
  });
});

describe('ashlr_comms_channel_health read', () => {
  it('answers the ChannelHealthReport shape on an empty home — honest envelope, real channel rows', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(typeof page['asOf']).toBe('string');

    const channels = page['channels'] as Array<Record<string, unknown>>;
    // One row per bridge the read covers — slack and imessage, nothing else.
    expect(channels.map(row => row['channel']).sort()).toEqual(['imessage', 'slack']);
    expect(channels).toHaveLength(2);
    for (const row of channels) {
      expect(STATES).toContain(row['state']);
      expect(typeof row['configured']).toBe('boolean');
      expect(row['processAlive'] === true || row['processAlive'] === false || row['processAlive'] === 'unknown').toBe(true);
      expect(typeof row['unansweredCount']).toBe('number');
      expect(row['proof']).toBeTypeOf('object');
      expect(Array.isArray(row['missing'])).toBe(true);
      // runtimeHost is a sanitized string or null — never a raw absolute path.
      const host = row['runtimeHost'];
      expect(host === null || typeof host === 'string').toBe(true);
      if (typeof host === 'string') expect(host).not.toContain(home);
    }
  });
});

describe('readCommsChannelHealth deps seam', () => {
  it('passes the report through beside the envelope metadata', async () => {
    const result = await readCommsChannelHealth({ health: async () => report() });
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(typeof result.generatedAt).toBe('string');
    const health = result as ChannelHealthReport;
    expect(health.asOf).toBe('2026-12-04T12:00:00.000Z');
    expect(health.channels.map(c => c.channel)).toEqual(['slack', 'imessage']);
    expect(health.channels[0]).toMatchObject({ state: 'LIVE', unansweredCount: 0 });
  });

  it('redacts runtimeHost like runtime-identity output — home collapses to ~, IPs to [ip]', async () => {
    const dirty = report();
    dirty.channels[0]!.runtimeHost = `${home}/Library/LaunchAgents 192.168.1.20`;
    const result = await readCommsChannelHealth({ health: async () => dirty });
    const host = (result as ChannelHealthReport).channels[0]!.runtimeHost;
    expect(host).toBe('~/Library/LaunchAgents [ip]');
    expect(JSON.stringify(result)).not.toContain(home);
    expect(JSON.stringify(result)).not.toContain('192.168.1.20');
  });

  it('reports channel-health-unavailable when the read throws — never raw exception text', async () => {
    const result = await readCommsChannelHealth({
      health: async () => { throw new Error('boom /Users/someone sk-secret'); },
    });
    expect(result).toMatchObject({ status: 'unknown', reason: 'channel-health-unavailable' });
    expect(JSON.stringify(result)).not.toMatch(/boom|sk-|Users/);
  });

  it('reports channel-health-timeout when the read outlives the bound', async () => {
    const result = await readCommsChannelHealth({
      health: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    expect(result).toMatchObject({ status: 'unknown', reason: 'channel-health-timeout' });
  });

  it('reports channel-health-unavailable on a malformed non-report read', async () => {
    for (const bad of ['text', 42, ['slack'], null]) {
      const result = await readCommsChannelHealth({ health: async () => bad });
      expect(result).toMatchObject({ status: 'unknown', reason: 'channel-health-unavailable' });
    }
  });

  it('passes an injected unknown-status read through untouched', async () => {
    const unknown = { status: 'unknown', reason: 'channel-health-unavailable' };
    const result = await readCommsChannelHealth({ health: async () => unknown });
    expect(result).toMatchObject({ status: 'unknown', reason: 'channel-health-unavailable' });
  });
});

describe('handleCommsChannelHealthTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsChannelHealthTool({ root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsChannelHealthTool({ channel: 'slack' })).resolves.toEqual({ error: 'invalid' });
    const ok = await handleCommsChannelHealthTool({});
    expect(ok).toMatchObject({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none' });
  });
});

describe('fleet_channel_health shim parity', () => {
  it('validates arguments identically and accepts only the empty call', () => {
    expect(parseFleetChannelHealthArgs({})).toEqual({});
    for (const bad of [{ root: '/tmp' }, { limit: 1 }, { health: 'x' }]) {
      expect(parseFleetChannelHealthArgs(bad)).toBeNull();
    }
  });

  it('serves the same meta-wrapped report through both dep spellings', async () => {
    const viaDeps = await readFleetChannelHealth({ health: async () => report() });
    const viaFn = await readFleetChannelHealth(async () => report());
    for (const result of [viaDeps, viaFn]) {
      expect(result).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        asOf: '2026-12-04T12:00:00.000Z',
      });
      expect((result as ChannelHealthReport).channels).toHaveLength(2);
    }
  });

  it('keeps the fleet unknown verdict and bound identical to the native read', async () => {
    const throwing = await readFleetChannelHealth(async () => { throw new Error('boom'); });
    expect(throwing).toMatchObject({ status: 'unknown', reason: 'channel-health-unavailable' });
    const slow = await readFleetChannelHealth(() => new Promise(() => {}), 20);
    expect(slow).toMatchObject({ status: 'unknown', reason: 'channel-health-timeout' });
  });
});
