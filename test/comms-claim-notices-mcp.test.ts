/**
 * ashlr_comms_claim_notices: the read-only Slack claim-notice view over
 * the native MCP surface — the same `readClaimNoticeView` projection
 * `phm fleet claim-notices`, `ashlr fleet claim-notices`, the desktop
 * console view, the Verse claim-notices API and the isolated fleet
 * server's `fleet_claim_notices` serve (through the
 * `src/mcp/fleet-claim-notices.ts` shim re-exporting the shared
 * `src/core/comms/claim-notices-mcp.ts` adapter), where
 * `ashlr_agent_bus_claims` lists the live claim ledger rows,
 * `ashlr_comms_slack_status` reports the whole offline bridge report
 * with its reply-binding counters and `ashlr_comms_slack_evidence` one
 * thread's durable sent-receipt bundle — none answers "for each recent
 * claim state transition, was a Slack notice actually sent
 * (receipt-verified), which live claims have no binding yet, and what
 * would the next notice pass plan" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument-free rule that refuses every key, caller root, path,
 * cwd or option before any store read, the read-class KILL exemption
 * and the shared secret scrub every native result passes — while the
 * read itself runs against the hermetic HOME exactly as `phm` resolves
 * it: the claim-notice dir, sent ledger, bindings and previous
 * snapshot under `<home>/.ashlr-runs` (ASHLR_RUNS_DIR), the fleet
 * board under `<home>/.ashlr/fleet`, the send store under
 * `<home>/.ashlr/fleet/slack-transport` and agent-network.toml under
 * `<home>/.ashlr`, the same server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed
 * per test into a mkdtemp root; fixtures are written through the same
 * on-disk shapes the collectors read (`appendClaimNoticeSent`,
 * `writeClaimNoticePrev`, the bindings jsonl). No Slack, transport or
 * provider calls; the view stays read-only — its dry-run pass stubs
 * throw on send, ledger-append and snapshot-write — and a `sent` row
 * is durable-bus-note evidence, never Slack delivery proof.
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
  FLEET_CLAIM_NOTICES_TIMEOUT_MS, readFleetClaimNotices,
} from '../src/mcp/fleet-claim-notices.js';
import { appendClaimNoticeSent, claimNoticePaths, writeClaimNoticePrev } from '../src/core/fleet/claim-notice-send.js';
import { claimFleetWork } from '../src/core/fleet/coordination.js';

const TOOL_NAME = 'ashlr_comms_claim_notices';
const THREAD_KEY = 'T00000000/C00000000/1700000000.000100';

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

/** A populated claim-notice fixture: one bound live claim, one unbound live claim,
 * four sent rows (one unparseable key), bindings and a known prev snapshot —
 * the same on-disk shapes `phm fleet claim-notices` reads under the stubbed home. */
function seedClaimNotices(): { boundClaimId: string; unboundClaimId: string } {
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const ledgerPath = join(ashlarHome, 'fleet', 'coordination.jsonl');
  const bound = claimFleetWork({ repo: 'ashlrai/phantom', task: 'bound task', agent: 'agent-a' },
    { path: ledgerPath, now });
  const unbound = claimFleetWork({ repo: 'ashlrai/phantom', task: 'unbound task', agent: 'agent-b' },
    { path: ledgerPath, now: now + 1 });
  if (!bound.ok || !unbound.ok) throw new Error('claim fixture failed');
  const paths = claimNoticePaths(runsDir);
  writeFileSync(paths.bindings, `${JSON.stringify({ v: 1, claimId: bound.value.claim.id, repo: 'ashlrai/phantom', threadKey: THREAD_KEY, pr: 1, head: 'abcdef1' })}\n`, { mode: 0o600 });
  appendClaimNoticeSent(paths.sent, JSON.stringify(['VERIFIED', 'claim-old', 'abc']), now - 5000);
  appendClaimNoticeSent(paths.sent, JSON.stringify(['RELEASED', 'ashlrai/phantom', 'claim-two', 'abc']), now - 3000);
  appendClaimNoticeSent(paths.sent, JSON.stringify(['BLOCKED', 'ashlrai/phantom', 'claim-three', 'agent', 5, 'abc']), now - 2000);
  appendClaimNoticeSent(paths.sent, 'not-json', now - 1000);
  writeClaimNoticePrev(paths.prev, { state: 'known', claims: [], messages: [], asOf: now - 60_000 });
  return { boundClaimId: bound.value.claim.id, unboundClaimId: unbound.value.claim.id };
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
  it('accepts the empty argument set and refuses every key', () => {
    expect(parseCommsClaimNoticesArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { runsRoot: '/tmp' }, { stateRoot: '/tmp' }, { home: '/tmp' },
      { send: true }, { dryRun: false }, { limit: 5 }, { timeoutMs: 1 },
      { read: 'x' }, { now: 'x' }, { extra: 1 },
    ]) expect(parseCommsClaimNoticesArgs(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('keeps the five-second bound the fleet server has always applied', () => {
    expect(COMMS_CLAIM_NOTICES_TIMEOUT_MS).toBe(5_000);
    expect(FLEET_CLAIM_NOTICES_TIMEOUT_MS).toBe(COMMS_CLAIM_NOTICES_TIMEOUT_MS);
  });

  it('serves an injected view verbatim inside the same bound', async () => {
    const view = { v: 1, marker: 'injected-view' };
    await expect(readCommsClaimNotices({ read: async () => view })).resolves.toBe(view);
  });

  it('degrades a throwing read to fixed unknown evidence, never raw detail', async () => {
    const result = await readCommsClaimNotices({
      read: async () => { throw new Error('private-detail /secret/path sk-live-token'); },
    });
    expect(result).toEqual({ status: 'unknown', reason: 'claim-notices-unavailable' });
    expect(JSON.stringify(result)).not.toContain('private-detail');
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsClaimNotices({ read: () => new Promise(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
  });
});

describe('ashlr_comms_claim_notices argument gates', () => {
  it('refuses every argument before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { runsRoot: '/tmp' }, { stateRoot: '/tmp' }, { home: '/tmp' },
      { send: true }, { dryRun: false }, { enqueue: true }, { claim: true },
      { limit: 5 }, { timeoutMs: 1 }, { read: 'x' }, { extra: 1 },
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
  it('reports a verified-absent claim-notice dir as missing state — never an invented view', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['source']).toBe('missing');
    expect(page['bindings']).toBe(0);
    expect(page['sent']).toEqual({ total: 0, recent: [] });
    expect(page['pending']).toEqual([]);
    expect(page['pendingObservation']).toEqual({ state: 'unknown', reason: 'state-missing' });
    expect(page['unbound']).toMatchObject({ state: 'unknown', total: 0, rows: [] });
    expect(page['slackConfigured']).toBe(false);
    expect(JSON.stringify(page)).not.toContain(home);
    expect(JSON.stringify(page)).not.toContain(runsDir);
  });

  it('serves the populated view verbatim — bindings, sent rows, delivery verdicts, dry-run plan and unbound claims', async () => {
    const { boundClaimId, unboundClaimId } = seedClaimNotices();
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['v']).toBe(1);
    expect(page['source']).toBe('ok');
    expect(page['bindings']).toBe(1);
    expect(page['sent']).toMatchObject({ total: 4 });
    const recent = page['sent'] as { recent: Array<{ state: string; claimId: string; at: number; delivery: string }> };
    expect(recent.recent).toHaveLength(3);
    // Newest-first; the unparseable 'not-json' key counts in total but never in recent.
    expect(recent.recent.map(row => row.claimId)).toEqual(['claim-three', 'claim-two', 'claim-old']);
    // A missing send store can never prove a receipt — every verdict stays unknown.
    for (const row of recent.recent) expect(row.delivery).toBe('unknown');
    expect(page['delivery']).toEqual({ sendStore: 'missing', slackSent: 0, noReceipt: 0, unknown: 3 });
    // The dry-run observation is known on a readable board: the bound claim's
    // ASSIGNED transition plans one notice on its bound thread; the unbound
    // claim is dropped by the planner and listed under `unbound` instead.
    expect(page['pendingObservation']).toEqual({ state: 'known' });
    const pending = page['pending'] as Array<{ state: string; threadKey: string; text: string }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ state: 'ASSIGNED', threadKey: THREAD_KEY });
    expect(pending[0]!.text).toContain(boundClaimId);
    const unbound = page['unbound'] as { state: string; total: number; rows: Array<{ claimId: string; repo: string; agent: string; claimedAt: number }> };
    expect(unbound.state).toBe('known');
    expect(unbound.total).toBe(1);
    expect(unbound.rows).toHaveLength(1);
    expect(unbound.rows[0]).toMatchObject({ claimId: unboundClaimId, repo: 'ashlrai/phantom', agent: 'agent-b' });
    expect(page['slackConfigured']).toBe(false);
    const serialized = JSON.stringify(page);
    for (const forbidden of [home, ashlarHome, runsDir]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('reports an unreadable sent ledger as unreadable source — never an invented empty view', async () => {
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    writeFileSync(claimNoticePaths(runsDir).sent, '{"v":1,"at":1,"key":"a"}\n{torn', { mode: 0o600 });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['source']).toBe('unreadable');
    expect(page['sent']).toEqual({ total: 0, recent: [] });
    expect(page['pendingObservation']).toMatchObject({ state: 'unknown' });
  });
});

describe('handleCommsClaimNoticesTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsClaimNoticesTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({ limit: 5 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({ runsRoot: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsClaimNoticesTool({})).resolves.toMatchObject({ v: 1, source: 'missing' });
  });
});

describe('fleet shim parity', () => {
  it('serves the identical view through the fleet-facing reader shapes', async () => {
    const view = { v: 1, marker: 'parity' };
    const viaDeps = await readCommsClaimNotices({ read: async () => view });
    const viaBareFn = await readFleetClaimNotices(async () => view);
    const viaFleetDeps = await readFleetClaimNotices({ read: async () => view });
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
    expect(fleet).toMatchObject({ v: 1, source: 'missing' });
  });

  it('keeps the fleet degraded verdicts identical to the native read', async () => {
    const throwing = { read: async () => { throw new Error('boom'); } };
    const nativeThrow = await readCommsClaimNotices(throwing);
    const fleetThrow = await readFleetClaimNotices(throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({ status: 'unknown', reason: 'claim-notices-unavailable' });

    const deps = { read: () => new Promise(() => {}), timeoutMs: 20 };
    const nativeTimeout = await readCommsClaimNotices(deps);
    const fleetTimeout = await readFleetClaimNotices(deps);
    expect(fleetTimeout).toEqual(nativeTimeout);
    expect(fleetTimeout).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
    // The bare-reader + positional-bound shape the fleet server slot takes.
    const fleetPositional = await readFleetClaimNotices(() => new Promise(() => {}), 20);
    expect(fleetPositional).toEqual({ status: 'unknown', reason: 'claim-notices-timeout' });
  });
});
