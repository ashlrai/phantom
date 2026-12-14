/**
 * ashlr_fleet_surface_owner: the comms-surface ownership read over the
 * native MCP surface — the same `readSurfaceOwner` projection `phm fleet
 * surface-owner <surface>`, the isolated fleet server's
 * `fleet_surface_owner` and the Verse runtime-identity surface-owner API
 * serve through the one shared adapter in
 * `src/core/fleet/surface-owner-mcp.ts` (the
 * `src/mcp/fleet-surface-owner.ts` shim re-exports it verbatim). Every
 * other native fleet read answers its own slice —
 * `ashlr_fleet_coordination_claims` lists the live advisory claim rows,
 * `ashlr_fleet_claim_execution` joins claims to worker processes and
 * `ashlr_agent_bus_claims` reads the separate bus claim-store table —
 * none answers "who owns the Slack bridge, the iMessage bridge, the Dot
 * handoff or the coordination ledger itself right now, with what
 * evidence" in one call, so this is the surface-routing read an agent
 * runs before handing comms-surface work to a seat.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the closed surface enum that refuses unknown surfaces and every
 * extra key (caller roots, paths, cwds, clocks) before any store read,
 * the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the
 * coordination ledger and the git history reader stay server-owned.
 * The deps seam is exercised directly for the advisory-claim owner
 * verdict, the honest UNKNOWN degradation and the MCP envelope the
 * live readers cannot be made to produce on demand, and the shim
 * parity check proves the isolated fleet server and the native gateway
 * serve the identical implementation.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; no real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { SURFACES, type SurfaceOwnerDeps } from '../src/core/fleet/surface-owner.js';
import {
  handleFleetSurfaceOwnerTool,
  parseFleetSurfaceOwnerArgs,
  readFleetSurfaceOwner,
  SURFACE_OWNER_READ_DEADLINE_MS,
} from '../src/core/fleet/surface-owner-mcp.js';
import * as shim from '../src/mcp/fleet-surface-owner.js';

const NAME = 'ashlr_fleet_surface_owner';
const NOW = Date.parse('2026-11-13T14:00:00.000Z');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'surface-owner-mcp-'));
  // Mirror the claim-execution fixture: ASHLR_HOME relocates the data
  // root the coordination ledger lives under, HOME the policy
  // authority (KILL sentinel) — every store root stays server-owned.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const deps: SurfaceOwnerDeps = {
  now: () => NOW,
  board: () => ({
    schema: 'fleet.coordination.v1', state: 'known', messages: [], proposals: [], expiredClaims: 0,
    claims: [{ id: 'fake-claim', agent: 'fake-agent', repo: 'ashlrai/phantom',
      task: 'watch dot-handoff fake work', claimedAt: NOW - 60_000, expiresAt: NOW + 60_000 }],
  }),
  log: async () => [{ sha: 'abc1234', date: '2026-11-13T12:00:00.000Z',
    subject: 'bridge(RQ-PHX-FAKE1): x (#1)', filesChanged: 1 }],
};

describe('ashlr_fleet_surface_owner registration', () => {
  it('is a read-class native tool with the closed surface enum and one required key', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: { surface: { type: 'string', enum: Object.keys(SURFACES) } },
      required: ['surface'],
      additionalProperties: false,
    });
    // The description names the gap it closes: the claim lists and the
    // claim-execution join exist, the who-owns-this-surface read did not.
    expect(tool!.description).toContain('fleet_surface_owner');
    expect(tool!.description).toContain('slack-bridge');
  });
});

describe('adapter argument parsing [fleet-surface-owner-mcp]', () => {
  it('accepts exactly one named surface and rejects every extra key before any read', () => {
    for (const surface of Object.keys(SURFACES)) {
      expect(parseFleetSurfaceOwnerArgs({ surface })).toEqual({ surface });
    }
    for (const bad of [
      {}, { surface: 'unknown' }, { surface: 'toString' }, { surface: '__proto__' },
      { surface: 1 }, { surface: null },
      { surface: 'dot-handoff', root: '/tmp/fake' }, { surface: 'dot-handoff', path: '/tmp/x' },
      { surface: 'dot-handoff', cwd: '/tmp' }, { surface: 'dot-handoff', now: NOW },
      { surface: 'dot-handoff', deadlineMs: 1 }, { surface: 'dot-handoff', extra: 1 },
      { root: '/tmp/fake' }, { surface: 'dot-handoff', surface2: 'x' },
    ]) expect(parseFleetSurfaceOwnerArgs(bad), JSON.stringify(bad)).toBeNull();
  });

  it('refuses malformed calls at the handler with the invalid verdict', async () => {
    await expect(handleFleetSurfaceOwnerTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleFleetSurfaceOwnerTool({ surface: 'unknown' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleFleetSurfaceOwnerTool({ surface: 'dot-handoff', root: home }))
      .resolves.toEqual({ error: 'invalid' });
  });
});

describe('shared adapter reader', () => {
  it('serves the advisory-claim owner verdict with landed evidence — claim text never leaves', async () => {
    const report = await readFleetSurfaceOwner('dot-handoff', deps);
    expect(report).toMatchObject({
      schemaVersion: 1, authority: 'none', surface: 'dot-handoff',
      asOf: new Date(NOW).toISOString(), owner: 'fake-agent', ownerSource: 'advisory-claim',
      liveClaims: [{ id: 'fake-claim', agent: 'fake-agent', expiresInSeconds: 60 }],
      lastLanded: { jobId: 'RQ-PHX-FAKE1', pr: 1 }, reasons: [],
      scannedPaths: SURFACES['dot-handoff'],
    });
    expect((report as { note?: string })?.note).toContain('advisory only');
    expect(JSON.stringify(report)).not.toContain('watch dot-handoff fake work');
  });

  it('keeps owner UNKNOWN when the board is unreadable — never an invented owner', async () => {
    const report = await readFleetSurfaceOwner('dot-handoff', { ...deps, board: () => {
      throw new Error('fake private ledger path');
    } });
    expect(report).toMatchObject({
      authority: 'none', owner: 'UNKNOWN', ownerSource: 'none', liveClaims: [],
      reasons: ['coordination ledger: missing or unreadable'],
    });
    expect(JSON.stringify(report)).not.toContain('fake private ledger path');
  });

  it('keeps unknown surfaces null without reads', async () => {
    const board = vi.fn(deps.board!);
    const log = vi.fn(deps.log!);
    for (const surface of ['unknown', 'toString', '__proto__']) {
      expect(await readFleetSurfaceOwner(surface, { ...deps, board, log })).toBeNull();
    }
    expect(board).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('fleet-server shim parity [fleet-surface-owner-mcp]', () => {
  it('re-exports the identical adapter the native gateway serves', () => {
    expect(shim.readFleetSurfaceOwner).toBe(readFleetSurfaceOwner);
    expect(shim.parseFleetSurfaceOwnerArgs).toBe(parseFleetSurfaceOwnerArgs);
    expect(shim.SURFACE_OWNER_READ_DEADLINE_MS).toBe(SURFACE_OWNER_READ_DEADLINE_MS);
    expect(shim.handleFleetSurfaceOwnerTool).toBe(handleFleetSurfaceOwnerTool);
  });
});

describe('ashlr_fleet_surface_owner argument gates', () => {
  it('refuses unknown surfaces and malformed values before any store read', async () => {
    // Schema-level refusals — missing required surface, non-string or
    // out-of-enum values — come back as the pipeline's invalid-arguments
    // verdict before the adapter runs.
    for (const args of [
      {}, { surface: 'unknown' }, { surface: 'toString' }, { surface: 1 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses extra keys at the shared parser with the invalid verdict', async () => {
    // Keys the tolerant schema layer does not police still hit the
    // adapter's strict allowlist — caller roots, paths, cwds, clocks and
    // deadlines alike — before any store read.
    for (const args of [
      { surface: 'dot-handoff', root: home }, { surface: 'dot-handoff', path: '/tmp/x' },
      { surface: 'dot-handoff', cwd: '/tmp' }, { surface: 'dot-handoff', deadlineMs: 1 },
      { surface: 'dot-handoff', extra: 'x' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { surface: 'dot-handoff' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schemaVersion']).toBe(1);
    expect(payload(result)['surface']).toBe('dot-handoff');
    rmSync(join(home, '.ashlr', 'KILL'), { force: true });
  });
});

describe('ashlr_fleet_surface_owner read', () => {
  it('reports the stubbed-root evidence honestly — UNKNOWN owner, no path leaks', async () => {
    const report = payload(await callNativeTool(NAME, { surface: 'dot-handoff' }));
    expect(report['schemaVersion']).toBe(1);
    expect(report['snapshotKind']).toBe('local-persisted');
    expect(report['authority']).toBe('none');
    expect(report['surface']).toBe('dot-handoff');
    expect(report['asOf']).toEqual(expect.any(String));
    expect(report['generatedAt']).toEqual(expect.any(String));
    // An empty coordination ledger under the stubbed home is honest —
    // owner stays UNKNOWN with the no-claim reason, never an invented
    // owner or claim row; landed history may be real repo evidence but
    // is never promoted to ownership.
    expect(report['owner']).toBe('UNKNOWN');
    expect(report['ownerSource']).toBe('none');
    expect(report['liveClaims']).toEqual([]);
    expect(report['reasons']).toContain('no live claim names this surface; lastLanded is history, not ownership');
    expect((report['note'] as string)).toContain('advisory only');
    // Roots and claim internals never leak into the answer.
    const text = JSON.stringify(report);
    expect(text).not.toContain(home);
    expect(text).not.toContain('fake private');
  });

  it('serves the injected advisory verdict under the MCP envelope', async () => {
    const result = await handleFleetSurfaceOwnerTool({ surface: 'dot-handoff' }, deps);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      surface: 'dot-handoff', asOf: new Date(NOW).toISOString(),
      owner: 'fake-agent', ownerSource: 'advisory-claim',
      liveClaims: [{ id: 'fake-claim', agent: 'fake-agent', expiresInSeconds: 60 }],
      lastLanded: { jobId: 'RQ-PHX-FAKE1', pr: 1 },
      scannedPaths: SURFACES['dot-handoff'],
      generatedAt: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toContain('watch dot-handoff fake work');
  });
});
