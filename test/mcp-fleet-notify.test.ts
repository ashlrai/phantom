/**
 * fleet_notify_rules + fleet_notify_route: the owner update-routing reads
 * over the isolated fleet MCP server — the same readNotifyRules and
 * planUpdateDelivery projections `phm notify rules --json` and
 * `phm notify route <update.json> --json` serve: the rules table (source,
 * problem, per-type channel/isDefault/note, desktop mirror) and the
 * per-update delivery plan (classified type and rule, insideTeam/
 * draftOnly, replyFormat, rulesSource, ordered delivery steps on the one
 * owner thread). fleet_channels_overview reports each channel's
 * connectivity row and fleet_comms_status the owner-thread adapters'
 * live states; neither answers "which channel does each update type go
 * to" or "where would this update land" in one call.
 *
 * Hermetic: injected configDir resolvers and crafted owner config under
 * temp dirs — never the real home, rules file or agent-network.toml.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  FLEET_NOTIFY_UPDATE_MAX_BYTES,
  parseFleetNotifyRouteArgs,
  parseFleetNotifyRulesArgs,
  readFleetNotifyRoute,
  readFleetNotifyRules,
  type FleetNotifyRouteArgs,
  type FleetNotifyRouteResult,
} from '../src/mcp/fleet-notify.js';
import type { NotifyDeliveryStep } from '../src/core/comms/notify-rules-schema.js';

const connections: Client[] = [];
const roots: string[] = [];
const RULES_TOOL = 'fleet_notify_rules';
const ROUTE_TOOL = 'fleet_notify_route';

const NETWORK_TOML = [
  '[mason]',
  'identities = [',
  '  { channel = "imessage", id = "owner-one" },',
  '  { channel = "email", id = "owner@example.com" },',
  '  { channel = "bus", id = "local-owner" },',
  ']',
  '',
  '[team]',
  'identities = [',
  '  { channel = "imessage", id = "teammate-one" },',
  ']',
  '',
].join('\n');

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp owner config dir; agent-network.toml and comms/notify-rules.json are opt-in writes. */
function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-notify-'));
  roots.push(dir);
  return dir;
}

function writeNetwork(dir: string): void {
  writeFileSync(join(dir, 'agent-network.toml'), NETWORK_TOML);
}

function writeRules(dir: string, rules: Record<string, string>): void {
  mkdirSync(join(dir, 'comms'), { recursive: true });
  writeFileSync(join(dir, 'comms', 'notify-rules.json'), `${JSON.stringify({ version: 1, rules }, null, 2)}\n`);
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'notify-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args?: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

/** Narrow a route result to its plan deliveries; an unavailable read has none. */
function deliveriesOf(result: FleetNotifyRouteResult): NotifyDeliveryStep[] {
  if (!('deliveries' in result)) throw new Error('route read reported unavailable');
  return result.deliveries;
}

describe('fleet_notify_rules argument parsing', () => {
  it('accepts only an empty argument object — the rules file stays server-owned', () => {
    expect(parseFleetNotifyRulesArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { configDir: '/tmp/x' }, { dir: '/tmp/x' }, { type: 'decision' }, { channel: 'email' },
      { extra: 1 }, { json: true },
    ]) expect(parseFleetNotifyRulesArgs(bad)).toBeNull();
  });
});

describe('fleet_notify_route argument parsing', () => {
  it('accepts the update object with every optional field and the availability scenario', () => {
    const parsed = parseFleetNotifyRouteArgs({
      update: {
        id: 'u-1', type: 'decision', source: 'texts', text: 'Ship it?', status: 'RUNNING',
        to: { channel: 'imessage', id: 'owner-one' },
      },
      availability: { imessage: 'available', email: 'unavailable', desktop: 'unknown' },
    });
    expect(parsed).toEqual({
      update: {
        id: 'u-1', type: 'decision', source: 'texts', text: 'Ship it?', status: 'RUNNING',
        to: { channel: 'imessage', id: 'owner-one' },
      },
      availability: { imessage: 'available', email: 'unavailable', desktop: 'unknown' },
    });
  });

  it('accepts a bare update and defaults availability to empty', () => {
    expect(parseFleetNotifyRouteArgs({ update: {} })).toEqual({ update: {}, availability: {} });
    expect(parseFleetNotifyRouteArgs({ update: { type: 'fyi' } })).toEqual({
      update: { type: 'fyi' }, availability: {},
    });
  });

  it('rejects a missing, non-object or oversized update', () => {
    for (const bad of [
      {}, { update: null }, { update: [] }, { update: 'decision' }, { update: 42 },
      { availability: { imessage: 'available' } },
      { update: { text: 'x'.repeat(FLEET_NOTIFY_UPDATE_MAX_BYTES) } },
    ]) expect(parseFleetNotifyRouteArgs(bad)).toBeNull();
  });

  it('rejects unknown keys and mistyped update fields', () => {
    for (const bad of [
      { update: { bogus: 1 } },
      { update: { type: 42 } },
      { update: { id: null } },
      { update: { text: ['a'] } },
      { update: { status: true } },
      { update: { priority: 'P0' } },
      { update: {}, configDir: '/tmp/x' },
      { update: {}, root: '/tmp' },
    ]) expect(parseFleetNotifyRouteArgs(bad)).toBeNull();
  });

  it('rejects a malformed to and a bad availability scenario', () => {
    for (const bad of [
      { update: { to: 'imessage' } },
      { update: { to: null } },
      { update: { to: [] } },
      { update: { to: { channel: 'imessage' } } },
      { update: { to: { id: 'owner-one' } } },
      { update: { to: { channel: 'imessage', id: 'owner-one', extra: 1 } } },
      { update: { to: { channel: 7, id: 'owner-one' } } },
      { update: {}, availability: 'yes' },
      { update: {}, availability: null },
      { update: {}, availability: [] },
      { update: {}, availability: { slack: 'available' } },
      { update: {}, availability: { imessage: 'maybe' } },
      { update: {}, availability: { imessage: 1 } },
      { update: {}, availability: { imessage: 'available', bogus: 'unknown' } },
    ]) expect(parseFleetNotifyRouteArgs(bad)).toBeNull();
  });
});

describe('fleet_notify_rules reader', () => {
  it('serves the defaults view over an empty config dir with envelope metadata', async () => {
    const dir = configDir();
    const result = await readFleetNotifyRules({ configDir: () => dir });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.notify.rules.v1', version: 1,
      source: 'defaults', problem: null, mirror: 'desktop',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const rules = (result as { rules: Array<{ type: string; channel: string; isDefault: boolean }> }).rules;
    expect(rules.map(row => row.type)).toEqual(['decision', 'incident', 'texts-digest', 'digest', 'shipped', 'fyi']);
    expect(rules.every(row => row.isDefault)).toBe(true);
    expect(rules.find(row => row.type === 'decision')?.channel).toBe('imessage');
  });

  it('serves a rules-file override with source file and the ignored-entry problem', async () => {
    const dir = configDir();
    writeRules(dir, { decision: 'email', bogus: 'sms' });
    const result = await readFleetNotifyRules({ configDir: () => dir });
    expect(result).toMatchObject({ source: 'file' });
    expect((result as { problem: string | null }).problem).toContain('Ignored the rule');
    const rules = (result as { rules: Array<{ type: string; channel: string; isDefault: boolean }> }).rules;
    const decision = rules.find(row => row.type === 'decision');
    expect(decision).toMatchObject({ channel: 'email', isDefault: false });
    expect(rules.find(row => row.type === 'fyi')).toMatchObject({ channel: 'desktop', isDefault: true });
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetNotifyRules({
      configDir: () => { throw new Error('fake private exception /secret/path'); },
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'notify-rules-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_notify_route reader', () => {
  it('plans a decision update to iMessage plus the desktop mirror, never a send', async () => {
    const dir = configDir();
    writeNetwork(dir);
    const result = await readFleetNotifyRoute(
      { update: { id: 'u-1', type: 'decision', text: 'Ship the fix?' }, availability: {} },
      { configDir: () => dir },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.notify.plan.v1', version: 1, sent: false,
      updateId: 'u-1', threadId: 'owner', type: 'decision', rule: 'decision',
      status: null, insideTeam: true, draftOnly: false,
      replyFormat: 'YES or NO', rulesSource: 'defaults',
    });
    const deliveries = deliveriesOf(result);
    expect(deliveries).toEqual([
      { channel: 'imessage', role: 'primary', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
      { channel: 'desktop', role: 'mirror', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
    ]);
  });

  it('plans a draft — never a send — for a recipient outside the team allowlist', async () => {
    const dir = configDir();
    writeNetwork(dir);
    const result = await readFleetNotifyRoute(
      parseFleetNotifyRouteArgs({
        update: { type: 'fyi', to: { channel: 'imessage', id: 'stranger' } },
      })!,
      { configDir: () => dir },
    );
    expect(result).toMatchObject({
      type: 'fyi', rule: 'fyi', insideTeam: false, draftOnly: true,
      recipient: { channel: 'imessage', id: 'stranger' },
    });
    const deliveries = deliveriesOf(result);
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.every(step => step.action === 'draft')).toBe(true);
    expect((result as { sent: boolean }).sent).toBe(false);
  });

  it('keeps an owner recipient inside the team and honors the availability scenario', async () => {
    const dir = configDir();
    writeNetwork(dir);
    const result = await readFleetNotifyRoute(
      parseFleetNotifyRouteArgs({
        update: { type: 'decision', to: { channel: 'imessage', id: 'owner-one' } },
        availability: { imessage: 'unavailable', desktop: 'available' },
      })!,
      { configDir: () => dir },
    );
    expect(result).toMatchObject({ insideTeam: true, draftOnly: false });
    const deliveries = deliveriesOf(result);
    // iMessage unavailable falls back to the desktop channel as the primary step.
    expect(deliveries[0]).toMatchObject({ channel: 'desktop', role: 'primary', action: 'send', availability: 'available' });
  });

  it('classifies from text, maps aliases and routes an unknown type to the desktop app only', async () => {
    const dir = configDir();
    writeNetwork(dir);
    const shipped = await readFleetNotifyRoute(
      { update: { text: 'The fix merged to main' }, availability: {} },
      { configDir: () => dir },
    );
    expect(shipped).toMatchObject({ type: 'shipped', rule: 'shipped', rulesSource: 'defaults' });
    const deliveries = deliveriesOf(shipped);
    expect(deliveries[0]).toMatchObject({ channel: 'email', role: 'primary', delivery: 'next-digest' });

    const unknown = await readFleetNotifyRoute(
      { update: { type: 'mystery' }, availability: {} },
      { configDir: () => dir },
    );
    expect(unknown).toMatchObject({ type: 'unknown', rule: null, replyFormat: null });
    const unknownDeliveries = deliveriesOf(unknown);
    expect(unknownDeliveries).toEqual([
      { channel: 'desktop', role: 'primary', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
    ]);
  });

  it('reports rulesSource file and applies the owner rule override', async () => {
    const dir = configDir();
    writeNetwork(dir);
    writeRules(dir, { decision: 'email' });
    const result = await readFleetNotifyRoute(
      { update: { type: 'decision' }, availability: {} },
      { configDir: () => dir },
    );
    expect(result).toMatchObject({ rulesSource: 'file' });
    const deliveries = deliveriesOf(result);
    expect(deliveries[0]).toMatchObject({ channel: 'email', role: 'primary' });
  });

  it('passes status words through and reports unrecognized words as unknown', async () => {
    const dir = configDir();
    writeNetwork(dir);
    const running = await readFleetNotifyRoute(
      { update: { type: 'fyi', status: 'RUNNING' }, availability: {} },
      { configDir: () => dir },
    );
    expect(running).toMatchObject({ status: 'RUNNING' });
    const bogus = await readFleetNotifyRoute(
      { update: { status: 'bogus' }, availability: {} },
      { configDir: () => dir },
    );
    expect(bogus).toMatchObject({ status: 'unknown' });
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetNotifyRoute(
      { update: { type: 'decision' }, availability: {} },
      { configDir: () => { throw new Error('fake private exception /secret/path'); } },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'notify-route-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet notify tools over MCP', () => {
  it('advertises both tools in tools/list order and serves the real reads', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(RULES_TOOL);
    expect(FLEET_MCP_TOOL_NAMES).toContain(ROUTE_TOOL);
    const dir = configDir();
    writeNetwork(dir);
    const seen: FleetNotifyRouteArgs[] = [];
    const client = await connect({
      notifyRules: () => readFleetNotifyRules({ configDir: () => dir }),
      notifyRoute: (input: FleetNotifyRouteArgs) => {
        seen.push(input);
        return readFleetNotifyRoute(input, { configDir: () => dir });
      },
    });
    const tools = (await client.listTools()).tools;
    const names = tools.map(entry => entry.name);
    expect(names.indexOf(RULES_TOOL)).toBeGreaterThan(-1);
    expect(names.indexOf(ROUTE_TOOL)).toBe(names.indexOf(RULES_TOOL) + 1);
    const routeTool = tools.find(entry => entry.name === ROUTE_TOOL);
    expect(routeTool?.inputSchema).toMatchObject({ required: ['update'], additionalProperties: false });

    const rules = await call(client, RULES_TOOL, {});
    expect(rules.parsed).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.notify.rules.v1', version: 1, source: 'defaults', mirror: 'desktop',
    });
    expect(typeof rules.parsed.generatedAt).toBe('string');

    const route = await call(client, ROUTE_TOOL, {
      update: { type: 'decision', text: 'Ship it?' },
      availability: { imessage: 'available' },
    });
    expect(route.parsed).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.notify.plan.v1', version: 1, sent: false,
      updateId: 'unknown', threadId: 'owner', type: 'decision', rule: 'decision',
      insideTeam: true, draftOnly: false, rulesSource: 'defaults',
    });
    const deliveries = route.parsed.deliveries as NotifyDeliveryStep[];
    expect(deliveries[0]).toMatchObject({ channel: 'imessage', role: 'primary', action: 'send', availability: 'available' });
    expect(seen).toEqual([{
      update: { type: 'decision', text: 'Ship it?' },
      availability: { imessage: 'available' },
    }]);

    await expect(call(client, RULES_TOOL, { configDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, ROUTE_TOOL, { update: { bogus: 1 } })).rejects.toThrow();
    await expect(call(client, ROUTE_TOOL, {})).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({
      notifyRules: async () => { throw new Error('secret-shaped detail /tmp/x'); },
      notifyRoute: async () => { throw new Error('secret-shaped detail /tmp/x'); },
    });
    for (const [name, args] of [[RULES_TOOL, {}], [ROUTE_TOOL, { update: {} }]] as const) {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text: string }>;
      expect(result.isError).toBe(true);
      expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
    }
  });

  it('documents both tools in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_notify_rules` \|/m);
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_notify_route` \|/m);
  });
});
