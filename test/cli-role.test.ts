/**
 * `phm role` CLI contract (src/cli/role.ts, docs/LEADER.md): the leader /
 * planner / reviewer lease lifecycle as a user drives it — status, decide,
 * claim, heartbeat, release — with exit codes and --json envelopes.
 *
 * The only seeded input is the on-disk capacity snapshot the Verse server
 * publishes (~/.ashlr/routing/capacity.json); everything else goes through
 * the command itself. The store's own transitions are pinned by
 * test/role-lease-store.test.ts. HOME is relocated per test.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdRole } from '../src/cli/role.js';

let home: string;
let prevHome: string | undefined;
let prevAshlrHome: string | undefined;
let out: string;
let err: string;

// The verbs load the routing store lazily; the first cold transform can
// outlast the default per-test timeout, so pay it once here (a read-only
// status under the worker's isolated home).
beforeAll(async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try { await cmdRole(['status', '--json']); } finally { log.mockRestore(); }
}, 120_000);
afterAll(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cli-role-'));
  prevHome = process.env.HOME;
  prevAshlrHome = process.env.ASHLR_HOME;
  process.env.HOME = home;
  delete process.env.ASHLR_HOME;
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_AGENT_ID', '');
  out = '';
  err = '';
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out += `${parts.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { err += `${parts.join(' ')}\n`; });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = prevAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

/** Publish a one-seat capacity snapshot the way the Verse server does. */
function seedSeat(seatId = 'claude-a'): void {
  const dir = join(home, '.ashlr', 'routing');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(join(home, '.ashlr'), 0o700);
  const now = new Date().toISOString();
  const file = join(dir, 'capacity.json');
  writeFileSync(file, `${JSON.stringify({
    v: 1,
    publishedAt: now,
    seats: [{
      seatId, engine: 'claude', label: seatId, free: false, signedOut: false, reachable: null,
      contextWindow: 200_000, observedAt: now, spentTodayUsd: null,
      windows: [{ id: 'weekly', usedPercent: 10, resetsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), resetDescription: null, limitReached: false }],
    }],
  })}\n`, { mode: 0o600 });
}

async function json(...args: string[]): Promise<{ code: number; body: Record<string, unknown> }> {
  out = '';
  const code = await cmdRole([...args, '--json']);
  return { code, body: JSON.parse(out) as Record<string, unknown> };
}

describe('phm role with no capacity snapshot', () => {
  it('reports every slot vacant', async () => {
    const { code, body } = await json('status');
    expect(code).toBe(0);
    expect(body).toMatchObject({ v: 1, command: 'role.status' });
    expect(body.slots).toEqual(['leader', 'planner', 'reviewer'].map(role => ({
      role, state: 'vacant', lease: null, expiresInMs: null, expiresAt: null,
    })));
  });

  it('decides stand-by and refuses a claim (exit 1) because no seat can hold the slot', async () => {
    const decide = await json('decide', 'leader', '--agent', 'a1', '--seat', 'claude-a');
    expect(decide.code).toBe(0);
    expect(decide.body).toMatchObject({ command: 'role.decide', role: 'leader', action: { kind: 'stand-by' }, seats: 0, snapshotPublishedAt: null });

    const claim = await json('claim', 'leader', '--agent', 'a1', '--seat', 'claude-a');
    expect(claim.code).toBe(1);
    expect(claim.body).toMatchObject({ command: 'role.claim', ok: false, reason: 'stand-by' });
    expect((await json('status')).body.slots).toContainEqual(expect.objectContaining({ role: 'leader', state: 'vacant' }));
  });

  it('answers lost to a heartbeat and refuses a release on a vacant slot, both exit 1 with ok:false', async () => {
    const beat = await json('heartbeat', 'planner', '--agent', 'a1', '--epoch', '1');
    expect(beat.code).toBe(1);
    expect(beat.body).toMatchObject({ command: 'role.heartbeat', ok: false, reason: 'lost' });

    const release = await json('release', 'planner', '--agent', 'a1', '--epoch', '1');
    expect(release.code).toBe(1);
    expect(release.body).toMatchObject({ command: 'role.release', ok: false, released: false, reason: 'not-holder' });
  });
});

describe('phm role lease lifecycle over a live seat', () => {
  it('claims, blocks a rival, heartbeats and releases, with status following along', async () => {
    seedSeat();

    const decide = await json('decide', 'leader', '--agent', 'a1', '--seat', 'claude-a');
    expect(decide.body).toMatchObject({
      action: { kind: 'claim', takeover: false },
      leaseState: 'vacant',
      resolution: { lane: { seatId: 'claude-a' }, candidates: ['claude-a'] },
      seats: 1,
    });

    const claim = await json('claim', 'leader', '--agent', 'a1', '--seat', 'claude-a', '--ttl-ms', '60000');
    expect(claim.code).toBe(0);
    expect(claim.body).toMatchObject({
      ok: true, action: 'claim', takeover: false,
      lease: { role: 'leader', epoch: 1, holder: { agentId: 'a1', seatId: 'claude-a' }, ttlMs: 60_000 },
    });

    const rival = await json('claim', 'leader', '--agent', 'b2', '--seat', 'claude-a');
    expect(rival.code).toBe(1);
    expect(rival.body).toMatchObject({ ok: false, reason: 'follow', action: { kind: 'follow', holder: { agentId: 'a1' } } });
    expect((await json('decide', 'leader', '--agent', 'b2', '--seat', 'claude-a')).body).toMatchObject({ action: { kind: 'follow' }, leaseState: 'live' });

    const live = (await json('status')).body.slots as Array<Record<string, unknown>>;
    expect(live[0]).toMatchObject({ role: 'leader', state: 'live', lease: { epoch: 1 } });
    expect(typeof live[0]!.expiresAt).toBe('string');

    const renew = await json('claim', 'leader', '--agent', 'a1', '--seat', 'claude-a');
    expect(renew.body).toMatchObject({ ok: true, action: 'renew', lease: { epoch: 1 } });

    expect((await json('heartbeat', 'leader', '--agent', 'a1', '--epoch', '1')).body).toMatchObject({ ok: true, lease: { epoch: 1 } });
    expect((await json('heartbeat', 'leader', '--agent', 'a1', '--epoch', '2')).body).toMatchObject({ ok: false, reason: 'lost' });
  });

  it('refuses a release by a non-holder with ok:false and exit 1, and keeps the holder', async () => {
    // Regression: a refused release printed ok:true while exiting 1.
    seedSeat();
    await json('claim', 'reviewer', '--agent', 'a1', '--seat', 'claude-a');

    const wrongAgent = await json('release', 'reviewer', '--agent', 'b2', '--epoch', '1');
    expect(wrongAgent.code).toBe(1);
    expect(wrongAgent.body).toMatchObject({ ok: false, released: false, reason: 'not-holder', lease: { holder: { agentId: 'a1' } } });

    const staleEpoch = await json('release', 'reviewer', '--agent', 'a1', '--epoch', '7');
    expect(staleEpoch.code).toBe(1);
    expect(staleEpoch.body).toMatchObject({ ok: false, released: false });

    expect((await json('status')).body.slots).toContainEqual(expect.objectContaining({ role: 'reviewer', state: 'live' }));
  });

  it('releases the holder lease, leaving a vacant slot with no expiry', async () => {
    seedSeat();
    await json('claim', 'planner', '--agent', 'a1', '--seat', 'claude-a');

    const release = await json('release', 'planner', '--agent', 'a1', '--epoch', '1');
    expect(release.code).toBe(0);
    expect(release.body).toMatchObject({ ok: true, released: true });
    expect(release.body).not.toHaveProperty('reason');

    // Regression: the released record (holder null) still printed an expiresAt.
    const planner = ((await json('status')).body.slots as Array<Record<string, unknown>>).find(s => s.role === 'planner');
    expect(planner).toMatchObject({ state: 'vacant', expiresInMs: null, expiresAt: null });

    // The vacated slot can be claimed again on a new epoch.
    expect((await json('claim', 'planner', '--agent', 'b2', '--seat', 'claude-a')).body).toMatchObject({ ok: true, lease: { epoch: 2, holder: { agentId: 'b2' } } });
  });

  it('takes the caller identity from PHM_AGENT_ID when --agent is omitted', async () => {
    seedSeat();
    vi.stubEnv('PHM_AGENT_ID', '  env-agent  ');
    const claim = await json('claim', 'leader', '--seat', 'claude-a');
    expect(claim.body).toMatchObject({ ok: true, agentId: 'env-agent', lease: { holder: { agentId: 'env-agent' } } });
  });

  it('prints plain text without --json', async () => {
    seedSeat();
    expect(await cmdRole(['claim', 'leader', '--agent', 'a1', '--seat', 'claude-a'])).toBe(0);
    expect(out).toMatch(/^role claim acquired: leader epoch 1 held by a1@claude-a until /);
    out = '';
    expect(await cmdRole(['status'])).toBe(0);
    expect(out).toMatch(/leader\s+live\s+epoch 1\s+a1@claude-a, expires in \d+s/);
  });
});

describe('phm role usage', () => {
  it('prints help with exit 0', async () => {
    expect(await cmdRole(['--help'])).toBe(0);
    expect(out).toContain('Usage: phm role');
    expect(err).toBe('');
  });

  it('refuses malformed invocations with exit 2 and the usage on stderr', async () => {
    for (const args of [
      [],
      ['bogus'],
      ['status', 'extra'],
      ['decide', 'boss', '--agent', 'a', '--seat', 's'],
      ['decide', 'leader', '--seat', 's'],
      ['decide', 'leader', '--agent', 'a'],
      ['claim', 'leader', '--agent', 'a', '--seat', 's', '--ttl-ms', '0'],
      ['claim', 'leader', '--agent', 'a', '--seat', 's', '--ttl-ms', '1.5'],
      ['heartbeat', 'leader', '--agent', 'a'],
      ['release', 'leader', '--agent', 'a', '--epoch', '-1'],
      ['status', '--json', '--json'],
      ['decide', 'leader', '--agent', 'a', '--agent', 'b', '--seat', 's'],
      ['decide', 'leader', '--agent', '--seat', 's'],
      ['status', '--unknown'],
    ]) {
      err = '';
      out = '';
      expect(await cmdRole(args), args.join(' ')).toBe(2);
      expect(err, args.join(' ')).toContain('Usage: phm role');
      expect(out, args.join(' ')).toBe('');
    }
  });
});
