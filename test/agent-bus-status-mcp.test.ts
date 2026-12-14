/**
 * ashlr_agent_bus_status: the unified agent-bus health probe over the
 * native MCP surface — the same `readUnifiedBusStatus` projection
 * `phm agents bus status` and the isolated fleet server's
 * `fleet_bus_status` serve through the one shared adapter. Every other
 * native bus read answers its own slice and `phantom_agent_bus_status`
 * only the legacy inbox-capacity probe; this is the fleet-wide "is the
 * bus itself healthy" read — every dependency the bus verbs touch plus
 * the outbound send gate — with no arguments accepted and the probe's
 * per-section honesty passed through untouched.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument schema that refuses every key before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the bus store,
 * registry, runs dir and every probe root stay server-owned under the
 * stubbed roots.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through the same `appendBusInbox`
 * the CLI uses and identities through `registerAgentIdentity`. No real
 * ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusStatusArgs, readAgentBusStatus, handleAgentBusStatusTool,
} from '../src/core/agents/bus-status-mcp.js';
import { readUnifiedBusStatus, type UnifiedBusStatus } from '../src/core/agents/bus-status.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_status';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-status-mcp-'));
  // Mirror the page fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const probe = (over: Partial<UnifiedBusStatus> = {}): UnifiedBusStatus => ({
  asOf: '2026-01-01T00:00:00.000Z',
  store: {
    source: 'available', retainedCount: 3, retainedBytes: 512,
    maxMessages: 1000, maxBytes: 1_048_576, liveCount: 2, expiredCount: 1, skipped: 0,
  },
  registry: { source: 'available', identities: 4, channels: 2 },
  wakes: { state: 'ok', hints: 1, truncated: false, skipped: 0 },
  hoplog: { state: 'ok', bytes: 256, hops: 2, skippedRows: 0, truncated: false },
  coordination: { source: 'available', liveClaims: 2, statuses: 5 },
  workClaims: { source: 'available', claims: 3, live: 2, completed: 1, expired: 0 },
  claimDrift: { state: 'VERIFIED', matched: 2, busOnly: 0, coordOnly: 0, ownerMismatch: 0 },
  feed: { status: 'ok', jobs: 7, skipped: 0 },
  conversations: { source: 'available', threads: 9, waiting: 2, blocked: 1, skipped: 0 },
  mailbox: { source: 'missing', pending: 0 },
  ownerChat: { source: 'missing', receipts: 0 },
  board: { source: 'available', threads: 1, tasks: 2, pendingDeliveries: 1, claims: 'readable' },
  seats: { source: 'missing', seats: 0, states: 0, handoffs: 0, notices: 0 },
  peerDispatch: { source: 'missing', receipts: 0, unpublished: 0 },
  peerLedger: { source: 'missing', liveRows: 0 },
  peerBindings: { source: 'missing', peers: 0, active: 0 },
  peerDispatchPolicy: { source: 'missing', peers: 0, repositories: 0 },
  peerInbox: { source: 'missing', pending: 0, skipped: 0, truncated: false },
  deadLetters: { source: 'missing', pending: 0,
    reasons: { exhausted: 0, expired: 0, noRoute: 0, other: 0 }, skipped: 0, truncated: false },
  workerHandoffs: { source: 'missing', pending: 0, answered: 0, skipped: 0, truncated: false },
  contextReplies: { source: 'missing', pending: 0, expired: 0, corrupt: 0, truncated: false },
  sessionHandoffs: { source: 'missing', journals: 0, open: 0, awaitingFailover: 0, unreadable: 0, truncated: false },
  fleetCoordination: { source: 'missing', messages: 0, proposals: 0, returns: 0 },
  orgOutbox: { source: 'missing', pending: 0 },
  forum: { source: 'missing', posts: 0, threads: 0, channels: 0, wakes: 0 },
  subagents: { source: 'missing', records: 0, unsettled: 0, unreadable: 0, truncated: false },
  trail: { source: 'missing', claims: 0, live: 0, expired: 0, unreadable: 0, truncated: false },
  busMirror: { state: 'missing', pending: 0, stale: 0, cursor: null, pendingSince: null, omitted: null, windowed: null },
  inboundMirror: { ownerThread: { source: 'ok', pending: 0, live: 0 },
    channelReceipts: { source: 'missing', pending: 0, retryable: 0 } },
  channels: { source: 'available', adapters: [
    { id: 'bus', adapterRegistered: true, healthy: true },
    { id: 'slack', adapterRegistered: false, healthy: 'unknown' },
    { id: 'imessage', adapterRegistered: false, healthy: 'unknown' },
    { id: 'email', adapterRegistered: false, healthy: 'unknown' },
    { id: 'telegram', adapterRegistered: false, healthy: 'unknown' },
    { id: 'handoff', adapterRegistered: true, healthy: true },
  ] },
  sendGate: {
    state: 'open',
    kill: { state: 'inactive', reason: 'missing' },
    pause: { state: 'clear', since: null, reason: null },
  },
  ...over,
});

function post(id: string) {
  const envelope: BusEnvelope = {
    id, from: 'agent:nova', to: 'agent:worker-a', priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `body ${id}` },
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_status registration', () => {
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('adapter argument parsing [agent-bus-status-mcp]', () => {
  it('accepts only an empty argument object — every probe root stays server-owned', () => {
    expect(parseAgentBusStatusArgs({})).toEqual({});
  });

  it('rejects every key before any probe runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp' }, { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' },
    ]) expect(parseAgentBusStatusArgs(bad)).toBeNull();
  });

  it('refuses malformed calls at the handler with the invalid verdict', async () => {
    await expect(handleAgentBusStatusTool({ root: '/tmp/fake' })).resolves.toEqual({ error: 'invalid' });
  });
});

describe('adapter reader', () => {
  it('runs the shared probe and spreads its sections beside the envelope', async () => {
    const seen: unknown[][] = [];
    const status: typeof readUnifiedBusStatus = (...args: unknown[]) => {
      seen.push(args);
      return probe();
    };
    const result = await readAgentBusStatus({ status });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      asOf: '2026-01-01T00:00:00.000Z',
      registry: { source: 'available', identities: 4, channels: 2 },
      claimDrift: { state: 'VERIFIED', matched: 2 },
      sendGate: { state: 'open', kill: { state: 'inactive' }, pause: { state: 'clear' } },
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes degraded sections through untouched — unknown stays unknown, never zero', async () => {
    const degraded = probe({
      store: { source: 'unavailable', retainedCount: null, retainedBytes: null,
        maxMessages: 1000, maxBytes: 1_048_576, liveCount: null, expiredCount: null, skipped: null },
      registry: { source: 'unavailable', identities: null, channels: null },
      claimDrift: { state: 'UNKNOWN', matched: null, busOnly: null, coordOnly: null, ownerMismatch: null },
      feed: { status: 'unavailable', jobs: null, skipped: null },
      sendGate: {
        state: 'unknown',
        kill: { state: 'unknown', reason: 'uninspectable' },
        pause: { state: 'unknown', since: null, reason: 'unreadable' },
      },
    });
    const status: typeof readUnifiedBusStatus = () => degraded;
    const result = await readAgentBusStatus({ status });
    const probe_result = result as UnifiedBusStatus;
    expect(probe_result.store.retainedCount).toBeNull();
    expect(probe_result.registry.identities).toBeNull();
    expect(probe_result.claimDrift).toMatchObject({ state: 'UNKNOWN', matched: null, busOnly: null });
    expect(probe_result.feed).toMatchObject({ status: 'unavailable', jobs: null });
    expect(probe_result.sendGate.state).toBe('unknown');
  });

  it('reports a throwing probe as unavailable — never an invented healthy report', async () => {
    const result = await readAgentBusStatus({
      status: () => { throw new Error('probe contract violated'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'bus-status-unreadable',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect('asOf' in result).toBe(false);
    expect('sendGate' in result).toBe(false);
  });
});

describe('ashlr_agent_bus_status argument gates', () => {
  it('refuses every key — filters, roots and limits alike — before any store read', async () => {
    for (const args of [
      { agent: 'nova' }, { limit: 10 }, { extra: 1 },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    post('kill-read');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['store']).toMatchObject({ source: 'available', retainedCount: 1 });
    // The send gate still reports the armed kill honestly — the read
    // observes it, it does not obey or hide it.
    expect(page['sendGate']).toMatchObject({
      kill: { state: 'active' },
    });
  });
});

describe('ashlr_agent_bus_status read', () => {
  it('reports a missing bus store as verified-missing sections — real states, never unavailable', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(typeof page['asOf']).toBe('string');
    expect(page['status']).toBeUndefined();
    expect(page['store']).toMatchObject({ source: 'missing', skipped: 0 });
    expect(page['sendGate']).toMatchObject({
      state: 'open',
      kill: { state: 'inactive' },
      pause: { state: 'clear' },
    });
    // Every dependency section the probe names is present — the fleet-wide
    // verdict is one payload, not a per-store hunt.
    for (const section of [
      'registry', 'wakes', 'hoplog', 'coordination', 'workClaims', 'claimDrift',
      'feed', 'mailbox', 'ownerChat', 'board', 'seats', 'peerDispatch',
      'peerLedger', 'peerBindings', 'peerDispatchPolicy', 'peerInbox',
      'deadLetters', 'workerHandoffs', 'contextReplies', 'sessionHandoffs', 'fleetCoordination',
      'orgOutbox', 'channels',
    ]) expect(page[section], section).toBeDefined();
  });

  it('reads the stubbed fleet root — a posted envelope and a registered identity show up in their sections', async () => {
    post('status-read-1');
    expect(registerAgentIdentity({ handle: 'nova' }, { root: fleetRoot }).status).toBe('created');
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['store']).toMatchObject({
      source: 'available', retainedCount: 1, liveCount: 1, expiredCount: 0, skipped: 0,
    });
    expect(page['registry']).toMatchObject({ source: 'available', identities: 1 });
    // Counts and verdicts only — no envelope ids, labels or bodies leak.
    expect(JSON.stringify(page)).not.toContain('status-read-1');
    expect(JSON.stringify(page)).not.toContain('agent:nova');
  });
});
