/**
 * ashlr_comms_channels_status: the inbound channel rollup over the
 * native MCP surface — the same `buildChannelsStatus` projection
 * `phm channels status --json` serves, where
 * `ashlr_comms_channels`/`fleet_channels_overview` answer the richer
 * eight-channel owner-reachability matrix, `ashlr_comms_channel_health`
 * the Slack/iMessage bridge proof blocks, `ashlr_comms_health` the
 * Telegram poller leg, `ashlr_comms_status` the owner-thread adapters'
 * rollup and `ashlr_comms_diagnose` the fixed-code comms rollup — none
 * answers "for each inbound channel kind, is it configured, where does
 * its credential live, is the sender paired, how many inbox entries
 * has it carried, what is queued outbound and is it ready right now"
 * in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the strict argument allowlist that refuses caller roots, runs dirs,
 * clocks and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: config, runs dir, home dir, environment presence checks
 * and the shared inbox read all stay under the stubbed home and every
 * store root stays server-owned.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; the default reader's stores are all empty, so the
 * rollup reports the honest empty-home partition — cli/desktop/page
 * need no setup and report ready, every channel requiring
 * configuration reports not-ready with its next step, and the missing
 * inbox file reports `inbox: 'missing'` — never an invented ready row
 * or a guessed zero.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import type { ChannelsStatus, ChannelStatusRow } from '../src/core/fleet/channels.js';
import {
  handleCommsChannelsStatusTool, readCommsChannelsStatus,
  type CommsChannelsStatusWire,
} from '../src/core/comms/channels-status-mcp.js';

const NAME = 'ashlr_comms_channels_status';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-channels-status-mcp-'));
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

const statusRow = (kind: ChannelStatusRow['kind'], over: Partial<ChannelStatusRow> = {}): ChannelStatusRow => ({
  kind, configured: true, credential: 'none-needed', paired: null,
  received: 0, lastSeenAt: null, pendingOutbound: 0, ready: true, ...over,
});

const status = (over: Partial<ChannelsStatus> = {}): ChannelsStatus => ({
  v: 1, at: '2026-12-04T12:00:00.000Z', inbox: 'healthy',
  channels: [
    statusRow('email', { configured: false, credential: 'missing', paired: false, ready: false, next: 'phm channels add email <inboxDir> --from <address>' }),
    statusRow('telegram', { configured: false, credential: 'missing', paired: false, ready: false }),
    statusRow('imessage'), statusRow('mobile'), statusRow('desktop'), statusRow('page'), statusRow('cli'),
  ],
  ...over,
});

describe('ashlr_comms_channels_status registration', () => {
  it('is a read-class native tool taking no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });
});

describe('ashlr_comms_channels_status argument gates', () => {
  it('refuses every key — the read takes no caller input', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'env', 'kind', 'channel', 'limit', 'extra', 'reader']) {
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
    expect(payload(result)['v']).toBe(1);
    expect(payload(result)['inbox']).toBe('missing');
  });
});

describe('ashlr_comms_channels_status read', () => {
  it('answers the ChannelsStatus rollup on an empty home — honest states, measured or unknown counts', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(typeof page['at']).toBe('string');
    // The shared inbox file is absent under the stubbed home: missing is
    // a verified-absent source, never degraded and never an error.
    expect(page['inbox']).toBe('missing');
    expect(page['inboxTailTruncated']).toBeUndefined();

    const channels = page['channels'] as Array<Record<string, unknown>>;
    // One row per inbound kind — the seven INBOUND_CHANNELS, no Slack.
    expect(channels.map(row => row['kind'])).toEqual(
      ['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli']);
    const byKind = new Map(channels.map(row => [row['kind'], row]));
    // cli/desktop/page need no setup and report ready; the rest carry
    // their not-ready next step — never an invented ready row.
    for (const kind of ['cli', 'desktop', 'page']) {
      expect(byKind.get(kind)).toMatchObject({ configured: true, ready: true, pendingOutbound: 0 });
    }
    for (const kind of ['email', 'telegram', 'imessage', 'mobile']) {
      const row = byKind.get(kind)!;
      expect(row['ready']).toBe(false);
      expect(typeof row['next']).toBe('string');
    }
    // Counts are measured numbers or 'unknown' — the empty inbox is a
    // verified zero, never an invented count.
    for (const row of channels) {
      expect(row['received'] === 'unknown' || typeof row['received'] === 'number').toBe(true);
      expect(row['pendingOutbound'] === 'unknown' || typeof row['pendingOutbound'] === 'number').toBe(true);
      expect(['environment', 'config', 'file', 'none-needed', 'missing']).toContain(row['credentialLocation']);
      // The wire rename: the projection's `credential` key never reaches
      // the native scrubber — its enum values would surface as
      // [REDACTED] under the quoted-key rule.
      expect('credential' in row).toBe(false);
      expect(row['paired'] === 'unknown' || row['paired'] === null || typeof row['paired'] === 'boolean').toBe(true);
    }
    // Credential values and handles never leave: credentialLocation is a
    // location label and no row carries a token, chat id or address. The
    // per-row enum check above is the regression guard — under the bare
    // `credential` key the native scrubber would have served `environment`
    // and `none-needed` as [REDACTED]. Prose false positives the shared
    // scrubbers accept everywhere (e.g. "the token stays" in a next step)
    // are not this tool's contract to suppress.
    const text = JSON.stringify(page);
    expect(text).not.toContain('TELEGRAM_BOT_TOKEN=');
  });
});

describe('readCommsChannelsStatus deps seam', () => {
  it('passes the status projection through beside the envelope metadata', async () => {
    const result = await readCommsChannelsStatus({ status: async () => status() });
    expect(result.schemaVersion).toBe(1);
    expect(result.snapshotKind).toBe('local-persisted');
    expect(result.authority).toBe('none');
    expect(typeof result.generatedAt).toBe('string');
    const report = result as CommsChannelsStatusWire;
    expect(report.v).toBe(1);
    expect(report.inbox).toBe('healthy');
    expect(report.channels).toHaveLength(7);
    expect(report.channels[0]).toMatchObject({ kind: 'email', credentialLocation: 'missing' });
    expect('credential' in report.channels[0]!).toBe(false);
  });

  it('home-redacts absolute paths and IPs in next and lastSeenAt — never leaks them', async () => {
    const homePath = `${homedir()}/.ashlr-runs/queue/email-drop.json`;
    const result = await readCommsChannelsStatus({
      status: async () => status({
        channels: [statusRow('email', {
          configured: false, credential: 'missing', ready: false,
          next: `email-drop config is invalid at ${homePath}`,
          lastSeenAt: `seen at ${homePath} from 192.168.1.20`,
        })],
      }),
    });
    const row = (result as CommsChannelsStatusWire).channels[0]!;
    expect(row.next).toBe('email-drop config is invalid at ~/.ashlr-runs/queue/email-drop.json');
    expect(row.lastSeenAt).toBe('seen at ~/.ashlr-runs/queue/email-drop.json from [ip]');
    expect(JSON.stringify(result)).not.toContain(homedir());
    expect(JSON.stringify(result)).not.toContain('192.168.1.20');
  });

  it('reduces absolute paths outside home to basenames — never leaks directories', async () => {
    const result = await readCommsChannelsStatus({
      status: async () => status({
        channels: [statusRow('email', {
          configured: false, credential: 'missing', ready: false,
          next: 'email-drop config is invalid at /Volumes/data/queue/email-drop.json — see docs/REMOTE-PHONE.md',
          lastSeenAt: 'seen at /home/other/.ashlr-runs/queue/email-drop.json',
        })],
      }),
    });
    const row = (result as CommsChannelsStatusWire).channels[0]!;
    // A relocated runs dir can put the config path outside ~, and the
    // fleet scrub's generic /Users|/home collapse has no native
    // counterpart — basename is the only form both surfaces serve.
    expect(row.next).toBe('email-drop config is invalid at email-drop.json — see docs/REMOTE-PHONE.md');
    expect(row.lastSeenAt).toBe('seen at email-drop.json');
    const text = JSON.stringify(result);
    expect(text).not.toContain('/Volumes/data');
    expect(text).not.toContain('/home/other');
  });

  it('reports unavailable when the status read throws — never an invented rollup', async () => {
    const result = await readCommsChannelsStatus({ status: async () => { throw new Error('boom'); } });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'channels-status-unreadable' });
    expect('channels' in result).toBe(false);
  });

  it('reports unavailable on a malformed read — never an invented rollup', async () => {
    const result = await readCommsChannelsStatus({ status: async () => 'not-a-status' as never });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'channels-status-unreadable' });
  });
});

describe('handleCommsChannelsStatusTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsChannelsStatusTool({ root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsChannelsStatusTool({ kind: 'email' })).resolves.toEqual({ error: 'invalid' });
    const ok = await handleCommsChannelsStatusTool({});
    expect(ok).toMatchObject({ v: 1, schemaVersion: 1, inbox: 'missing' });
  });
});
