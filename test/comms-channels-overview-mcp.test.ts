/**
 * ashlr_comms_channels: the owner-channel matrix over the native MCP
 * surface — the same `readChannelsOverview` projection `phm channels`,
 * GET /api/channels and the isolated fleet server's
 * `fleet_channels_overview` serve, so an MCP-connected agent can answer
 * "which channels can actually reach the owner right now, which are
 * silently down, and what is the one next step" without shelling out to
 * `phm`. Where `ashlr_comms` reports only the enabled/transport/
 * request-count slice, `ashlr_comms_thread`/`ashlr_comms_owner_history`
 * the owner thread, `ashlr_comms_inbox` the ranked pending items,
 * `ashlr_comms_diagnose` the fixed-code health rollup and
 * `ashlr_agent_bus_channels` the agent-bus channel roster, this tool is
 * the whole eight-channel matrix in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the strict argument allowlist that refuses caller roots, runs dirs,
 * clocks and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: config, inbox, email-drop, bridge health, the
 * remote-device registry and delivery receipts all stay under the
 * stubbed home and every store root stays server-owned.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; the default reader's stores are all empty, so the
 * matrix reports the honest empty-home partition — the no-setup
 * channels (cli, desktop, page) connected, every configured channel
 * not-set-up — never an invented failing row or a guessed zero.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import type { ChannelsOverview } from '../src/core/fleet/channels-schema.js';
import {
  handleCommsChannelsTool, readCommsChannels,
} from '../src/core/comms/channels-overview-mcp.js';

const NAME = 'ashlr_comms_channels';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-channels-mcp-'));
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

const STATES = ['connected', 'not-set-up', 'failing', 'unknown'] as const;

describe('ashlr_comms_channels registration', () => {
  it('is a read-class native tool taking no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

describe('ashlr_comms_channels argument gates', () => {
  it('refuses every key — the read takes no caller input', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'env', 'channel', 'state', 'extra', 'reader']) {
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
    expect(payload(result)['schema']).toBe('phantom.channels.v1');
  });
});

describe('ashlr_comms_channels read', () => {
  it('answers the phantom.channels.v1 matrix on an empty home — honest states, masked or absent addresses', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('phantom.channels.v1');
    expect(page['version']).toBe(1);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(typeof page['at']).toBe('string');

    const channels = page['channels'] as Array<Record<string, unknown>>;
    const counts = page['counts'] as Record<string, number>;
    // One row per receiver channel — the eight the owner can reach the Leader on.
    expect(channels.map(row => row['channel']).sort()).toEqual(
      ['cli', 'desktop', 'email', 'imessage', 'mobile', 'page', 'slack', 'telegram']);
    expect(channels).toHaveLength(8);
    // The honest empty-home partition: cli/desktop/page need no setup and
    // report connected; every channel requiring configuration reports
    // not-set-up — never an invented connected or failing row.
    const NO_SETUP = new Set(['cli', 'desktop', 'page']);
    for (const row of channels) {
      expect(STATES).toContain(row['state']);
      expect(typeof row['label']).toBe('string');
      expect(row['state']).toBe(NO_SETUP.has(row['channel'] as string) ? 'connected' : 'not-set-up');
      // An address is masked (last four at most) or absent — never raw.
      const address = row['address'];
      expect(address === null || (typeof address === 'string' && address.length <= 12)).toBe(true);
      // Counts are measured numbers or 'unknown' — never an invented zero.
      expect(row['messages24h'] === 'unknown' || typeof row['messages24h'] === 'number').toBe(true);
    }
    // Counts partition the rows exactly — a verified empty matrix still counts.
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(channels.length);
    for (const state of STATES) expect(counts[state]).toBe(channels.filter(row => row['state'] === state).length);
  });
});

describe('readCommsChannels deps seam', () => {
  const fixture = (over: Partial<ChannelsOverview> = {}): ChannelsOverview => ({
    schema: 'phantom.channels.v1', version: 1, at: '2026-12-04T12:00:00.000Z',
    counts: { connected: 1, 'not-set-up': 0, failing: 0, unknown: 7 },
    channels: [{
      channel: 'email', label: 'Email', state: 'connected', reason: null,
      lastInboundAt: '2026-12-04T11:00:00.000Z', lastOutboundAt: 'unknown',
      messages24h: 3, pendingOutbound: 0, verifiedSenders: 2, address: '***@example.com', next: null,
    }],
    ...over,
  });

  it('passes the overview projection through beside the envelope metadata', async () => {
    const result = await readCommsChannels({ overview: async () => fixture() });
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(typeof result.generatedAt).toBe('string');
    const overview = result as ChannelsOverview;
    expect(overview.schema).toBe('phantom.channels.v1');
    expect(overview.channels[0]).toMatchObject({ channel: 'email', state: 'connected', address: '***@example.com' });
  });

  it('reports unavailable when the overview read throws — never an invented matrix', async () => {
    const result = await readCommsChannels({ overview: async () => { throw new Error('boom'); } });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'channels-overview-unreadable' });
    expect((result as ChannelsOverview).channels).toBeUndefined();
  });
});

describe('handleCommsChannelsTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsChannelsTool({ root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsChannelsTool({ channel: 'slack' })).resolves.toEqual({ error: 'invalid' });
    const ok = await handleCommsChannelsTool({});
    expect(ok).toMatchObject({ schema: 'phantom.channels.v1', schemaVersion: 1 });
  });
});
