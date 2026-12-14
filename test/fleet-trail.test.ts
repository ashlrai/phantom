import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { trailDir, type TrailClaimRecord } from '../src/core/stigmergy.js';
import { cmdFleetTrail } from '../src/cli/fleet-trail.js';
import { cmdTrail } from '../src/cli/trail.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const REPO = 'ashlrai/phantom';

let base: string, fleetRoot: string, storeDir: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-trail-'));
  fleetRoot = join(base, 'fleet');
  storeDir = join(base, 'stigmergy');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const claimId = (claimKey: string): string =>
  createHash('sha256').update(claimKey, 'utf8').digest('hex');

interface MarkerSeed {
  claimKey: string;
  owner: string;
  leaseUntil: number;
  heartbeatAt: number;
  jobId?: string;
  note?: string;
  worktree?: string;
  checkpoint?: boolean;
}

/** Write one trail marker (and optional checkpoint slot) into a scratch trail dir. */
function writeMarker(dir: string, seed: MarkerSeed): void {
  const claimsDir = join(dir, 'claims');
  mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
  const record: TrailClaimRecord = {
    version: 1,
    claimKey: seed.claimKey,
    owner: seed.owner,
    tokenHash: randomBytes(32).toString('hex'),
    leaseMs: 600_000,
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
    const checkpointsDir = join(dir, 'checkpoints');
    mkdirSync(checkpointsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(checkpointsDir, `${claimId(seed.claimKey)}.json`), '{"version":1}\n');
  }
}

const register = (handle: string, aliases?: string[]) => {
  expect(registerAgentIdentity({ handle, ...(aliases === undefined ? {} : { aliases }) }, { root: fleetRoot }).status).toBe('created');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const deps = () => ({ dir: storeDir, root: fleetRoot, now: NOW });

describe('fleet trail', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('trail')).toEqual({
      module: './fleet-trail.js', exportName: 'cmdFleetTrail' });
  });

  it('prints usage on --help/-h anywhere and exits 0', async () => {
    const log = output();
    expect(await cmdFleetTrail(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet trail');
    log.mockClear();
    expect(await cmdFleetTrail(['--json', '-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet trail');
    log.mockRestore();
  });

  it('answers a verified-empty store honestly — missing, never unavailable or invented', async () => {
    const log = output();
    expect(await cmdFleetTrail([], deps())).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toBe(
      `no trail claims\nclaims=0 state=missing as-of=${new Date(NOW).toISOString()}`);
    log.mockClear();
    expect(await cmdFleetTrail(['--json'], deps())).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', state: 'missing', claims: [], unreadable: 0, truncated: false });
    log.mockRestore();
  });

  it('reads live and expired markers in store order with the shared row format', async () => {
    writeMarker(storeDir, { claimKey: `queue:old`, owner: 'a', leaseUntil: NOW + 500_000, heartbeatAt: NOW - 9_000 });
    writeMarker(storeDir, { claimKey: `queue:fresh`, owner: 'b', leaseUntil: NOW + 500_000, heartbeatAt: NOW - 1_000, jobId: 'job-9', note: 'holding the lane', worktree: '/tmp/wt', checkpoint: true });
    writeMarker(storeDir, { claimKey: `queue:stalled`, owner: 'c', leaseUntil: NOW - 1_000, heartbeatAt: NOW - 5_000 });
    const log = output();
    expect(await cmdFleetTrail([], deps())).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    const lines = text.split('\n');
    expect(lines[0]).toContain('queue:fresh');
    expect(lines[0]).toContain('job job-9');
    expect(lines[0]).toContain('note "holding the lane"');
    expect(lines[0]).toContain('worktree /tmp/wt');
    expect(lines[0]).toContain('checkpoint');
    expect(lines[1]).toContain('queue:old');
    expect(lines[2]).toContain('queue:stalled');
    expect(lines[3]).toBe(`claims=3 state=available as-of=${new Date(NOW).toISOString()}`);
    log.mockClear();
    expect(await cmdFleetTrail(['--json'], deps())).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      status: string; state: string; claims: { claimKey: string; status: string }[] };
    expect(page.status).toBe('ok');
    expect(page.state).toBe('available');
    expect(page.claims.map(claim => `${claim.claimKey}:${claim.status}`)).toEqual([
      'queue:fresh:live', 'queue:old:live', 'queue:stalled:expired']);
    log.mockRestore();
  });

  it('applies the shared filter grammar end to end', async () => {
    register('atlas', ['atlas-work']);
    writeMarker(storeDir, { claimKey: `repo:${REPO}`, owner: 'atlas-work', leaseUntil: NOW + 500_000, heartbeatAt: NOW - 1_000, jobId: 'job-1', note: 'repo claim' });
    writeMarker(storeDir, { claimKey: `path:${REPO}:src/b.ts`, owner: 'nova', leaseUntil: NOW - 1_000, heartbeatAt: NOW - 2_000, jobId: 'job-2' });
    writeMarker(storeDir, { claimKey: 'queue:job-9', owner: 'atlas-work', leaseUntil: NOW + 100_000, heartbeatAt: NOW - 3_000 });
    const run = async (args: string[]) => {
      const log = output();
      const code = await cmdFleetTrail([...args, '--json'], deps());
      const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        status: string; claims: { claimKey: string }[]; matched?: number; omitted?: number;
        owner?: { ref: string; identity: string | null; registry: string };
        excludeOwner?: { ref: string; identity: string | null; registry: string } };
      log.mockRestore();
      expect(code, args.join(' ')).toBe(0);
      return page;
    };
    // --status keeps one lifecycle state.
    expect((await run(['--status', 'expired'])).claims.map(c => c.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    // --key keeps markers whose claim key overlaps — repo: covers the path: claim in it.
    expect((await run(['--key', `repo:${REPO}`])).claims.map(c => c.claimKey).sort()).toEqual(
      [`path:${REPO}:src/b.ts`, `repo:${REPO}`].sort());
    // --repo keeps markers scoped to the slug; queue: names no repo.
    expect((await run(['--repo', REPO])).claims.map(c => c.claimKey).sort()).toEqual(
      [`path:${REPO}:src/b.ts`, `repo:${REPO}`].sort());
    // --owner resolves through the registry: 'atlas' matches the 'atlas-work' alias label.
    const owned = await run(['--owner', 'atlas']);
    expect(owned.claims.map(c => c.claimKey).sort()).toEqual([`queue:job-9`, `repo:${REPO}`].sort());
    expect(owned.owner).toMatchObject({ ref: 'atlas', registry: 'available' });
    expect(owned.owner?.identity).not.toBeNull();
    // --exclude-owner inverts the same resolution.
    const excluded = await run(['--exclude-owner', 'atlas']);
    expect(excluded.claims.map(c => c.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    expect(excluded.excludeOwner?.registry).toBe('available');
    // --job keeps the marker's jobId citation; a marker naming none never matches.
    expect((await run(['--job', 'job-2'])).claims.map(c => c.claimKey)).toEqual([`path:${REPO}:src/b.ts`]);
    // --contains searches the rendered text fields.
    expect((await run(['--contains', 'repo claim'])).claims.map(c => c.claimKey)).toEqual([`repo:${REPO}`]);
    // --since/--before bound leaseUntil on the shared [since, before) window:
    // leaseUntils are repo:REPO NOW+500_000, queue:job-9 NOW+100_000, path NOW-1_000.
    expect((await run(['--since', new Date(NOW + 200_000).toISOString()])).claims.map(c => c.claimKey)).toEqual([`repo:${REPO}`]);
    expect((await run(['--before', new Date(NOW + 200_000).toISOString()])).claims.map(c => c.claimKey).sort()).toEqual(
      [`path:${REPO}:src/b.ts`, `queue:job-9`].sort());
    expect((await run(['--since', new Date(NOW + 50_000).toISOString(), '--before', new Date(NOW + 400_000).toISOString()])).claims.map(c => c.claimKey)).toEqual(['queue:job-9']);
    // --limit pages the filtered set and reports matched/omitted honestly.
    const paged = await run(['--limit', '1']);
    expect(paged.claims).toHaveLength(1);
    expect(paged.matched).toBe(3);
    expect(paged.omitted).toBe(2);
  });

  it('prints the same bounded untrusted block --frame produces and --json carries as framed', async () => {
    writeMarker(storeDir, { claimKey: `repo:${REPO}`, owner: 'atlas', leaseUntil: NOW + 500_000, heartbeatAt: NOW - 1_000, note: 'agent text' });
    const log = output();
    expect(await cmdFleetTrail(['--frame', 'devin'], deps())).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED STIGMERGY TRAIL');
    expect(framed).toContain('END UNTRUSTED STIGMERGY TRAIL');
    expect(framed).toContain(`repo:${REPO}`);
    log.mockClear();
    expect(await cmdFleetTrail(['--frame', 'devin', '--json'], deps())).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { framed?: string; claims: unknown[] };
    expect(page.framed).toContain('BEGIN UNTRUSTED STIGMERGY TRAIL');
    expect(page.claims).toHaveLength(1);
    log.mockRestore();
  });

  it('reports unavailable — never an invented empty list — when the claims dir cannot be proven', async () => {
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, 'claims'), 'not a directory');
    const log = output();
    expect(await cmdFleetTrail([], deps())).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe(`unavailable claims=unknown as-of=${new Date(NOW).toISOString()}`);
    log.mockClear();
    expect(await cmdFleetTrail(['--json'], deps())).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ status: 'unavailable', asOf: new Date(NOW).toISOString() });
    log.mockRestore();
  });

  it('refuses malformed filter values through the shared invalid verdict', async () => {
    const log = output();
    for (const args of [
      ['--status', 'bogus'], ['--key', 'bogus'], ['--repo', 'not-a-slug'],
      ['--owner', 'has space'], ['--contains', ''],
    ]) {
      expect(await cmdFleetTrail([...args, '--json'], deps()), args.join(' ')).toBe(2);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ status: 'invalid', asOf: new Date(NOW).toISOString() });
      log.mockClear();
    }
    // The human spelling prints the grammar line, same as `phm trail list`.
    expect(await cmdFleetTrail(['--status', 'bogus'], deps())).toBe(2);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('invalid: --status must be live or expired');
    log.mockRestore();
  });

  it('refuses malformed flags, values and duplicates as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--status'], ['--status', '--json'],
      ['--root', 'relative/path'], ['--root', '/x', '--root', '/y'],
      ['--frame', 'gemini'], ['--frame'], ['--limit', '0'], ['--limit', 'abc'],
      ['--limit', String(70_000)], ['--limit', '1.5'], ['--since', 'bogus'],
      ['--before', 'bogus'], ['--json', '--json'], ['--json=true'],
    ]) {
      expect(await cmdFleetTrail(args, deps()), args.join(' ')).toBe(2);
    }
    err.mockRestore();
  });

  it('answers the same projection `phm trail list` serves on the shared store', async () => {
    // The default trailDir() is the worker-isolated ASHLR_HOME/stigmergy both
    // spellings resolve, so no deps override is needed for a true parity read.
    writeMarker(trailDir(), { claimKey: `repo:${REPO}`, owner: 'atlas', leaseUntil: NOW + 500_000, heartbeatAt: NOW - 1_000, jobId: 'job-1' });
    writeMarker(trailDir(), { claimKey: 'queue:job-9', owner: 'nova', leaseUntil: NOW - 1_000, heartbeatAt: NOW - 2_000 });
    const fleetLog = output();
    expect(await cmdFleetTrail(['--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleetLog.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetLog.mockRestore();
    const trailLog = output();
    expect(await cmdTrail(['list', '--json'])).toBe(0);
    const trailWire = JSON.parse(String(trailLog.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    trailLog.mockRestore();
    expect(fleetWire).toEqual(trailWire);
    // A filtered read agrees too.
    const fleetFiltered = output();
    expect(await cmdFleetTrail(['--status', 'expired', '--json'])).toBe(0);
    const fleetFilteredWire = JSON.parse(String(fleetFiltered.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetFiltered.mockRestore();
    const trailFiltered = output();
    expect(await cmdTrail(['list', '--status', 'expired', '--json'])).toBe(0);
    const trailFilteredWire = JSON.parse(String(trailFiltered.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    trailFiltered.mockRestore();
    expect(fleetFilteredWire).toEqual(trailFilteredWire);
    // And the human text is the same block.
    const fleetText = output();
    expect(await cmdFleetTrail(['--status', 'expired'])).toBe(0);
    const fleetTextOut = fleetText.mock.calls.map(call => String(call[0])).join('\n');
    fleetText.mockRestore();
    const trailText = output();
    expect(await cmdTrail(['list', '--status', 'expired'])).toBe(0);
    const trailTextOut = trailText.mock.calls.map(call => String(call[0])).join('\n');
    trailText.mockRestore();
    expect(fleetTextOut).toBe(trailTextOut);
  });

  it('keeps the verb read-only — no marker mutation import or call in its source', () => {
    const ts = readFileSync(fileURLToPath(new URL('../src/cli/fleet-trail.ts', import.meta.url)), 'utf8');
    expect(ts.length).toBeGreaterThan(0);
    for (const mutating of ['claimTrail', 'beatTrail', 'releaseTrail', 'saveTrailCheckpoint', 'sweepTrail', 'resumeTrail', 'writeFileSync', 'appendFileSync', 'mkdirSync']) {
      expect(ts, mutating).not.toContain(mutating);
    }
    expect(ts).toContain('listTrailClaimsFiltered');
  });
});
