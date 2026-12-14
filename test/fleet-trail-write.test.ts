import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimTrail, readTrailClaims, showTrailClaim } from '../src/core/stigmergy.js';
import { cmdFleetTrailWrite } from '../src/cli/fleet-trail-write.js';
import { cmdTrail } from '../src/cli/trail.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const KEY = 'repo:ashlr/phantom';
const KEY2 = 'queue:job-9';
const TOKEN_RE = /^[a-f0-9]{64}$/;

let base: string, storeDir: string, coordDir: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-trail-write-'));
  storeDir = join(base, 'stigmergy');
  coordDir = join(base, 'fleet');
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const deps = () => ({ dir: storeDir, coordRoot: coordDir, now: NOW });
const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errs = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

interface WritePage {
  schema?: string; op?: string; status?: string; token?: string;
  claim?: { claimKey: string; owner: string; status: string; note?: string; jobId?: string; leaseMs: number; leaseUntil: number } | null;
  claimKey?: string; outcome?: string; holder?: { owner: string; claimKey: string };
  source?: string; reason?: string; error?: string;
}

/** Run one verb, return [exit code, parsed receipt]. */
async function run(args: string[]): Promise<[number, WritePage]> {
  const log = output();
  const code = await cmdFleetTrailWrite(args, deps());
  const text = log.mock.calls.map(call => String(call[0])).join('\n').trim();
  log.mockRestore();
  return [code, text === '' ? {} : JSON.parse(text) as WritePage];
}

describe('fleet trail-write', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('trail-write')).toEqual({
      module: './fleet-trail-write.js', exportName: 'cmdFleetTrailWrite' });
  });

  it('prints usage on --help/-h anywhere and exits 0', async () => {
    const log = output();
    expect(await cmdFleetTrailWrite(['--help'], deps())).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet trail-write');
    log.mockClear();
    expect(await cmdFleetTrailWrite(['claim', '--key', KEY, '-h'], deps())).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet trail-write');
    log.mockRestore();
  });

  it('refuses a missing or unknown op and stray operands as usage errors', async () => {
    const err = errs();
    for (const args of [[], ['bogus'], ['CLAIM'], ['save'], ['claim', 'extra'],
      ['claim', '--key', KEY, '--owner', 'a', 'stray']]) {
      expect(await cmdFleetTrailWrite(args, deps()), args.join(' ')).toBe(2);
    }
    err.mockRestore();
  });

  it('enforces the per-op flag allowlist — a flag an op does not take is a usage error', async () => {
    const err = errs();
    for (const args of [
      // claim takes owner/job/lease-ms/note/worktree, never token or outcome.
      ['claim', '--key', KEY, '--owner', 'a', '--token', 'a'.repeat(64)],
      ['claim', '--key', KEY, '--owner', 'a', '--outcome', 'released'],
      // beat takes token/note/lease-ms, never owner/job/worktree/outcome.
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--owner', 'a'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--job', 'j'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--worktree', '/tmp/x'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--outcome', 'released'],
      // release takes token/outcome, never owner/job/note/lease-ms/worktree.
      ['release', '--key', KEY, '--token', 'a'.repeat(64), '--owner', 'a'],
      ['release', '--key', KEY, '--token', 'a'.repeat(64), '--note', 'x'],
      ['release', '--key', KEY, '--token', 'a'.repeat(64), '--lease-ms', '1000'],
      ['release', '--key', KEY, '--token', 'a'.repeat(64), '--worktree', '/tmp/x'],
      // Caller roots, dirs, clocks and unknown flags are refused outright.
      ['claim', '--key', KEY, '--owner', 'a', '--root', '/tmp/x'],
      ['claim', '--key', KEY, '--owner', 'a', '--dir', '/tmp/x'],
      ['claim', '--key', KEY, '--owner', 'a', '--coord-root', '/tmp/x'],
      ['claim', '--key', KEY, '--owner', 'a', '--now', '1'],
      ['claim', '--key', KEY, '--owner', 'a', '--bogus'],
      // Duplicates, missing values and flag-looking values are usage errors.
      ['claim', '--key', KEY, '--owner', 'a', '--owner', 'b'],
      ['claim', '--key', KEY, '--owner'],
      ['claim', '--key', KEY, '--owner', '--job'],
      ['claim', '--key'],
      ['claim'],
      ['beat', '--key', KEY],
      ['release', '--key', KEY],
    ]) {
      expect(await cmdFleetTrailWrite(args, deps()), args.join(' ')).toBe(2);
    }
    err.mockRestore();
  });

  it('refuses malformed claim keys, tokens, outcomes and lease lengths before any store write', async () => {
    const err = errs();
    for (const args of [
      ['claim', '--key', 'bogus', '--owner', 'a'],
      ['claim', '--key', 'repo:not-a-repo', '--owner', 'a'],
      ['claim', '--key', 'queue:', '--owner', 'a'],
      ['claim', '--key', 'has space', '--owner', 'a'],
      ['claim', '--key', '', '--owner', 'a'],
      ['beat', '--key', KEY, '--token', 'not-hex'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(63)],
      ['beat', '--key', KEY, '--token', 'A'.repeat(64)],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--lease-ms', '1.5'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--lease-ms', '-5'],
      ['beat', '--key', KEY, '--token', 'a'.repeat(64), '--lease-ms', 'abc'],
      ['release', '--key', KEY, '--token', 'a'.repeat(64), '--outcome', 'bogus'],
    ]) {
      expect(await cmdFleetTrailWrite(args, deps()), args.join(' ')).toBe(2);
    }
    // Nothing reached the store: the claims dir was never created.
    expect(readTrailClaims({ dir: storeDir, now: NOW }).claims).toEqual([]);
    err.mockRestore();
  });

  it('requires an owner on claim — the --owner flag or the PHM_AGENT_ID fallback', async () => {
    const err = errs();
    expect(await cmdFleetTrailWrite(['claim', '--key', KEY], deps())).toBe(2);
    vi.stubEnv('PHM_AGENT_ID', 'agent-self');
    const [code, page] = await run(['claim', '--key', KEY2]);
    expect(code).toBe(0);
    expect(page.status).toBe('claimed');
    expect(page.claim?.owner).toBe('agent-self');
    err.mockRestore();
  });

  it('claim acquires a marker the shared store then lists, token minted to the acquirer', async () => {
    const [code, page] = await run([
      'claim', '--key', KEY, '--owner', 'agent-a', '--job', 'job-1',
      '--lease-ms', '60000', '--note', 'holding the refactor', '--worktree', '/tmp/wt', '--json']);
    expect(code).toBe(0);
    expect(page.schema).toBe('agent-bus.trail-write.v1');
    expect(page.op).toBe('claim');
    expect(page.status).toBe('claimed');
    expect(page.token).toMatch(TOKEN_RE);
    expect(page.claim).toMatchObject({
      claimKey: KEY, owner: 'agent-a', status: 'live',
      jobId: 'job-1', note: 'holding the refactor', leaseMs: 60_000,
    });
    // The marker landed in the injected store the fleet trail read serves.
    const view = showTrailClaim({ claimKey: KEY, dir: storeDir, now: NOW });
    expect(view?.owner).toBe('agent-a');
    expect(view?.status).toBe('live');
    expect(view?.worktree).toBe('/tmp/wt');
    // And the shared coordination table carries the row every bus claim checks.
    const scan = readTrailClaims({ dir: storeDir, now: NOW });
    expect(scan.claims.map(claim => claim.claimKey)).toEqual([KEY]);
  });

  it('claim reports a live conflict against a second claim on the same key', async () => {
    expect((await run(['claim', '--key', KEY, '--owner', 'agent-a'])).slice(0, 1)).toEqual([0]);
    const [code, page] = await run(['claim', '--key', KEY, '--owner', 'agent-b']);
    expect(code).toBe(1);
    expect(page.status).toBe('conflict');
    expect(page.error).toBe('conflict');
    expect(page.holder?.owner).toBe('agent-a');
  });

  it('claim conflicts against a marker another claimant seeded through the same core', async () => {
    const seeded = claimTrail({ claimKey: KEY2, owner: 'agent-x', dir: storeDir, coordRoot: coordDir, now: NOW });
    expect(seeded.status).toBe('claimed');
    const [code, page] = await run(['claim', '--key', KEY2, '--owner', 'agent-y']);
    expect(code).toBe(1);
    expect(page.status).toBe('conflict');
    expect(page.error).toBe('conflict');
  });

  it('beat extends the lease and refreshes the note for the live token holder', async () => {
    const [, claimed] = await run(['claim', '--key', KEY, '--owner', 'agent-a', '--note', 'first']);
    const token = claimed.token!;
    const [code, page] = await run([
      'beat', '--key', KEY, '--token', token, '--note', 'still here', '--lease-ms', '120000']);
    expect(code).toBe(0);
    expect(page.status).toBe('ok');
    expect(page.claim).toMatchObject({ status: 'live', note: 'still here', leaseMs: 120_000 });
    expect(page.claim?.leaseUntil).toBe(NOW + 120_000);
  });

  it('beat and release refuse a wrong token and an unknown claim honestly', async () => {
    const [, claimed] = await run(['claim', '--key', KEY, '--owner', 'agent-a']);
    const token = claimed.token!;
    const wrong = 'b'.repeat(64);
    for (const [op, extra] of [['beat', []], ['release', []]] as const) {
      const [code, page] = await run([op, '--key', KEY, '--token', wrong, ...extra]);
      expect(code).toBe(1);
      expect(page).toMatchObject({ status: 'refused', reason: 'bad-token', error: 'bad-token' });
    }
    const [code, page] = await run(['beat', '--key', KEY2, '--token', token]);
    expect(code).toBe(1);
    expect(page).toMatchObject({ status: 'refused', reason: 'unknown-claim', error: 'unknown-claim' });
    // The real token still beats — refused attempts never disturbed the claim.
    expect((await run(['beat', '--key', KEY, '--token', token]))[0]).toBe(0);
  });

  it('release settles the marker released or completed and the store forgets it', async () => {
    const [, claimed] = await run(['claim', '--key', KEY, '--owner', 'agent-a']);
    const token = claimed.token!;
    const [code, page] = await run(['release', '--key', KEY, '--token', token, '--outcome', 'completed']);
    expect(code).toBe(0);
    expect(page).toMatchObject({ status: 'released', outcome: 'completed', claimKey: KEY });
    expect('error' in page).toBe(false);
    expect(showTrailClaim({ claimKey: KEY, dir: storeDir, now: NOW })).toBeUndefined();
    expect(readTrailClaims({ dir: storeDir, now: NOW }).claims).toEqual([]);
  });

  it('drives the full claim → beat → release lifecycle on one token', async () => {
    const [, claimed] = await run(['claim', '--key', KEY, '--owner', 'agent-a']);
    const token = claimed.token!;
    expect((await run(['beat', '--key', KEY, '--token', token]))[0]).toBe(0);
    expect((await run(['release', '--key', KEY, '--token', token]))[0]).toBe(0);
    expect(readTrailClaims({ dir: storeDir, now: NOW }).claims).toEqual([]);
  });

  it('answers the same store `phm trail` reads and writes — one lifecycle across spellings', async () => {
    // No deps: both spellings resolve the worker-isolated ASHLR_HOME roots.
    const home = mkdtempSync(join(tmpdir(), 'fleet-trail-write-home-'));
    vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
    vi.stubEnv('HOME', home);
    try {
      const fleetLog = output();
      expect(await cmdFleetTrailWrite(['claim', '--key', KEY, '--owner', 'agent-a', '--note', 'fleet side'], {})).toBe(0);
      const fleetPage = JSON.parse(String(fleetLog.mock.calls.at(-1)?.[0])) as WritePage;
      fleetLog.mockRestore();
      expect(fleetPage.status).toBe('claimed');
      const token = fleetPage.token!;
      // `phm trail beat` sees the fleet-claimed marker and accepts its token.
      const trailLog = output();
      expect(await cmdTrail(['beat', KEY, '--token', token, '--json'])).toBe(0);
      trailLog.mockRestore();
      // And `phm trail list` lists what the fleet claim wrote.
      const listLog = output();
      expect(await cmdTrail(['list', '--json'])).toBe(0);
      const listPage = JSON.parse(String(listLog.mock.calls.at(-1)?.[0])) as { claims: { claimKey: string; owner: string }[] };
      listLog.mockRestore();
      expect(listPage.claims.map(claim => `${claim.claimKey}:${claim.owner}`)).toEqual([`${KEY}:agent-a`]);
      // `phm trail release` settles it — the fleet store forgets the marker.
      const releaseLog = output();
      expect(await cmdTrail(['release', KEY, '--token', token, '--json'])).toBe(0);
      releaseLog.mockRestore();
      expect(showTrailClaim({ claimKey: KEY })).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
