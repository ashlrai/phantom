/**
 * listTrailClaimsFiltered: the shared filtered read `phm trail list` and
 * `ashlr_agent_bus_trail` (`op: 'list'`) both serve — the state-aware
 * `readTrailClaims` scan plus the bus read filter vocabulary every
 * sibling claim/work read already applies.
 *
 * Covered: the missing/available/unavailable store honesty (a verified-
 * absent claims dir is a proven empty set, a dir that fails the private-
 * storage gate or cannot be listed is `unavailable`, never an invented
 * empty list), the live-first freshest-heartbeat order preserved under
 * every filter, each filter's honest semantics — `status`, `job`
 * citation, `key` claim-key overlap, `repo` scope, `owner`/`excludeOwner`
 * identity-label resolution, `contains` over the rendered text fields,
 * `since`/`before` on `leaseUntil` and the `limit` matched/omitted page —
 * the `unreadable`/`truncated` coverage qualifiers, and `invalid` on
 * malformed filter values before any store read.
 *
 * Hermintent: every store is a mkdtemp scratch root — markers land as
 * raw `TrailClaimRecord` files under `<dir>/claims`, the identity
 * registry under `<root>/agent-identities` through
 * `registerAgentIdentity`; no real ~/.ashlr is touched.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  listTrailClaimsFiltered, TRAIL_CLAIMS_LIST_LIMIT_MAX,
  type TrailClaimsListResult,
} from '../src/core/agents/trail-claims-list.js';
import type { TrailClaimRecord } from '../src/core/stigmergy.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const T0 = 1_700_000_000_000;
const REPO = 'ashlrai/phantom';

function claimId(claimKey: string): string {
  return createHash('sha256').update(claimKey, 'utf8').digest('hex');
}

interface MarkerSeed {
  claimKey: string;
  owner: string;
  leaseUntil: number;
  heartbeatAt: number;
  leaseMs?: number;
  jobId?: string;
  note?: string;
  worktree?: string;
  checkpoint?: boolean;
}

/** Write one trail marker (and optional checkpoint slot) into a scratch trail dir. */
function writeMarker(trailDir: string, seed: MarkerSeed): void {
  const claimsDir = join(trailDir, 'claims');
  mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
  const record: TrailClaimRecord = {
    version: 1,
    claimKey: seed.claimKey,
    owner: seed.owner,
    tokenHash: randomBytes(32).toString('hex'),
    leaseMs: seed.leaseMs ?? 600_000,
    leaseUntil: seed.leaseUntil,
    heartbeatAt: seed.heartbeatAt,
    createdAt: seed.heartbeatAt,
    updatedAt: seed.heartbeatAt,
  };
  if (seed.jobId !== undefined) record.jobId = seed.jobId;
  if (seed.note !== undefined) record.note = seed.note;
  if (seed.worktree !== undefined) record.worktree = seed.worktree;
  writeFileSync(join(claimsDir, `${claimId(seed.claimKey)}.json`), `${JSON.stringify(record)}\n`);
  if (seed.checkpoint === true) {
    const checkpointsDir = join(trailDir, 'checkpoints');
    mkdirSync(checkpointsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(checkpointsDir, `${claimId(seed.claimKey)}.json`), '{"version":1}\n');
  }
}

function setup(): { trailDir: string; root: string; base: string } {
  const base = scratch('trail-claims-list-');
  return { trailDir: join(base, 'stigmergy'), root: join(base, 'fleet'), base };
}

function list(options: Parameters<typeof listTrailClaimsFiltered>[0] = {}): TrailClaimsListResult {
  return listTrailClaimsFiltered(options);
}

function ok(result: TrailClaimsListResult) {
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result;
}

describe('listTrailClaimsFiltered store states', () => {
  it('reports a verified-empty set on a missing claims dir — never an undecidable miss', () => {
    const { trailDir, root } = setup();
    const result = ok(list({ dir: trailDir, root, now: T0 }));
    expect(result.state).toBe('missing');
    expect(result.claims).toEqual([]);
    expect(result.unreadable).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it('reports unavailable — never an invented empty list — when the claims dir cannot be proven', () => {
    const { trailDir, root } = setup();
    mkdirSync(trailDir, { recursive: true });
    // A regular file where the claims dir belongs fails the private-dir probe.
    writeFileSync(join(trailDir, 'claims'), 'not a directory');
    expect(list({ dir: trailDir, root, now: T0 })).toEqual({ status: 'unavailable', asOf: expect.any(String) });
  });

  it('keeps the readTrailClaims order — live first, freshest heartbeat first — and reports coverage qualifiers', () => {
    const { trailDir, root } = setup();
    writeMarker(trailDir, { claimKey: `queue:old`, owner: 'a', leaseUntil: T0 + 500_000, heartbeatAt: T0 - 9_000 });
    writeMarker(trailDir, { claimKey: `queue:fresh`, owner: 'b', leaseUntil: T0 + 500_000, heartbeatAt: T0 - 1_000 });
    writeMarker(trailDir, { claimKey: `queue:stalled`, owner: 'c', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 5_000 });
    const claimsDir = join(trailDir, 'claims');
    const ghost = createHash('sha256').update('queue:ghost', 'utf8').digest('hex');
    writeFileSync(join(claimsDir, `${ghost}.json`), 'not json {');
    const result = ok(list({ dir: trailDir, root, now: T0 }));
    expect(result.state).toBe('available');
    expect(result.claims.map(claim => claim.claimKey)).toEqual(['queue:fresh', 'queue:old', 'queue:stalled']);
    expect(result.claims.map(claim => claim.status)).toEqual(['live', 'live', 'expired']);
    expect(result.unreadable).toBe(1);
    expect(result.truncated).toBe(false);
  });
});

describe('listTrailClaimsFiltered status/job/key/repo filters', () => {
  function seeded() {
    const ctx = setup();
    writeMarker(ctx.trailDir, {
      claimKey: `repo:${REPO}`, owner: 'atlas', leaseUntil: T0 + 500_000, heartbeatAt: T0 - 1_000,
      jobId: 'RQ-1', note: 'live repo claim', worktree: '/tmp/wt-a',
    });
    writeMarker(ctx.trailDir, {
      claimKey: `path:${REPO}:src/bus.ts`, owner: 'nova', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 2_000,
      jobId: 'RQ-2', note: 'stalled path claim', checkpoint: true,
    });
    writeMarker(ctx.trailDir, {
      claimKey: 'queue:job-9', owner: 'atlas', leaseUntil: T0 + 500_000, heartbeatAt: T0 - 3_000,
    });
    writeMarker(ctx.trailDir, {
      claimKey: 'pr:ashlrai/phantom#42', owner: 'nova', leaseUntil: T0 - 2_000, heartbeatAt: T0 - 4_000,
      jobId: 'RQ-2',
    });
    return ctx;
  }

  it('filters by lifecycle status', () => {
    const { trailDir, root } = seeded();
    const live = ok(list({ dir: trailDir, root, now: T0, status: 'live' }));
    expect(live.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, 'queue:job-9']);
    const expired = ok(list({ dir: trailDir, root, now: T0, status: 'expired' }));
    expect(expired.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/bus.ts`, 'pr:ashlrai/phantom#42']);
  });

  it('filters by the jobId citation — a marker naming none never matches', () => {
    const { trailDir, root } = seeded();
    const result = ok(list({ dir: trailDir, root, now: T0, job: 'RQ-2' }));
    expect(result.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/bus.ts`, 'pr:ashlrai/phantom#42']);
    const none = ok(list({ dir: trailDir, root, now: T0, job: 'RQ-404' }));
    expect(none.claims).toEqual([]);
  });

  it('filters by claim-key overlap — repo covers repo+path in that repo, queue matches itself only', () => {
    const { trailDir, root } = seeded();
    const repoScope = ok(list({ dir: trailDir, root, now: T0, key: `repo:${REPO}` }));
    expect(repoScope.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, `path:${REPO}:src/bus.ts`]);
    const pathScope = ok(list({ dir: trailDir, root, now: T0, key: `path:${REPO}:src/**` }));
    expect(pathScope.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, `path:${REPO}:src/bus.ts`]);
    const queueScope = ok(list({ dir: trailDir, root, now: T0, key: 'queue:job-9' }));
    expect(queueScope.claims.map(claim => claim.claimKey)).toEqual(['queue:job-9']);
    const prScope = ok(list({ dir: trailDir, root, now: T0, key: 'pr:ashlrai/phantom#42' }));
    expect(prScope.claims.map(claim => claim.claimKey)).toEqual(['pr:ashlrai/phantom#42']);
  });

  it('filters by repo slug — repo/path/pr keys in that repo match, queue keys never do', () => {
    const { trailDir, root } = seeded();
    const result = ok(list({ dir: trailDir, root, now: T0, repo: 'AshlrAI/Phantom' }));
    expect(result.claims.map(claim => claim.claimKey)).toEqual([
      `repo:${REPO}`, `path:${REPO}:src/bus.ts`, 'pr:ashlrai/phantom#42',
    ]);
    const other = ok(list({ dir: trailDir, root, now: T0, repo: 'ashlrai/other' }));
    expect(other.claims).toEqual([]);
  });
});

describe('listTrailClaimsFiltered owner/contains/time/limit filters', () => {
  function seeded() {
    const ctx = setup();
    writeMarker(ctx.trailDir, {
      claimKey: `repo:${REPO}`, owner: 'atlas-work', leaseUntil: T0 + 500_000, heartbeatAt: T0 - 1_000,
      jobId: 'RQ-1', note: 'parser half done', worktree: '/tmp/wt-a',
    });
    writeMarker(ctx.trailDir, {
      claimKey: `path:${REPO}:src/b.ts`, owner: 'nova', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 2_000,
      note: 'docs refresh', worktree: '/tmp/wt-b',
    });
    writeMarker(ctx.trailDir, {
      claimKey: 'queue:job-9', owner: 'atlas-work', leaseUntil: T0 + 100_000, heartbeatAt: T0 - 3_000,
    });
    return ctx;
  }

  it('matches owner by exact label when the registry cannot resolve the ref', () => {
    const { trailDir, root } = seeded();
    const result = ok(list({ dir: trailDir, root, now: T0, owner: 'atlas-work' }));
    expect(result.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, 'queue:job-9']);
    expect(result.owner).toEqual({ ref: 'atlas-work', identity: null, registry: 'missing' });
    const excluded = ok(list({ dir: trailDir, root, now: T0, excludeOwner: 'atlas-work' }));
    expect(excluded.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    expect(excluded.excludeOwner).toEqual({ ref: 'atlas-work', identity: null, registry: 'missing' });
  });

  it('widens owner matching across an identity\'s labels through the registry', () => {
    const { trailDir, root } = seeded();
    // The marker owner 'atlas-work' is an alias of handle 'atlas': filtering
    // by the handle matches the alias-owned marker only when the registry
    // resolves both refs to the same identity.
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-work'] }, { root }).status).toBe('created');
    const result = ok(list({ dir: trailDir, root, now: T0, owner: 'atlas' }));
    expect(result.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, 'queue:job-9']);
    expect(result.owner?.identity).not.toBeNull();
    expect(result.owner?.registry).toBe('available');
    // The alias ref itself resolves to the same identity — same match set.
    const alias = ok(list({ dir: trailDir, root, now: T0, owner: 'atlas-work' }));
    expect(alias.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, 'queue:job-9']);
    expect(alias.owner?.identity).toBe(result.owner?.identity);
    // A ref nothing resolves keeps exact-label matching — 'ghost' is no
    // handle, alias, id or agent: address, so only a literal 'ghost' owner matches.
    const ghost = ok(list({ dir: trailDir, root, now: T0, owner: 'ghost' }));
    expect(ghost.claims).toEqual([]);
    expect(ghost.owner).toEqual({ ref: 'ghost', identity: null, registry: 'available' });
  });

  it('searches the rendered text fields — note, worktree, claimKey, owner — case-insensitively', () => {
    const { trailDir, root } = seeded();
    const byNote = ok(list({ dir: trailDir, root, now: T0, contains: 'PARSER' }));
    expect(byNote.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`]);
    const byWorktree = ok(list({ dir: trailDir, root, now: T0, contains: 'wt-b' }));
    expect(byWorktree.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    const byKey = ok(list({ dir: trailDir, root, now: T0, contains: 'queue:job' }));
    expect(byKey.claims.map(claim => claim.claimKey)).toEqual(['queue:job-9']);
    const byOwner = ok(list({ dir: trailDir, root, now: T0, contains: 'nova' }));
    expect(byOwner.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    const none = ok(list({ dir: trailDir, root, now: T0, contains: 'absent-text' }));
    expect(none.claims).toEqual([]);
  });

  it('bounds leaseUntil on the shared [since, before) window', () => {
    const { trailDir, root } = seeded();
    // leaseUntil values: repo claim T0+500_000, path claim T0-1_000, queue claim T0+100_000.
    const recent = ok(list({ dir: trailDir, root, now: T0, since: T0 }));
    expect(recent.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`, 'queue:job-9']);
    const window = ok(list({ dir: trailDir, root, now: T0, since: T0 - 2_000, before: T0 + 200_000 }));
    // leaseUntil T0-1_000 (path claim) and T0+100_000 (queue claim) land in
    // the window; the repo claim's T0+500_000 lease end is past `before`.
    // Live markers still sort ahead of expired ones inside the window.
    expect(window.claims.map(claim => claim.claimKey)).toEqual(['queue:job-9', `path:${REPO}:src/b.ts`]);
    const beforeOnly = ok(list({ dir: trailDir, root, now: T0, before: T0 }));
    expect(beforeOnly.claims.map(claim => claim.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
  });

  it('pages the filtered list under limit with honest matched/omitted', () => {
    const { trailDir, root } = seeded();
    const page = ok(list({ dir: trailDir, root, now: T0, status: 'live', limit: 1 }));
    expect(page.claims.map(claim => claim.claimKey)).toEqual([`repo:${REPO}`]);
    expect(page.matched).toBe(2);
    expect(page.omitted).toBe(1);
    const full = ok(list({ dir: trailDir, root, now: T0, status: 'live' }));
    expect(full.matched).toBeUndefined();
    expect(full.omitted).toBeUndefined();
    // The bound is the store's own scan cap.
    expect(TRAIL_CLAIMS_LIST_LIMIT_MAX).toBe(1024);
  });
});

describe('listTrailClaimsFiltered invalid arguments', () => {
  it('rejects malformed filter values before any store read', () => {
    const { trailDir, root } = setup();
    const bad: Parameters<typeof listTrailClaimsFiltered>[0][] = [
      { status: 'held' }, { status: 'LIVE' },
      { job: 'has space' }, { job: '' },
      { key: 'not-a-key' }, { key: 'repo:' },
      { repo: 'no-slash' }, { repo: 'a/b/c' },
      { owner: 'has space' }, { excludeOwner: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 as unknown as string },
      { since: -1 }, { since: 1.5 }, { since: 'soon' as unknown as number },
      { before: -5 },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' as unknown as number }, { limit: TRAIL_CLAIMS_LIST_LIMIT_MAX + 1 },
    ];
    for (const options of bad) {
      expect(list({ dir: trailDir, root, now: T0, ...options }).status, JSON.stringify(options)).toBe('invalid');
    }
  });
});
