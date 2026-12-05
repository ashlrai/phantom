/**
 * ashlr_fleet_coordination_{board,inbox,claims,returns}: the advisory
 * fleet.coordination.v1 ledger reads over the native MCP surface — the
 * same `readFleetBoard` + `projectCoordination*` projections
 * `phm fleet coordination board|inbox|claims|returns` and the isolated
 * fleet server's `fleet_coordination_*` tools serve, off the one shared
 * implementation in `src/core/fleet/coordination-mcp.ts` behind the
 * `src/mcp/` re-export shims. Every other native read answers a
 * different evidence class — ashlr_agent_bus_claims the claim-store
 * table, ashlr_agent_bus_inbox addressed bus mail, ashlr_agent_bus_work
 * one agent's pending digest, ashlr_agent_bus_work_feed announced jobs
 * and ashlr_agent_bus_show one envelope — so an MCP-connected agent
 * checking the advisory coordination ledger agents actually post claims,
 * messages, assignment proposals and RESULT receipts to had to shell out
 * to `phm` or reach for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema check plus each shared parser's strict allowlist that
 * refuses caller roots, paths, clocks and every other key before any
 * store read, the read-class KILL exemption and the MCP metadata every
 * native result carries — while the ledger read itself runs against a
 * `vi.spyOn`'d `readFleetBoard` exactly as the fleet-side suites do, so
 * the projections, filter narrowing and unknown-state honesty are the
 * real shared code paths.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a throwaway
 * worker home; the ledger path stays server-owned and no real ~/.ashlr
 * is touched.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import * as coordination from '../src/core/fleet/coordination.js';
import { fleetCoordinationPath } from '../src/core/fleet/coordination.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';
import {
  handleCoordinationBoardTool, handleCoordinationClaimsTool,
  handleCoordinationInboxTool, handleCoordinationReturnsTool,
  parseFleetCoordinationBoardArgs, parseFleetCoordinationClaimsArgs,
  parseFleetCoordinationInboxArgs, parseFleetCoordinationReturnsArgs,
  readFleetCoordinationBoard, readFleetCoordinationClaims,
  readFleetCoordinationInbox, readFleetCoordinationReturns,
} from '../src/core/fleet/coordination-mcp.js';

const BOARD = 'ashlr_fleet_coordination_board';
const INBOX = 'ashlr_fleet_coordination_inbox';
const CLAIMS = 'ashlr_fleet_coordination_claims';
const RETURNS = 'ashlr_fleet_coordination_returns';

const now = Date.now();
const T0 = now - 60_000;
const board: coordination.FleetBoard = {
  schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 1,
  claims: [
    { id: 'c-alpha', repo: 'ashlrai/phantom', task: 'ship the board read', agent: 'alice',
      claimedAt: T0, expiresAt: T0 + 3_600_000 },
    { id: 'c-beta', repo: 'ashlrai/other', task: 'unrelated chore', agent: 'carol',
      claimedAt: T0 + 1_000, expiresAt: T0 + 3_600_000 },
  ],
  messages: [
    { id: 'm-deploy', from: 'alice', to: 'bob', at: T0 + 2_000, expiresAt: T0 + 86_400_000,
      body: 'deploy finished green' },
    { id: 'm-all', from: 'alice', to: 'all', at: T0 + 3_000, expiresAt: T0 + 86_400_000,
      body: 'all hands: deploy freeze at noon' },
    { id: 'm-dave', from: 'dave', to: 'carol', at: T0 + 4_000, expiresAt: T0 + 86_400_000,
      body: 'not for bob' },
    { id: 'return-c-alpha', from: 'alice', to: 'all', at: T0 + 5_000, expiresAt: T0 + 86_400_000,
      body: 'RESULT VERIFIED ashlrai/phantom claim c-alpha task "ship the board read": pr #42 head abc1234' },
  ],
  proposals: [
    { id: 'p-1', repo: 'ashlrai/phantom', task: 'review the board filters', to: 'bob',
      at: T0 + 6_000, expiresAt: T0 + 86_400_000, executionAuthorized: false },
  ],
};

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

beforeEach(() => {
  vi.spyOn(coordination, 'readFleetBoard').mockReturnValue(structuredClone(board));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(fleetCoordinationPath(), { force: true });
});

describe('ashlr_fleet_coordination_* registration', () => {
  it('registers all four reads as read-class native tools', () => {
    for (const name of [BOARD, INBOX, CLAIMS, RETURNS]) {
      expect(nativeToolSafety(name), name).toBe('read');
      expect(listNativeTools().some(tool => tool.name === name), name).toBe(true);
    }
    const inbox = listNativeTools().find(tool => tool.name === INBOX)!;
    expect(inbox.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
    });
    expect(Object.keys((inbox.inputSchema as { properties: Record<string, unknown> }).properties).sort())
      .toEqual(['agent', 'before', 'contains', 'excludeFrom', 'from', 'id', 'kind', 'repo', 'since']);
  });
});

describe('ashlr_fleet_coordination_* argument gates', () => {
  it('refuses caller roots, paths, clocks and every unknown key before any store read', async () => {
    for (const name of [BOARD, INBOX, CLAIMS, RETURNS]) {
      const base = name === INBOX ? { agent: 'bob' } : {};
      for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'configDir', 'env', 'file', 'registry', 'extra']) {
        const result = await callNativeTool(name, { ...base, [key]: '/tmp/evil' });
        expect(result.isError, `${name} ${key}`).toBe(true);
      }
      expect((await callNativeTool(name, { ...base, unexpected: 5 })).isError, name).toBe(true);
    }
    // The required inbox agent is enforced by the shared parser, not the schema alone.
    expect((await callNativeTool(INBOX, {})).isError).toBe(true);
    expect((await callNativeTool(INBOX, { agent: 'has space' })).isError).toBe(true);
    expect((await callNativeTool(INBOX, { agent: 'bob', kind: 'bogus' })).isError).toBe(true);
  });

  it('refuses malformed filter values through the shared parsers', async () => {
    for (const args of [
      { id: 'has space' }, { from: '' }, { to: 'x'.repeat(129) },
      { repo: 'not-a-repo' }, { since: 'not-a-time' }, { before: 'soon' },
      { contains: '' }, { contains: 'x'.repeat(513) }, { agent: 5 },
    ]) {
      expect((await callNativeTool(BOARD, args)).isError, JSON.stringify(args)).toBe(true);
      expect((await callNativeTool(CLAIMS, args)).isError, `claims ${JSON.stringify(args)}`).toBe(true);
    }
    expect((await callNativeTool(RETURNS, { result: 'MAYBE' })).isError).toBe(true);
    expect((await callNativeTool(RETURNS, { claim: 'bad id' })).isError).toBe(true);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    writeFileSync(killSwitchPath(), 'kill switch active\n');
    try {
      for (const [name, args] of [[BOARD, {}], [INBOX, { agent: 'bob' }], [CLAIMS, {}], [RETURNS, {}]] as const) {
        const result = await callNativeTool(name, args);
        expect(result.isError, name).not.toBe(true);
        expect(payload(result)['state']).toBe('known');
      }
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('ashlr_fleet_coordination_board', () => {
  it('returns the whole filtered board plus MCP metadata', async () => {
    const result = await callNativeTool(BOARD, {});
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      v: 1, source: 'coordination-ledger', schema: 'fleet.coordination.v1',
      state: 'known', expiredClaims: 1,
    });
    expect(value['claims']).toHaveLength(2);
    expect(value['messages']).toHaveLength(4);
    expect(value['proposals']).toHaveLength(1);
  });

  it('applies the shared per-collection filters', async () => {
    const byAgent = payload(await callNativeTool(BOARD, { agent: 'alice' }));
    expect((byAgent['claims'] as unknown[]).map(c => (c as { id: string }).id)).toEqual(['c-alpha']);
    // agent drops messages and proposals — they record no claim owner.
    expect(byAgent['messages']).toEqual([]);
    expect(byAgent['proposals']).toEqual([]);

    const byTo = payload(await callNativeTool(BOARD, { to: 'bob' }));
    expect((byTo['messages'] as unknown[]).map(m => (m as { id: string }).id)).toEqual(['m-deploy']);
    expect((byTo['proposals'] as unknown[]).map(p => (p as { id: string }).id)).toEqual(['p-1']);
    expect(byTo['claims']).toEqual([]);

    const byFrom = payload(await callNativeTool(BOARD, { from: 'alice' }));
    // return-c-alpha is also alice's — the RESULT receipt rides the same
    // ledger message collection the board lists.
    expect((byFrom['messages'] as unknown[]).map(m => (m as { id: string }).id))
      .toEqual(['m-deploy', 'm-all', 'return-c-alpha']);

    const byRepo = payload(await callNativeTool(BOARD, { repo: 'ASHLRAI/PHANTOM' }));
    expect((byRepo['claims'] as unknown[]).map(c => (c as { id: string }).id)).toEqual(['c-alpha']);
    expect((byRepo['proposals'] as unknown[]).map(p => (p as { id: string }).id)).toEqual(['p-1']);
    expect(byRepo['messages']).toEqual([]);
  });

  it('reports an unreadable ledger as unknown, never an invented board', async () => {
    vi.mocked(coordination.readFleetBoard).mockImplementation(() => { throw new Error('private-reader-detail'); });
    const result = await callNativeTool(BOARD, {});
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({ state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null });
    expect(result.content[0]!.text).not.toContain('private-reader-detail');
  });
});

describe('ashlr_fleet_coordination_inbox', () => {
  it('returns the addressed messages and proposals for the coordination name', async () => {
    const result = await callNativeTool(INBOX, { agent: 'bob' });
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'fleet.coordination.v1', state: 'known',
    });
    // bob gets m-deploy plus the two `all` broadcasts (m-all and the
    // return-c-alpha receipt); m-dave went to carol.
    expect((value['messages'] as Array<{ id: string }>).map(m => m.id))
      .toEqual(['m-deploy', 'm-all', 'return-c-alpha']);
    expect((value['proposals'] as Array<{ id: string }>).map(p => p.id)).toEqual(['p-1']);
    expect(value['coverage']).toEqual({
      messages: { matched: 3, omitted: 0 }, proposals: { matched: 1, omitted: 0 },
    });
  });

  it('narrows by sender, kind, repo and text like the CLI flags', async () => {
    const fromDave = payload(await callNativeTool(INBOX, { agent: 'bob', from: 'dave' }));
    expect(fromDave['messages']).toEqual([]);
    expect(fromDave['proposals']).toEqual([]);

    const proposalsOnly = payload(await callNativeTool(INBOX, { agent: 'bob', kind: 'proposal' }));
    expect(proposalsOnly['messages']).toEqual([]);
    expect((proposalsOnly['proposals'] as unknown[])).toHaveLength(1);

    const repo = payload(await callNativeTool(INBOX, { agent: 'bob', repo: 'ashlrai/other' }));
    expect(repo['messages']).toEqual([]);
    expect(repo['proposals']).toEqual([]);

    const needle = payload(await callNativeTool(INBOX, { agent: 'bob', contains: 'FREEZE' }));
    expect((needle['messages'] as Array<{ id: string }>).map(m => m.id)).toEqual(['m-all']);
  });

  it('reports an unknown ledger with null coverage, never an invented inbox', async () => {
    vi.mocked(coordination.readFleetBoard).mockImplementation(() => { throw new Error('x'); });
    const value = payload(await callNativeTool(INBOX, { agent: 'bob' }));
    expect(value).toMatchObject({
      state: 'unknown', messages: [], proposals: [],
      coverage: { messages: { matched: null, omitted: null }, proposals: { matched: null, omitted: null } },
    });
  });
});

describe('ashlr_fleet_coordination_claims', () => {
  it('returns live claims newest-first with honest coverage', async () => {
    const result = await callNativeTool(CLAIMS, {});
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      v: 1, source: 'coordination-ledger', state: 'known',
      coverage: { parsedTotal: 2, matched: 2, omitted: 0 },
    });
    const claims = value['claims'] as Array<{ id: string; expiresInSeconds: number | null }>;
    // Newest claimedAt first.
    expect(claims.map(c => c.id)).toEqual(['c-beta', 'c-alpha']);
    expect(claims[0]!.expiresInSeconds).not.toBeNull();
  });

  it('applies agent/repo/id filters before the page', async () => {
    const byAgent = payload(await callNativeTool(CLAIMS, { agent: 'alice' }));
    expect((byAgent['claims'] as Array<{ id: string }>).map(c => c.id)).toEqual(['c-alpha']);
    expect(byAgent['coverage']).toMatchObject({ matched: 1, omitted: 0 });

    const byClaim = payload(await callNativeTool(CLAIMS, { claim: 'c-beta' }));
    expect((byClaim['claims'] as Array<{ id: string }>).map(c => c.id)).toEqual(['c-beta']);

    const miss = payload(await callNativeTool(CLAIMS, { repo: 'ashlrai/phantom', contains: 'chore' }));
    expect(miss['claims']).toEqual([]);
    expect(miss['coverage']).toMatchObject({ matched: 0, omitted: 0 });
  });
});

describe('ashlr_fleet_coordination_returns', () => {
  it('parses RESULT receipts out of the ledger messages', async () => {
    const result = await callNativeTool(RETURNS, {});
    expect(result.isError).not.toBe(true);
    const value = payload(result);
    expect(value).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      v: 1, source: 'coordination-ledger', state: 'known',
    });
    const returns = value['returns'] as Array<Record<string, unknown>>;
    expect(returns).toHaveLength(1);
    expect(returns[0]).toMatchObject({
      claimId: 'c-alpha', repo: 'ashlrai/phantom', result: 'VERIFIED',
      evidenceKind: 'pr', pr: 42, head: 'abc1234', from: 'alice',
    });
  });

  it('filters receipts by claim, repo, verdict, sender and needle', async () => {
    expect((payload(await callNativeTool(RETURNS, { claim: 'c-alpha' }))['returns'] as unknown[])).toHaveLength(1);
    expect((payload(await callNativeTool(RETURNS, { claim: 'c-beta' }))['returns'] as unknown[])).toHaveLength(0);
    expect((payload(await callNativeTool(RETURNS, { result: 'BLOCKED' }))['returns'] as unknown[])).toHaveLength(0);
    expect((payload(await callNativeTool(RETURNS, { repo: 'ASHLRAI/PHANTOM' }))['returns'] as unknown[])).toHaveLength(1);
    expect((payload(await callNativeTool(RETURNS, { from: 'dave' }))['returns'] as unknown[])).toHaveLength(0);
    expect((payload(await callNativeTool(RETURNS, { contains: 'pr #42' }))['returns'] as unknown[])).toHaveLength(1);
  });
});

describe('coordination ledger shared adapter', () => {
  it('parses only the documented argument keys with the shared rules', () => {
    expect(parseFleetCoordinationBoardArgs({})).toEqual({});
    expect(parseFleetCoordinationBoardArgs({ agent: 'alice', repo: 'a/b', contains: 'x' }))
      .toEqual({ agent: 'alice', repo: 'a/b', contains: 'x' });
    for (const bad of [
      { root: '/tmp/fake' }, { cwd: '/tmp' }, { now: 1 }, { path: '/tmp/x' },
      { id: 'bad id' }, { repo: 'no-slash' }, { contains: '' }, { from: 5 },
    ]) expect(parseFleetCoordinationBoardArgs(bad)).toBeNull();

    expect(parseFleetCoordinationInboxArgs({ agent: 'bob' })).toEqual({ agent: 'bob', filter: {} });
    expect(parseFleetCoordinationInboxArgs({ agent: 'bob', kind: 'proposal', repo: 'a/b' }))
      .toEqual({ agent: 'bob', filter: { kind: 'proposal', repo: 'a/b' } });
    for (const bad of [
      {}, { agent: 'bad id' }, { agent: 'bob', kind: 'other' }, { agent: 'bob', root: '/x' },
    ]) expect(parseFleetCoordinationInboxArgs(bad)).toBeNull();

    expect(parseFleetCoordinationClaimsArgs({ agent: 'alice' }, now)).toEqual({ agent: 'alice' });
    expect(parseFleetCoordinationClaimsArgs({ claim: 'c-1' }, now)).toEqual({ id: 'c-1' });
    for (const bad of [{ root: '/x' }, { id: 'bad id' }, { repo: 'x' }, { since: 'never' }])
      expect(parseFleetCoordinationClaimsArgs(bad, now)).toBeNull();

    expect(parseFleetCoordinationReturnsArgs({ result: 'VERIFIED' })).toEqual({ result: 'VERIFIED' });
    for (const bad of [{ result: 'PASS' }, { root: '/x' }, { claim: 'bad id' }])
      expect(parseFleetCoordinationReturnsArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments on every handler', async () => {
    for (const handle of [handleCoordinationBoardTool, handleCoordinationClaimsTool, handleCoordinationReturnsTool]) {
      expect(await handle({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    }
    expect(await handleCoordinationInboxTool({})).toEqual({ error: 'invalid' });
    expect(await handleCoordinationInboxTool({ agent: 'bob', kind: 'x' })).toEqual({ error: 'invalid' });
  });

  it('serves the identical projection the fleet readers return, plus metadata', async () => {
    // Pin the clock so asOf/generatedAt/expiresInSeconds — all derived from
    // the read instant — compare equal between the two surfaces.
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const { generatedAt: _b, ...boardTool } = await handleCoordinationBoardTool({ agent: 'alice' }) as Record<string, unknown>;
      const { generatedAt: _f, ...boardFleet } = readFleetCoordinationBoard({ agent: 'alice' }) as unknown as Record<string, unknown>;
      expect(boardTool).toEqual({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none', ...boardFleet });

      const inboxTool = await handleCoordinationInboxTool({ agent: 'bob' }) as Record<string, unknown>;
      const { generatedAt: _i, ...inboxRest } = inboxTool;
      expect(inboxRest).toEqual({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        ...readFleetCoordinationInbox({ agent: 'bob', filter: {} }) });

      const claimsTool = await handleCoordinationClaimsTool({ agent: 'alice' }) as Record<string, unknown>;
      const { generatedAt: _c, ...claimsRest } = claimsTool;
      expect(claimsRest).toEqual({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        ...readFleetCoordinationClaims({ agent: 'alice' }, now) });

      const returnsTool = await handleCoordinationReturnsTool({ result: 'VERIFIED' }) as Record<string, unknown>;
      const { generatedAt: _r, ...returnsRest } = returnsTool;
      expect(returnsRest).toEqual({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        ...readFleetCoordinationReturns({ result: 'VERIFIED' }) });
    } finally {
      vi.useRealTimers();
    }
  });
});
