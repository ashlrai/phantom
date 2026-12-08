/**
 * fleet_slack_map — read-only MCP read of the offline Slack bridge
 * mapping dry-run (the same buildSlackMapReport projection `phm
 * channels slack map --json` serves): topic route verdicts plus the
 * audience-gate and send-policy evaluation against an inline snapshot.
 * Hermetic: in-memory transports, injected reader; the config path is
 * asserted to leave as a basename only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { projectFleetSlackMapReport } from '../src/mcp/fleet-slack-map.js';
import type { SlackMapReport } from '../src/core/agents/slack-status.js';

const connections: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(connections.splice(0).map(c => c.close()));
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'slack-map-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

const report: SlackMapReport = {
  v: 1,
  dryRun: true,
  at: '2026-01-01T00:00:00.000Z',
  config: { path: '/Users/someone/.ashlr/agent-network.toml', state: 'ok' },
  bridge: { id: 'slack', teamId: 'T0FAKE0001' },
  mappings: [{ topic: 'fleet', channel: 'C0FAKE0001', threadRefExample: 'slack:T0FAKE0001:C0FAKE0001:<root_ts>' }],
  route: { topic: 'fleet', ok: true, channel: 'C0FAKE0001' },
  audienceGates: ['conversations.info:not-im-or-mpim', 'send-policy:checkSendPolicy'],
  audience: { status: 'postable', memberCount: 3, external: false },
  sendPolicy: { status: 'sent', reason: 'Team recipients and communication approval are confirmed.' },
  comms: { confirmedByMason: true },
  memberCap: 512,
  note: 'dry run only -- no socket, no Slack API call, no post',
};

describe('fleet_slack_map MCP tool', () => {
  it('is listed with the topic/snapshot-only closed input schema', async () => {
    const { tools } = await (await connect()).listTools();
    const tool = tools.find(t => t.name === 'fleet_slack_map');
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object',
      properties: { topic: { type: 'string' }, snapshot: { type: 'object' } },
      additionalProperties: false,
    });
    expect(tool!.description).toMatch(/no send, dispatch, claim or merge authority/);
  });

  it('returns the map report for the empty call and a topic route', async () => {
    const seen: unknown[] = [];
    const client = await connect({
      slackMap: async input => {
        seen.push(input);
        return projectFleetSlackMapReport(report);
      },
    });
    const bare = await client.callTool({ name: 'fleet_slack_map', arguments: {} });
    expect(bare.isError).toBeFalsy();
    const parsed = JSON.parse(text(bare));
    expect(parsed.dryRun).toBe(true);
    expect(parsed.mappings[0].topic).toBe('fleet');
    expect(parsed.config.path).toBe('agent-network.toml');
    expect(seen).toEqual([{}]);

    const routed = await client.callTool({ name: 'fleet_slack_map', arguments: { topic: 'fleet' } });
    expect(routed.isError).toBeFalsy();
    expect(JSON.parse(text(routed)).route).toEqual({ topic: 'fleet', ok: true, channel: 'C0FAKE0001' });
    expect(seen[1]).toEqual({ topic: 'fleet' });
  });

  it('passes a valid inline snapshot through to the reader', async () => {
    const snapshot = { conversation: { id: 'C0FAKE0001' }, members: [{ id: 'U0FAKE0001', team_id: 'T0FAKE0001' }] };
    let received: unknown;
    const client = await connect({
      slackMap: async input => {
        received = input;
        return report;
      },
    });
    const result = await client.callTool({
      name: 'fleet_slack_map',
      arguments: { topic: 'fleet', snapshot },
    });
    expect(result.isError).toBeFalsy();
    expect(received).toEqual({ topic: 'fleet', snapshot });
  });

  it('refuses arguments outside topic/snapshot and malformed values', async () => {
    const client = await connect({ slackMap: async () => report });
    for (const args of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { configPath: '/tmp/x.toml' },
      { snapshotPath: '/tmp/x.json' }, { send: true }, { probe: true },
      { topic: '' }, { topic: '   ' }, { topic: 42 },
      { snapshot: 'x' }, { snapshot: { members: [] } }, { snapshot: { conversation: {}, members: [1] } },
      { snapshot: { conversation: {}, members: [], complete: 'yes' } },
    ]) {
      await expect(client.callTool({ name: 'fleet_slack_map', arguments: args }), JSON.stringify(args))
        .rejects.toThrow(/Invalid fleet tool arguments/);
    }
  });

  it('a throwing reader reports unknown with no counts or raw detail', async () => {
    const client = await connect({
      slackMap: async () => { throw new Error('boom /Users/someone sk-secret'); },
    });
    const result = await client.callTool({ name: 'fleet_slack_map', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toEqual({ status: 'unknown', reason: 'slack-map-unavailable' });
    expect(text(result)).not.toMatch(/boom|sk-|Users|mappings|audience/);
  });

  it('a reader that never resolves is bounded to unknown', async () => {
    const client = await connect({ slackMap: () => new Promise(() => {}) });
    vi.useFakeTimers();
    const pending = client.callTool({ name: 'fleet_slack_map', arguments: {} });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(JSON.parse(text(result))).toEqual({ status: 'unknown', reason: 'slack-map-timeout' });
  });
});

describe('projectFleetSlackMapReport', () => {
  it('reduces config.path to its basename and keeps every other field verbatim', () => {
    const projected = projectFleetSlackMapReport(report);
    expect(projected.config.path).toBe('agent-network.toml');
    expect(projected.config.state).toBe('ok');
    expect(projected.mappings).toEqual(report.mappings);
    expect(projected.route).toEqual(report.route);
    expect(projected.audience).toEqual(report.audience);
    expect(projected.sendPolicy).toEqual(report.sendPolicy);
    expect(projected.audienceGates).toEqual(report.audienceGates);
    expect(projected.comms).toEqual(report.comms);
    expect(projected.note).toBe(report.note);
  });
});
