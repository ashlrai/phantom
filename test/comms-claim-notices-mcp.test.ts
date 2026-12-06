/**
 * ashlr_comms_claim_notices: the Slack claim-notice delivery evidence
 * over the native MCP surface — the same `readClaimNoticeView`
 * projection the isolated fleet server's `fleet_claim_notices`,
 * `phm fleet claim-notices`/`ashlr fleet claim-notices` and the Verse
 * fleet-claim-notices API serve (through the
 * `src/mcp/fleet-claim-notices.ts` shim re-exporting the shared
 * `src/core/comms/claim-notices-mcp.ts` adapter), where
 * `ashlr_comms_slack_status` reports the whole offline bridge report,
 * `ashlr_comms_slack_replies` the reply-binding counters,
 * `ashlr_comms_slack_evidence` one thread's sent-receipt bundle and
 * `ashlr_agent_bus_claims`/`ashlr_agent_bus_board` the claim and
 * work-board state — none joins the bus-v2 claim ledger to the Slack
 * send-store delivery word per claim transition in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument-free rule that refuses every key, caller root, path,
 * cwd or option before any store read, the read-class KILL exemption
 * and the shared secret scrub every native result passes — while the
 * read itself runs against the hermetic HOME exactly as `phm`
 * resolves it: the claim-notice ledger, bindings, prev snapshot and
 * clocks under `<home>/.ashlr-runs` (the `claimNoticeDir()` root
 * `ASHLR_RUNS_DIR` pins), the coordination board under
 * `<home>/.ashlr/fleet`, the Slack send store under
 * `<home>/.ashlr/fleet/slack-transport` and agent-network.toml under
 * `<home>/.ashlr`, the same server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed
 * per test into a mkdtemp root; fixtures are written through the same
 * on-disk shapes the collectors read (`appendClaimNoticeSent`,
 * `writeClaimNoticePrev`, the bindings JSONL). No Slack, transport or
 * provider calls; a `sent` ledger row is recorded bus-note evidence,
 * never delivery proof, and an unproven delivery word stays `unknown`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_CLAIM_NOTICES_TIMEOUT_MS, handleCommsClaimNoticesTool,
  parseCommsClaimNoticesArgs, readCommsClaimNotices,
} from '../src/core/comms/claim-notices-mcp.js';
import {
  FLEET_CLAIM_NOTICES_TIMEOUT_MS, parseFleetClaimNoticesArgs, readFleetClaimNotices,
} from '../src/mcp/fleet-claim-notices.js';
import {
  appendClaimNoticeSent, claimNoticePaths, writeClaimNoticePrev,
} from '../src/core/fleet/claim-notice-send.js';

const TOOL_NAME = 'ashlr_comms_claim_notices';

let home: string;
let ashlarHome: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-claim-notices-mcp-'));
  ashlarHome = join(home, '.ashlr');
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('ASHLR_HOME', ashlarHome);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Same on-disk shapes under the stubbed runs root for the real native read. */
function writeRunsFixture(): void {
  const paths = claimNoticePaths(runsDir);
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.bindings, `${JSON.stringify({ v: 1, claimId: 'claim-fake-1', repo: 'ashlrai/phantom', threadKey: 'T00000000/C00000000/1700000000.000100', pr: 1, head: 'abcdef1' })}\n`, { mode: 0o600 });
  appendClaimNoticeSent(paths.sent, JSON.stringify(['ASSIGNED', 'claim-fake-1', 'abc']), Date.now() - 60_000);
  appendClaimNoticeSent(paths.sent, 'not-json', Date.now() - 50_000);
  appendClaimNoticeSent(paths.sent, JSON.stringify(['VERIFIED', 'ashlrai/phantom', 'claim-two', 'agent', 5, 'abc']), Date.now() - 40_000);
  writeClaimNoticePrev(paths.prev, { state: 'known', claims: [], messages: [], asOf: Date.now() - 120_000 });
}

describe('ashlr_comms_claim_notices registration', () => {
  it('is a read-class native tool with the shared empty, closed input schema', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the empty argument set and refuses every key on both surfaces', () => {
    expect(parseCommsClaimNoticesArgs({})).toEqual({});
    expect(parseFleetClaimNoticesArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { runsRoot: '/tmp' }, { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' },
      { home: '/tmp' }, { busRoot: '/tmp' }, { send: true }, { enqueue: true },
      { claim: true }, { probe: true }, { limit: 5 }, { timeoutMs: 1 },
      { view: 'x' }, { now: 'x' }, { extra: 1 },
    ]) {
      expect(parseCommsClaimNoticesArgs(bad)).toBeNull();
      expect(parseFleetClaimNoticesArgs(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('keeps the five-second bound the fleet server has always applied', () => {
    expect(COMMS_CLAIM_NOTICES_TIMEOUT_MS).toBe(5_000);
    expect(FLEET_CLAIM_NOTICES_TIMEOUT_MS).toBe(COMMS_CLAIM_NOTICES_TIMEOUT_MS);
  });

  it('serves an injected view verbatim inside the same bound', async () => {
    const view = { v: 1, marker: 'injected-view' };
    await expect(readCommsClaimNotices({ view: async () => view })).resolves.toBe(view);
  });

  it('degrades a throwing read to fixed unknown evidence, never raw detail', async () => {
    const result = await readCommsClaimNotices({
      view: async () => { throw new Error('private-detail /secret/path sk-live-token'); },
    });
    expect(result).toEqual({ status: 'unknown', reason: 'claim-notices-unavailable' });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  });

  it('reports a reader-thrown timeout error as unavailable, never the bound verdict', async () => {
    const result = await readCommsClaimNotices({ view: async () => { throw new Error('timeout'); } });
    expect(result).toEqual({ status: 'unknown', reason: 'claim-notices-unavailable' });
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsClaimNotices({ view: () => new Promise(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
  });
});

describe('ashlr_comms_claim_notices argument gates', () => {
  it('refuses every argument before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { runsRoot: '/tmp' }, { stateRoot: '/tmp' }, { configPath: '/tmp/x.toml' },
      { home: '/tmp' }, { busRoot: '/tmp' }, { send: true }, { enqueue: true },
      { claim: true }, { probe: true }, { limit: 5 }, { timeoutMs: 1 },
      { view: 'x' }, { viewOpts: {} }, { extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(ashlarHome, { recursive: true });
    writeFileSync(join(ashlarHome, 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['v']).toBe(1);
  });
});

describe('ashlr_comms_claim_notices read', () => {
  it('reports a verified-absent runs root as missing source — never an invented delivery word', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(typeof page['generatedAt']).toBe('string');
    expect(page['source']).toBe('missing');
    expect(page['bindings']).toBe(0);
    expect(page['sent']).toEqual({ total: 0, recent: [] });
    expect(page['pending']).toEqual([]);
    expect(page['slackConfigured']).toBe(false);
    expect(JSON.stringify(page)).not.toContain(home);
  });

  it('serves the real view: ledger rows with honest unknown delivery and no path leakage', async () => {
    writeRunsFixture();
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['source']).toBe('ok');
    expect(page['bindings']).toBe(1);
    expect(page['sent']).toMatchObject({ total: 3 });
    const recent = page['sent'] as { recent: Array<Record<string, unknown>> };
    // Newest first; the torn 'not-json' row never parses into a recent row.
    expect(recent.recent).toHaveLength(2);
    expect(recent.recent[0]).toMatchObject({ state: 'VERIFIED', claimId: 'claim-two', delivery: 'unknown' });
    expect(recent.recent[1]).toMatchObject({ state: 'ASSIGNED', claimId: 'claim-fake-1', delivery: 'unknown' });
    // No send-store proof exists under the hermetic home — every word stays unknown.
    expect(page['delivery']).toEqual({ sendStore: 'missing', slackSent: 0, noReceipt: 0, unknown: 2 });
    // No coordination ledger exists — a verified-absent board is known-empty,
    // so the dry-run plan is honestly empty and the unbound list knows there
    // are zero live claims, never an invented unknown.
    expect(page['pendingObservation']).toEqual({ state: 'known' });
    expect(page['unbound']).toEqual({ state: 'known', total: 0, rows: [] });
    expect(page['slackConfigured']).toBe(false);
    const serialized = JSON.stringify(page);
    for (const forbidden of [home, ashlarHome, runsDir]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('reports an unreadable coordination ledger as board-unavailable, never an invented plan', async () => {
    writeRunsFixture();
    mkdirSync(join(ashlarHome, 'fleet'), { recursive: true, mode: 0o700 });
    writeFileSync(join(ashlarHome, 'fleet', 'coordination.jsonl'), 'not-json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['source']).toBe('ok');
    expect(page['pendingObservation']).toEqual({ state: 'unknown', reason: 'board-unavailable' });
    expect(page['unbound']).toEqual({ state: 'unknown', total: 0, rows: [] });
    expect(page['pending']).toEqual([]);
  });
});

describe('handleCommsClaimNoticesTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsClaimNoticesTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({ limit: 5 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({ runsRoot: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({ viewOpts: {} })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({})).resolves.toMatchObject({ v: 1, source: 'missing' });
  });
});

describe('fleet shim parity', () => {
  it('serves the identical view through the fleet-facing reader shapes', async () => {
    writeRunsFixture();
    const view = { v: 1, marker: 'parity' };
    const viaDeps = await readCommsClaimNotices({ view: async () => view });
    const viaBareFn = await readFleetClaimNotices(async () => view);
    const viaFleetDeps = await readFleetClaimNotices({ view: async () => view });
    expect(viaBareFn).toBe(view);
    expect(viaFleetDeps).toBe(view);
    expect(viaDeps).toBe(view);
    // The default read resolves the same server-owned roots on both
    // surfaces — identical apart from the per-call generatedAt stamp.
    const native = await readCommsClaimNotices() as Record<string, unknown>;
    const fleet = await readFleetClaimNotices() as Record<string, unknown>;
    const { generatedAt: _na, ...nativeRest } = native;
    const { generatedAt: _fa, ...fleetRest } = fleet;
    expect(fleetRest).toEqual(nativeRest);
    expect(fleet).toMatchObject({ v: 1, source: 'ok', bindings: 1 });
  });

  it('keeps the fleet degraded verdicts identical to the native read', async () => {
    const throwing = { view: async () => { throw new Error('boom'); } };
    const nativeThrow = await readCommsClaimNotices(throwing);
    const fleetThrow = await readFleetClaimNotices(throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({ status: 'unknown', reason: 'claim-notices-unavailable' });

    const deps = { view: () => new Promise(() => {}), timeoutMs: 20 };
    const nativeTimeout = await readCommsClaimNotices(deps);
    const fleetTimeout = await readFleetClaimNotices(deps);
    expect(fleetTimeout).toEqual(nativeTimeout);
    expect(fleetTimeout).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
    // The bare-reader + positional-bound shape the fleet server slot takes.
    const fleetPositional = await readFleetClaimNotices(() => new Promise(() => {}), 20);
    expect(fleetPositional).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
  });
});
