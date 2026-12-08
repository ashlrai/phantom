import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { applySeatHandoff, applySeatHandoffs, type SeatOptions } from '../src/core/bots/seats.js';
import { acquireClaim, releaseClaimByEventId, teamState } from '../src/core/teams/state.js';
import { readEvents } from '../src/core/teams/store.js';
import { acquireCoordination, listCoordination, releaseCoordinationBySource } from '../src/core/agents/claim-store.js';
import { ashlrHome } from '../src/core/cloud/store.js';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(h => rm(h, { recursive: true, force: true }))); });

const seat = () => ({ id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper', capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' } });
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'bot-seat-team-')); homes.push(home);
  const root = join(home, '.phantom', 'bots');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seat()] }));
  return { home, root, runs: join(home, 'runs') };
}

/** Team claims coordinate in the default table — the same root acquireClaim
 * writes — while the seat's own files stay under the fixture home. */
function fleetRoot() { return join(ashlrHome(), 'fleet'); }
function draining(root: string, t: number) {
  return writeFile(join(root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: new Date(t).toISOString(), exhaustedReset: null } }));
}
function opts(o: Awaited<ReturnType<typeof fixture>>, t: number): SeatOptions {
  return { ...o, fleetRoot: fleetRoot(), now: () => t, readQuota: async () => ({ status: 'exhausted' as const, usedPct: 100, asOf: new Date(t).toISOString(), resetAt: null, source: 'test' }),
    ownerNotice: async () => ({ status: 'accepted' }), busPost: async () => ({ status: 'posted' }) };
}
// The coordination table is global: every test claims a repo derived from its
// unique team name so live rows left behind by one test can never conflict
// with the next — overlap is judged on repo+branch+path, not the team.
function teamClaim(team: string, owner: string, path = 'src') {
  const acquired = acquireClaim(team, { kind: 'agent', id: owner }, { repo: `o/${team}`, path }, 'seat work');
  if (!acquired.ok) throw new Error('team claim refused');
  return acquired.claimId;
}
// The coordination table is shared across the file, so live-row assertions
// always scope to the one sourceId under test — leftovers from earlier cases
// stay live on their own unique repos by design.
const liveTeamClaims = (t: number, sourceId: string) =>
  listCoordination(fleetRoot(), t).claims.filter(c => c.live && c.origin === 'team' && c.sourceId === sourceId);

it('settles a handed-off team claim in the team log and coordination table alike', async () => {
  const o = await fixture();
  const t = Date.now();
  const team = `seat-handoff-${t.toString(36)}`;
  const claimId = teamClaim(team, 'helper');
  expect(liveTeamClaims(t, claimId)).toHaveLength(1);
  await draining(o.root, t);
  const applied = await applySeatHandoff('helper', opts(o, t));
  expect(applied.handoffs).toHaveLength(1);
  // Both halves of the dual write settled: the fold no longer lists the claim
  // and the coordination row is gone — a bare by-source release used to leave
  // the team-log ghost refusing re-acquire until expiresAt.
  expect(teamState(team).claims).toEqual([]);
  expect(liveTeamClaims(t, claimId)).toEqual([]);
  const tail = readEvents(team).at(-1);
  expect(tail).toMatchObject({ type: 'claim.released', actor: { id: 'helper' } });
  expect(tail!.payload).toEqual({ claimId });
  // The proof the ghost is really gone: a different owner can now acquire an
  // overlapping claim — the same-owner exemption never applied here.
  const reacquire = acquireClaim(team, { kind: 'agent', id: 'agent:other' }, { repo: `o/${team}`, path: 'src/deep' }, 'retry');
  expect(reacquire.ok).toBe(true);
});

it('releases an orphaned team coordination row no team log holds', async () => {
  const o = await fixture();
  const t = Date.now();
  const repo = `o/orphan-${t.toString(36)}`;
  const result = acquireCoordination({ root: fleetRoot(), origin: 'team', key: `team:${repo}::src`, owner: 'helper',
    leaseMs: 3_600_000, leaseUntil: t + 3_600_000, sourceId: 'no-such-event', now: t,
    teamTarget: { repo, path: 'src' } });
  expect(result.status).toBe('acquired');
  await draining(o.root, t);
  const applied = await applySeatHandoff('helper', opts(o, t));
  expect(applied.handoffs).toHaveLength(1);
  expect(liveTeamClaims(t, 'no-such-event')).toEqual([]);
});

it('settles a live team-log claim whose coordination row already settled', async () => {
  const t = Date.now();
  const team = `seat-handoff-settled-${t.toString(36)}`;
  const claimId = teamClaim(team, 'helper');
  // The crash-between-writes case: the coordination half is already gone but
  // the fold still holds the claim — the release must still append
  // claim.released and answer 'settled' rather than 'released'. With no live
  // coordination row the seat's openWork never lists the claim, so this path
  // is exercised through the release itself, not a handoff apply.
  expect(releaseCoordinationBySource({ root: fleetRoot(), origin: 'team', sourceId: claimId, owner: 'helper', now: t }).status).toBe('released');
  const settled = releaseClaimByEventId({ eventId: claimId, owner: 'helper', root: fleetRoot(), now: t });
  expect(settled).toMatchObject({ status: 'settled', team });
  expect(teamState(team).claims).toEqual([]);
  expect(readEvents(team).at(-1)).toMatchObject({ type: 'claim.released', actor: { id: 'helper' } });
  const reacquire = acquireClaim(team, { kind: 'agent', id: 'agent:other' }, { repo: `o/${team}`, path: 'src/deep' }, 'retry');
  expect(reacquire.ok).toBe(true);
});

it('reports missing and stale honestly without touching either store', async () => {
  const t = Date.now();
  expect(releaseClaimByEventId({ eventId: 'no-such-event', owner: 'helper', root: fleetRoot(), now: t }).status).toBe('missing');
  const team = `seat-handoff-stale-${t.toString(36)}`;
  const claimId = teamClaim(team, 'agent:owner', 'src');
  // A caller naming the wrong owner gets 'stale' — the fold holder check runs
  // before any store is touched, so nothing releases.
  expect(releaseClaimByEventId({ eventId: claimId, owner: 'helper', root: fleetRoot(), now: t }).status).toBe('stale');
  expect(teamState(team).claims).toHaveLength(1);
  expect(liveTeamClaims(t, claimId)).toHaveLength(1);
  // The real owner releases both halves in one call.
  const released = releaseClaimByEventId({ eventId: claimId, owner: 'agent:owner', root: fleetRoot(), now: t });
  expect(released).toMatchObject({ status: 'released', team });
  expect(teamState(team).claims).toEqual([]);
});

it('fleet apply drains a seat holding a team claim through the same path', async () => {
  const o = await fixture();
  const t = Date.now();
  const team = `seat-handoff-fleet-${t.toString(36)}`;
  const claimId = teamClaim(team, 'helper');
  await draining(o.root, t);
  const applied = await applySeatHandoffs(opts(o, t));
  expect(applied.seats).toHaveLength(1);
  expect(applied.seats[0]).toMatchObject({ seatId: 'helper', outcome: 'applied' });
  expect(teamState(team).claims).toEqual([]);
  expect(liveTeamClaims(t, claimId)).toEqual([]);
});
