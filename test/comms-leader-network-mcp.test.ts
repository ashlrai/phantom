/**
 * fleet_leader_network + ashlr_comms_leader_network: the leader network's
 * durable route/digest ledger — `readLeaderNetworkState`, the bounded
 * anchored read of `<runsDir>/leader/network-state.json` the unified
 * comms inbox's `leader-network` source flattens into ranked pending
 * items — served on both MCP surfaces and `phm comms leader-network`
 * through the one shared adapter in
 * `src/core/comms/leader-network-mcp.ts`. The inbox source drops every
 * route that already delivered cleanly, so no surface answers "what did
 * the leader network record across every owner channel, and what is each
 * route's delivery-leg and reply state" in one call.
 *
 * Hermetic: crafted state files live under temp runs dirs and the
 * worker's relocated home; the fleet reader seam is injected. No real
 * ~/.ashlr, no network, no model calls.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetLeaderNetworkArgs, readFleetLeaderNetwork } from '../src/mcp/fleet-leader-network.js';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsLeaderNetworkTool, parseCommsLeaderNetworkArgs, readCommsLeaderNetwork,
} from '../src/core/comms/leader-network-mcp.js';
import type { LeaderNetworkStateRead } from '../src/core/agents/leader-network-read.js';

const FLEET_TOOL = 'fleet_leader_network';
const NATIVE_TOOL = 'ashlr_comms_leader_network';
const NOW = Date.parse('2026-11-07T12:00:00.000Z');
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);
/** The read emits route/digest keys as `sha256:`-prefixed digests so the shared output scrub keeps them. */
const sha = (key: string) => `sha256:${key}`;

const connections: Client[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function tempRuns(): string {
  const dir = mkdtempSync(join(tmpdir(), 'leader-network-mcp-')); roots.push(dir); return dir;
}
const leaderDir = (runsDir: string) => join(runsDir, 'leader');
const stateFile = (runsDir: string) => join(leaderDir(runsDir), 'network-state.json');
function writeState(runsDir: string, state: unknown): void {
  mkdirSync(leaderDir(runsDir), { recursive: true, mode: 0o700 });
  writeFileSync(stateFile(runsDir), typeof state === 'string' ? state : JSON.stringify(state), { mode: 0o600 });
}

/** A route shaped like the writer's own record — recipient id, channel ref
 * and fingerprint are writer-private and must never surface in a row. */
const route = (over: Record<string, unknown> = {}) => ({
  channel: 'telegram',
  recipient: '+15550001111',
  channelRef: 'private-channel-ref-123',
  receivedAt: NOW - 3_600_000,
  inbox: true,
  bus: true,
  fingerprint: 'f'.repeat(64),
  message: {
    id: 'env-1', from: 'mason', to: 'leader', channel: 'telegram',
    channel_ref: 'private-channel-ref-123', priority: 'P0', ttl: 86_400_000,
    body: { kind: 'message', text: 'fake owner request' },
  },
  ...over,
});
const digestReceipt = (over: Record<string, unknown> = {}) => ({
  at: NOW - 7_200_000, sent: false, attempted: true,
  envelope: {
    id: 'env-digest', from: 'leader', to: 'mason', channel: 'telegram', priority: 'P2', ttl: 86_400_000,
    body: { kind: 'leader-away-digest', day: '2026-11-06', text: 'fake digest' },
  },
  ...over,
});
const state = (routes: Record<string, unknown>, digests: Record<string, unknown> = {}) => ({
  version: 1, startedAt: NOW - 86_400_000, lastMasonAt: null,
  inboxRetryCursor: 0, routes, digests,
});

/** A populated ledger: two requests on telegram/leader (one citing a job,
 * one already replied) and one on slack/an-agent, plus one away digest. */
function populated(runsDir: string): void {
  writeState(runsDir, state({
    [KEY_A]: route({
      message: {
        id: 'env-1', from: 'mason', to: 'leader', channel: 'telegram',
        body: { kind: 'work.post', jobId: 'RQ-LEADER-9', text: 'Deploy the fix please' },
      },
    }),
    [KEY_B]: route({
      receivedAt: NOW - 1_800_000, channel: 'slack', inbox: false, bus: true,
      message: {
        id: 'env-2', from: 'mason', to: 'worker-7', channel: 'slack',
        body: { kind: 'message', text: 'status update' },
      },
      reply: { text: 'fake reply', fingerprint: 'e'.repeat(64), at: NOW - 900_000, recorded: true, published: true, delivered: true, attempted: true },
    }),
  }, {
    [KEY_C]: digestReceipt(),
  }));
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}) , ...extra });
  const client = new Client({ name: 'leader-network-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}
async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: FLEET_TOOL, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}
const nativePayload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('fleet_leader_network argument parsing', () => {
  it('accepts the seven view dimensions and no window by default', () => {
    expect(parseFleetLeaderNetworkArgs({})).toEqual({});
    expect(parseFleetLeaderNetworkArgs({ channel: 'telegram' })).toEqual({ channel: 'telegram' });
    expect(parseFleetLeaderNetworkArgs({ to: 'leader' })).toEqual({ to: 'leader' });
    expect(parseFleetLeaderNetworkArgs({ job: 'RQ-LEADER-9' })).toEqual({ job: 'RQ-LEADER-9' });
    expect(parseFleetLeaderNetworkArgs({ limit: 50 })).toEqual({ limit: 50 });
    const windowed = parseFleetLeaderNetworkArgs({ since: '2h', before: '1h' })!;
    expect(windowed.sinceMs).toBeTypeOf('number');
    expect(windowed.beforeMs).toBeTypeOf('number');
    expect(parseFleetLeaderNetworkArgs({ contains: 'Deploy Fix' })).toEqual({ contains: 'deploy fix' });
  });

  it('rejects malformed values, unknown keys and caller paths before any read runs', () => {
    for (const bad of [
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(129) }, { channel: 5 }, { channel: null },
      { to: '' }, { to: 5 }, { to: null },
      { job: 5 }, { job: null },
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { since: null }, { since: '' },
      { before: 'bogus' }, { before: 5 }, { before: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '50' }, { limit: 201 }, { limit: null },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { owner: {} }, { extra: 1 }, { json: true },
    ]) expect(parseFleetLeaderNetworkArgs(bad)).toBeNull();
  });
});

describe('fleet_leader_network reader', () => {
  it('forwards the parsed filters to the shared read beside the envelope metadata', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const result = await readFleetLeaderNetwork(
      { channel: 'telegram', to: 'leader', job: 'RQ-LEADER-9', limit: 10 },
      { runsDir },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.requests).toHaveLength(1);
    expect(result.requests![0]).toMatchObject({ channel: 'telegram', to: 'leader', jobIds: ['RQ-LEADER-9'] });
    expect(result.digests).toHaveLength(0);
    expect(result.matched).toEqual({ requests: 1, digests: 0 });
    expect(result.omitted).toEqual({ requests: 0, digests: 0 });
  });

  it('reports a throwing read as unavailable — never an invented empty or complete ledger', async () => {
    const result = await readFleetLeaderNetwork(
      {},
      { read: () => { throw new Error('state store unreadable'); } },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'unavailable', requests: null, digests: null, matched: null, omitted: null,
    });
    expect(JSON.stringify(result)).not.toContain('state store unreadable');
  });
});

describe('fleet_leader_network MCP tool', () => {
  it('is advertised read-only in the catalog order with the filter schema', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === FLEET_TOOL);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('readLeaderNetworkState');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        channel: { type: 'string' }, to: { type: 'string' }, job: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ runsDir: '/tmp/x' }], [{ owner: {} }],
    [{ channel: 'Bad Channel' }], [{ to: '' }], [{ job: 5 }],
    [{ since: 'bogus' }], [{ since: 5 }], [{ before: 'bogus' }], [{ before: 5 }],
    [{ contains: '' }], [{ contains: '   ' }], [{ contains: 'x'.repeat(513) }], [{ contains: 5 }],
    [{ limit: 0 }], [{ limit: 1.5 }], [{ limit: '50' }], [{ limit: 201 }],
    [{ extra: 1 }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const leaderNetwork = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderNetwork });
    await expect(client.callTool({ name: FLEET_TOOL, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(leaderNetwork).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed filters and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      sourceState: 'ok',
      requests: [{ requestId: sha(KEY_A), channel: 'telegram', to: 'leader', receivedAt: NOW, text: 'hi', inbox: true, bus: true, reply: null, jobIds: [] }],
      digests: [], matched: { requests: 1, digests: 0 }, omitted: { requests: 0, digests: 0 },
    };
    const leaderNetwork = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), leaderNetwork });
    const { parsed } = await call(client, { channel: 'telegram', to: 'leader', job: 'RQ-1', contains: 'hi', limit: 10 });
    expect(leaderNetwork).toHaveBeenCalledWith({
      channel: 'telegram', to: 'leader', job: 'RQ-1', contains: 'hi', limit: 10,
    });
    expect(parsed).toEqual(payload);
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      leaderNetwork: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: FLEET_TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_leader_network` \|/m);
  });
});

describe('ashlr_comms_leader_network registration', () => {
  it('is a read-class native tool with the seven-dimension schema', () => {
    expect(nativeToolSafety(NATIVE_TOOL)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NATIVE_TOOL);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        channel: { type: 'string' }, to: { type: 'string' }, job: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    });
  });
});

describe('ashlr_comms_leader_network argument gates', () => {
  it('refuses caller roots, runs dirs, clocks and unknown keys before any state read', async () => {
    for (const key of ['root', 'runsDir', 'busRoot', 'cwd', 'now', 'path', 'configDir', 'owner', 'trace', 'extra', 'json']) {
      const result = await callNativeTool(NATIVE_TOOL, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filters before any state read', async () => {
    for (const args of [
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: 'x'.repeat(129) }, { channel: 5 },
      { to: '' }, { to: 5 }, { job: 5 },
      { since: 'bogus' }, { since: 5 }, { since: '-1' }, { before: 'bogus' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
      { limit: 0 }, { limit: 1.5 }, { limit: '50' }, { limit: 201 },
    ]) {
      const result = await callNativeTool(NATIVE_TOOL, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    const { fixedOwnerRunsDir } = await import('../src/core/comms/owner-channel.js');
    const { dirname } = await import('node:path');
    mkdirSync(join(dirname(fixedOwnerRunsDir()), '.ashlr'), { recursive: true });
    writeFileSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NATIVE_TOOL, {});
    expect(result.isError).not.toBe(true);
    expect(nativePayload(result)['sourceState']).toBe('missing');
  });
});

describe('ashlr_comms_leader_network read', () => {
  it('serves the shared ledger read verbatim with envelope metadata', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const result = await readCommsLeaderNetwork({}, { runsDir });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.requests).toHaveLength(2);
    expect(result.digests).toHaveLength(1);
    expect(result.matched).toEqual({ requests: 2, digests: 1 });
    expect(result.omitted).toEqual({ requests: 0, digests: 0 });
  });

  it('reads a verified-absent state file as honest empty lists with zero counts', async () => {
    const result = await readCommsLeaderNetwork({}, { runsDir: tempRuns() });
    expect(result).toMatchObject({
      sourceState: 'missing', requests: [], digests: [],
      matched: { requests: 0, digests: 0 }, omitted: { requests: 0, digests: 0 },
    });
  });

  it('reads an unsafe or malformed state file as unavailable with null rows and counts', async () => {
    const runsDir = tempRuns();
    writeState(runsDir, '{not json');
    const result = await readCommsLeaderNetwork({}, { runsDir });
    expect(result).toMatchObject({
      sourceState: 'unavailable', requests: null, digests: null, matched: null, omitted: null,
    });
  });

  it('filters by channel, to, job, the [since, before) window, contains and limit', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const read = (extra: Record<string, unknown>) => {
      const parsed = parseCommsLeaderNetworkArgs(extra, NOW);
      if (parsed === null) throw new Error('unexpected invalid args');
      return readCommsLeaderNetwork(parsed, { runsDir });
    };
    // channel keeps only routes recorded on that bus channel.
    expect(read({ channel: 'slack' }).requests!.map(r => r.channel)).toEqual(['slack']);
    // to keeps only requests addressed to that routing label; digests never match it.
    const toLeader = read({ to: 'leader' });
    expect(toLeader.requests!.map(r => r.to)).toEqual(['leader']);
    expect(toLeader.digests).toHaveLength(0);
    // job keeps only requests whose body cites that job id.
    expect(read({ job: 'RQ-LEADER-9' }).requests!.map(r => r.requestId)).toEqual([sha(KEY_A)]);
    // [since, before): KEY_A (NOW-3.6M) and KEY_B (NOW-1.8M) land inside
    // [NOW-4M, NOW); the digest (NOW-7.2M) falls before the floor.
    const windowed = read({ since: new Date(NOW - 4_000_000).toISOString(), before: new Date(NOW).toISOString() });
    expect(windowed.requests!.map(r => r.requestId)).toEqual([sha(KEY_B), sha(KEY_A)]);
    expect(windowed.digests).toHaveLength(0);
    // before alone is the exclusive ceiling: only the older request and the digest stay.
    const ceiling = read({ before: new Date(NOW - 2_500_000).toISOString() });
    expect(ceiling.requests!.map(r => r.requestId)).toEqual([sha(KEY_A)]);
    expect(ceiling.digests!.map(d => d.key)).toEqual([sha(KEY_C)]);
    // contains is a case-insensitive substring over each row's displayable text.
    expect(read({ contains: 'DEPLOY the' }).requests!.map(r => r.requestId)).toEqual([sha(KEY_A)]);
    expect(read({ contains: '2026-11-06' }).digests!.map(d => d.key)).toEqual([sha(KEY_C)]);
    // limit caps each list independently while matched/omitted report the true totals.
    const capped = read({ limit: 1 });
    expect(capped.requests).toHaveLength(1);
    expect(capped.matched).toEqual({ requests: 2, digests: 1 });
    expect(capped.omitted).toEqual({ requests: 1, digests: 0 });
  });

  it('scrubs request text before it leaves and keeps rows newest-first', async () => {
    const runsDir = tempRuns();
    writeState(runsDir, state({
      [KEY_A]: route({
        receivedAt: NOW - 5_000_000,
        message: { id: 'e', from: 'mason', to: 'leader', channel: 'telegram', body: 'rotate token abcdef1234567890abcdef1234567890 urgently' },
      }),
      [KEY_B]: route({
        receivedAt: NOW - 1_000_000,
        message: { id: 'e2', from: 'mason', to: 'leader', channel: 'telegram', body: 'newest request' },
      }),
    }));
    const result = await readCommsLeaderNetwork({}, { runsDir });
    expect(result.requests!.map(r => r.requestId)).toEqual([sha(KEY_B), sha(KEY_A)]);
    expect(result.requests![1]!.text).not.toContain('abcdef1234567890abcdef1234567890');
    // Writer-private fields never leave the projection.
    const serialized = JSON.stringify(result);
    for (const privateValue of ['+15550001111', 'private-channel-ref-123', 'f'.repeat(64), 'fake reply']) {
      expect(serialized).not.toContain(privateValue);
    }
  });

  it('reports a throwing read as unavailable — never an invented ledger', async () => {
    const result = await readCommsLeaderNetwork(
      {},
      { read: () => { throw new Error('state store unreadable'); } },
    );
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'unavailable', requests: null, digests: null, matched: null, omitted: null,
    });
    expect(JSON.stringify(result)).not.toContain('state store unreadable');
  });
});

describe('ashlr_comms_leader_network shared adapter', () => {
  it('parses the shared window and refuses everything else', () => {
    const now = NOW;
    expect(parseCommsLeaderNetworkArgs({}, now)).toEqual({});
    expect(parseCommsLeaderNetworkArgs({ channel: 'telegram' }, now)).toEqual({ channel: 'telegram' });
    expect(parseCommsLeaderNetworkArgs({ to: 'leader' }, now)).toEqual({ to: 'leader' });
    expect(parseCommsLeaderNetworkArgs({ job: 'RQ-1' }, now)).toEqual({ job: 'RQ-1' });
    expect(parseCommsLeaderNetworkArgs({ since: '2h' }, now)).toEqual({ sinceMs: now - 7_200_000 });
    expect(parseCommsLeaderNetworkArgs({ before: '1h' }, now)).toEqual({ beforeMs: now - 3_600_000 });
    expect(parseCommsLeaderNetworkArgs({ contains: 'Deploy Fix' }, now)).toEqual({ contains: 'deploy fix' });
    expect(parseCommsLeaderNetworkArgs({ limit: 50 }, now)).toEqual({ limit: 50 });
    for (const bad of [
      { channel: 'Bad Channel' }, { channel: 'x'.repeat(129) }, { to: '' }, { job: 5 },
      { since: 'bogus' }, { since: 5 }, { before: 'bogus' }, { before: 5 },
      { contains: '' }, { contains: 'x'.repeat(513) }, { limit: 0 }, { limit: 201 }, { limit: '5' },
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { owner: {} }, { extra: 1 },
    ]) expect(parseCommsLeaderNetworkArgs(bad, now)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the read verbatim otherwise', async () => {
    expect(handleCommsLeaderNetworkTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(handleCommsLeaderNetworkTool({ channel: 'Bad Channel' })).toEqual({ error: 'invalid' });
    expect(handleCommsLeaderNetworkTool({ limit: 0 })).toEqual({ error: 'invalid' });
    const runsDir = tempRuns(); populated(runsDir);
    // The tool resolves the server-owned runs root; the shared read the
    // handler delegates to is exercised with the crafted dir injected.
    const result = await readCommsLeaderNetwork(parseCommsLeaderNetworkArgs({ channel: 'slack' })!, { runsDir });
    expect(result.requests!.map(r => r.channel)).toEqual(['slack']);
  });
});

describe('phm comms leader-network CLI', () => {
  it('prints the filtered ledger as JSON under --json', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { logs.push(String(line)); });
    try {
      // The CLI resolves the server-owned runs root (ASHLR_RUNS_DIR); point it at the fixture.
      const prev = process.env['ASHLR_RUNS_DIR'];
      process.env['ASHLR_RUNS_DIR'] = runsDir;
      try {
        const code = await cmdCommsLeaderNetwork(['--channel', 'telegram', '--json']);
        expect(code).toBe(0);
      } finally {
        if (prev === undefined) delete process.env['ASHLR_RUNS_DIR']; else process.env['ASHLR_RUNS_DIR'] = prev;
      }
    } finally {
      spy.mockRestore();
    }
    const out = JSON.parse(logs.join('\n')) as Record<string, unknown>;
    expect(out['sourceState']).toBe('ok');
    expect((out['requests'] as unknown[]).length).toBe(1);
  });

  it('frames the ledger for a session CLI under --frame', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { logs.push(String(line)); });
    const prev = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = runsDir;
    try {
      expect(await cmdCommsLeaderNetwork(['--frame', 'claude'])).toBe(0);
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env['ASHLR_RUNS_DIR']; else process.env['ASHLR_RUNS_DIR'] = prev;
    }
    const out = logs.join('\n');
    expect(out).toContain('BEGIN UNTRUSTED LEADER NETWORK');
    expect(out).toContain('END UNTRUSTED LEADER NETWORK');
    // The frame carries the scrubbed request text the plain audit list omits.
    expect(out).toContain('Deploy the fix please');
    expect(out).toContain('status update');
    expect(out).toContain('digest telegram');
    expect(out).toContain('source=ok');
    expect(out).toContain(`id=${sha(KEY_A)}`);
  });

  it('carries the framed block as framed beside the JSON result', async () => {
    const runsDir = tempRuns(); populated(runsDir);
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { logs.push(String(line)); });
    const prev = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = runsDir;
    try {
      expect(await cmdCommsLeaderNetwork(['--json', '--frame', 'codex'])).toBe(0);
    } finally {
      spy.mockRestore();
      if (prev === undefined) delete process.env['ASHLR_RUNS_DIR']; else process.env['ASHLR_RUNS_DIR'] = prev;
    }
    const out = JSON.parse(logs.join('\n')) as Record<string, unknown>;
    expect(out['sourceState']).toBe('ok');
    expect((out['requests'] as unknown[]).length).toBe(2);
    const framed = out['framed'] as string;
    expect(framed).toContain('BEGIN UNTRUSTED LEADER NETWORK');
    expect(framed).toContain('Deploy the fix please');
  });

  it('keeps the unavailable verdict an error under --frame, never an invented ledger', async () => {
    const runsDir = tempRuns(); writeState(runsDir, 'not-json{');
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prev = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = runsDir;
    try {
      expect(await cmdCommsLeaderNetwork(['--frame', 'devin'])).toBe(1);
    } finally {
      err.mockRestore();
      if (prev === undefined) delete process.env['ASHLR_RUNS_DIR']; else process.env['ASHLR_RUNS_DIR'] = prev;
    }
  });

  it('refuses malformed flags with exit 2 and --help prints usage', async () => {
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdCommsLeaderNetwork(['--bogus'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--channel'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--channel', 'Bad Channel'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--frame'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--frame', 'bogus'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--frame', '--json'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--help'])).toBe(0);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('answers a --json usage failure with the command envelope on stdout', async () => {
    const { cmdCommsLeaderNetwork } = await import('../src/cli/comms-leader-network.js');
    const logs: string[] = [], errs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { logs.push(String(line)); });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((line?: unknown) => { errs.push(String(line)); });
    try {
      // --json can sit after the flag that fails, so the refusal reads raw argv.
      expect(await cmdCommsLeaderNetwork(['--bogus', '--json'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--frame', 'emacs', '--json'])).toBe(2);
      // A missing flag value and a plain refusal without --json stay stderr-only.
      expect(await cmdCommsLeaderNetwork(['--channel'])).toBe(2);
      expect(await cmdCommsLeaderNetwork(['--bogus'])).toBe(2);
    } finally {
      spy.mockRestore();
      errSpy.mockRestore();
    }
    expect(logs).toHaveLength(2);
    for (const line of logs) {
      expect(JSON.parse(line)).toMatchObject({ schemaVersion: 1, command: 'leader-network', readOnly: true,
        error: { code: 'usage', fix: 'Run: phm comms leader-network --help' } });
    }
    expect(errs.join('\n')).toContain('usage: phm comms leader-network');
  });
});
