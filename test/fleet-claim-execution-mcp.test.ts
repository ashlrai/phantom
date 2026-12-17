/**
 * ashlr_fleet_claim_execution: the claim-execution evidence join over the
 * native MCP surface — the same `readClaimExecution` projection the
 * isolated fleet server's `fleet_claim_execution`, the Verse
 * runtime-identity claim-execution API and `ashlr fleet
 * runtime-identity` claim-execution route serve through the one shared
 * adapter in `src/core/fleet/claim-execution-mcp.ts` (the
 * `src/mcp/fleet-claim-execution.ts` shim re-exports it verbatim). Every
 * other native fleet read answers its own slice —
 * `ashlr_fleet_coordination_claims`/`ashlr_agent_bus_claims` list the
 * live advisory claim rows and `ashlr_agent_bus_status`'s claim-drift
 * verdict joins the two claim stores — none answers "of the claims live
 * right now, which have a worker process actually running them
 * (RUNNING), which are CLAIMED_NO_WORKER and which cannot be proven
 * either way (UNKNOWN)" in one call, so this is the staffed-vs-claimed
 * read an agent runs before treating an advisory claim as executed.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument schema that refuses every key before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME/HOME/ASHLR_RUNS_DIR exactly as `phm` resolves it:
 * the coordination ledger and every store root stay server-owned. The
 * deps seam is exercised directly for the verbatim report, the
 * response-freshness degradation and the read-deadline bound the live
 * readers cannot be made to produce on demand, and the shim parity
 * check proves the isolated fleet server and the native gateway serve
 * the identical implementation.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed per
 * test into a mkdtemp root; no real ~/.ashlr, ~/.ashlr-runs or process
 * table is asserted against.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  CLAIM_EXECUTION_READ_DEADLINE_MS,
  handleFleetClaimExecutionTool,
  parseFleetClaimExecutionArgs,
  readFleetClaimExecution,
} from '../src/core/fleet/claim-execution-mcp.js';
import type { ClaimExecutionDeps } from '../src/core/fleet/claim-execution-evidence.js';
import * as shim from '../src/mcp/fleet-claim-execution.js';

const NAME = 'ashlr_fleet_claim_execution';
const NOW = Date.parse('2026-11-14T14:00:00.000Z');
const NOTE = "Read-only sanitized claim execution evidence: which live advisory claims have a matching worker process on this computer. RUNNING requires a matched worker; otherwise CLAIMED_NO_WORKER or UNKNOWN. Grants no dispatch, claim or merge authority. Accepts no arguments and never writes.";

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'claim-execution-mcp-'));
  // Mirror the readiness fixture: ASHLR_HOME relocates the data root the
  // coordination ledger lives under, HOME the policy authority (KILL
  // sentinel), and ASHLR_RUNS_DIR the runs root the process-table reader
  // resolves — every store root stays server-owned.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, 'runs');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const deps: ClaimExecutionDeps = {
  now: () => NOW,
  board: () => ({
    schema: 'fleet.coordination.v1', state: 'known', messages: [], proposals: [], expiredClaims: 0,
    claims: ['RQ-PHX-FAKEJOB1', 'RQ-PHX-FAKEJOB2'].map(id => ({
      id, agent: 'fake-agent', repo: 'fake-owner/fake-repo', task: 'fake private task text',
      claimedAt: NOW - 60_000, expiresAt: NOW + 60_000,
    })),
  }),
  workers: async () => ({
    v: 1, generatedAt: new Date(NOW).toISOString(), sourceState: 'healthy',
    workers: [{ pid: 123, job: 'RQ-PHX-FAKEJOB1', repo: 'fake-repo', lane: 'fake-lane',
      tier: 'work', ageSeconds: 30 }], leaders: [], orchestratorAgents: 0,
  }),
};

describe('ashlr_fleet_claim_execution registration', () => {
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
    // The description names the gap it closes: the claim lists and the
    // drift verdict exist, the staffed-vs-claimed join did not.
    expect(tool!.description).toContain('fleet_claim_execution');
    expect(tool!.description).toContain('RUNNING');
  });
});

describe('adapter argument parsing [fleet-claim-execution-mcp]', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseFleetClaimExecutionArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { runsDir: '/tmp/fake' }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { home: '/tmp' }, { limit: 1 }, { extra: 1 }, { claim: 'RQ-X' }, { json: true },
    ]) expect(parseFleetClaimExecutionArgs(bad)).toBeNull();
  });

  it('refuses malformed calls at the handler with the invalid verdict', async () => {
    await expect(handleFleetClaimExecutionTool({ runsDir: '/tmp/fake' })).resolves.toEqual({ error: 'invalid' });
  });
});

describe('shared adapter reader', () => {
  it('serves the injected fleet.claim-execution.v1 report verbatim — matched RUNNING, unmatched CLAIMED_NO_WORKER', async () => {
    const result = await readFleetClaimExecution(deps);
    expect(result).toEqual({
      schema: 'fleet.claim-execution.v1', authority: 'none', asOf: new Date(NOW).toISOString(),
      ledger: 'known', processes: 'healthy',
      rows: [
        { claimId: 'RQ-PHX-FAKEJOB1', agent: 'fake-agent', repo: 'fake-owner/fake-repo',
          jobId: 'RQ-PHX-FAKEJOB1', state: 'RUNNING',
          worker: { pid: 123, lane: 'fake-lane', tier: 'work', ageSeconds: 30 }, expiresInSeconds: 60 },
        { claimId: 'RQ-PHX-FAKEJOB2', agent: 'fake-agent', repo: 'fake-owner/fake-repo',
          jobId: 'RQ-PHX-FAKEJOB2', state: 'CLAIMED_NO_WORKER', worker: null, expiresInSeconds: 60 },
      ],
      counts: { running: 1, claimedNoWorker: 1, unknown: 0 }, reasons: [], note: NOTE,
    });
    // Claim task text never leaves the store — the report is sanitized.
    expect(JSON.stringify(result)).not.toContain('fake private task text');
  });

  it('degrades a stale asOf to the bounded unavailable report — retained RUNNING rows never pass as fresh', async () => {
    // The report clock stamps asOf during the read; the observation clock
    // is sampled after it settles. A clock that advances past the
    // PROCESS_SNAPSHOT_MAX_AGE_MS bound between the two reads fails closed.
    const stamps = [NOW, NOW + 61_000];
    let call = 0;
    const result = await readFleetClaimExecution({ ...deps, now: () => stamps[call++] ?? NOW + 61_000 });
    expect(result).toMatchObject({
      schema: 'fleet.claim-execution.v1', authority: 'none',
      ledger: 'unavailable', processes: 'unavailable', rows: [],
      counts: { running: 0, claimedNoWorker: 0, unknown: 0 },
      reasons: ['claim execution report: asOf older than freshness bound'],
    });
    expect(JSON.stringify(result)).not.toContain('RQ-PHX-FAKEJOB1');
  });

  it('bounds a stalled process read to the unavailable report — never an invented row', async () => {
    vi.useFakeTimers();
    const stalled: ClaimExecutionDeps = { ...deps, workers: () => new Promise<never>(() => {}) };
    const pending = readFleetClaimExecution(stalled, 50);
    await vi.advanceTimersByTimeAsync(50);
    const report = await pending;
    expect(report).toMatchObject({
      ledger: 'unavailable', processes: 'unavailable', rows: [],
      counts: { running: 0, claimedNoWorker: 0, unknown: 0 },
      reasons: ['claim execution: read deadline exceeded'],
    });
    expect(CLAIM_EXECUTION_READ_DEADLINE_MS).toBe(5_000);
  });
});

describe('fleet-server shim parity', () => {
  it('re-exports the identical adapter the native gateway serves', () => {
    expect(shim.readFleetClaimExecution).toBe(readFleetClaimExecution);
    expect(shim.parseFleetClaimExecutionArgs).toBe(parseFleetClaimExecutionArgs);
    expect(shim.CLAIM_EXECUTION_READ_DEADLINE_MS).toBe(CLAIM_EXECUTION_READ_DEADLINE_MS);
    expect(shim.handleFleetClaimExecutionTool).toBe(handleFleetClaimExecutionTool);
  });
});

describe('ashlr_fleet_claim_execution argument gates', () => {
  it('refuses every key — roots, paths, limits and filters alike — before any store read', async () => {
    for (const args of [
      { runsDir: '/tmp/fake' }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { home: '/tmp' }, { limit: 10 }, { extra: 1 }, { claim: 'RQ-PHX-FAKEJOB1' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('fleet.claim-execution.v1');
  });
});

describe('ashlr_fleet_claim_execution read', () => {
  it('reports the stubbed-root evidence honestly — versioned schema, empty rows, no path leaks', async () => {
    const report = payload(await callNativeTool(NAME, {}));
    expect(report['schema']).toBe('fleet.claim-execution.v1');
    expect(report['authority']).toBe('none');
    expect(report['asOf']).toEqual(expect.any(String));
    expect(report['rows']).toEqual([]);
    expect(report['counts']).toEqual({ running: 0, claimedNoWorker: 0, unknown: 0 });
    expect(report['note']).toBe(NOTE);
    // An unreadable or absent coordination ledger is honest — never an
    // invented claim list; the source states name what could not be read.
    expect(['known', 'unavailable']).toContain(report['ledger']);
    expect(['healthy', 'unavailable']).toContain(report['processes']);
    // Roots and claim internals never leak into the answer.
    const text = JSON.stringify(report);
    expect(text).not.toContain(home);
    expect(text).not.toContain(runsDir);
    expect(text).not.toContain('fake private task text');
  });
});
