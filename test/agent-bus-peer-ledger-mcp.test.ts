/**
 * ashlr_agent_bus_peer_ledger / fleet_peer_ledger: the peer bus
 * send-budget read — `readPeerLedger`, the same report
 * `phm fleet peer-ledger` prints — over both MCP surfaces through the
 * one shared adapter in `src/core/agentnet/peer-ledger-mcp.ts`.
 * `ashlr_agent_bus_status`'s peerLedger section reports only the
 * {source, liveRows} probe verdict, `ashlr_agent_bus_peer_inbox` pages
 * the admitted peer mail the ledger's admission proofs gate but never
 * the budget rows, `ashlr_agent_bus_work`'s peers section itemizes
 * per-agent peer-mail summaries and the bridge-check verdict joins the
 * ledger only inside its READY/BLOCKED answer — none answers "how many
 * sends does each peer pair have left in the current window, which
 * origins run near the hop cap, and is the exact pair still inside its
 * pair limit — including pairs the 64-row display cap would hide" in
 * one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation plus the shared parser's strict argument allowlist
 * that refuses caller roots, runs dirs, clocks and one-sided or unknown
 * keys before any store read, the read-class KILL exemption and the
 * shared secret scrub every native result passes — while
 * `readFleetPeerLedger`/`handleAgentBusPeerLedgerTool` run against the
 * hermetic ASHLR_HOME/HOME exactly as the handler resolves it: the
 * coordination ledger at `<home>/.ashlr/fleet/agentnet/coordination.json`
 * written through the same row shape `sendPeerMessage` commits, plus
 * the injected-reader seam for the unavailable-on-throw honesty.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed per test into a mkdtemp root;
 * no real ~/.ashlr is touched.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { readPeerLedger, type PeerLedgerReport, type PeerPairSelector } from '../src/core/agentnet/peer-ledger.js';
import {
  handleAgentBusPeerLedgerTool, NOTE, parseFleetPeerLedgerArgs, readFleetPeerLedger,
} from '../src/core/agentnet/peer-ledger-mcp.js';
import { NOTE as SHIM_NOTE, readFleetPeerLedger as shimRead } from '../src/mcp/fleet-peer-ledger.js';

const NAME = 'ashlr_agent_bus_peer_ledger';
const T0 = Date.parse('2026-11-15T14:00:00.000Z');
const DIGEST = '4025a1b2'.repeat(8);
const ORIGIN = 'peer-4025a1b2-4025-4402-8402-402540254025';
const THREAD = 'fixture-peer-ledger-mcp-thread';
const iso = (ms: number) => new Date(ms).toISOString();

let home: string;
let busRoot: string;
let ledgerDir: string;
let ledgerFile: string;
let seq: number;

beforeEach(() => {
  seq = 0;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'bus-peer-ledger-mcp-')));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  busRoot = join(home, '.ashlr', 'fleet');
  ledgerDir = join(busRoot, 'agentnet');
  ledgerFile = join(ledgerDir, 'coordination.json');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const row = (input: { from: string; target: string; at: number }) => ({
  id: `peer-4025a1b2-4025-4402-8402-${String(++seq).padStart(12, '0')}`,
  fromAgent: input.from, target: input.target, origin: ORIGIN,
  digest: DIGEST, hopCount: 1, threadId: THREAD, at: input.at,
});
const writeRows = (rows: unknown[]) => {
  mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  writeFileSync(ledgerFile, JSON.stringify(rows));
  chmodSync(ledgerFile, 0o600);
};

const fixtureReport: PeerLedgerReport = {
  v: 1, authority: 'none', status: 'ok', asOf: iso(T0),
  liveRows: 5, capacity: 1024, windowMs: 60_000, pairLimit: 6, maxHops: 8,
  pairs: [{ fromAgent: 'alpha', target: 'beta', inWindow: 5, remaining: 1,
    lastAt: iso(T0), retryAt: null }],
  origins: [{ origin: 'handoff', maxHop: 7, nearCap: true }],
  truncated: { pairs: false, origins: false },
};

describe('ashlr_agent_bus_peer_ledger registration', () => {
  it('is a read-class native tool with the shared pair schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        fromAgent: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
        target: { type: 'string', pattern: '^[a-zA-Z0-9_.:/#-]{1,128}$' },
      },
    });
    expect((tool!.inputSchema as { required?: string[] }).required ?? []).toEqual([]);
  });
});

describe('ashlr_agent_bus_peer_ledger argument gates', () => {
  it('refuses caller roots, runs dirs, clocks, config and unknown keys before any store read', async () => {
    for (const key of ['root', 'busRoot', 'runsDir', 'path', 'cwd', 'now', 'config', 'pair', 'extra', 'json']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses one-sided, extra and malformed pair selectors', async () => {
    for (const args of [
      { fromAgent: 'alpha' }, { target: 'beta' },
      { fromAgent: 'alpha', target: 'beta', extra: 'x' },
      { fromAgent: 'ALPHA', target: 'beta' }, { fromAgent: 'alpha', target: '' },
      { fromAgent: 'alpha', target: 7 }, { fromAgent: 7, target: 'beta' },
      { fromAgent: 'alpha', target: 'beta', root: home },
      { pair: { fromAgent: 'alpha', target: 'beta' } },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('empty');
    rmSync(join(home, '.ashlr', 'KILL'), { force: true });
  });
});

describe('peer-ledger shared adapter', () => {
  it('parses either an empty call or the complete strict pair — nothing in between', () => {
    expect(parseFleetPeerLedgerArgs({})).toEqual({});
    expect(parseFleetPeerLedgerArgs({ fromAgent: 'alpha', target: 'beta' }))
      .toEqual({ pair: { fromAgent: 'alpha', target: 'beta' } });
    for (const bad of [
      { fromAgent: 'alpha' }, { target: 'beta' }, { root: '/tmp' },
      { fromAgent: 'alpha', target: 'beta', extra: 1 },
      { fromAgent: 'ALPHA', target: 'beta' }, { fromAgent: 'alpha', target: '' },
      { pair: { fromAgent: 'alpha', target: 'beta' } },
    ]) {
      expect(parseFleetPeerLedgerArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('returns the reader report plus the authority note and forwards the pair', () => {
    const seen: Array<PeerPairSelector | undefined> = [];
    const read = (pair?: PeerPairSelector): PeerLedgerReport => {
      seen.push(pair);
      return structuredClone(fixtureReport);
    };
    const wide = readFleetPeerLedger({ read });
    expect(wide).toEqual({ ...fixtureReport, note: NOTE });
    expect(seen).toEqual([undefined]);
    const picked = readFleetPeerLedger({ pair: { fromAgent: 'alpha', target: 'beta' }, read });
    expect(picked).toEqual({ ...fixtureReport, note: NOTE });
    expect(seen).toEqual([undefined, { fromAgent: 'alpha', target: 'beta' }]);
  });

  it('reports a fixed unavailable report without thrown error text', () => {
    const read = (): PeerLedgerReport => { throw new Error('private-reader-detail'); };
    const value = readFleetPeerLedger({ read });
    expect(value).toMatchObject({ v: 1, authority: 'none', status: 'unavailable',
      reason: 'peer-ledger-reader-failed', liveRows: 0, pairs: [], origins: [], note: NOTE });
    expect(Number.isFinite(Date.parse(value.asOf))).toBe(true);
    expect(JSON.stringify(value)).not.toContain('private-reader-detail');
  });

  it('keeps the fleet shim byte-identical to the shared adapter', async () => {
    const read = (): PeerLedgerReport => structuredClone(fixtureReport);
    expect(SHIM_NOTE).toBe(NOTE);
    expect(shimRead({ read })).toEqual(readFleetPeerLedger({ read }));
    expect(await handleAgentBusPeerLedgerTool({})).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: expect.any(String), status: 'empty',
    });
    expect(await handleAgentBusPeerLedgerTool({ fromAgent: 'alpha' })).toEqual({ error: 'invalid' });
    expect(await handleAgentBusPeerLedgerTool({ root: home })).toEqual({ error: 'invalid' });
  });
});

describe('ashlr_agent_bus_peer_ledger read', () => {
  it('serves the aggregate report with MCP metadata over a real ledger fixture', async () => {
    const now = Date.now();
    writeRows([
      row({ from: 'alpha', target: 'beta', at: now - 1_000 }),
      row({ from: 'alpha', target: 'beta', at: now - 2_000 }),
      row({ from: 'gamma', target: 'beta', at: now - 3_000 }),
      row({ from: 'alpha', target: 'beta', at: now - 90_000 }), // outside the 60s window
    ]);
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      v: 1, status: 'ok', asOf: expect.any(String), liveRows: 4, capacity: 1024,
      pairLimit: 6, maxHops: 8, note: NOTE,
      pairs: [
        { fromAgent: 'alpha', target: 'beta', inWindow: 2, remaining: 4, lastAt: iso(now - 1_000) },
        { fromAgent: 'gamma', target: 'beta', inWindow: 1, remaining: 5, lastAt: iso(now - 3_000) },
      ],
      origins: [{ origin: ORIGIN, maxHop: 1, nearCap: false }],
      truncated: { pairs: false, origins: false },
    });
    expect(value['generatedAt']).toEqual(expect.any(String));
    expect(value).not.toHaveProperty('selection');
    // Evidence is metadata-only: no filesystem paths, stored thread ids,
    // digests or row ids may cross the tool boundary.
    const text = result.content[0]!.text;
    for (const d of [home, busRoot, ledgerFile, THREAD, DIGEST]) {
      expect(text).not.toContain(d);
    }
  });

  it('selects one exact pair before the display slice and reports match none honestly', async () => {
    const now = Date.now();
    writeRows([
      row({ from: 'alpha', target: 'beta', at: now - 1_000 }),
      row({ from: 'alpha', target: 'beta', at: now - 2_000 }),
    ]);
    const picked = await callNativeTool(NAME, { fromAgent: 'alpha', target: 'beta' });
    expect(picked.isError).not.toBe(true);
    expect(payload(picked)).toMatchObject({
      status: 'ok', liveRows: 2,
      selection: { fromAgent: 'alpha', target: 'beta', match: 'exact' },
      pairs: [{ fromAgent: 'alpha', target: 'beta', inWindow: 2, remaining: 4 }],
    });
    const missed = await callNativeTool(NAME, { fromAgent: 'beta', target: 'alpha' });
    expect(missed.isError).not.toBe(true);
    expect(payload(missed)).toMatchObject({
      status: 'ok', liveRows: 2,
      selection: { fromAgent: 'beta', target: 'alpha', match: 'none' },
      pairs: [],
    });
  });

  it('reports empty for a verified-absent ledger and unavailable for unreadable bytes', async () => {
    const empty = await callNativeTool(NAME, {});
    expect(empty.isError).not.toBe(true);
    expect(payload(empty)).toMatchObject({ status: 'empty', liveRows: 0, pairs: [], origins: [] });

    writeRows([row({ from: 'alpha', target: 'beta', at: Date.now() - 1_000 })]);
    writeFileSync(ledgerFile, 'not-json');
    chmodSync(ledgerFile, 0o600);
    const corrupt = await callNativeTool(NAME, {});
    expect(corrupt.isError).not.toBe(true);
    const value = payload(corrupt);
    expect(value).toMatchObject({ status: 'unavailable', reason: 'peer-ledger-unreadable',
      liveRows: 0, pairs: [], origins: [] });
  });

  it('serves the same report fields the fleet surface returns, plus only MCP metadata', async () => {
    const now = Date.now();
    writeRows([row({ from: 'alpha', target: 'beta', at: now - 1_000 })]);
    const read = (pair?: PeerPairSelector) => readPeerLedger({ busRoot, pair, now: () => now });
    const fleetView = readFleetPeerLedger({ read });
    const nativeView = payload(await callNativeTool(NAME, {}));
    // Every fleet-surface field is present verbatim; the native result adds
    // only the standard envelope keys beside it. asOf is each read's own
    // clock — the injected fixture clock and the call's real clock differ
    // by milliseconds — so it is compared as a timestamp, not a string.
    for (const [key, val] of Object.entries(fleetView)) {
      if (key === 'asOf') {
        expect(Date.parse(nativeView[key] as string)).toBeGreaterThan(0);
        continue;
      }
      expect(nativeView[key], key).toEqual(val);
    }
    expect(Object.keys(nativeView).filter(k => !(k in fleetView)).sort())
      .toEqual(['generatedAt', 'schemaVersion', 'snapshotKind']);
    // And the pair selector reaches the same read on both surfaces.
    const fleetPair = readFleetPeerLedger({ pair: { fromAgent: 'alpha', target: 'beta' }, read });
    const nativePair = payload(await callNativeTool(NAME, { fromAgent: 'alpha', target: 'beta' }));
    for (const [key, val] of Object.entries(fleetPair)) {
      if (key === 'asOf') continue;
      expect(nativePair[key], key).toEqual(val);
    }
  });
});
