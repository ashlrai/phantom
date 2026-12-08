/**
 * ashlr_agent_bus_trail: the stigmergy trail-marker read over the native
 * MCP surface — the same `readTrailClaims` state-aware scan `phm trail
 * list` shares with the unified inbox's trail source, `agents bus work
 * mine`'s trail section and `agents bus status`'s trail probe, plus the
 * checkpoint slot read `phm trail resume` serves, so an MCP-connected
 * agent can answer "which trail claims are live, how fresh is each
 * heartbeat, what did the claimant record, and what does the saved
 * checkpoint say" without shelling out to `phm trail list|show|resume`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks/dirs and every malformed op/filter before any store
 * read, the KILL switch never gating a read, and the shared secret scrub
 * every native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME exactly as `phm` resolves it: markers land at the
 * derived `<ASHLR_HOME>/stigmergy` store `readTrailClaims` scans with no
 * dir override, written through the same `claimTrail`/`saveTrailCheckpoint`
 * verbs the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; no real ~/.ashlr is touched.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  claimTrail, saveTrailCheckpoint,
  type TrailAcquireResult, type TrailClaimsRead,
} from '../src/core/stigmergy.js';
import {
  parseAgentBusTrailArgs, readAgentBusTrail,
} from '../src/core/agents/bus-trail-mcp.js';
import type { AgentCheckpoint } from '../src/core/agent-checkpoint.js';

const NAME = 'ashlr_agent_bus_trail';

let home: string;
let trailRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-trail-mcp-'));
  // Mirror the claims fixture: ASHLR_HOME relocates the data root while
  // the policy authority (KILL sentinel) and config stay under
  // HOME/.ashlr — here the same directory, exactly as a default install
  // resolves it.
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

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

interface TrailClaimRow {
  claimKey: string; owner: string; status: string;
  leaseUntil: number; heartbeatAt: number; heartbeatAgeMs: number;
  jobId?: string; note?: string; worktree?: string; checkpoint?: string;
}
interface TrailPage {
  op: string; state: string; claims?: TrailClaimRow[]; claim?: TrailClaimRow | null;
  checkpoint?: AgentCheckpoint | null;
  unreadable: number; truncated: boolean; matched?: number; omitted?: number;
  owner?: { ref: string; identity: string | null; registry: string };
  excludeOwner?: { ref: string; identity: string | null; registry: string };
  schemaVersion: number; snapshotKind: string; authority: string; generatedAt: string;
}

/** One live marker through the real claim path — the same store write `phm trail claim` performs. */
function claim(key: string, owner: string, opts: {
  now?: number; leaseMs?: number; jobId?: string; note?: string; worktree?: string;
} = {}): TrailAcquireResult {
  const result = claimTrail({
    claimKey: key, owner, dir: trailRoot,
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.leaseMs === undefined ? {} : { leaseMs: opts.leaseMs }),
    ...(opts.jobId === undefined ? {} : { jobId: opts.jobId }),
    ...(opts.note === undefined ? {} : { note: opts.note }),
    ...(opts.worktree === undefined ? {} : { worktree: opts.worktree }),
  });
  expect(result.status).toBe('claimed');
  return result;
}

/** An already-expired marker: claimed far enough in the past that its lease lapsed before the read. */
function expiredClaim(key: string, owner: string): TrailAcquireResult {
  return claim(key, owner, { now: Date.now() - 3_600_000, leaseMs: 600_000 });
}

const CHECKPOINT = {
  version: 1,
  goal: 'finish the stalled refactor',
  done: ['mapped the claim overlap rules'],
  next: ['write the regression test', 'land the commit'],
  evidence: ['test/agent-bus-trail-mcp.test.ts green'],
  openQuestions: ['does the fleet server need the same read'],
};

describe('ashlr_agent_bus_trail registration', () => {
  it('is a read-class native tool with the op/claimKey/limit schema plus the list filter set', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['list', 'show', 'resume'] },
        claimKey: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 1024 },
        status: { type: 'string', enum: ['live', 'expired'] },
        since: { type: 'string' },
        before: { type: 'string' },
      },
    });
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties).sort())
      .toEqual(['before', 'claimKey', 'contains', 'excludeOwner', 'job', 'key', 'limit', 'op',
        'owner', 'repo', 'since', 'status']);
  });
});

describe('ashlr_agent_bus_trail argument gates', () => {
  it('refuses missing and unknown ops before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 'LIST' }, { op: 1 }, { op: null }, { op: ['list'] }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('enforces the per-op allowlist — claimKey on show/resume only, limit and the filter set on list only', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'list', claimKey: 'queue:x' },
      { op: 'show' }, { op: 'resume' },
      { op: 'show', claimKey: 'queue:x', limit: 5 },
      { op: 'resume', claimKey: 'queue:x', limit: 5 },
      // Every list filter is refused on show/resume — a single named
      // marker needs no narrowing.
      { op: 'show', claimKey: 'queue:x', status: 'live' },
      { op: 'resume', claimKey: 'queue:x', owner: 'agent-a' },
      { op: 'show', claimKey: 'queue:x', contains: 'note' },
      { op: 'resume', claimKey: 'queue:x', since: '1h' },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses malformed claim keys, limits, caller roots, dirs, clocks and unknown keys', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'show', claimKey: 'bogus' }, { op: 'show', claimKey: 'repo:not-a-repo' },
      { op: 'resume', claimKey: 'queue:' }, { op: 'show', claimKey: 'has space' },
      { op: 'show', claimKey: 5 }, { op: 'show', claimKey: null }, { op: 'show', claimKey: '' },
      { op: 'list', limit: 0 }, { op: 'list', limit: -1 }, { op: 'list', limit: 1.5 },
      { op: 'list', limit: '5' }, { op: 'list', limit: null }, { op: 'list', limit: 1025 },
      { op: 'list', claimKey: null },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'dir', 'coordRoot', 'agent', 'extra']) {
      const result = await callNativeTool(NAME, { op: 'list', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({ op: 'list' }) as unknown as TrailPage;
    expect(page.state).toBe('missing');
  });
});

describe('ashlr_agent_bus_trail list', () => {
  it('reports a verified-empty store on missing state — never an invented list', async () => {
    const page = await read({ op: 'list' }) as unknown as TrailPage;
    expect(page.state).toBe('missing');
    expect(page.claims).toEqual([]);
    expect(page.unreadable).toBe(0);
    expect(page.truncated).toBe(false);
    expect(page.op).toBe('list');
    expect(page.schemaVersion).toBe(1);
    expect(page.snapshotKind).toBe('local-persisted');
    expect(page.authority).toBe('none');
    expect(typeof page.generatedAt).toBe('string');
  });

  it('lists live and expired markers with the claimant-recorded fields', async () => {
    claim('repo:ashlr/phantom', 'agent-a', {
      jobId: 'job-123', note: 'picked up half the diff', worktree: join(home, 'wt'),
    });
    expiredClaim('queue:stalled', 'agent-b');
    const page = await read({ op: 'list' }) as unknown as TrailPage;
    expect(page.state).toBe('available');
    expect(page.claims).toHaveLength(2);
    // Live sorts ahead of expired — the readTrailClaims order `phm trail list` shares.
    expect(page.claims![0]!.status).toBe('live');
    expect(page.claims![1]!.status).toBe('expired');
    const live = page.claims![0]!;
    expect(live).toMatchObject({
      claimKey: 'repo:ashlr/phantom', owner: 'agent-a', status: 'live',
      jobId: 'job-123', note: 'picked up half the diff',
    });
    // The worktree round-trips as a string; the shared native scrub may
    // redact the absolute path's leading segments — the field's presence
    // is the contract, not byte fidelity.
    expect(typeof live.worktree).toBe('string');
    expect(live.worktree!.length).toBeGreaterThan(0);
    expect(live.leaseUntil).toBeGreaterThan(Date.now());
    expect(live.heartbeatAgeMs).toBeGreaterThanOrEqual(0);
    expect(page.claims![1]).toMatchObject({ claimKey: 'queue:stalled', owner: 'agent-b', status: 'expired' });
    // Marker views never carry the fencing token or its hash.
    expect(JSON.stringify(page)).not.toContain('tokenHash');
  });

  it('pages the store order under limit with honest matched/omitted', async () => {
    // Distinct heartbeat instants make the live-first/freshest-first order deterministic.
    const base = Date.now();
    claim('queue:one', 'agent-a', { now: base - 3000 });
    claim('queue:two', 'agent-b', { now: base - 2000 });
    claim('queue:three', 'agent-c', { now: base - 1000 });
    const page = await read({ op: 'list', limit: 2 }) as unknown as TrailPage;
    expect(page.claims).toHaveLength(2);
    expect(page.matched).toBe(3);
    expect(page.omitted).toBe(1);
    const full = await read({ op: 'list' }) as unknown as TrailPage;
    expect(full.claims).toHaveLength(3);
    expect(full.matched).toBeUndefined();
    expect(full.omitted).toBeUndefined();
    // Freshest heartbeat first — the readTrailClaims order `phm trail list` shares.
    expect(full.claims!.map(row => row.claimKey)).toEqual(['queue:three', 'queue:two', 'queue:one']);
    expect(page.claims!.map(row => row.claimKey)).toEqual(['queue:three', 'queue:two']);
  });

  it('reports unavailable — never an invented empty list — when the claims dir cannot be proven', async () => {
    mkdirSync(trailRoot, { recursive: true });
    // A regular file where the claims dir belongs fails the private-dir probe.
    writeFileSync(join(trailRoot, 'claims'), 'not a directory');
    const page = await read({ op: 'list' }) as unknown as TrailPage;
    expect(page.state).toBe('unavailable');
    expect(page.claims).toEqual([]);
    expect(page.unreadable).toBe(0);
    const shown = await read({ op: 'show', claimKey: 'queue:anything' }) as unknown as TrailPage;
    expect(shown.state).toBe('unavailable');
    expect(shown.claim).toBeNull();
  });

  it('counts damaged markers as unreadable while listing the clean ones', async () => {
    claim('queue:good', 'agent-a');
    mkdirSync(join(trailRoot, 'claims'), { recursive: true, mode: 0o700 });
    const ghost = createHash('sha256').update('queue:ghost', 'utf8').digest('hex');
    writeFileSync(join(trailRoot, 'claims', `${ghost}.json`), 'not json {');
    const page = await read({ op: 'list' }) as unknown as TrailPage;
    expect(page.state).toBe('available');
    expect(page.claims!.map(row => row.claimKey)).toEqual(['queue:good']);
    expect(page.unreadable).toBe(1);
    // The corrupt marker's own key answers a proven miss beside the count —
    // never a guessed view.
    const shown = await read({ op: 'show', claimKey: 'queue:ghost' }) as unknown as TrailPage;
    expect(shown.state).toBe('available');
    expect(shown.claim).toBeNull();
    expect(shown.unreadable).toBe(1);
  });

  it('applies the shared filter set over the real store — the same read `phm trail list` flags serve', async () => {
    // Non-overlapping keys only — claimTrail refuses live overlaps, so the
    // same-repo coverage rides the pr: key (which never overlaps repo:/path:).
    // Distinct claim instants fix the freshest-heartbeat-first order.
    const base = Date.now();
    claim('repo:ashlr/phantom', 'agent-a', { now: base - 1000, jobId: 'RQ-7', note: 'parser half done' });
    claim('pr:ashlr/phantom#42', 'agent-b', { now: base - 2000, note: 'docs refresh' });
    claim('path:other/repo:src/**', 'agent-b', { now: base - 3000 });
    claim('queue:job-9', 'agent-a', { now: base - 4000 });
    expiredClaim('queue:stalled', 'agent-b');
    const liveOrder = ['repo:ashlr/phantom', 'pr:ashlr/phantom#42', 'path:other/repo:src/**', 'queue:job-9'];

    const live = await read({ op: 'list', status: 'live' }) as unknown as TrailPage;
    expect(live.claims!.map(row => row.claimKey)).toEqual(liveOrder);
    const expired = await read({ op: 'list', status: 'expired' }) as unknown as TrailPage;
    expect(expired.claims!.map(row => row.claimKey)).toEqual(['queue:stalled']);

    const byJob = await read({ op: 'list', job: 'RQ-7' }) as unknown as TrailPage;
    expect(byJob.claims!.map(row => row.claimKey)).toEqual(['repo:ashlr/phantom']);
    const byKey = await read({ op: 'list', key: 'repo:ashlr/phantom' }) as unknown as TrailPage;
    expect(byKey.claims!.map(row => row.claimKey)).toEqual(['repo:ashlr/phantom']);
    const byRepo = await read({ op: 'list', repo: 'Ashlr/Phantom' }) as unknown as TrailPage;
    expect(byRepo.claims!.map(row => row.claimKey)).toEqual(['repo:ashlr/phantom', 'pr:ashlr/phantom#42']);
    const byContains = await read({ op: 'list', contains: 'PARSER' }) as unknown as TrailPage;
    expect(byContains.claims!.map(row => row.claimKey)).toEqual(['repo:ashlr/phantom']);
    // The [since, before) window on leaseUntil: a live marker's lease end is
    // in the future, the expired one's is hours past — each bound proves it.
    const since = await read({ op: 'list', since: '15m' }) as unknown as TrailPage;
    expect(since.claims!.map(row => row.claimKey)).toEqual(liveOrder);
    const before = await read({ op: 'list', before: String(Date.now()) }) as unknown as TrailPage;
    expect(before.claims!.map(row => row.claimKey)).toEqual(['queue:stalled']);
  });

  it('resolves owner filters through the identity registry and reports how each ref resolved', async () => {
    // The registry lives under the same ASHLR_HOME the read resolves —
    // registerAgentIdentity creates it with the private modes the gated
    // read requires.
    const fleet = join(home, '.ashlr', 'fleet');
    claim('repo:ashlr/phantom', 'atlas-work', { note: 'alias-owned marker' });
    claim('queue:job-9', 'agent-b');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-work'] }, { root: fleet }).status).toBe('created');

    const byHandle = await read({ op: 'list', owner: 'atlas' }) as unknown as TrailPage;
    expect(byHandle.claims!.map(row => row.claimKey)).toEqual(['repo:ashlr/phantom']);
    expect(byHandle.owner).toMatchObject({ ref: 'atlas', registry: 'available' });
    expect(byHandle.owner!.identity).not.toBeNull();
    const excluded = await read({ op: 'list', excludeOwner: 'atlas' }) as unknown as TrailPage;
    expect(excluded.claims!.map(row => row.claimKey)).toEqual(['queue:job-9']);
    expect(excluded.excludeOwner).toMatchObject({ ref: 'atlas', registry: 'available' });
    // An unresolvable ref keeps exact-label matching and says so.
    const literal = await read({ op: 'list', owner: 'agent-b' }) as unknown as TrailPage;
    expect(literal.claims!.map(row => row.claimKey)).toEqual(['queue:job-9']);
    expect(literal.owner).toMatchObject({ ref: 'agent-b', identity: null, registry: 'available' });
  });
});

describe('ashlr_agent_bus_trail show', () => {
  it('returns the named marker view and a proven null for absent keys', async () => {
    claim('repo:ashlr/phantom', 'agent-a', { note: 'halfway there' });
    const found = await read({ op: 'show', claimKey: 'repo:ashlr/phantom' }) as unknown as TrailPage;
    expect(found.state).toBe('available');
    expect(found.claim).toMatchObject({
      claimKey: 'repo:ashlr/phantom', owner: 'agent-a', status: 'live', note: 'halfway there',
    });
    const missing = await read({ op: 'show', claimKey: 'queue:never-claimed' }) as unknown as TrailPage;
    expect(missing.state).toBe('available');
    expect(missing.claim).toBeNull();
  });

  it('answers a proven null on a verified-absent store', async () => {
    const page = await read({ op: 'show', claimKey: 'queue:anything' }) as unknown as TrailPage;
    expect(page.state).toBe('missing');
    expect(page.claim).toBeNull();
  });
});

describe('ashlr_agent_bus_trail resume', () => {
  it('returns the marker view plus the parsed checkpoint its slot holds', async () => {
    const result = claim('queue:resume-me', 'agent-a');
    expect(result.status).toBe('claimed');
    if (result.status !== 'claimed') return;
    const source = join(home, 'handoff.json');
    writeFileSync(source, `${JSON.stringify(CHECKPOINT, null, 2)}\n`);
    const saved = await saveTrailCheckpoint({
      claimKey: 'queue:resume-me', token: result.token, source, dir: trailRoot,
    });
    expect(saved.status).toBe('saved');

    const page = await read({ op: 'resume', claimKey: 'queue:resume-me' }) as unknown as TrailPage;
    expect(page.state).toBe('available');
    expect(page.claim).toMatchObject({ claimKey: 'queue:resume-me', owner: 'agent-a', status: 'live' });
    expect(typeof page.claim!.checkpoint).toBe('string');
    expect(page.checkpoint).toMatchObject({
      version: 1, goal: 'finish the stalled refactor',
      done: ['mapped the claim overlap rules'],
      next: ['write the regression test', 'land the commit'],
      openQuestions: ['does the fleet server need the same read'],
    });
  });

  it('reports checkpoint null when the claim saved none, and nulls for an absent key', async () => {
    claim('queue:no-checkpoint', 'agent-a');
    const bare = await read({ op: 'resume', claimKey: 'queue:no-checkpoint' }) as unknown as TrailPage;
    expect(bare.claim).toMatchObject({ claimKey: 'queue:no-checkpoint', status: 'live' });
    expect(bare.claim!.checkpoint).toBeUndefined();
    expect(bare.checkpoint).toBeNull();
    const absent = await read({ op: 'resume', claimKey: 'queue:never-claimed' }) as unknown as TrailPage;
    expect(absent.claim).toBeNull();
    expect(absent.checkpoint).toBeNull();
  });
});

describe('readAgentBusTrail deps seams', () => {
  it('degrades a throwing list read to unavailable — never an invented empty set', async () => {
    const page = await readAgentBusTrail(
      { op: 'list' },
      { list: () => { throw new Error('boom'); } },
    );
    expect(page).toMatchObject({ op: 'list', state: 'unavailable', claims: [], unreadable: 0, truncated: false });
    const unavailable = await readAgentBusTrail(
      { op: 'list' },
      { list: () => ({ status: 'unavailable', asOf: new Date().toISOString() }) },
    );
    expect(unavailable).toMatchObject({ op: 'list', state: 'unavailable', claims: [], unreadable: 0, truncated: false });
    const invalid = await readAgentBusTrail(
      { op: 'list' },
      { list: () => ({ status: 'invalid', asOf: new Date().toISOString() }) },
    );
    expect(invalid).toEqual({ error: 'invalid' });
  });

  it('degrades a throwing checkpoint read to null — matching resumeTrail', async () => {
    const scan: TrailClaimsRead = {
      state: 'available', unreadable: 0, truncated: false,
      claims: [{
        claimKey: 'queue:x', owner: 'agent-a', status: 'live', leaseMs: 600_000,
        leaseUntil: Date.now() + 600_000, leaseRemainingMs: 600_000,
        heartbeatAt: Date.now(), heartbeatAgeMs: 0,
        checkpoint: '/tmp/slot.json', createdAt: Date.now(), updatedAt: Date.now(),
      }],
    };
    const page = await readAgentBusTrail(
      { op: 'resume', claimKey: 'queue:x' },
      { readTrail: () => scan, readCheckpoint: async () => { throw new Error('bad checkpoint'); } },
    );
    expect(page).toMatchObject({ op: 'resume', state: 'available', claim: { claimKey: 'queue:x' }, checkpoint: null });
  });
});

describe('parseAgentBusTrailArgs', () => {
  it('accepts exactly the contract keys per op', () => {
    expect(parseAgentBusTrailArgs({ op: 'list' })).toEqual({ op: 'list' });
    expect(parseAgentBusTrailArgs({ op: 'list', limit: 10 })).toEqual({ op: 'list', limit: 10 });
    expect(parseAgentBusTrailArgs({ op: 'show', claimKey: 'queue:x' })).toEqual({ op: 'show', claimKey: 'queue:x' });
    expect(parseAgentBusTrailArgs({ op: 'resume', claimKey: 'repo:a/b' })).toEqual({ op: 'resume', claimKey: 'repo:a/b' });
    expect(parseAgentBusTrailArgs({ op: 'list', claimKey: 'queue:x' })).toBeNull();
    expect(parseAgentBusTrailArgs({ op: 'show' })).toBeNull();
    expect(parseAgentBusTrailArgs({ op: 'show', claimKey: 'queue:x', limit: 2 })).toBeNull();
    expect(parseAgentBusTrailArgs({ op: 'bogus' })).toBeNull();
    expect(parseAgentBusTrailArgs({ op: 'list', dir: '/tmp' })).toBeNull();
  });

  it('accepts the list filter set, normalizing repo and resolving the time grammar', () => {
    expect(parseAgentBusTrailArgs({
      op: 'list', status: 'live', job: 'RQ-7', key: 'repo:ashlr/phantom',
      repo: 'Ashlr/Phantom', owner: 'agent:a', excludeOwner: 'agent:b',
      contains: 'parser half', since: '1h', before: '2026-01-01T00:00:00Z',
    })).toEqual({
      op: 'list', status: 'live', job: 'RQ-7', key: 'repo:ashlr/phantom',
      repo: 'ashlr/phantom', owner: 'agent:a', excludeOwner: 'agent:b',
      contains: 'parser half', since: expect.any(Number), before: expect.any(Number),
    });
    // Every filter is refused on show/resume — a named marker needs no narrowing.
    for (const filter of [
      { status: 'live' }, { job: 'RQ-7' }, { key: 'repo:a/b' }, { repo: 'a/b' },
      { owner: 'agent:a' }, { excludeOwner: 'agent:b' }, { contains: 'x' },
      { since: '1h' }, { before: '1h' },
    ]) {
      expect(parseAgentBusTrailArgs({ op: 'show', claimKey: 'queue:x', ...filter }), JSON.stringify(filter)).toBeNull();
      expect(parseAgentBusTrailArgs({ op: 'resume', claimKey: 'queue:x', ...filter }), JSON.stringify(filter)).toBeNull();
    }
  });

  it('refuses malformed filter values before any store read', () => {
    const bad: Record<string, unknown>[] = [
      { status: 'held' }, { status: 'LIVE' }, { status: 1 },
      { job: 'has space' }, { job: '' }, { job: 7 },
      { key: 'bogus' }, { key: 'repo:' }, { key: 3 },
      { repo: 'no-slash' }, { repo: 'a/b/c' }, { repo: 9 },
      { owner: 'has space' }, { owner: '' }, { excludeOwner: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
      { since: 'soon' }, { since: 3600 }, { since: null }, { before: 'later' }, { before: true },
    ];
    for (const args of bad) {
      expect(parseAgentBusTrailArgs({ op: 'list', ...args }), JSON.stringify(args)).toBeNull();
    }
  });
});
