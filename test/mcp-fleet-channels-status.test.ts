/**
 * fleet_channels_status: the inbound channel rollup over the isolated
 * fleet MCP server — the same buildChannelsStatus projection `phm
 * channels status --json` serves. fleet_channels_overview answers the
 * richer eight-channel owner-reachability matrix; this is the seven
 * INBOUND_CHANNELS rollup in one call — configured/credential/paired/
 * received/pendingOutbound/ready per kind plus the shared inbox health —
 * with no arguments accepted and the projection's measured-or-unknown
 * honesty and home/IP-sanitized free text passed through.
 *
 * Hermetic: injected readers, in-memory MCP transports, and crafted
 * ChannelsStatusOptions for the real-projection test — never the real
 * home, config, inbox or pairing stores.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetChannelsStatusArgs, readFleetChannelsStatus } from '../src/mcp/fleet-channels-status.js';
import { buildChannelsStatus, type ChannelStatusRow, type ChannelsStatus } from '../src/core/fleet/channels.js';
import type { CommsChannelsStatusWire } from '../src/core/comms/channels-status-mcp.js';
import type { InboxEntriesRead } from '../src/core/fleet/mason-inbox.js';

const connections: Client[] = [];
const TOOL = 'fleet_channels_status';

const row = (kind: ChannelStatusRow['kind'], over: Partial<ChannelStatusRow> = {}): ChannelStatusRow => ({
  kind, configured: true, credential: 'none-needed', paired: null,
  received: 0, lastSeenAt: null, pendingOutbound: 0, ready: true, ...over,
});

const status = (over: Partial<ChannelsStatus> = {}): ChannelsStatus => ({
  v: 1, at: '2026-11-18T12:00:00.000Z', inbox: 'healthy',
  channels: [
    row('email', { configured: false, credential: 'missing', paired: false, ready: false, next: 'phm channels add email <inboxDir> --from <address>' }),
    row('telegram', { configured: false, credential: 'missing', paired: false, ready: false }),
    row('imessage'), row('mobile'), row('desktop'), row('page'), row('cli'),
  ],
  ...over,
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'channels-status-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: TOOL, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_channels_status argument parsing', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseFleetChannelsStatusArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { kind: 'email' }, { channel: 'email' }, { limit: 1 }, { extra: 1 }, { json: true },
    ]) expect(parseFleetChannelsStatusArgs(bad)).toBeNull();
  });
});

describe('fleet_channels_status reader', () => {
  it('spreads the shared projection beside the envelope metadata', async () => {
    const seen: unknown[][] = [];
    const read = async () => {
      seen.push([]);
      return status();
    };
    const result = await readFleetChannelsStatus({ status: read });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      v: 1, inbox: 'healthy',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const channels = (result as CommsChannelsStatusWire).channels;
    expect(channels.map(candidate => candidate.kind)).toEqual(
      ['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli']);
    expect(channels[0]).toMatchObject({ kind: 'email', configured: false, ready: false });
    // The wire rename both surfaces serve: the projection's `credential`
    // key becomes `credentialLocation` so neither scrubber can redact
    // the enum values.
    expect(channels[0]).toMatchObject({ credentialLocation: 'missing' });
    expect('credential' in channels[0]!).toBe(false);
  });

  it('reports an unreadable status as unavailable — never an invented all-ready rollup', async () => {
    const result = await readFleetChannelsStatus({
      status: async () => { throw new Error('config store unreadable'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'channels-status-unreadable',
    });
    expect('channels' in result).toBe(false);
    expect('inbox' in result).toBe(false);
  });

  it('serves the real buildChannelsStatus projection from crafted options, read-only', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-channels-status-'));
    try {
      const runsDir = join(root, '.ashlr-runs');
      const inbox: InboxEntriesRead = {
        sourceState: 'healthy',
        entries: [
          { at: '2026-11-18 10:30', source: 'email', priority: null, text: 'drop notice' },
          { at: '2026-11-18 11:00', source: 'telegram', priority: null, text: 'ping' },
          { at: '2026-11-17 09:00', source: 'email', priority: null, text: 'older drop' },
        ],
      };
      const result = await readFleetChannelsStatus({
        status: () => buildChannelsStatus({
          runsDir,
          homeDir: root,
          env: {},
          now: () => new Date('2026-11-18T12:00:00Z'),
          inbox,
        }),
      });
      const report = result as CommsChannelsStatusWire;
      expect(report.v).toBe(1);
      expect(report.at).toBe('2026-11-18T12:00:00.000Z');
      expect(report.inbox).toBe('healthy');
      const byKind = new Map(report.channels.map(candidate => [candidate.kind, candidate]));
      // The crafted inbox attributes two email entries and one telegram.
      expect(byKind.get('email')).toMatchObject({ received: 2, lastSeenAt: '2026-11-18 10:30' });
      expect(byKind.get('telegram')).toMatchObject({ received: 1, lastSeenAt: '2026-11-18 11:00' });
      // No config under the empty roots: setup channels stay not-ready
      // with their next step; built-ins stay ready — never a guessed row.
      for (const kind of ['cli', 'desktop', 'page'] as const) {
        expect(byKind.get(kind)).toMatchObject({ configured: true, ready: true });
      }
      expect(byKind.get('telegram')!.ready).toBe(false);
      expect(typeof byKind.get('telegram')!.next).toBe('string');
      // credential arrives as credentialLocation on the wire — the bare
      // `credential` key would let the native scrubber redact the enum.
      expect(byKind.get('cli')).toMatchObject({ credentialLocation: 'none-needed' });
      expect('credential' in byKind.get('cli')!).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('fleet_channels_status MCP tool', () => {
  it('is advertised read-only with an empty argument schema beside fleet_channels_overview', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('buildChannelsStatus');
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', properties: {}, additionalProperties: false });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ home: '/tmp' }], [{ kind: 'email' }], [{ limit: 5 }], [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const channelsStatus = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), channelsStatus });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(channelsStatus).not.toHaveBeenCalled();
  });

  it('calls the injected reader with no arguments and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', ...status(),
    };
    const channelsStatus = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), channelsStatus });
    const { parsed } = await call(client, {});
    expect(channelsStatus).toHaveBeenCalledWith();
    expect(parsed).toEqual(payload);
    const channels = parsed.channels as ChannelsStatus['channels'];
    expect(channels[0]).toMatchObject({ kind: 'email', configured: false, ready: false });
  });

  it('accepts an omitted arguments object', async () => {
    const channelsStatus = vi.fn(async () => ({ ok: true }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), channelsStatus });
    const { parsed } = await call(client);
    expect(channelsStatus).toHaveBeenCalledWith();
    expect(parsed).toEqual({ ok: true });
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      channelsStatus: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_channels_status` \|/m);
  });
});
