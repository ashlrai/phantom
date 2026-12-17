/**
 * ashlr_comms_work_trace: the deep work-item trace over the native MCP
 * surface — the same `collectBusWorkItemEvidence` + `classifyWorkItem`
 * composition `phm fleet work-trace --id <id>`, GET
 * /api/verse/fleet/control/work-trace and the isolated fleet server's
 * `fleet_work_trace` serve (through the `src/mcp/fleet-work-trace.ts`
 * shim re-exporting the shared `src/core/comms/work-trace-mcp.ts`
 * adapter): the one-id read that answers "what state does the durable
 * evidence support for THIS bus message id" where
 * `ashlr_comms_work_state` answers the reply question,
 * `ashlr_comms_work_board` only lists inside its newest-first page and
 * `ashlr_agent_bus_work_feed`'s id filter keeps whole jobs citing the
 * wire id — none classifies the request itself.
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
  handleCommsWorkTraceTool, parseCommsWorkTraceArgs, readCommsWorkTrace,
} from '../src/core/comms/work-trace-mcp.js';
import {
  parseFleetWorkTraceArgs, readFleetWorkTrace,
} from '../src/mcp/fleet-work-trace.js';
import type { BusWorkItemEvidenceResult, BusWorkItemSources } from '../src/core/comms/work-item-bus-evidence.js';
import { collectBusWorkItemEvidence } from '../src/core/comms/work-item-bus-evidence.js';
import type { WorkItemEvidence } from '../src/core/comms/work-item-state.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { ashlrHome } from '../src/core/cloud/store.js';

const TOOL_NAME = 'ashlr_comms_work_trace';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const NOW_ISO = '2026-11-17T12:00:00.000Z';

const collected = (evidence: WorkItemEvidence, sources: Partial<BusWorkItemSources> = {}): BusWorkItemEvidenceResult => ({
  evidence,
  sources: { inbox: 'found', claims: 'available', coordination: 'available', ...sources },
});

let home: string;
let fleetRoot: string;
let now: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-work-trace-mcp-'));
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

const request = (id: string): BusEnvelope => ({
  id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 10_000_000,
  body: { kind: 'work' },
});
const post = (id: string) => {
  expect(appendBusInbox(request(id), { root: fleetRoot, now: () => now }).status).toBe('posted');
  now += 1_000;
};
const claim = (id: string, leaseMs: number) =>
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-owner', leaseMs, root: fleetRoot }).status).toBe('acquired');

describe('ashlr_comms_work_trace registration', () => {
  it('is a read-class native tool requiring id with the HTTP-route bound', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[^\\x00]{1,200}$', description: expect.any(String) },
      },
      required: ['id'],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the HTTP route bound identically on both surfaces', () => {
    for (const id of ['req-1', 'x'.repeat(200), 'wh-0123456789abcdef0123456789abcdef',
      'slack T1/C1/1700000000.000100', 'bus-claim:req-1:3:1800000000000']) {
      expect(parseCommsWorkTraceArgs({ id })).toEqual({ id });
      expect(parseFleetWorkTraceArgs({ id })).toEqual({ id });
    }
  });

  it('rejects a missing, blank, oversized or NUL-carrying id before any read', () => {
    for (const bad of [
      {}, { id: '' }, { id: '   ' }, { id: 'x'.repeat(201) }, { id: 'a\0b' },
      { id: 5 }, { id: null }, { id: true },
    ]) {
      expect(parseCommsWorkTraceArgs(bad)).toBeNull();
      expect(parseFleetWorkTraceArgs(bad)).toBeNull();
    }
  });

  it('rejects every foreign key before any read', () => {
    for (const bad of [
      { id: 'req-1', extra: 1 }, { id: 'req-1', root: '/tmp/fake' }, { id: 'req-1', path: '/tmp/x' },
      { id: 'req-1', cwd: '/tmp' }, { id: 'req-1', runsDir: '/tmp' }, { id: 'req-1', home: '/tmp' },
      { id: 'req-1', fleetRoot: '/tmp' }, { id: 'req-1', limit: 5 }, { id: 'req-1', state: 'RUNNING' },
      { id: 'req-1', ids: ['a', 'b'] }, { id: 'req-1', now: 0 },
    ]) {
      expect(parseCommsWorkTraceArgs(bad)).toBeNull();
      expect(parseFleetWorkTraceArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers [comms-work-trace-mcp]', () => {
  it('runs the shared trace read with the parsed id and reports the envelope metadata', async () => {
    const seen: string[] = [];
    const collect: typeof collectBusWorkItemEvidence = (id, opts) => {
      seen.push(id);
      expect(opts.now).toBe(NOW);
      return collected({ id, receivedAt: '2026-11-17T11:00:00.000Z' });
    };
    const result = await readCommsWorkTrace(parseCommsWorkTraceArgs({ id: 'm-1' })!, { collect, now: () => NOW });
    expect(seen).toEqual(['m-1']);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: NOW_ISO, id: 'm-1', state: 'RECEIVED',
      inbox: 'found', claims: 'available', coordination: 'available',
    });
    expect(result.missing).toEqual(expect.arrayContaining(['named owner', 'durable claim receipt']));
    expect(result.result).toBeUndefined();
  });

  it('stamps generatedAt and the read clock from the injected now on both surfaces', async () => {
    const deps = { now: () => NOW };
    const comms = await readCommsWorkTrace({ id: 'm-1' }, { ...deps, collect: id => collected({ id }) });
    const fleet = await readFleetWorkTrace({ id: 'm-1' }, { ...deps, collect: id => collected({ id }) });
    expect(comms.generatedAt).toBe(NOW_ISO);
    expect(fleet.generatedAt).toBe(NOW_ISO);
    expect(comms.state).toBe(fleet.state);
  });

  it('reports ASSIGNED/RUNNING with owner and receipt and attaches BLOCKED/VERIFIED proof', async () => {
    const collect: typeof collectBusWorkItemEvidence = id => collected({
      id, receivedAt: '2026-11-17T11:00:00.000Z', owner: 'agent:bot',
      claimReceipt: 'bus-claim:m-1:3:2026-11-17T11:05:00.000Z',
    });
    const assigned = await readCommsWorkTrace({ id: 'm-1' }, { collect, now: () => NOW });
    expect(assigned).toMatchObject({
      state: 'ASSIGNED', owner: 'agent:bot',
      claimReceipt: 'bus-claim:m-1:3:2026-11-17T11:05:00.000Z', missing: [],
    });

    const running = await readCommsWorkTrace({ id: 'm-1' }, {
      collect: id => collected({ id, receivedAt: '2026-11-17T11:00:00.000Z',
        owner: 'agent:bot', claimReceipt: 'bus-claim:m-1:3:2026-11-17T11:05:00.000Z',
        runningEvidence: { source: 'bus-work-claims lease-until 2026-11-17T12:30:00.000Z', at: '2026-11-17T11:55:00.000Z' } }),
      now: () => NOW,
    });
    expect(running).toMatchObject({ state: 'RUNNING', owner: 'agent:bot' });
    expect(running.result).toBeUndefined();

    const blocked = await readCommsWorkTrace({ id: 'm-1' }, {
      collect: id => collected({ id, receivedAt: '2026-11-17T11:00:00.000Z',
        blocker: { dependency: 'needs m-0 merged', source: 'bus-reply:r1', at: '2026-11-17T11:30:00.000Z' } }),
      now: () => NOW,
    });
    expect(blocked).toMatchObject({
      state: 'BLOCKED', result: { kind: 'blocked', dependency: 'needs m-0 merged' },
    });

    const verified = await readCommsWorkTrace({ id: 'm-1' }, {
      collect: id => collected({ id, receivedAt: '2026-11-17T11:00:00.000Z',
        verified: { pr: 412, tests: 'fake suite', source: 'bus-reply:r1', at: '2026-11-17T11:31:00.000Z' } }),
      now: () => NOW,
    });
    expect(verified).toMatchObject({
      state: 'VERIFIED',
      result: { kind: 'verified', pr: 412, head: null, tests: 'fake suite', artifact: null },
    });
  });

  it('passes the per-source read states and inboxSkipped through untouched', async () => {
    const result = await readCommsWorkTrace({ id: 'ghost' }, {
      collect: id => collected({ id }, { inbox: 'unavailable', claims: 'missing', coordination: 'unavailable' }),
      now: () => NOW,
    });
    expect(result).toMatchObject({ inbox: 'unavailable', claims: 'missing', coordination: 'unavailable' });
    const skipped = await readCommsWorkTrace({ id: 'ghost' }, {
      collect: id => collected({ id }, { inboxSkipped: 3 }), now: () => NOW,
    });
    expect(skipped.inboxSkipped).toBe(3);
  });

  it('honors the root dep and defaults to join(ashlrHome(), \'fleet\') — the CLI root', async () => {
    const other = mkdtempSync(join(home, 'other-root-'));
    chmodSync(other, 0o700);
    expect(appendBusInbox(request('req-other'), { root: other, now: () => now }).status).toBe('posted');
    const seen: string[] = [];
    const collect: typeof collectBusWorkItemEvidence = (id, opts) => {
      seen.push(opts.root);
      return collectBusWorkItemEvidence(id, opts);
    };
    const scoped = await readCommsWorkTrace({ id: 'req-other' }, { root: other, collect, now: () => now });
    expect(seen).toEqual([other]);
    expect(scoped).toMatchObject({ state: 'RECEIVED', inbox: 'found' });
    const unscoped = await readCommsWorkTrace({ id: 'req-other' }, { collect, now: () => now });
    expect(seen[1]).toBe(join(ashlrHome(), 'fleet'));
    expect(unscoped).toMatchObject({ inbox: 'missing' });
    rmSync(other, { recursive: true, force: true });
  });

  it('degrades a throwing collector to the API\'s unknown item without its message', async () => {
    const collect = vi.fn(() => { throw new Error('PRIVATE-DETAIL /real/path'); });
    const result = await readCommsWorkTrace({ id: 'bad' }, { collect: collect as never, now: () => NOW });
    expect(result).toMatchObject({
      schemaVersion: 1, generatedAt: NOW_ISO, id: 'bad', state: 'RECEIVED',
      asOf: 'unknown', source: 'none', missing: ['work-item evidence'],
      owner: null, claimReceipt: null,
      inbox: 'unavailable', claims: 'unavailable', coordination: 'unavailable',
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE-DETAIL');
  });
});

describe('ashlr_comms_work_trace argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      {}, { id: '' }, { id: '   ' }, { id: 'x'.repeat(201) }, { id: 'a\0b' }, { id: 5 }, { id: null },
      { id: 'req-1', root: '/tmp/fake-root' }, { id: 'req-1', path: '/tmp/x' }, { id: 'req-1', cwd: '/tmp' },
      { id: 'req-1', runsDir: '/tmp' }, { id: 'req-1', fleetRoot: '/tmp' }, { id: 'req-1', home: '/tmp' },
      { id: 'req-1', limit: 5 }, { id: 'req-1', state: 'RUNNING' }, { id: 'req-1', ids: ['a', 'b'] },
      { id: 'req-1', extra: 1 },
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
      schemaVersion: 1, id: 'req-kill', state: 'RECEIVED', inbox: 'found',
    });
  });
});

describe('ashlr_comms_work_trace read', () => {
  it('answers an honest no-record RECEIVED verdict — never an invented assignment', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-ghost' }));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      id: 'req-ghost', state: 'RECEIVED', asOf: 'unknown', source: 'unknown',
      owner: null, claimReceipt: null,
      inbox: 'missing', claims: 'missing', coordination: 'missing',
    });
    expect(page['missing']).toEqual(expect.arrayContaining(['named owner', 'durable claim receipt']));
    expect(page['result']).toBeUndefined();
  });

  it('reports RECEIVED for a posted request with no claim yet', async () => {
    post('req-1');
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-1' }));
    expect(page).toMatchObject({
      id: 'req-1', state: 'RECEIVED', owner: null, claimReceipt: null,
      inbox: 'found', claims: 'missing', coordination: 'missing',
    });
    expect(page['asOf']).not.toBe('unknown');
  });

  it('reports RUNNING with the claim owner and receipt once a durable claim is live', async () => {
    post('req-2');
    claim('req-2', 600_000);
    const page = payload(await callNativeTool(TOOL_NAME, { id: 'req-2' }));
    expect(page).toMatchObject({
      id: 'req-2', state: 'RUNNING', owner: 'fake-owner',
      inbox: 'found', claims: 'available', coordination: 'available',
    });
    expect(String(page['claimReceipt'])).toContain('bus-claim:req-2');
    expect(page['missing']).toEqual([]);
  });
});

describe('handler [comms-work-trace-mcp]', () => {
  it('returns the invalid refusal for malformed arguments', async () => {
    await expect(handleCommsWorkTraceTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkTraceTool({ id: '   ' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkTraceTool({ id: 'x'.repeat(201) })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkTraceTool({ id: 'req-1', root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
  });
});
