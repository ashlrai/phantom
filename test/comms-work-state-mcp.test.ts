/**
 * ashlr_comms_work_state: the one reply-state read over the native MCP
 * surface — the same `readReplyState` projection `phm work state <id>`,
 * `phm channels reply-state <id>` and the isolated fleet server's
 * `fleet_work_state` serve (through the `src/mcp/fleet-work-state.ts`
 * shim re-exporting the shared `src/core/comms/work-state-mcp.ts`
 * adapter), the read every channel adapter and agent is contracted to
 * run once before replying about a work item (docs/WORK-ORDERS.md):
 * RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED computed from the
 * bus inbox and work-claim records, never from message text.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, paths, cwd, runs dirs
 * and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic ASHLR_HOME exactly
 * as `phm` resolves it: the bus inbox, work-claim and claim-authority
 * stores under `<home>/.ashlr/fleet`, the same server-owned root the
 * CLI reads, with envelopes appended and claims acquired through the
 * same `appendBusInbox`/`mutateBusWorkClaim` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are appended through the real durable stores.
 * No real ~/.ashlr is touched.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsWorkStateTool, parseCommsWorkStateArgs, readCommsWorkState,
} from '../src/core/comms/work-state-mcp.js';
import {
  parseFleetWorkStateArgs, readFleetWorkState,
} from '../src/mcp/fleet-work-state.js';
import type { ReplyState } from '../src/core/comms/reply-state.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';

const TOOL_NAME = 'ashlr_comms_work_state';
const REF = 'T0FAKEWS/C0FAKECH/1700000000.000001';

let home: string;
let fleetRoot: string;
let now: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-work-state-mcp-'));
  fleetRoot = join(home, '.ashlr', 'fleet');
  mkdirSync(fleetRoot, { recursive: true });
  chmodSync(fleetRoot, 0o700);
  now = Date.now();
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const replyState = (over: Record<string, unknown> = {}): ReplyState => ({
  schema: 'phantom.channels.reply-state.v1',
  requestId: 'req-1', id: 'req-1', duplicateOf: null,
  state: 'RECEIVED', owner: null, claim: null,
  evidence: { running: null, blocked: null, verified: null },
  missing: ['owner claim'], asOf: '2026-01-01T00:00:00.000Z', source: 'bus-inbox',
  records: { inbox: 'found', claims: 'available', coordination: 'available' },
  text: 'RECEIVED (as of 00:00 UTC, source: bus-inbox)\nno owner yet',
  ...over,
} as ReplyState);

const request = (id: string, ref?: string): BusEnvelope => ({
  id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 10_000_000,
  ...(ref ? { channel: 'slack' as const, channel_ref: ref,
    sender: { agent_id: 'fake-peer', vendor: 'fake-vendor', human: false, team: true }, external: false } : {}),
  body: { kind: 'work' },
});
const post = (id: string, ref?: string) => {
  expect(appendBusInbox(request(id, ref), { root: fleetRoot, now: () => now }).status).toBe('posted');
  now += 1_000;
};
const claim = (id: string, leaseMs: number) =>
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-owner', leaseMs, root: fleetRoot }).status).toBe('acquired');

describe('ashlr_comms_work_state registration', () => {
  it('is a read-class native tool requiring id with the shared argument set', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
      },
      required: ['id'],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the printable routing-label rule on both surfaces identically', () => {
    for (const id of ['req-1', 'x'.repeat(128), 'bus-claim:req-1:3:1800000000000']) {
      expect(parseCommsWorkStateArgs({ id })).toEqual({ id });
      expect(parseFleetWorkStateArgs({ id })).toEqual({ id });
    }
  });

  it('rejects a missing or malformed id and every foreign key before any read', () => {
    for (const bad of [
      {}, { id: 5 }, { id: '' }, { id: null }, { id: true },
      { id: 'has space' }, { id: 'x'.repeat(129) }, { id: 'line\nbreak' }, { id: 'tab\there' },
      { id: 'req-1', extra: 1 }, { id: 'req-1', root: '/tmp/fake' }, { id: 'req-1', path: '/tmp/x' },
      { id: 'req-1', cwd: '/tmp' }, { id: 'req-1', runsDir: '/tmp' }, { id: 'req-1', home: '/tmp' },
      { id: 'req-1', fleetRoot: '/tmp' }, { id: 'req-1', limit: 5 }, { id: 'req-1', state: 'RUNNING' },
      { id: 'req-1', now: 0 }, { id: 'req-1', read: () => replyState() },
    ]) {
      expect(parseCommsWorkStateArgs(bad)).toBeNull();
      expect(parseFleetWorkStateArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers [comms-work-state-mcp]', () => {
  it('runs the shared reply-state read with the parsed id and reports the envelope metadata', async () => {
    const seen: string[] = [];
    const read = (id: string): ReplyState => {
      seen.push(id);
      return replyState();
    };
    const result = await readCommsWorkState(parseCommsWorkStateArgs({ id: 'req-1' })!, { read });
    expect(seen).toEqual(['req-1']);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.channels.reply-state.v1',
      requestId: 'req-1', id: 'req-1', state: 'RECEIVED',
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('stamps generatedAt and the read clock from the injected now on both surfaces', async () => {
    const stamp = Date.parse('2026-06-01T12:00:00.000Z');
    const deps = { now: () => stamp };
    const comms = await readCommsWorkState({ id: 'req-1' }, { ...deps, read: () => replyState() });
    const fleet = await readFleetWorkState({ id: 'req-1' }, { ...deps, read: () => replyState() });
    expect(comms.generatedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(fleet.generatedAt).toBe('2026-06-01T12:00:00.000Z');
  });

  it('passes a thread-duplicate verdict through with its canonical id and postable text', async () => {
    const read = (): ReplyState => replyState({
      requestId: 'req-repeat', id: 'req-first', duplicateOf: 'req-first',
      state: 'ASSIGNED', owner: 'agent:worker', claim: 'bus-claim:req-first:7:1800000000000',
      records: { inbox: 'found', claims: 'available', coordination: 'available', inboxSkipped: 2 },
      text: 'ASSIGNED (as of 00:00 UTC, source: bus-inbox)\nowner agent:worker, claim bus-claim:req-first:7:1800000000000; repeat of req-first',
    });
    const result = await readCommsWorkState(parseCommsWorkStateArgs({ id: 'req-repeat' })!, { read });
    expect(result).toMatchObject({
      requestId: 'req-repeat', id: 'req-first', duplicateOf: 'req-first',
      state: 'ASSIGNED', owner: 'agent:worker',
      records: { inboxSkipped: 2 },
    });
    expect(result.text).toContain('repeat of req-first');
  });

  it('honors the root dep and defaults to join(ashlrHome(), \'fleet\') — the CLI root', async () => {
    // A private root carrying one posted request reads 'found' through the dep.
    const other = mkdtempSync(join(home, 'other-root-'));
    chmodSync(other, 0o700);
    expect(appendBusInbox(request('req-other'), { root: other, now: () => now }).status).toBe('posted');
    const scoped = await readCommsWorkState({ id: 'req-other' }, { root: other, now: () => now });
    expect(scoped).toMatchObject({ state: 'RECEIVED', records: { inbox: 'found' } });
    // The default path resolves join(ASHLR_HOME, 'fleet'); the same id is
    // absent there, so the honest verdict degrades to inbox 'missing'.
    const unscoped = await readCommsWorkState({ id: 'req-other' }, { now: () => now });
    expect(unscoped).toMatchObject({ state: 'RECEIVED', records: { inbox: 'missing' } });
    rmSync(other, { recursive: true, force: true });
  });
});

describe('ashlr_comms_work_state argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      {}, { id: '' }, { id: 'has space' }, { id: 'x'.repeat(129) }, { id: 5 }, { id: null },
      { id: 'line\nbreak' },
      { id: 'req-1', root: '/tmp/fake-root' }, { id: 'req-1', path: '/tmp/x' }, { id: 'req-1', cwd: '/tmp' },
      { id: 'req-1', runsDir: '/tmp' }, { id: 'req-1', fleetRoot: '/tmp' }, { id: 'req-1', home: '/tmp' },
      { id: 'req-1', limit: 5 }, { id: 'req-1', state: 'RUNNING' }, { id: 'req-1', extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    post('req-kill');
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, { id: 'req-kill' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      schema: 'phantom.channels.reply-state.v1', state: 'RECEIVED', requestId: 'req-kill',
    });
  });
});

describe('ashlr_comms_work_state read', () => {
  it('answers an honest no-record RECEIVED verdict — never an invented assignment', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-ghost' }));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.channels.reply-state.v1',
      requestId: 'req-ghost', id: 'req-ghost', duplicateOf: null,
      state: 'RECEIVED', owner: null, claim: null,
      records: { inbox: 'missing' },
    });
    expect(page['text']).toContain('no owner yet');
  });

  it('reports RECEIVED for a posted request with no claim yet', async () => {
    post('req-1');
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-1' }));
    expect(page).toMatchObject({
      schema: 'phantom.channels.reply-state.v1',
      requestId: 'req-1', id: 'req-1', state: 'RECEIVED', owner: null, claim: null,
      records: { inbox: 'found' },
    });
  });

  it('reports RUNNING with the claim owner once a durable claim is live', async () => {
    post('req-2');
    claim('req-2', 600_000);
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-2' }));
    expect(page).toMatchObject({
      schema: 'phantom.channels.reply-state.v1',
      requestId: 'req-2', id: 'req-2', state: 'RUNNING', owner: 'fake-owner',
    });
    expect(String(page['claim'])).toContain('bus-claim:req-2');
    expect(String(page['text'])).toContain('owner fake-owner');
  });

  it('resolves a same-thread repeat to the first request id', async () => {
    post('req-first', REF);
    post('req-repeat', REF);
    claim('req-first', 600_000);
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-repeat' }));
    expect(page).toMatchObject({
      requestId: 'req-repeat', id: 'req-first', duplicateOf: 'req-first', state: 'RUNNING',
    });
    expect(String(page['text'])).toContain('repeat of req-first');
  });
});

describe('handler [comms-work-state-mcp]', () => {
  it('returns the invalid refusal for malformed arguments', async () => {
    await expect(handleCommsWorkStateTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkStateTool({ id: 'has space' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkStateTool({ id: 'req-1', root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
  });
});
