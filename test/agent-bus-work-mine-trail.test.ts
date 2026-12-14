import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readBusWorkMineTrail } from '../src/core/agents/bus-work-mine-trail.js';
import { readBusWorkMine } from '../src/core/agents/bus-work-mine.js';
import { readBusWorkMineWithSeats } from '../src/core/agents/bus-work-mine-seats.js';
import type { BusWorkMineOptions } from '../src/core/agents/bus-work-mine.js';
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

function setup(at = T0): BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string } {
  const base = scratch('bus-work-mine-trail-');
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock };
}

function register(options: BusWorkMineOptions, ...handles: string[]): void {
  for (const handle of handles) expect(registerAgentIdentity({ handle }, options).status).toBe('created');
}

function claimId(claimKey: string): string {
  return createHash('sha256').update(claimKey, 'utf8').digest('hex');
}

interface MarkerSeed {
  claimKey: string;
  owner: string;
  leaseUntil: number;
  heartbeatAt: number;
  createdAt?: number;
  updatedAt?: number;
  leaseMs?: number;
  jobId?: string;
  note?: string;
  worktree?: string;
  checkpoint?: boolean;
}

/** Write one trail marker (and optional checkpoint slot) into a scratch trail dir. */
function writeMarker(trailDir: string, seed: MarkerSeed): void {
  const claimsDir = join(trailDir, 'claims');
  mkdirSync(claimsDir, { recursive: true });
  const record: TrailClaimRecord = {
    version: 1,
    claimKey: seed.claimKey,
    owner: seed.owner,
    tokenHash: randomBytes(32).toString('hex'),
    leaseMs: seed.leaseMs ?? 600_000,
    leaseUntil: seed.leaseUntil,
    heartbeatAt: seed.heartbeatAt,
    createdAt: seed.createdAt ?? seed.heartbeatAt,
    updatedAt: seed.updatedAt ?? seed.heartbeatAt,
  };
  if (seed.jobId !== undefined) record.jobId = seed.jobId;
  if (seed.note !== undefined) record.note = seed.note;
  if (seed.worktree !== undefined) record.worktree = seed.worktree;
  writeFileSync(join(claimsDir, `${claimId(seed.claimKey)}.json`), `${JSON.stringify(record)}\n`);
  if (seed.checkpoint === true) {
    const checkpointsDir = join(trailDir, 'checkpoints');
    mkdirSync(checkpointsDir, { recursive: true });
    writeFileSync(join(checkpointsDir, `${claimId(seed.claimKey)}.json`), '{"version":1}\n');
  }
}

/** A scratch trail dir plus the options seam pointing the section at it. */
function trailSetup(at = T0): { options: BusWorkMineOptions; trailDir: string } {
  const options = setup(at);
  const trailDir = join(scratch('bus-work-mine-trail-store-'), 'stigmergy');
  return { options: { ...options, trail: { dir: trailDir } }, trailDir };
}

describe('readBusWorkMineTrail', () => {
  it('lists expired markers for every owner, marks the agent’s own, and skips live markers', () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas', 'nova');
    // atlas's own stalled claim (older heartbeat), nova's stalled claim
    // (fresher heartbeat), and a still-live claim that must never list.
    writeMarker(trailDir, { claimKey: `path:${REPO}:src/atlas.ts`, owner: 'atlas', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 5_000 });
    writeMarker(trailDir, { claimKey: `repo:${REPO}`, owner: 'agent:nova', leaseUntil: T0 - 2_000, heartbeatAt: T0 - 3_000 });
    writeMarker(trailDir, { claimKey: `queue:job-9`, owner: 'atlas', leaseUntil: T0 + 600_000, heartbeatAt: T0 - 1_000 });
    const result = readBusWorkMineTrail('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.source).toBe('available');
    // Freshest heartbeat first; the live marker never lists.
    expect(result.items.map(item => item.claimKey)).toEqual([`repo:${REPO}`, `path:${REPO}:src/atlas.ts`]);
    expect(result.matched).toBe(2);
    const other = result.items[0]!;
    const own = result.items[1]!;
    expect(other.mine).toBe(false);
    expect(own.mine).toBe(true);
    expect(own.leaseUntil).toBe(T0 - 1_000);
    expect(own.heartbeatAgeMs).toBe(5_000);
    // Every listed marker names the pickup verb — evidence, never a grant.
    expect(other.act).toBe('trail-claim');
    expect(own.act).toBe('trail-claim');
  });

  it('reports checkpoint, jobId, note and worktree facts and applies the job/contains/id/since/before/from filters', () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas', 'nova');
    writeMarker(trailDir, {
      claimKey: `path:${REPO}:src/a.ts`, owner: 'atlas', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 5_000,
      jobId: 'RQ-7', note: 'resume the overlap fix', worktree: '/tmp/wt-a', checkpoint: true,
    });
    writeMarker(trailDir, {
      claimKey: `path:${REPO}:src/b.ts`, owner: 'nova', leaseUntil: T0 - 2_000, heartbeatAt: T0 - 6_000,
      jobId: 'RQ-8', note: 'unrelated docs', worktree: '/tmp/wt-b',
    });
    writeMarker(trailDir, {
      claimKey: `pr:${REPO}#123`, owner: 'atlas', leaseUntil: T0 - 3_000, heartbeatAt: T0 - 7_000,
    });

    const all = readBusWorkMineTrail('atlas', options);
    expect(all.status === 'ok' && all.matched).toBe(3);
    const withCheckpoint = all.status === 'ok' ? all.items.find(i => i.claimKey === `path:${REPO}:src/a.ts`) : undefined;
    expect(withCheckpoint).toMatchObject({ jobId: 'RQ-7', note: 'resume the overlap fix',
      worktree: '/tmp/wt-a', checkpoint: true, mine: true });
    const noCheckpoint = all.status === 'ok' ? all.items.find(i => i.claimKey === `pr:${REPO}#123`) : undefined;
    expect(noCheckpoint?.checkpoint).toBeUndefined();
    expect(noCheckpoint?.jobId).toBeUndefined();

    // --job keeps only markers whose agent-supplied jobId citation equals it.
    const job = readBusWorkMineTrail('atlas', { ...options, job: 'RQ-8' });
    expect(job.status === 'ok' && job.items.map(i => i.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);

    // --contains searches note/worktree, never claimKey/owner/jobId.
    const contains = readBusWorkMineTrail('atlas', { ...options, contains: 'OVERLAP' });
    expect(contains.status === 'ok' && contains.items.map(i => i.claimKey)).toEqual([`path:${REPO}:src/a.ts`]);
    const keyNeedle = readBusWorkMineTrail('atlas', { ...options, contains: 'src/b.ts' });
    expect(keyNeedle.status === 'ok' && keyNeedle.matched).toBe(0);

    // --id keeps the marker whose claimKey equals the value.
    const byId = readBusWorkMineTrail('atlas', { ...options, id: `pr:${REPO}#123` });
    expect(byId.status === 'ok' && byId.items.map(i => i.claimKey)).toEqual([`pr:${REPO}#123`]);

    // --since/--before bound leaseUntil on [since, before): a.ts (T0-1000)
    // and b.ts (T0-2000) fall inside, pr (T0-3000) is before the window.
    const window = readBusWorkMineTrail('atlas', { ...options, since: T0 - 2_500, before: T0 - 500 });
    expect(window.status === 'ok' && window.items.map(i => i.claimKey))
      .toEqual([`path:${REPO}:src/a.ts`, `path:${REPO}:src/b.ts`]);

    // --from keeps markers whose owner denotes the ref; --exclude-from drops them.
    const from = readBusWorkMineTrail('atlas', { ...options, from: 'nova' });
    expect(from.status === 'ok' && from.items.map(i => i.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    const exclude = readBusWorkMineTrail('atlas', { ...options, excludeFrom: 'nova' });
    expect(exclude.status === 'ok' && exclude.items.map(i => i.claimKey))
      .toEqual([`path:${REPO}:src/a.ts`, `pr:${REPO}#123`]);
  });

  it('keeps only markers whose claimKey scopes to the repo', () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas');
    // repo:/path:/pr: keys naming REPO all sit inside it; a queue: key and
    // a key naming another repo can never prove the scope.
    writeMarker(trailDir, { claimKey: `repo:${REPO}`, owner: 'atlas', leaseUntil: T0 - 1_000, heartbeatAt: T0 - 1_000 });
    writeMarker(trailDir, { claimKey: `path:${REPO}:src/a.ts`, owner: 'atlas', leaseUntil: T0 - 2_000, heartbeatAt: T0 - 2_000 });
    writeMarker(trailDir, { claimKey: `pr:${REPO}#123`, owner: 'nova', leaseUntil: T0 - 3_000, heartbeatAt: T0 - 3_000 });
    writeMarker(trailDir, { claimKey: 'queue:job-9', owner: 'atlas', leaseUntil: T0 - 4_000, heartbeatAt: T0 - 4_000 });
    writeMarker(trailDir, { claimKey: 'repo:other/project', owner: 'atlas', leaseUntil: T0 - 5_000, heartbeatAt: T0 - 5_000 });

    const all = readBusWorkMineTrail('atlas', options);
    expect(all.status === 'ok' && all.matched).toBe(5);

    const repod = readBusWorkMineTrail('atlas', { ...options, repo: REPO });
    expect(repod.status).toBe('ok');
    if (repod.status !== 'ok') throw new Error('unreachable');
    expect(repod.matched).toBe(3);
    expect(repod.items.map(item => item.claimKey).sort()).toEqual(
      [`path:${REPO}:src/a.ts`, `pr:${REPO}#123`, `repo:${REPO}`].sort());

    // The repo comparison is case-insensitive like every sibling --repo.
    const upper = readBusWorkMineTrail('atlas', { ...options, repo: REPO.toUpperCase() });
    expect(upper.status === 'ok' && upper.matched).toBe(3);

    // A repo nothing names — and the other repo's own marker under this
    // query — is an honest empty match.
    const other = readBusWorkMineTrail('atlas', { ...options, repo: 'other/project' });
    expect(other.status === 'ok' && other.items.map(item => item.claimKey)).toEqual(['repo:other/project']);
    const none = readBusWorkMineTrail('atlas', { ...options, repo: 'z/z' });
    expect(none.status === 'ok' && none.matched).toBe(0);
  });

  it('reports a missing store as source=missing and counts a corrupt marker as unreadable', () => {
    const options = setup();
    register(options, 'atlas');
    const missingDir = join(scratch('bus-work-mine-trail-none-'), 'stigmergy');
    const missing = readBusWorkMineTrail('atlas', { ...options, trail: { dir: missingDir } });
    expect(missing).toEqual({ status: 'ok', source: 'missing', matched: 0, items: [], truncated: false, unreadable: 0 });

    // A marker file that fails validation counts unreadable, never a crash.
    const badDir = join(scratch('bus-work-mine-trail-bad-'), 'stigmergy');
    mkdirSync(join(badDir, 'claims'), { recursive: true });
    writeFileSync(join(badDir, 'claims', `${'a'.repeat(64)}.json`), 'not json');
    const corrupt = readBusWorkMineTrail('atlas', { ...options, trail: { dir: badDir } });
    expect(corrupt.status).toBe('ok');
    if (corrupt.status !== 'ok') throw new Error('unreachable');
    expect(corrupt.unreadable).toBe(1);
    expect(corrupt.matched).toBe(0);
  });

  it('caps the listing at the display bound and marks truncated', () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas');
    for (let i = 0; i < 25; i += 1) {
      writeMarker(trailDir, { claimKey: `path:${REPO}:src/f${i}.ts`, owner: 'atlas',
        leaseUntil: T0 - i, heartbeatAt: T0 - i });
    }
    const result = readBusWorkMineTrail('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.matched).toBe(25);
    expect(result.items.length).toBe(20);
    expect(result.truncated).toBe(true);
  });
});

describe('readBusWorkMineWithSeats trail composition', () => {
  it('carries the trail section on the async digest and under includeSeats:false, absent on the sync read', async () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas');
    writeMarker(trailDir, { claimKey: `path:${REPO}:src/x.ts`, owner: 'atlas', leaseUntil: T0 - 500, heartbeatAt: T0 - 900 });

    const sync = readBusWorkMine('atlas', options);
    expect(sync.status).toBe('ok');
    if (sync.status === 'ok') expect(sync.trail).toBeUndefined();

    const full = await readBusWorkMineWithSeats('atlas', options);
    expect(full.status).toBe('ok');
    if (full.status !== 'ok') throw new Error('unreachable');
    expect(full.trail?.status).toBe('ok');
    if (full.trail?.status === 'ok') {
      expect(full.trail.matched).toBe(1);
      expect(full.trail.items[0]?.claimKey).toBe(`path:${REPO}:src/x.ts`);
    }

    const noSeats = await readBusWorkMineWithSeats('atlas', { ...options, includeSeats: false });
    expect(noSeats.status).toBe('ok');
    if (noSeats.status !== 'ok') throw new Error('unreachable');
    expect(noSeats.seats).toBeUndefined();
    expect(noSeats.trail?.status).toBe('ok');
  });

  it('pins every section to the digest’s first clock sample, so a lease boundary mid-read cannot split verdicts', async () => {
    const { options, trailDir } = trailSetup();
    register(options, 'atlas');
    // The clock advances 100s on every sample — the shape Date.now takes
    // across a slow digest. The marker's lease outlives the first sample
    // (T0+100_000) but not the trail section's own later sample
    // (T0+500_000 pre-fix): per-section sampling would list it as expired
    // pending work while the synchronous sections still saw it live.
    let calls = 0;
    const drifting: BusWorkMineOptions = {
      ...options,
      now: () => { calls += 1; return T0 + calls * 100_000; },
    };
    writeMarker(trailDir, { claimKey: `path:${REPO}:src/drift.ts`, owner: 'atlas',
      leaseUntil: T0 + 250_000, heartbeatAt: T0 - 1_000 });

    const result = await readBusWorkMineWithSeats('atlas', drifting);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.asOf).toBe(new Date(T0 + 100_000).toISOString());
    // options.now is sampled exactly once for the whole digest.
    expect(calls).toBe(1);
    expect(result.trail?.status).toBe('ok');
    if (result.trail?.status === 'ok') {
      expect(result.trail.matched).toBe(0);
      expect(result.trail.items).toEqual([]);
    }
  });
});
