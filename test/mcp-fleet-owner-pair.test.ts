/**
 * fleet_owner_pair: the iMessage owner-pairing status over the
 * isolated fleet MCP server — the same readOwnerPairStatus projection
 * `phm owner pair status --json` and the native `ashlr_comms_owner_pair`
 * tool serve through the one shared adapter in
 * `src/core/comms/owner-pair-mcp.ts`. fleet_comms_status's adapter
 * rollup reports configured/enabled/halted but not the pairing
 * lifecycle, fleet_channels_overview folds pairing into one connected
 * row and the unified comms inbox's owner-pair-waiting item deep-links
 * `phm owner pair status` — an agent on the isolated fleet server that
 * saw the item could not run the deep link; this is the dedicated
 * pairing-lifecycle read with no arguments accepted and
 * unknown-stays-unknown honesty passed through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, and crafted
 * pairing fixtures under temp config dirs — never the real home,
 * agent-network.toml, comms.toml or owner-pair.json.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetOwnerPairArgs, readFleetOwnerPair } from '../src/mcp/fleet-owner-pair.js';
import { readOwnerPairStatus, type OwnerPairStatusV1 } from '../src/core/comms/owner-pair.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_owner_pair';
const NOW = 1_700_000_000_000;

afterEach(() => {
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const status = (over: Partial<OwnerPairStatusV1> = {}): OwnerPairStatusV1 => ({
  schema: 'owner-pair.status.v1',
  state: 'waiting',
  line: 'waiting for YES (sent to 2)',
  since: '2023-11-14T22:13:20.000Z',
  sent: 2,
  ...over,
});

/** A temp config dir; `pair` writes the state file, `network`/`comms` the bound-owner files. */
function configDir(fixtures: { pair?: unknown; network?: string; comms?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-owner-pair-'));
  roots.push(dir);
  if (fixtures.pair !== undefined) {
    mkdirSync(join(dir, 'comms'), { recursive: true });
    writeFileSync(join(dir, 'comms', 'owner-pair.json'),
      typeof fixtures.pair === 'string' ? fixtures.pair : JSON.stringify(fixtures.pair));
  }
  if (fixtures.network !== undefined) writeFileSync(join(dir, 'agent-network.toml'), fixtures.network);
  if (fixtures.comms !== undefined) writeFileSync(join(dir, 'comms.toml'), fixtures.comms);
  return dir;
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'owner-pair-test', version: '1.0.0' });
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

describe('fleet_owner_pair argument parsing', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseFleetOwnerPairArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/x' }, { configDir: '/tmp/x' }, { handle: 'x' }, { limit: 1 },
      { extra: 1 }, { json: true },
    ]) expect(parseFleetOwnerPairArgs(bad)).toBeNull();
  });
});

describe('fleet_owner_pair reader', () => {
  it('spreads the shared projection beside the envelope metadata', async () => {
    const seen: unknown[][] = [];
    const read = () => {
      seen.push([]);
      return status();
    };
    const result = await readFleetOwnerPair({ status: read });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'owner-pair.status.v1',
      state: 'waiting', line: 'waiting for YES (sent to 2)', sent: 2,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reports an unreadable status as unavailable — never an invented verdict', async () => {
    const result = await readFleetOwnerPair({
      status: async () => { throw new Error('pairing config store unreadable'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'owner-pair-status-unreadable',
    });
    expect('state' in result).toBe(false);
    expect('line' in result).toBe(false);
  });

  it('serves the real readOwnerPairStatus projection: verified not-paired on an empty config dir', async () => {
    const dir = configDir();
    const result = await readFleetOwnerPair({ status: () => readOwnerPairStatus(dir, NOW) });
    expect(result).toMatchObject({
      schema: 'owner-pair.status.v1', state: 'not-paired', line: 'not paired',
    });
  });

  it('serves a live pending wait as waiting with the sent count — never the handles', async () => {
    const dir = configDir({
      pair: {
        pending: { handles: ['+15551234567', 'owner@example.com'], startedAt: NOW - 1_000, expiresAt: NOW + 3_600_000, afterRowId: 41 },
        lastStartAt: NOW - 1_000, autoOff: false, autoUnanswered: 0,
      },
    });
    const result = await readFleetOwnerPair({ status: () => readOwnerPairStatus(dir, NOW) });
    expect(result).toMatchObject({
      state: 'waiting', line: 'waiting for YES (sent to 2)', sent: 2,
    });
    expect(JSON.stringify(result)).not.toContain('+15551234567');
    expect(JSON.stringify(result)).not.toContain('owner@example.com');
    expect('handles' in result).toBe(false);
  });

  it('serves a bound owner as paired with the masked handle tail and confirm verdict', async () => {
    const dir = configDir({
      network: '[mason]\nidentities = [{ channel = "imessage", id = "fake-owner" }]\n\n[team]\nidentities = []\n',
      comms: 'confirmedByMason = true\n',
    });
    const result = await readFleetOwnerPair({ status: () => readOwnerPairStatus(dir, NOW) });
    expect(result).toMatchObject({
      state: 'paired', line: 'paired (**er)', confirmed: true,
    });
    expect(JSON.stringify(result)).not.toContain('fake-owner');
  });

  it('serves an unreadable state file as unknown — never an invented not-paired', async () => {
    const dir = configDir({ pair: '{not json' });
    const result = await readFleetOwnerPair({ status: () => readOwnerPairStatus(dir, NOW) });
    expect(result).toMatchObject({
      state: 'unknown', line: 'pairing state unreadable',
    });
  });
});

describe('fleet_owner_pair MCP tool', () => {
  it('is advertised read-only with an empty argument schema beside fleet_owner_history', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('readOwnerPairStatus');
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.inputSchema).toMatchObject({ type: 'object', properties: {}, additionalProperties: false });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ home: '/tmp' }], [{ runsDir: '/tmp/x' }], [{ configDir: '/tmp/x' }],
    [{ handle: 'owner@example.com' }], [{ limit: 5 }], [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const ownerPair = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), ownerPair });
    await expect(client.callTool({ name: TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(ownerPair).not.toHaveBeenCalled();
  });

  it('calls the injected reader with no arguments and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z', ...status(),
    };
    const ownerPair = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), ownerPair });
    const { parsed } = await call(client, {});
    expect(ownerPair).toHaveBeenCalledWith();
    expect(parsed).toEqual(payload);
    expect(parsed.state).toBe('waiting');
    expect(parsed.sent).toBe(2);
  });

  it('accepts an omitted arguments object', async () => {
    const ownerPair = vi.fn(async () => ({ ok: true }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), ownerPair });
    const { parsed } = await call(client);
    expect(ownerPair).toHaveBeenCalledWith();
    expect(parsed).toEqual({ ok: true });
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      ownerPair: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in both MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_owner_pair` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_owner_pair` \|/m);
    expect(md).toMatch(/^\| `ashlr_comms_owner_pair` \|/m);
  });
});
