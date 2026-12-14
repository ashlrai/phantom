/**
 * ashlr_agent_bus_trail_write: the stigmergy trail claim lifecycle over
 * the native MCP surface — the same `claimTrail`/`beatTrail`/
 * `releaseTrail` verbs `phm trail claim|beat|release` run, so an
 * MCP-connected agent can hold an environment claim — acquire the
 * marker, heartbeat it and settle it — without shelling out to `phm`,
 * where `ashlr_agent_bus_trail` only reads the markers back and
 * `ashlr_agent_bus_claim` covers the bus-envelope claim table, a
 * different store.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict per-op key allowlist that refuses caller
 * roots/dirs/coordRoots/clocks/checkpoint-source paths and every
 * malformed op/field before any store write, the KILL switch refusing
 * every op, and the shared secret scrub that redacts the fencing token
 * in transit — while `handleAgentBusTrailWriteTool` called directly
 * proves the honest lifecycle the scrubbed wire cannot carry: the
 * acquire mints a real token the caller then beats and releases with,
 * exactly the custody the CLI keeps. The store resolves server-side at
 * the hermetic `<ASHLR_HOME>/stigmergy` + `<ASHLR_HOME>/fleet`
 * coordination roots `phm trail` derives, written through the same core
 * verbs the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; no real ~/.ashlr is touched.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  claimTrail, readTrailClaims, showTrailClaim,
} from '../src/core/stigmergy.js';
import { handleAgentBusTrailWriteTool } from '../src/core/agents/bus-trail-write-mcp.js';

const NAME = 'ashlr_agent_bus_trail_write';
const KEY = 'repo:ashlr/phantom';
const KEY2 = 'queue:job-9';
const TOKEN_RE = /^[a-f0-9]{64}$/;

let home: string;
let trailRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-trail-write-mcp-'));
  // Mirror the read fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) and config stay under HOME/.ashlr —
  // here the same directory, exactly as a default install resolves it.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  trailRoot = join(home, '.ashlr', 'stigmergy');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;
const adapter = (args: Record<string, unknown>) =>
  handleAgentBusTrailWriteTool(args) as Promise<Record<string, unknown>>;

interface TrailClaimRow {
  claimKey: string; owner: string; status: string;
  leaseUntil: number; heartbeatAt: number; heartbeatAgeMs: number;
  jobId?: string; note?: string; worktree?: string; checkpoint?: string;
}
interface WritePage {
  schema: string; op: string; status?: string; token?: string;
  claim?: TrailClaimRow | null; claimKey?: string; outcome?: string;
  holder?: { owner: string; claimKey: string; leaseUntil: number } | TrailClaimRow;
  source?: string; reason?: string; error?: string;
}

describe('ashlr_agent_bus_trail_write registration', () => {
  it('is an append-class native tool with the claim/beat/release op enum', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: { op: { type: 'string', enum: ['claim', 'beat', 'release'] } },
    });
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties).sort())
      .toEqual(['claimKey', 'jobId', 'leaseMs', 'note', 'op', 'outcome', 'owner', 'token', 'worktree']);
  });
});

describe('ashlr_agent_bus_trail_write argument gates', () => {
  it('refuses a missing or unknown op before any store write', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 'CLAIM' }, { op: 1 }, { op: null }, { op: ['claim'] }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('enforces the per-op allowlist — token/outcome/leaseMs/note scoped to their verbs', async () => {
    const bad: Record<string, unknown>[] = [
      // claim takes owner/jobId/note/worktree/leaseMs, never token or outcome.
      { op: 'claim', claimKey: KEY, owner: 'a', token: 'a'.repeat(64) },
      { op: 'claim', claimKey: KEY, owner: 'a', outcome: 'released' },
      // beat takes token/note/leaseMs, never owner/jobId/worktree/outcome.
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(64), owner: 'a' },
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(64), outcome: 'released' },
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(64), worktree: '/tmp/x' },
      // release takes token/outcome, never owner/jobId/note/leaseMs/worktree.
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64), owner: 'a' },
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64), note: 'x' },
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64), leaseMs: 1000 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, dirs, coordRoots, clocks, checkpoint sources and unknown keys', async () => {
    for (const op of ['claim', 'beat', 'release']) {
      for (const key of ['root', 'dir', 'coordRoot', 'now', 'cwd', 'home', 'source', 'checkpoint', 'extra']) {
        const result = await callNativeTool(NAME, { op, claimKey: KEY, [key]: '/tmp/evil' });
        expect(result.isError, `${op} ${key}`).toBe(true);
      }
    }
  });

  it('refuses malformed claim keys, tokens, owners, enums and lease lengths', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'claim', claimKey: 'bogus', owner: 'a' },
      { op: 'claim', claimKey: 'repo:not-a-repo', owner: 'a' },
      { op: 'claim', claimKey: 'queue:', owner: 'a' },
      { op: 'claim', claimKey: 'has space', owner: 'a' },
      { op: 'claim', claimKey: 5, owner: 'a' },
      { op: 'claim', claimKey: '', owner: 'a' },
      { op: 'beat', claimKey: KEY, token: 'not-hex' },
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(63) },
      { op: 'beat', claimKey: KEY, token: 'A'.repeat(64) },
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(64), leaseMs: 1.5 },
      { op: 'claim', claimKey: KEY, owner: 'a', leaseMs: 'soon' },
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64), outcome: 'bogus' },
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64), outcome: 1 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('requires owner on claim when PHM_AGENT_ID is unset, and token on beat/release', async () => {
    expect((await callNativeTool(NAME, { op: 'claim', claimKey: KEY })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'beat', claimKey: KEY })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'release', claimKey: KEY })).isError).toBe(true);
    // PHM_AGENT_ID supplies the owner when the argument is absent.
    vi.stubEnv('PHM_AGENT_ID', 'agent-self');
    const claimed = payload(await callNativeTool(NAME, { op: 'claim', claimKey: KEY2 }));
    expect(claimed.status).toBe('claimed');
    expect((claimed.claim as TrailClaimRow).owner).toBe('agent-self');
  });

  it('is refused on every op while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      { op: 'claim', claimKey: KEY, owner: 'a' },
      { op: 'beat', claimKey: KEY, token: 'a'.repeat(64) },
      { op: 'release', claimKey: KEY, token: 'a'.repeat(64) },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_trail_write claim', () => {
  it('acquires a marker the read surface then lists, token scrubbed in transit', async () => {
    const result = await callNativeTool(NAME, {
      op: 'claim', claimKey: KEY, owner: 'agent-a',
      jobId: 'job-1', note: 'holding the refactor', worktree: join(home, 'wt'), leaseMs: 600_000,
    });
    expect(result.isError).not.toBe(true);
    const page = payload(result) as unknown as WritePage;
    expect(page.schema).toBe('agent-bus.trail-write.v1');
    expect(page.op).toBe('claim');
    expect(page.status).toBe('claimed');
    // The fencing token is secret-shaped: the shared scrub redacts it over
    // MCP exactly as it does for ashlr_agent_bus_claim's acquire.
    expect(page.token).toBe('[REDACTED]');
    const claim = page.claim as TrailClaimRow;
    expect(claim.claimKey).toBe(KEY);
    expect(claim.owner).toBe('agent-a');
    expect(claim.status).toBe('live');
    expect(claim.jobId).toBe('job-1');
    expect(claim.note).toBe('holding the refactor');
    // The absolute worktree path's home prefix is scrubbed in transit like
    // every native result; the marker itself stores it verbatim.
    expect(typeof claim.worktree).toBe('string');
    // The marker landed in the same store `phm trail list` reads.
    const view = showTrailClaim({ claimKey: KEY, dir: trailRoot });
    expect(view?.owner).toBe('agent-a');
    expect(view?.status).toBe('live');
    expect(view?.worktree).toBe(join(home, 'wt'));
  });

  it('reports a live conflict against a second claim on the same key', async () => {
    const first = payload(await callNativeTool(NAME, { op: 'claim', claimKey: KEY, owner: 'agent-a' }));
    expect(first.status).toBe('claimed');
    const second = await callNativeTool(NAME, { op: 'claim', claimKey: KEY, owner: 'agent-b' });
    const page = payload(second) as unknown as WritePage;
    expect(second.isError).toBe(true);
    expect(page.status).toBe('conflict');
    expect(page.error).toBe('conflict');
    expect((page.holder as TrailClaimRow).owner).toBe('agent-a');
  });

  it('conflicts against a live marker another claimant already holds', async () => {
    // A marker seeded through the same core verb the CLI uses blocks a
    // fresh MCP acquire on the same key — the store's own overlap rule.
    const seeded = claimTrail({ claimKey: KEY2, owner: 'agent-x', dir: trailRoot });
    expect(seeded.status).toBe('claimed');
    const page = payload(await callNativeTool(NAME, { op: 'claim', claimKey: KEY2, owner: 'agent-y' })) as unknown as WritePage;
    expect(page.status).toBe('conflict');
    expect(page.error).toBe('conflict');
  });
});

describe('ashlr_agent_bus_trail_write lifecycle (unscrubbed handler)', () => {
  it('claim → beat → release drives the full marker lifecycle', async () => {
    const claimed = await adapter({ op: 'claim', claimKey: KEY, owner: 'agent-a', note: 'first' });
    expect(claimed.status).toBe('claimed');
    const token = claimed.token as string;
    expect(token).toMatch(TOKEN_RE);

    const beaten = await adapter({ op: 'beat', claimKey: KEY, token, note: 'still here' });
    expect(beaten.status).toBe('ok');
    expect((beaten.claim as TrailClaimRow).note).toBe('still here');
    expect((beaten.claim as TrailClaimRow).status).toBe('live');

    const released = await adapter({ op: 'release', claimKey: KEY, token, outcome: 'completed' });
    expect(released.status).toBe('released');
    expect(released.outcome).toBe('completed');
    expect(released.claimKey).toBe(KEY);
    // The marker evaporated; the store no longer lists a live claim.
    expect(showTrailClaim({ claimKey: KEY, dir: trailRoot })).toBeUndefined();
    const scan = readTrailClaims({ dir: trailRoot });
    expect(scan.claims.find(c => c.claimKey === KEY)).toBeUndefined();
  });

  it('beat and release refuse a wrong token and an unknown claim honestly', async () => {
    const claimed = await adapter({ op: 'claim', claimKey: KEY, owner: 'agent-a' });
    const token = claimed.token as string;
    const wrong = 'b'.repeat(64);
    expect(await adapter({ op: 'beat', claimKey: KEY, token: wrong }))
      .toMatchObject({ status: 'refused', reason: 'bad-token', error: 'bad-token' });
    expect(await adapter({ op: 'release', claimKey: KEY, token: wrong }))
      .toMatchObject({ status: 'refused', reason: 'bad-token', error: 'bad-token' });
    expect(await adapter({ op: 'beat', claimKey: KEY2, token }))
      .toMatchObject({ status: 'refused', reason: 'unknown-claim', error: 'unknown-claim' });
    // The real token still beats — a refused attempt never disturbed the claim.
    expect((await adapter({ op: 'beat', claimKey: KEY, token })).status).toBe('ok');
  });

  it('release with no outcome settles released and frees the key for a new claim', async () => {
    const first = await adapter({ op: 'claim', claimKey: KEY, owner: 'agent-a' });
    const released = await adapter({ op: 'release', claimKey: KEY, token: first.token as string });
    expect(released).toMatchObject({ status: 'released', outcome: 'released' });
    const second = await adapter({ op: 'claim', claimKey: KEY, owner: 'agent-b' });
    expect(second.status).toBe('claimed');
  });
});
