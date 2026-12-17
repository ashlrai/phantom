import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { applySeatHandoff, applySeatHandoffs, filterSeatHandoffsPlan, inspectSeatStoreSizes, listSeats, nextSeatState, planSeatHandoff, planSeatHandoffs, readBotSeats, readSeatHandoffNotices, readSeatHandoffsPlan, SEAT_FILE_MAX_BYTES, seatMayClaim, seatParticipants, sendSeatMessage, transitionSeatState, type QuotaEvidence, type SeatOptions, type SeatState } from '../src/core/bots/seats.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
import { createDevinBotAdapter } from '../src/core/bots/devin-bot-adapter.js';
import { participantSchema } from '../src/core/agents/bus-v2-schema.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { acquireCoordination, listCoordination, releaseCoordinationBySource } from '../src/core/agents/claim-store.js';
import { appendBusInbox, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import { busBodyJobIds } from '../src/core/agents/bus-unified.js';
import { inspectBusWorkClaims, mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { readClaimStoreDrift } from '../src/core/fleet/claim-store-drift.js';
import { DriveNodes, type NodesStore } from '../src/core/drive/nodes/index.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { runBotsCli } from '../src/cli/bots.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import { readOwnerThread } from '../src/core/comms/owner-thread.js';

const homes: string[] = [];
const now = Date.parse('2026-11-18T12:00:00Z');
const iso = (n = now) => new Date(n).toISOString();
const measured: QuotaEvidence = { status: 'measured', usedPct: 30, asOf: iso(), resetAt: null, source: 'test' };
const exhausted: QuotaEvidence = { ...measured, status: 'exhausted', usedPct: 100 };
const unknown: QuotaEvidence = { status: 'unknown', reason: 'missing-key', asOf: null };
const seat = () => ({ id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper', capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' } });
async function fixture(value: unknown = seat()) {
  const home = await mkdtemp(join(tmpdir(), 'bot-seats-')); homes.push(home);
  const root = join(home, '.phantom', 'bots');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: Array.isArray(value) ? value : [value] }));
  return { home, root, now: () => now, runs: join(home, 'runs') };
}
afterEach(async () => { await Promise.all(homes.splice(0).map(h => rm(h, { recursive: true, force: true }))); });
it('enforces all lifecycle edges and fresh reset evidence', () => {
  const active: SeatState = { state: 'active', since: iso(now - 10), exhaustedReset: null };
  expect(() => transitionSeatState(active, 'idle', iso())).toThrow();
  expect(() => transitionSeatState(active, 'active', iso())).toThrow();
  const draining = nextSeatState(active, { quota: { ...exhausted, resetAt: iso(now + 100) }, openWork: 1, now: iso() });
  expect(draining.state).toBe('draining');
  expect(nextSeatState(draining, { quota: unknown, openWork: 0, now: iso() })).toEqual(draining);
  const idle = nextSeatState(draining, { quota: exhausted, openWork: 0, now: iso() });
  expect(idle.state).toBe('idle');
  expect(nextSeatState(idle, { quota: measured, openWork: 0, now: iso(now + 200) })).toEqual(idle);
  const fresh = { ...measured, asOf: iso(now + 200), resetAt: iso(now + 1000) };
  expect(nextSeatState(idle, { quota: fresh, openWork: 0, now: iso(now + 50) })).toEqual(idle);
  expect(nextSeatState(idle, { quota: fresh, openWork: 0, now: iso(now + 200) }).state).toBe('active');
  expect(nextSeatState({ ...idle, exhaustedReset: null }, { quota: fresh, openWork: 0, now: iso(now + 200) }).state).toBe('active');
});
it('keeps unknown honest, validates participants, rejects secret values and unknown senders', async () => {
  const o = await fixture();
  const output = await listSeats(o);
  expect(output.schema).toBe('phantom-bot-seats.v1');
  expect(participantSchema.safeParse(output.seats[0].participant).success).toBe(true);
  expect(output.seats[0].quota).toEqual({ status: 'unknown', reason: 'no-quota-source', asOf: null });
  expect(JSON.stringify(output)).toContain('phm_devin_api_key');
  expect(JSON.stringify(output)).not.toContain('usedPct');
  expect(await seatMayClaim('helper', o)).toBe(false);
  expect(await seatMayClaim('helper', { ...o, readQuota: async () => measured })).toBe(true);
  for (const p of await seatParticipants(o)) expect(participantSchema.safeParse(p).success).toBe(true);
  await expect(sendSeatMessage({ from: 'missing', to: 'owner', text: 'hello' }, o)).rejects.toThrow('Unknown seat');
  const secret = `sk-${'A'.repeat(32)}`;
  await expect(sendSeatMessage({ from: 'helper', to: 'owner', text: secret }, o)).rejects.toThrow();
  await writeFile(join(o.root, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [{ ...seat(), displayName: secret }] }));
  await expect(listSeats(o)).rejects.toThrow('Secret-shaped');
});
it('reads stale and null lane quota as unknown, and Devin never spends', async () => {
  expect(await createDevinBotAdapter().message('hello')).toMatchObject({ status: 'refused', refused: 'usage-evidence-missing' });
  const o = await fixture({ ...seat(), quota: { source: 'lane-budget', lane: 'devin' } });
  await mkdir(join(o.runs, 'queue'), { recursive: true });
  for (const entry of [{ weekly_used_pct: null, as_of: iso() }, { weekly_used_pct: 20, as_of: iso(now - 7200000) }, { weekly_used_pct: 20, as_of: iso(), reset_at: iso(now - 1) }]) {
    await writeFile(join(o.runs, 'queue', 'budget-overrides.json'), JSON.stringify({ devin: entry }));
    expect((await listSeats(o)).seats[0]).toMatchObject({ acceptsNewWork: false, quota: { status: 'unknown', reason: 'stale-or-missing' } });
  }
  for (const evidence of [unknown, exhausted, measured]) {
    const adapter = createDevinBotAdapter({ secretHandle: 'phm_devin_api_key', readUsage: async () => evidence });
    expect((await adapter.status()).status).toBe('unknown');
    const result = await adapter.message('hello');
    expect(result).toMatchObject(evidence === measured ? { status: 'advisory' } : { status: 'refused', refused: evidence === unknown ? 'usage-evidence-missing' : 'quota-exhausted' });
  }
});
it('plans read-only and hands each live bus claim and fenced node job off once', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: o.now });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('job'); router.claim(leader, node, 'job');
  expect(acquireCoordination({ root: join(o.home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#3', owner: 'helper', sourceId: 'claim-one', leaseMs: 10000, leaseUntil: now + 10000, now }).status).toBe('acquired');
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' })), busPost = vi.fn(async () => ({ status: 'posted' }));
  const opts: SeatOptions = { ...o, nodesStore: store, readQuota: async () => exhausted, ownerNotice, busPost };
  expect((await planSeatHandoff('helper', opts)).handoffs).toHaveLength(2);
  expect(await readdir(o.root)).toEqual(['seats.json']);
  const first = await applySeatHandoff('helper', opts);
  expect(first.handoffs).toHaveLength(2);
  expect(first.handoffs.find(h => h.work.kind === 'bus-claim')?.pr).toBe('o/r#3');
  expect((await applySeatHandoff('helper', opts)).handoffs).toEqual([]);
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
  expect(ownerNotice).toHaveBeenCalledTimes(2); expect(busPost).toHaveBeenCalledTimes(2);
  expect(state.jobs[0].state).toBe('pending'); expect(state.jobs[0].declined).toEqual([node.session]);
  expect((await stat(join(o.root, 'seat-state.json'))).mode & 0o777).toBe(0o600);
  expect((await stat(join(o.root, 'handoffs.jsonl'))).mode & 0o777).toBe(0o600);
});
it('plans every seat handoff in one read with per-seat eligibility', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const idler = { id: 'idler', kind: 'local', displayName: 'Idler', participantId: 'idler', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer, idler]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#20', owner: 'helper', sourceId: 'fleet-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#21', owner: 'reviewer', sourceId: 'active-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
    idler: { state: 'idle', since: iso(), exhaustedReset: null },
  }));
  // idler is eligible only through prior handoff history: apply retries its unfinished notices.
  await writeFile(join(o.root, 'handoffs.jsonl'), JSON.stringify({ schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'idler', work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() }) + '\n');
  const opts: SeatOptions = { ...o, readQuota: async () => unknown };
  const stateBefore = await readFile(join(o.root, 'seat-state.json'), 'utf8');
  const plan = await planSeatHandoffs(opts);
  expect(plan.schema).toBe('phantom-bot-handoffs-plan.v1');
  expect(plan.apply).toBe(false);
  expect(plan.seats.map(s => s.seatId)).toEqual(['helper', 'reviewer', 'idler']);
  const [h, r, i] = plan.seats;
  expect(h).toMatchObject({ seatId: 'helper', state: 'draining', eligible: true });
  expect(h!.handoffs.map(x => x.work.ref)).toEqual(['pr:o/r#20']);
  // An active seat keeps its work: not a handoff candidate, so no records leak.
  expect(r).toMatchObject({ seatId: 'reviewer', state: 'active', eligible: false, handoffs: [] });
  expect(i).toMatchObject({ seatId: 'idler', state: 'idle', eligible: true, handoffs: [] });
  // Fleet ids are the same deterministic ids the single-seat plan and apply journal.
  const single = await planSeatHandoff('helper', opts);
  expect(h!.handoffs[0]!.handoffId).toBe(single.handoffs[0]!.handoffId);
  // Read-only: no state or journal writes.
  expect(await readFile(join(o.root, 'seat-state.json'), 'utf8')).toBe(stateBefore);
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
});
it('filters the fleet handoff plan by seat, state, pending, job and contains', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const idler = { id: 'idler', kind: 'local', displayName: 'Idler', participantId: 'idler', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer, idler]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#30', owner: 'helper', sourceId: 'filter-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
    idler: { state: 'idle', since: iso(), exhaustedReset: null },
  }));
  // idler stays eligible through handoff history but holds no pending records.
  await writeFile(join(o.root, 'handoffs.jsonl'), JSON.stringify({ schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'idler', work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() }) + '\n');
  const opts: SeatOptions = { ...o, readQuota: async () => unknown };
  const plan = await planSeatHandoffs(opts);
  expect(plan.seats.map(s => s.seatId)).toEqual(['helper', 'reviewer', 'idler']);

  // Seat-level filters keep the entry's honest fields, records untouched.
  expect((await readSeatHandoffsPlan({ seat: 'helper' }, opts)).seats.map(s => s.seatId)).toEqual(['helper']);
  expect((await readSeatHandoffsPlan({ seat: 'missing' }, opts)).seats).toEqual([]);
  const active = await readSeatHandoffsPlan({ state: 'active' }, opts);
  expect(active.seats).toHaveLength(1);
  expect(active.seats[0]).toMatchObject({ seatId: 'reviewer', eligible: false, handoffs: [] });
  expect((await readSeatHandoffsPlan({ pending: true }, opts)).seats.map(s => s.seatId)).toEqual(['helper']);

  // Record-level filters narrow pending records and drop emptied seats.
  const byText = await readSeatHandoffsPlan({ contains: 'O/R#30' }, opts);
  expect(byText.seats.map(s => s.seatId)).toEqual(['helper']);
  expect(byText.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#30']);
  expect((await readSeatHandoffsPlan({ contains: 'no-such-work' }, opts)).seats).toEqual([]);
  expect((await readSeatHandoffsPlan({ pending: true, contains: 'o/r#30' }, opts)).seats).toHaveLength(1);

  // --job: a bus-claim ref is a claim key, never a job id — it cites feed
  // jobs only through blockedJobIds. The fixture feed is empty, so the read
  // leaves the claim unmatched; the pure filter takes the citation directly.
  expect((await readSeatHandoffsPlan({ job: 'job-1' }, opts)).seats).toEqual([]);
  const cited = filterSeatHandoffsPlan(plan, { job: 'job-1' }, key => key === 'pr:o/r#30' ? ['job-1'] : []);
  expect(cited.seats.map(s => s.seatId)).toEqual(['helper']);
  expect(filterSeatHandoffsPlan(plan, { job: 'job-1' }, () => []).seats).toEqual([]);
});
it('matches --job against node-job handoff refs in the fleet plan', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: o.now });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('job-one'); router.claim(leader, node, 'job-one');
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
  }));
  const opts: SeatOptions = { ...o, nodesStore: store, readQuota: async () => unknown };
  const plan = await readSeatHandoffsPlan({ job: 'job-one' }, opts);
  expect(plan.seats).toHaveLength(1);
  expect(plan.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['job-one']);
  expect((await readSeatHandoffsPlan({ job: 'job-two' }, opts)).seats).toEqual([]);
});
it('CLI handoffs filters the dry-run plan and refuses filters on apply', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  // The CLI reads on the real clock, so the claim lease must outlive it.
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#40', owner: 'helper', sourceId: 'cli-claim', leaseMs: 3600000, leaseUntil: Date.now() + 3600000, now: Date.now() });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
  }));
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['handoffs', '--pending', '--json'], emit, o.home)).toBe(0);
  const pending = JSON.parse(out.pop()!);
  expect(pending.seats.map((s: { seatId: string }) => s.seatId)).toEqual(['helper']);
  expect(pending.seats[0].handoffs.map((h: { work: { ref: string } }) => h.work.ref)).toEqual(['pr:o/r#40']);
  expect(await runBotsCli(['handoffs', '--state', 'idle', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats).toEqual([]);
  // A filtered apply would silently skip hidden seats — it refuses instead.
  expect(await runBotsCli(['handoffs', '--apply', '--pending'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false });
  expect(await readdir(o.root)).not.toContain('handoffs.jsonl');
  expect(await runBotsCli(['handoffs', '--state', 'bogus'], emit, o.home)).toBe(1);
});
it('CLI handoffs plans the whole roster read-only and reports an empty roster', async () => {
  const o = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['handoffs', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toEqual({ schema: 'phantom-bot-handoffs-plan.v1', apply: false,
    seats: [{ seatId: 'helper', participantId: 'helper', state: 'active', eligible: false, handoffs: [] }],
    notices: { status: 'missing' } });
  expect(await readdir(o.root)).toEqual(['seats.json']);
  await rm(join(o.root, 'seats.json'));
  expect(await runBotsCli(['handoffs', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toEqual({ schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats: [],
    notices: { status: 'missing' } });
});
it('fences source releases to the lease generation and still releases the current holder', async () => {
  const o = await fixture();
  const root = join(o.home, '.ashlr', 'fleet');
  const sourceId = 'same-source';
  const oldLeaseUntil = now + 10_000;
  expect(acquireCoordination({ root, origin: 'resource', key: 'pr:o/r#12', owner: 'old-holder',
    sourceId, leaseMs: 10_000, leaseUntil: oldLeaseUntil, now }).status).toBe('acquired');
  const successorLeaseUntil = now + 20_001;
  expect(acquireCoordination({ root, origin: 'resource', key: 'pr:o/r#12', owner: 'successor',
    sourceId, leaseMs: 10_000, leaseUntil: successorLeaseUntil, now: now + 10_001 }).status).toBe('acquired');

  expect(releaseCoordinationBySource({ root, origin: 'resource', sourceId, owner: 'old-holder',
    leaseUntil: oldLeaseUntil, now: now + 10_002 }).status).toBe('stale');
  expect(listCoordination(root, now + 10_002).claims).toContainEqual(expect.objectContaining({
    sourceId, owner: 'successor', leaseUntil: successorLeaseUntil, live: true,
  }));

  expect(releaseCoordinationBySource({ root, origin: 'resource', sourceId, owner: 'successor',
    leaseUntil: successorLeaseUntil, now: now + 10_002 }).status).toBe('released');
  expect(listCoordination(root, now + 10_002).claims).not.toContainEqual(expect.objectContaining({ sourceId }));
});
it('keeps a successor lease when a seat handoff releases its stale snapshot', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const root = join(o.home, '.ashlr', 'fleet');
  const sourceId = 'handoff-race';
  const oldLeaseUntil = now + 10_000;
  acquireCoordination({ root, origin: 'resource', key: 'pr:o/r#13', owner: 'helper',
    sourceId, leaseMs: 10_000, leaseUntil: oldLeaseUntil, now });
  let clock = now, replaced = false;
  const state = emptyState();
  const store: NodesStore = { transaction: fn => {
    const result = fn(state);
    if (!replaced) {
      replaced = true;
      clock = now + 10_001;
      acquireCoordination({ root, origin: 'resource', key: 'pr:o/r#13', owner: 'successor',
        sourceId, leaseMs: 10_000, leaseUntil: now + 20_001, now: clock });
    }
    return result;
  } };
  const result = await applySeatHandoff('helper', {
    ...o, now: () => clock, nodesStore: store, readQuota: async () => exhausted,
    ownerNotice: async () => undefined, busPost: async () => undefined,
  });

  expect(result.handoffs).toHaveLength(1);
  expect(listCoordination(root, clock).claims).toContainEqual(expect.objectContaining({
    sourceId, owner: 'successor', leaseUntil: now + 20_001, live: true,
  }));
});
it('settles a handed-off message claim in the journal and coordination stores alike', async () => {
  const o = await fixture();
  const t = Date.now();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  const opts: SeatOptions = { ...o, now: () => t, readQuota: async () => exhausted,
    ownerNotice: async () => ({ status: 'accepted' }), busPost: async () => ({ status: 'posted' }) };
  const id = 'seat-held-message';
  expect(appendBusInbox({ id, from: 'peer', to: 'helper', priority: 'P1', ttl: 3_600_000, body: 'work' },
    { root: fleetRoot, now: () => t }).status).toBe('posted');
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'helper', leaseMs: 3_600_000, root: fleetRoot }).status).toBe('acquired');
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(t), exhaustedReset: null } }));
  const plan = await planSeatHandoff('helper', opts);
  expect(plan.handoffs.map(h => h.work.ref)).toEqual([`queue:${id}`]);
  const applied = await applySeatHandoff('helper', opts);
  expect(applied.handoffs).toHaveLength(1);
  // The dual-written claim left neither store: a bare coordination release
  // used to orphan the journal lease — busOnly drift and a message that
  // stayed claimed forever.
  expect(inspectBusWorkClaims(fleetRoot).claims).toEqual([]);
  expect(listCoordination(fleetRoot, t).claims.filter(c => c.live && c.key === `queue:${id}`)).toEqual([]);
  expect(readClaimStoreDrift({ root: fleetRoot, now: t }).state).toBe('VERIFIED');
  // The freed message is claimable again — the handoff really released it.
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'other', leaseMs: 60_000, root: fleetRoot }).status).toBe('acquired');
});
it('CLI emits empty roster and dry-run/apply JSON; refuses active or unknown seats', async () => {
  const o = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['seats', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).schema).toBe('phantom-bot-seats.v1');
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--json'], emit, o.home)).toBe(1);
  expect(await readdir(o.root)).toEqual(['seats.json']);
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ apply: false, handoffs: [] });
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--apply', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ apply: true });
  await expect(planSeatHandoff('missing', o)).rejects.toThrow('Unknown seat');
  await rm(join(o.root, 'seats.json'));
  expect(await listSeats(o)).toEqual({ schema: 'phantom-bot-seats.v1', seats: [], handoffsSkipped: 0 });
});
it('CLI seats --seat narrows the roster by seat id or participant label, never fabricating rows', async () => {
  const o = await fixture([seat(), { ...seat(), id: 'reviewer', participantId: 'devin-review', displayName: 'Reviewer' }]);
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['seats', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['helper', 'reviewer']);
  // The config seat id and the bus participant label both name the row —
  // the same exact-match rule `handoffs --seat` applies.
  expect(await runBotsCli(['seats', '--seat', 'reviewer', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['reviewer']);
  expect(await runBotsCli(['seats', '--seat', 'devin-review', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['reviewer']);
  // A ref matching nothing returns an empty seats list, not an error and
  // not the whole roster — the filter narrows, it never fabricates.
  expect(await runBotsCli(['seats', '--seat', 'missing', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ schema: 'phantom-bot-seats.v1', seats: [], handoffsSkipped: 0 });
});
it('CLI seats --key keeps only seats whose live claims overlap the v2 claim key', async () => {
  const o = await fixture([seat(), { ...seat(), id: 'reviewer', participantId: 'devin-review', displayName: 'Reviewer' }]);
  const root = join(o.home, '.ashlr', 'fleet');
  // The CLI read stamps claims against the real clock, so lease against it —
  // the fixture's fixed `now` would already be expired by the time the verb runs.
  const t = Date.now();
  for (const [owner, key, sourceId] of [
    ['helper', 'pr:o/r#1', 'helper-claim'],
    ['devin-review', 'pr:o/r#2', 'reviewer-claim'],
  ] as const) {
    expect(acquireCoordination({ root, origin: 'resource', key, owner, sourceId, leaseMs: 3_600_000, leaseUntil: t + 3_600_000, now: t }).status).toBe('acquired');
  }
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['seats', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['helper', 'reviewer']);
  // The shared claimKeysOverlap verdict every bus read's --key applies:
  // same repo+number matches, a different number on the same repo does not,
  // and a repo: query never reaches pr: claims — unknown stays out.
  expect(await runBotsCli(['seats', '--key', 'pr:o/r#1', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['helper']);
  expect(await runBotsCli(['seats', '--key', 'pr:o/r#2', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id)).toEqual(['reviewer']);
  expect(await runBotsCli(['seats', '--key', 'pr:o/r#3', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats).toEqual([]);
  expect(await runBotsCli(['seats', '--key', 'repo:o/r', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats).toEqual([]);
  // --key composes with --seat, and a malformed key refuses before any read.
  expect(await runBotsCli(['seats', '--seat', 'reviewer', '--key', 'pr:o/r#1', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).seats).toEqual([]);
  expect(await runBotsCli(['seats', '--key', 'bogus', '--json'], emit, o.home)).toBe(1);
});
it('CLI seats --state and the acceptsNewWork pair narrow the roster by posture, never fabricating rows', async () => {
  const o = await fixture([
    { ...seat(), quota: { source: 'lane-budget', lane: 'devin' } },
    { ...seat(), id: 'reviewer', participantId: 'devin-review', displayName: 'Reviewer' },
    { ...seat(), id: 'idler', participantId: 'idler', displayName: 'Idler' },
  ]);
  // Fresh measured lane budget gives helper measured quota evidence — the
  // only seat that can report acceptsNewWork; the other two stay unknown.
  const runsQueue = join(o.home, '.ashlr-runs', 'queue');
  await mkdir(runsQueue, { recursive: true });
  await writeFile(join(runsQueue, 'budget-overrides.json'),
    JSON.stringify({ devin: { weekly_used_pct: 30, as_of: new Date().toISOString() } }));
  // idler holds a live claim so its draining state survives projection;
  // reviewer stays idle on unknown quota, helper stays active on measured.
  const t = Date.now();
  expect(acquireCoordination({ root: join(o.home, '.ashlr', 'fleet'), origin: 'resource',
    key: 'pr:o/r#9', owner: 'idler', sourceId: 'idler-claim',
    leaseMs: 3_600_000, leaseUntil: t + 3_600_000, now: t }).status).toBe('acquired');
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'active', since: iso(), exhaustedReset: null },
    reviewer: { state: 'idle', since: iso(), exhaustedReset: null },
    idler: { state: 'draining', since: iso(), exhaustedReset: null },
  }));
  const out: string[] = [], emit = (text: string) => out.push(text);
  const ids = () => JSON.parse(out.pop()!).seats.map((s: { id: string }) => s.id);
  expect(await runBotsCli(['seats', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['helper', 'reviewer', 'idler']);
  // --state keeps one projected lifecycle state — the same vocabulary
  // `handoffs --state` applies; a kept row still reports its own fields.
  expect(await runBotsCli(['seats', '--state', 'draining', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['idler']);
  expect(await runBotsCli(['seats', '--state', 'idle', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['reviewer']);
  expect(await runBotsCli(['seats', '--state', 'active', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['helper']);
  // --accepts-new-work keeps only seats seatMayClaim would admit — active
  // state plus measured quota; --not-accepting-new-work keeps the rest.
  expect(await runBotsCli(['seats', '--accepts-new-work', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['helper']);
  expect(await runBotsCli(['seats', '--not-accepting-new-work', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['reviewer', 'idler']);
  // The filters compose conjunctively; the pair is contradictory, a state
  // outside the vocabulary refuses, and unmatched verdicts are honest
  // empty pages — never a widened read.
  expect(await runBotsCli(['seats', '--state', 'active', '--accepts-new-work', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual(['helper']);
  expect(await runBotsCli(['seats', '--state', 'idle', '--accepts-new-work', '--json'], emit, o.home)).toBe(0);
  expect(ids()).toEqual([]);
  expect(await runBotsCli(['seats', '--accepts-new-work', '--not-accepting-new-work', '--json'], emit, o.home)).toBe(1);
  expect(await runBotsCli(['seats', '--state', 'bogus', '--json'], emit, o.home)).toBe(1);
});
it('recovers a crash after the durable journal append without duplicate release or notices', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: o.now });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('crash-job'); router.claim(leader, node, 'crash-job');
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' }));
  const busPost = vi.fn(async () => ({ status: 'posted' }));
  const release = vi.spyOn(router, 'release');
  let crash = true;
  const opts: SeatOptions = { ...o, nodesStore: store, readQuota: async () => exhausted, ownerNotice, busPost,
    releaseNode: claim => { if (crash) { crash = false; throw new Error('simulated crash'); } return router.release(claim, true); } };
  await expect(applySeatHandoff('helper', opts)).rejects.toThrow('simulated crash');
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
  expect(state.jobs[0].state).toBe('running');
  expect(ownerNotice).not.toHaveBeenCalled();
  expect((await applySeatHandoff('helper', opts)).handoffs[0].notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  expect((await applySeatHandoff('helper', opts)).handoffs).toEqual([]);
  expect(release).toHaveBeenCalledTimes(1);
  expect(ownerNotice).toHaveBeenCalledTimes(1); expect(busPost).toHaveBeenCalledTimes(1);
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
});
it('retries unconfirmed handoff notices on the next apply until they land', async () => {
  const o = await fixture();
  acquireCoordination({ root: join(o.home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#4', owner: 'helper', sourceId: 'notify-claim', leaseMs: 10000, leaseUntil: now + 10000, now });
  let busFails = true, ownerHalts = true;
  const busPost = vi.fn(async () => { if (busFails) throw new Error(`sk-${'A'.repeat(32)}`); return { status: 'posted' }; });
  const ownerNotice = vi.fn(async () => ({ status: ownerHalts ? 'halted' : 'accepted' }));
  const opts: SeatOptions = { ...o, readQuota: async () => exhausted, busPost, ownerNotice };
  const result = await applySeatHandoff('helper', opts);
  // Failures never undo the release or leak exception text; the receipts
  // record the unconfirmed statuses as retryable debt.
  expect(result.handoffs[0].notifications).toEqual({ bus: 'failed', owner: 'halted' });
  expect(JSON.stringify(result)).not.toContain('sk-');
  // The seat stays eligible through its handoff history, so the next apply
  // retries exactly the unconfirmed channels — the sends dedupe on the same
  // keys, so a retry can never double-post.
  busFails = false; ownerHalts = false;
  const retry = await applySeatHandoff('helper', opts);
  expect(retry.handoffs).toHaveLength(1);
  expect(retry.handoffs[0]!.notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  expect((await applySeatHandoff('helper', opts)).handoffs).toEqual([]);
  expect(busPost).toHaveBeenCalledTimes(2);
  expect(ownerNotice).toHaveBeenCalledTimes(2);
});
it('retries only the unconfirmed notice channels and treats dedupe answers as delivered', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#8', owner: 'helper', sourceId: 'partial-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const busPost = vi.fn(async () => ({ status: 'duplicate' }));
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' }));
  const opts: SeatOptions = { ...o, readQuota: async () => exhausted, busPost, ownerNotice };
  await applySeatHandoff('helper', opts);
  expect(busPost).toHaveBeenCalledTimes(1);
  expect(ownerNotice).toHaveBeenCalledTimes(1);
  // 'duplicate' proves the bus note already landed — only a still-owed
  // channel resends. Corrupt the owner receipt and the next apply retries
  // owner alone.
  const receipts = JSON.parse(await readFile(join(o.root, 'handoff-notices.json'), 'utf8')) as Record<string, { bus?: string; owner?: string }>;
  const handoffId = Object.keys(receipts)[0]!;
  receipts[handoffId]!.owner = 'unavailable';
  await writeFile(join(o.root, 'handoff-notices.json'), JSON.stringify(receipts));
  const again = await applySeatHandoff('helper', opts);
  expect(again.handoffs).toHaveLength(1);
  expect(again.handoffs[0]!.notifications).toEqual({ bus: 'duplicate', owner: 'accepted' });
  expect(busPost).toHaveBeenCalledTimes(1);
  expect(ownerNotice).toHaveBeenCalledTimes(2);
});
it('retries owed handoff notices on an active seat without touching its live work', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#70', owner: 'helper', sourceId: 'active-debt-old', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  // Drain once with both notices unconfirmed: the record journals, the claim
  // releases and the receipts stay failed/halted — owed debt.
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  let busFails = true;
  const busPost = vi.fn(async () => { if (busFails) throw new Error(`sk-${'A'.repeat(32)}`); return { status: 'posted' }; });
  const ownerNotice = vi.fn(async () => ({ status: 'halted' }));
  const first = await applySeatHandoff('helper', { ...o, readQuota: async () => exhausted, busPost, ownerNotice });
  expect(first.handoffs[0]!.notifications).toEqual({ bus: 'failed', owner: 'halted' });
  // The seat recovers to active and picks up new live work — work a handoff
  // must never touch now that the seat is no longer a candidate.
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'active', since: iso(), exhaustedReset: null } }));
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#71', owner: 'helper', sourceId: 'active-debt-new', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  busFails = false;
  const ownerOk = vi.fn(async () => ({ status: 'accepted' }));
  const retry = await applySeatHandoff('helper', { ...o, readQuota: async () => measured, busPost, ownerNotice: ownerOk });
  // Only the journaled record's owed notices resent — the live claim is no
  // handoff candidate, so nothing new journals and nothing releases.
  expect(retry.handoffs).toHaveLength(1);
  expect(retry.handoffs[0]!.handoffId).toBe(first.handoffs[0]!.handoffId);
  expect(retry.handoffs[0]!.notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  expect(retry.state).toBe('active');
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live).map(c => c.key)).toEqual(['pr:o/r#71']);
  expect(busPost).toHaveBeenCalledTimes(2);
  expect(ownerOk).toHaveBeenCalledTimes(1);
  // With the debt settled an active seat refuses again — no work, no notices.
  await expect(applySeatHandoff('helper', { ...o, readQuota: async () => measured, busPost, ownerNotice: ownerOk }))
    .rejects.toThrow('Seat must be draining or idle with open work.');
  expect(busPost).toHaveBeenCalledTimes(2);
});
it('fleet apply retries owed notices on work-ineligible seats and skips clean ones', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#80', owner: 'helper', sourceId: 'fleet-debt-old', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#81', owner: 'reviewer', sourceId: 'fleet-clean', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
  }));
  const busPost = vi.fn(async () => ({ status: 'failed' }));
  const ownerNotice = vi.fn(async () => ({ status: 'halted' }));
  // Measured quota keeps reviewer's active projection honest — exhausted
  // would drain it and make its claim a handoff candidate.
  const first = await applySeatHandoffs({ ...o, readQuota: async () => measured, busPost, ownerNotice });
  expect(first.seats.map(s => [s.seatId, s.outcome])).toEqual([['helper', 'applied'], ['reviewer', 'skipped']]);
  // helper journaled its handoff with unconfirmed notices, then recovered to
  // active — still owed the retry, and holding new live work of its own.
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'active', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
  }));
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#82', owner: 'helper', sourceId: 'fleet-debt-new', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  const result = await applySeatHandoffs({ ...o, readQuota: async () => measured,
    busPost: async () => ({ status: 'posted' }), ownerNotice: async () => ({ status: 'accepted' }) });
  // helper is ineligible for work yet still attempted — applied means the
  // owed notices resent, never a release; reviewer's clean active seat
  // stays skipped.
  expect(result.seats.map(s => [s.seatId, s.eligible, s.outcome])).toEqual([['helper', false, 'applied'], ['reviewer', false, 'skipped']]);
  expect(result.seats[0]).toMatchObject({ state: 'active', handoffs: [expect.objectContaining({
    work: { kind: 'bus-claim', ref: 'pr:o/r#80' }, notifications: { bus: 'posted', owner: 'accepted' } })] });
  expect(result.seats[1]).toMatchObject({ state: 'active', handoffs: [] });
  // No new journal record and every live claim — both seats' — untouched.
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1);
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live).map(c => c.key).sort()).toEqual(['pr:o/r#81', 'pr:o/r#82']);
});
it('reads seat handoff notice debt from the journal and receipts ledger', async () => {
  const o = await fixture();
  // No bots files at all: the journal is verified-absent, so no handoff was
  // ever applied and no notice can be owed.
  expect(await readSeatHandoffNotices(o)).toEqual({ status: 'missing' });
  const record = { schema: 'phantom-bot-handoff.v1', handoffId: 'h-1', seatId: 'helper',
    work: { kind: 'bus-claim', ref: 'pr:o/r#1' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso(now - 3_600_000) };
  const record2 = { ...record, handoffId: 'h-2', work: { kind: 'node-job', ref: 'job-9' }, createdAt: iso(now - 7_200_000) };
  await writeFile(join(o.root, 'handoffs.jsonl'), `${JSON.stringify(record)}\n${JSON.stringify(record2)}\n`);
  // No receipts file: every journaled record owes both channels.
  const all = await readSeatHandoffNotices(o);
  expect(all.status).toBe('ok');
  if (all.status === 'ok') {
    expect(all.skipped).toBe(0);
    expect(all.owed).toHaveLength(2);
    expect(all.owed[0]).toMatchObject({ handoffId: 'h-1', seatId: 'helper', owed: ['bus', 'owner'],
      work: { kind: 'bus-claim', ref: 'pr:o/r#1' }, createdAt: iso(now - 3_600_000) });
    expect(all.owed[1]).toMatchObject({ handoffId: 'h-2', owed: ['bus', 'owner'], work: { kind: 'node-job', ref: 'job-9' } });
  }
  // Confirmed receipts retire their channels: h-1 lands both notices, h-2's
  // duplicate bus answer counts delivered while its failed owner notice
  // stays owed — with its recorded status.
  await writeFile(join(o.root, 'handoff-notices.json'), JSON.stringify({
    'h-1': { bus: 'posted', owner: 'accepted' },
    'h-2': { bus: 'duplicate', owner: 'failed' },
  }));
  const owed = await readSeatHandoffNotices(o);
  expect(owed.status).toBe('ok');
  if (owed.status === 'ok') {
    expect(owed.skipped).toBe(0);
    expect(owed.owed).toHaveLength(1);
    expect(owed.owed[0]).toMatchObject({ handoffId: 'h-2', owed: ['owner'], bus: 'duplicate', owner: 'failed' });
  }
  // A receipts file that is not the plain object saveReceipts writes is
  // unavailable — never an empty debt passed off as fact.
  await writeFile(join(o.root, 'handoff-notices.json'), '[]');
  expect(await readSeatHandoffNotices(o)).toEqual({ status: 'unavailable' });
  await writeFile(join(o.root, 'handoff-notices.json'), '{not json');
  expect(await readSeatHandoffNotices(o)).toEqual({ status: 'unavailable' });
  // Journal rows that cannot name a record — unparseable, null, a bare
  // number and a record missing its work ref — count as skipped coverage on
  // an otherwise-ok read rather than fabricating or dropping debt silently.
  await writeFile(join(o.root, 'handoffs.jsonl'), `${JSON.stringify(record)}\n{corrupt\nnull\n42\n${JSON.stringify({ ...record2, work: { kind: 'bus-claim' } })}\n`);
  await writeFile(join(o.root, 'handoff-notices.json'), '{}');
  const damaged = await readSeatHandoffNotices(o);
  expect(damaged.status).toBe('ok');
  if (damaged.status === 'ok') {
    expect(damaged.skipped).toBe(4);
    expect(damaged.owed.map(r => r.handoffId)).toEqual(['h-1']);
  }
});
it('CLI apply posts a real owner-thread notice with default options', async () => {
  const o = await fixture();
  acquireCoordination({ root: join(o.home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#5', owner: 'helper', sourceId: 'cli-claim', leaseMs: 3600000, leaseUntil: Date.now() + 3600000, now: Date.now() });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const out: string[] = [];
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--apply', '--json'], text => out.push(text), o.home)).toBe(0);
  expect(JSON.parse(out[0]).handoffs[0].notifications.owner).toBe('accepted');
  expect(readOwnerThread({ runsDir: join(o.home, '.ashlr-runs'), settings: emptyOwnerSettings() }).messages).toHaveLength(1);
});
it('seat reads and dry-run handoff do not initialize a missing node store on a fresh home', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const before = await readdir(o.home, { recursive: true });
  const opts = { ...o, readQuota: async () => exhausted };
  expect((await planSeatHandoff('helper', opts)).handoffs).toEqual([]);
  expect(await readdir(o.home, { recursive: true })).toEqual(before);
  await listSeats(opts);
  expect((await readdir(o.home, { recursive: true })).sort()).toEqual([...before, '.phantom/bots/seat-state.json'].sort());
});

it('posts a real bus note to leaders for each handed-off record by default', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#6', owner: 'helper', sourceId: 'bus-note-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' }));
  const opts: SeatOptions = { ...o, readQuota: async () => exhausted, ownerNotice };
  const result = await applySeatHandoff('helper', opts);
  expect(result.handoffs).toHaveLength(1);
  expect(result.handoffs[0]!.notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  expect(page.status).toBe('ok');
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  const envelope = rows[0]!.envelope;
  expect(envelope.id).toBe(result.handoffs[0]!.handoffId);
  expect(envelope.from).toBe('helper');
  expect(envelope.to).toBe('leaders');
  expect(envelope.priority).toBe('P2');
  expect(envelope.channel).toBe('bus');
  expect(envelope.origin_bridge).toBe('bot-seats');
  expect(envelope.body).toEqual({ kind: 'note', text: 'Seat helper handed off bus-claim pr:o/r#6. Done: unknown; left: unknown.' });
  // A replayed apply neither re-appends nor re-notifies.
  expect((await applySeatHandoff('helper', opts)).handoffs).toEqual([]);
  const again = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  expect(again.status === 'ok' ? again.messages : []).toHaveLength(1);
});
it('cites a node-job handoff notice under its job thread and leaves claim keys uncited', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: o.now });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('node-job-7'); router.claim(leader, node, 'node-job-7');
  // A plain runner id stops at 120 characters, and `job:` plus that still fits
  // a 128-character bus label. The uncitable case is a longer bridge id the
  // runner still accepts: `job:` plus these 130 characters is 134. The key is
  // `z`, not hex: a long run of a-f is bare hex and the handoff plan refuses
  // secret-shaped metadata.
  const longJob = `ready:${'z'.repeat(122)}:1`;
  router.enqueue(longJob); router.claim(leader, node, longJob);
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#9', owner: 'helper', sourceId: 'bus-cite-claim', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const opts: SeatOptions = { ...o, nodesStore: store, readQuota: async () => exhausted,
    ownerNotice: async () => ({ status: 'accepted' }) };
  const result = await applySeatHandoff('helper', opts);
  expect(result.handoffs.map(h => `${h.work.kind}:${h.work.ref}`).sort())
    .toEqual([`bus-claim:pr:o/r#9`, 'node-job:node-job-7', `node-job:${longJob}`].sort());
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  expect(page.status).toBe('ok');
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(3);
  const bodyOf = (fragment: string) => {
    const row = rows.find(r => typeof r.envelope.body === 'object' && r.envelope.body !== null &&
      'text' in r.envelope.body && String((r.envelope.body as { text: unknown }).text).includes(fragment));
    expect(row, `notice mentioning ${fragment}`).toBeDefined();
    return row!.envelope.body as Record<string, unknown>;
  };
  // A node-job ref is the job id every `--job` bus read already matches, so the
  // notice carries the same `job:<id>` thread citation work traffic uses.
  const cited = bodyOf('node-job node-job-7');
  expect(cited['thread']).toBe('job:node-job-7');
  expect(busBodyJobIds(cited)).toEqual(['node-job-7']);
  // A ref too long to form a valid bus label cites nothing rather than guessing.
  expect(bodyOf(`node-job ${longJob}`)).not.toHaveProperty('thread');
  // A bus-claim ref is a coordination claim key, never a job citation.
  expect(bodyOf('bus-claim pr:o/r#9')).not.toHaveProperty('thread');
});
it('treats a node claim that lapsed with its session as already-gone work', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  let clock = now;
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: () => clock });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('job'); router.claim(leader, node, 'job');
  // The node goes silent: claim, node session and leader lease all lapse
  // while the job stays 'running' — re-routable, not held by the seat.
  clock = now + 120_000;
  const opts: SeatOptions = { ...o, now: () => clock, nodesStore: store,
    readQuota: async () => exhausted, ownerNotice: async () => undefined, busPost: async () => undefined };
  expect((await planSeatHandoff('helper', opts)).handoffs).toEqual([]);
  const applied = await applySeatHandoff('helper', opts);
  expect(applied.handoffs).toEqual([]);
  expect(applied.state).toBe('idle');
  // The job itself is untouched: it stays running until the router re-dispatches.
  expect(state.jobs[0]).toMatchObject({ id: 'job', state: 'running' });
});
it('does not count a lapsed claim on a still-live node as held seat work', async () => {
  const o = await fixture({ ...seat(), nodeId: 'helper-node' });
  let clock = now;
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: () => clock });
  const node = router.join('helper-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('job'); router.claim(leader, node, 'job');
  // The node keeps beating — its session and the leader lease renew — but the
  // claim itself is never renewed, so at now+35s it has lapsed (now+30s)
  // while the node session still lives (now+50s).
  clock = now + 20_000;
  router.heartbeat(node);
  clock = now + 35_000;
  const opts: SeatOptions = { ...o, now: () => clock, nodesStore: store,
    readQuota: async () => exhausted, ownerNotice: async () => undefined, busPost: async () => undefined };
  expect((await planSeatHandoff('helper', opts)).handoffs).toEqual([]);
  const applied = await applySeatHandoff('helper', opts);
  expect(applied.handoffs).toEqual([]);
  expect(applied.state).toBe('idle');
  expect(state.jobs[0]).toMatchObject({ id: 'job', state: 'running' });
});
it('routes seat-to-seat messages through the seat fleet root and clock', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  for (const handle of ['helper', 'reviewer']) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot, now: o.now }).status).toBe('created');
  }
  const result = await sendSeatMessage({ from: 'helper', to: 'reviewer', text: 'please review' }, o);
  expect(result).toMatchObject({ status: 'posted', to: 'agent:reviewer' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  expect(page.status).toBe('ok');
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.envelope.from).toBe('agent:helper');
  expect(rows[0]!.envelope.to).toBe('agent:reviewer');
  expect(rows[0]!.receivedAt).toBe(now);
});
it('CLI message routes seat DMs by seat id and owner notices through the configured thread', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'seat-reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  for (const handle of ['helper', 'seat-reviewer']) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot, now: o.now }).status).toBe('created');
  }
  const out: string[] = [], emit = (text: string) => out.push(text);
  // --to accepts the seat id; the DM still addresses the participantId.
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer', '--text', 'please review', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'posted', to: 'agent:seat-reviewer' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.envelope.from).toBe('agent:helper');
  expect(rows[0]!.envelope.to).toBe('agent:seat-reviewer');

  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'owner', '--text', 'seat check-in', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'accepted' });
  const thread = readOwnerThread({ runsDir: join(o.home, '.ashlr-runs'), settings: emptyOwnerSettings() });
  expect(thread.messages.map(m => m.text)).toContain('seat check-in');
  // The owner notice mirrors onto the same fleet root the seat DMs use.
  const mirrored = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  const mirrorRows = mirrored.status === 'ok' ? mirrored.messages : [];
  expect(mirrorRows.some(r => r.envelope.id.startsWith('ot-seat-message:'))).toBe(true);

  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false });
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'nobody', '--text', 'hi', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false, error: 'Unknown seat.' });
});
it('exits nonzero when a seat message send is refused or unavailable', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'seat-reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  const out: string[] = [], emit = (text: string) => out.push(text);
  // Neither participantId is a registered bus identity: the DM refuses before
  // any envelope posts, and the verb must not report that refusal as success.
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer', '--text', 'hello', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'unknown-sender' });
  expect(registerAgentIdentity({ handle: 'helper' }, { root: fleetRoot, now: o.now }).status).toBe('created');
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer', '--text', 'hello', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'unknown-recipient' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  expect(page.status === 'ok' ? page.messages : []).toHaveLength(0);
  // An owner notice whose thread store cannot be written reports unavailable;
  // that is a failed send too, not a silent success. The CLI builds owner
  // options from --home alone, so the thread runs dir is <home>/.ashlr-runs.
  await writeFile(join(o.home, '.ashlr-runs'), 'not a directory');
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'owner', '--text', 'seat check-in', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'unavailable' });
});
it('carries the shared v2 note fields on seat-to-seat messages', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  for (const handle of ['helper', 'reviewer']) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot, now: o.now }).status).toBe('created');
  }
  const result = await sendSeatMessage({ from: 'helper', to: 'reviewer', text: 'handoff notes',
    kind: 'context', thread: 'job:job-9', refs: ['pr:12', 'job:job-9'], replyTo: 'env-parent' }, o);
  expect(result).toMatchObject({ status: 'posted', to: 'agent:reviewer' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.envelope.body).toEqual({ kind: 'context', text: 'handoff notes',
    thread: 'job:job-9', refs: ['pr:12', 'job:job-9'], inReplyTo: 'env-parent' });
  // The same --job/--thread/--in-reply-to reads and conversation threading
  // every other send feeds find the seat message in the same pass.
  expect(busBodyJobIds(rows[0]!.envelope.body)).toEqual(['job-9']);
});
it('refuses note fields on owner notices', async () => {
  const o = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  // An owner notice has no bus body to carry kind/thread/refs/replyTo; the
  // send refuses them rather than silently dropping the citation.
  await expect(sendSeatMessage({ from: 'helper', to: 'owner', text: 'hi', thread: 'job:x' }, o))
    .rejects.toThrow('Note fields need a seat recipient.');
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'owner', '--text', 'hi',
    '--thread', 'job:x', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false, error: 'Note fields need a seat recipient.' });
});
it('resolves one seat label the same way on both ends of a seat message', async () => {
  // 'first' is seat one's id and seat two's participantId: the participantId
  // wins on both ends, so the from side cannot silently swap seats by roster
  // order the way an OR-match did.
  const first = { id: 'first', kind: 'local', displayName: 'First', participantId: 'p-first', capabilities: ['code'], quota: { source: 'none' } };
  const second = { id: 'second', kind: 'local', displayName: 'Second', participantId: 'first', capabilities: ['code'], quota: { source: 'none' } };
  const o = await fixture([first, second]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  for (const handle of ['p-first', 'first']) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot, now: o.now }).status).toBe('created');
  }
  const result = await sendSeatMessage({ from: 'first', to: 'p-first', text: 'ping' }, o);
  expect(result).toMatchObject({ status: 'posted' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  // 'first' names seat two's participantId on the from side too — the same
  // seat --to first resolves — never seat one's id by roster order.
  expect(rows[0]!.envelope.from).toBe('agent:first');
  expect(rows[0]!.envelope.to).toBe('agent:p-first');
});
it('CLI message forwards the note fields and keeps them message-only', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  for (const handle of ['helper', 'reviewer']) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot, now: o.now }).status).toBe('created');
  }
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer', '--text', 'sync',
    '--kind', 'context', '--thread', 'job:cli-1', '--ref', 'pr:7', '--ref', 'job:cli-1',
    '--reply-to', 'env-9', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!)).toMatchObject({ status: 'posted', to: 'agent:reviewer' });
  const page = listBusInboxAfter(0, 100, { root: fleetRoot, now: o.now });
  const rows = page.status === 'ok' ? page.messages : [];
  expect(rows).toHaveLength(1);
  expect(rows[0]!.envelope.body).toEqual({ kind: 'context', text: 'sync', thread: 'job:cli-1',
    refs: ['pr:7', 'job:cli-1'], inReplyTo: 'env-9' });
  // The note fields belong to message alone: other verbs still refuse them,
  // and a bad --kind is a usage error like `agents bus dm` keeps.
  expect(await runBotsCli(['seats', '--thread', 'job:x', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false });
  expect(await runBotsCli(['message', '--from', 'helper', '--to', 'reviewer', '--text', 'x', '--kind', 'bogus'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false, error: '--kind must be note or context.' });
});
it('counts claims held under any label of the seat identity as open work', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  expect(registerAgentIdentity({ handle: 'helper', aliases: ['helper-alias'] }, { root: fleetRoot, now: o.now }).status).toBe('created');
  for (const [key, owner, sourceId] of [
    ['pr:o/r#8', 'helper-alias', 'alias-claim'],
    ['pr:o/r#9', 'agent:helper', 'address-claim'],
    ['pr:o/r#10', 'unrelated', 'other-claim'],
  ] as const) {
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 3600000, leaseUntil: now + 3600000, now }).status).toBe('acquired');
  }
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const opts: SeatOptions = { ...o, readQuota: async () => exhausted,
    ownerNotice: async () => ({ status: 'accepted' }), busPost: async () => ({ status: 'posted' }) };
  const listed = await listSeats(opts);
  expect(listed.seats[0]!.state).toBe('draining');
  expect(listed.seats[0]!.claims.map(c => c.owner).sort()).toEqual(['agent:helper', 'helper-alias']);
  const plan = await planSeatHandoff('helper', opts);
  expect(plan.handoffs.map(h => h.work.ref).sort()).toEqual(['pr:o/r#8', 'pr:o/r#9']);
  const applied = await applySeatHandoff('helper', opts);
  expect(applied.handoffs).toHaveLength(2);
  expect(applied.state).toBe('idle');
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live).map(c => c.owner)).toEqual(['unrelated']);
});
it('keeps exact-label seat claims when the identity registry is unreadable', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  registerAgentIdentity({ handle: 'helper', aliases: ['helper-alias'] }, { root: fleetRoot, now: o.now });
  for (const [key, owner, sourceId] of [
    ['pr:o/r#11', 'helper', 'exact-claim'],
    ['pr:o/r#12', 'helper-alias', 'alias-claim'],
  ] as const) {
    acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 3600000, leaseUntil: now + 3600000, now });
  }
  await writeFile(join(fleetRoot, 'agent-identities', 'registry.json'), '{broken', { mode: 0o600 });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const listed = await listSeats({ ...o, readQuota: async () => exhausted });
  expect(listed.seats[0]!.claims.map(c => c.owner)).toEqual(['helper']);
  expect(listed.seats[0]!.state).toBe('draining');
});
it('reports an unavailable bus store honestly instead of claiming a posted note', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#7', owner: 'helper', sourceId: 'bus-down-claim', leaseMs: 3600000, leaseUntil: Date.now() + 3600000, now: Date.now() });
  await writeFile(join(fleetRoot, 'bus-inbox'), 'not a directory');
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const result = await applySeatHandoff('helper', { ...o, readQuota: async () => exhausted,
    ownerNotice: async () => ({ status: 'accepted' }) });
  expect(result.handoffs[0]!.notifications).toEqual({ bus: 'unavailable', owner: 'accepted' });
});
it('applies every eligible seat fleet-wide and reports each outcome', async () => {
  const reviewer = { id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'reviewer', capabilities: ['review'], quota: { source: 'none' } };
  const o = await fixture([seat(), reviewer]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#30', owner: 'helper', sourceId: 'fleet-apply-one', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#31', owner: 'reviewer', sourceId: 'fleet-apply-two', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
  }));
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' }));
  const busPost = vi.fn(async () => ({ status: 'posted' }));
  // helper drains on exhausted quota; reviewer stays active on measured quota
  // and keeps its claim — an active seat is never a handoff candidate.
  const opts: SeatOptions = { ...o, readQuota: async s => s.id === 'reviewer' ? measured : exhausted, ownerNotice, busPost };
  const result = await applySeatHandoffs(opts);
  expect(result.schema).toBe('phantom-bot-handoffs-apply.v1');
  expect(result.apply).toBe(true);
  expect(result.seats.map(s => [s.seatId, s.outcome])).toEqual([['helper', 'applied'], ['reviewer', 'skipped']]);
  const helper = result.seats[0]!;
  expect(helper).toMatchObject({ seatId: 'helper', participantId: 'helper', eligible: true, state: 'idle' });
  expect(helper.handoffs).toHaveLength(1);
  expect(helper.handoffs[0]!.work.ref).toBe('pr:o/r#30');
  expect(helper.handoffs[0]!.notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  expect(result.seats[1]).toMatchObject({ seatId: 'reviewer', participantId: 'reviewer', eligible: false, outcome: 'skipped', state: 'active', handoffs: [] });
  // helper's claim released; the active seat keeps its work untouched.
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live).map(c => c.owner)).toEqual(['reviewer']);
  expect(ownerNotice).toHaveBeenCalledTimes(1);
  expect(busPost).toHaveBeenCalledTimes(1);
  // Idempotent re-run: helper is now idle-with-history — still eligible, apply is a no-op.
  const again = await applySeatHandoffs(opts);
  expect(again.seats.map(s => [s.seatId, s.outcome])).toEqual([['helper', 'applied'], ['reviewer', 'skipped']]);
  expect(again.seats[0]!.handoffs).toEqual([]);
  expect(ownerNotice).toHaveBeenCalledTimes(1);
  expect(busPost).toHaveBeenCalledTimes(1);
});
it('reports a failed seat without stopping the rest of the fleet apply', async () => {
  const stuck = { id: 'stuck', kind: 'local', displayName: 'Stuck', participantId: 'stuck', capabilities: ['code'], quota: { source: 'none' }, nodeId: 'stuck-node' };
  const o = await fixture([seat(), stuck]);
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#40', owner: 'helper', sourceId: 'fleet-fail-ok', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    stuck: { state: 'draining', since: iso(), exhaustedReset: null },
  }));
  const state = emptyState();
  const store: NodesStore = { transaction: fn => fn(state) };
  const router = new DriveNodes(store, { now: o.now });
  const node = router.join('stuck-node')!;
  const leader = router.heartbeat(node)!.leader!;
  router.enqueue('stuck-job'); router.claim(leader, node, 'stuck-job');
  const opts: SeatOptions = { ...o, nodesStore: store, readQuota: async () => exhausted,
    releaseNode: () => false,
    ownerNotice: async () => ({ status: 'accepted' }), busPost: async () => ({ status: 'posted' }) };
  const result = await applySeatHandoffs(opts);
  expect(result.seats.map(s => [s.seatId, s.outcome])).toEqual([['helper', 'applied'], ['stuck', 'failed']]);
  expect(result.seats[0]).toMatchObject({ eligible: true, handoffs: [expect.objectContaining({ work: { kind: 'bus-claim', ref: 'pr:o/r#40' } })] });
  expect(result.seats[1]).toMatchObject({ seatId: 'stuck', participantId: 'stuck', eligible: true, state: 'draining', handoffs: [] });
  expect(result.seats[1]!.reason).toBe('Node claim release refused.');
  // helper still released its claim; stuck's job stays held for a retry, and
  // its journaled record means the next apply resumes the release.
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live)).toHaveLength(0);
  expect(state.jobs[0]!.state).toBe('running');
  expect((await readFile(join(o.root, 'handoffs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
});
it('reports a contended seat when the handoff store lock is held', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#50', owner: 'helper', sourceId: 'fleet-lock', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const lock = acquireLocalStoreLock(join(o.root, 'handoff.lock'), 0);
  expect(lock).not.toBeNull();
  try {
    const result = await applySeatHandoffs({ ...o, readQuota: async () => exhausted,
      ownerNotice: async () => ({ status: 'accepted' }), busPost: async () => ({ status: 'posted' }) });
    expect(result.seats).toEqual([expect.objectContaining({ seatId: 'helper', participantId: 'helper',
      eligible: true, outcome: 'contended', state: 'draining', handoffs: [] })]);
    expect(result.seats[0]!.reason).toBe('Seat handoff store unavailable or contended.');
    // Nothing was journaled or released while the lock stayed held.
    expect(listCoordination(fleetRoot, now).claims.filter(c => c.live)).toHaveLength(1);
  } finally { releaseLocalStoreLock(lock); }
});
it('CLI handoffs --apply drains the fleet and reports per-seat outcomes', async () => {
  const o = await fixture();
  acquireCoordination({ root: join(o.home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#60', owner: 'helper', sourceId: 'cli-fleet', leaseMs: 3600000, leaseUntil: Date.now() + 3600000, now: Date.now() });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['handoffs', '--apply', '--json'], emit, o.home)).toBe(0);
  const result = JSON.parse(out.pop()!);
  expect(result.schema).toBe('phantom-bot-handoffs-apply.v1');
  expect(result.apply).toBe(true);
  expect(result.seats).toEqual([expect.objectContaining({ seatId: 'helper', participantId: 'helper', eligible: true, outcome: 'applied' })]);
  expect(result.seats[0].handoffs).toHaveLength(1);
  expect(result.seats[0].handoffs[0].work.ref).toBe('pr:o/r#60');
});

it('counts claims held under any registered label of the seat identity and plans their handoff', async () => {
  const o = await fixture({ ...seat(), participantId: 'helper-seat' });
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  expect(registerAgentIdentity({ handle: 'helper-seat', aliases: ['helper-alias'],
    runtime: { cli: 'devin', provider: 'devin', model: null } }, { root: fleetRoot, now: () => now }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'other-bot' }, { root: fleetRoot, now: () => now }).status).toBe('created');
  const claim = (key: string, owner: string, sourceId: string) => {
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 10_000, leaseUntil: now + 10_000, now }).status).toBe('acquired');
  };
  claim('pr:o/r#7', 'helper-alias', 'alias-claim');
  claim('pr:o/r#8', 'agent:helper-seat', 'address-claim');
  claim('pr:o/r#9', 'helper-seat', 'exact-claim');
  claim('pr:o/r#10', 'agent:other-bot', 'other-claim');
  const row = (await listSeats({ ...o, readQuota: async () => measured })).seats[0]!;
  expect(row.claimsOwner).toEqual({ ref: 'helper-seat', identity: stableAgentId('helper-seat'), registry: 'available' });
  expect(row.claims.map(c => c.sourceId).sort()).toEqual(['address-claim', 'alias-claim', 'exact-claim']);
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const plan = await planSeatHandoff('helper', { ...o, readQuota: async () => exhausted });
  expect(plan.handoffs.map(h => h.work.ref).sort()).toEqual(['pr:o/r#7', 'pr:o/r#8', 'pr:o/r#9']);
  expect(JSON.stringify(plan)).not.toContain('token');
});
it('reports missing and unreadable registries honestly while matching falls back to the exact label', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  const claim = (key: string, owner: string, sourceId: string) => {
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 10_000, leaseUntil: now + 10_000, now }).status).toBe('acquired');
  };
  claim('pr:o/r#11', 'helper', 'exact');
  claim('pr:o/r#12', 'helper-alias', 'alias');
  let row = (await listSeats(o)).seats[0]!;
  expect(row.claimsOwner).toEqual({ ref: 'helper', identity: null, registry: 'missing' });
  expect(row.claims.map(c => c.sourceId)).toEqual(['exact']);
  expect(registerAgentIdentity({ handle: 'helper', aliases: ['helper-alias'] }, { root: fleetRoot, now: () => now }).status).toBe('created');
  row = (await listSeats(o)).seats[0]!;
  expect(row.claimsOwner).toEqual({ ref: 'helper', identity: stableAgentId('helper'), registry: 'available' });
  expect(row.claims.map(c => c.sourceId).sort()).toEqual(['alias', 'exact']);
  await writeFile(join(fleetRoot, 'agent-identities', 'registry.json'), '{corrupt');
  row = (await listSeats(o)).seats[0]!;
  expect(row.claimsOwner).toEqual({ ref: 'helper', identity: null, registry: 'unavailable' });
  expect(row.claims.map(c => c.sourceId)).toEqual(['exact']);
});
it('keeps exact-label matching when the registry cannot resolve the seat', async () => {
  const o = await fixture({ ...seat(), participantId: 'unregistered-seat' });
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  expect(registerAgentIdentity({ handle: 'helper', aliases: ['helper-alias'] }, { root: fleetRoot, now: () => now }).status).toBe('created');
  const claim = (key: string, owner: string, sourceId: string) => {
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 10_000, leaseUntil: now + 10_000, now }).status).toBe('acquired');
  };
  claim('pr:o/r#13', 'helper-alias', 'alias');
  claim('pr:o/r#14', 'unregistered-seat', 'exact');
  const row = (await listSeats(o)).seats[0]!;
  expect(row.claimsOwner).toEqual({ ref: 'unregistered-seat', identity: null, registry: 'available' });
  expect(row.claims.map(c => c.sourceId)).toEqual(['exact']);
});
it('tolerates damaged handoff journal rows on the seat reads and refuses the plan/apply reads', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#70', owner: 'helper', sourceId: 'journal-damage', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const record = { schema: 'phantom-bot-handoff.v1', handoffId: 'a'.repeat(64), seatId: 'helper',
    work: { kind: 'bus-claim', ref: 'pr:o/r#1' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() };
  // One good record, one unparseable line and one `null` line: the tolerant
  // parse keeps the record and counts the two damaged rows.
  await writeFile(join(o.root, 'handoffs.jsonl'), `${JSON.stringify(record)}\n{corrupt\nnull\n`);
  const view = await listSeats({ ...o, readQuota: async () => measured });
  expect(view.handoffsSkipped).toBe(2);
  expect(view.seats[0]!.handoffs.map(h => h.handoffId)).toEqual(['a'.repeat(64)]);
  expect((await readBotSeats({ ...o, readQuota: async () => measured })).handoffsSkipped).toBe(2);
  // The claim and participant projections answer instead of throwing.
  expect(await seatMayClaim('helper', { ...o, readQuota: async () => measured })).toBe(false);
  expect((await seatParticipants(o)).map(p => p.participantId)).toEqual(['helper']);
  // Dedup and eligibility need the complete journal: every plan/apply read
  // refuses with the fixed phrase rather than plan against a partial record.
  await expect(planSeatHandoffs(o)).rejects.toThrow('Seat handoff journal unreadable.');
  await expect(planSeatHandoff('helper', o)).rejects.toThrow('Seat handoff journal unreadable.');
  await expect(applySeatHandoffs(o)).rejects.toThrow('Seat handoff journal unreadable.');
  await expect(applySeatHandoff('helper', o)).rejects.toThrow('Seat handoff journal unreadable.');
  // Nothing was journaled, released or notified.
  expect(listCoordination(fleetRoot, now).claims.filter(c => c.live)).toHaveLength(1);
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['seats', '--json'], emit, o.home)).toBe(0);
  expect(JSON.parse(out.pop()!).handoffsSkipped).toBe(2);
  expect(await runBotsCli(['handoffs', '--json'], emit, o.home)).toBe(1);
  expect(JSON.parse(out.pop()!).error).toBe('Seat handoff journal unreadable.');
});
it('refuses the apply on a damaged handoff notices file rather than drop or resend receipts', async () => {
  const o = await fixture();
  const fleetRoot = join(o.home, '.ashlr', 'fleet');
  acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'pr:o/r#71', owner: 'helper', sourceId: 'notices-damage', leaseMs: 3600000, leaseUntil: now + 3600000, now });
  await writeFile(join(o.root, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: iso(), exhaustedReset: null } }));
  const ownerNotice = vi.fn(async () => ({ status: 'accepted' }));
  const busPost = vi.fn(async () => ({ status: 'posted' }));
  const opts: SeatOptions = { ...o, readQuota: async () => exhausted, ownerNotice, busPost };
  // The receipts map is the apply's notice-dedup evidence and only a plain
  // object survives the saveReceipts round trip: `[]` would silently drop
  // every string-keyed receipt on the next save and resend both notices,
  // while `null`, primitives and malformed JSON threw raw errors mid-apply.
  // Each damaged shape now refuses with the fixed phrase before anything
  // persists, journals, releases or notifies — and leaves the file as found.
  for (const bad of ['[]', 'null', '42', '"receipts"', '{not json']) {
    await writeFile(join(o.root, 'handoff-notices.json'), bad, { mode: 0o600 });
    await expect(applySeatHandoff('helper', opts)).rejects.toThrow('Seat handoff notices unreadable.');
    const fleet = await applySeatHandoffs(opts);
    expect(fleet.seats[0]).toMatchObject({ seatId: 'helper', outcome: 'failed', reason: 'Seat handoff notices unreadable.' });
    expect(listCoordination(fleetRoot, now).claims.filter(c => c.live)).toHaveLength(1);
    expect(await readdir(o.root)).not.toContain('handoffs.jsonl');
    expect(await readFile(join(o.root, 'handoff-notices.json'), 'utf8')).toBe(bad);
  }
  expect(ownerNotice).not.toHaveBeenCalled();
  expect(busPost).not.toHaveBeenCalled();
  // A repaired receipts map lets the same apply run to completion.
  await writeFile(join(o.root, 'handoff-notices.json'), '{}', { mode: 0o600 });
  const applied = await applySeatHandoff('helper', opts);
  expect(applied.handoffs).toHaveLength(1);
  expect(applied.handoffs[0]!.notifications).toEqual({ bus: 'posted', owner: 'accepted' });
  expect(ownerNotice).toHaveBeenCalledTimes(1);
  expect(busPost).toHaveBeenCalledTimes(1);
});
it('probes seat-store file sizes — absent, measured, over-bound kept and unsafe refused', async () => {
  // An absent home is a verified-missing store: real zeros, never a throw.
  const empty = await mkdtemp(join(tmpdir(), 'bot-seat-sizes-')); homes.push(empty);
  expect(inspectSeatStoreSizes(empty)).toEqual({ source: 'missing',
    seats: { source: 'missing' }, states: { source: 'missing' },
    handoffs: { source: 'missing' }, notices: { source: 'missing' } });

  // A probed store reports each file's on-disk byte size; files never
  // written stay verified-missing.
  const o = await fixture();
  const seatsBytes = (await stat(join(o.root, 'seats.json'))).size;
  const sizes = inspectSeatStoreSizes(o.home);
  expect(sizes.source).toBe('available');
  expect(sizes.seats).toEqual({ source: 'available', bytes: seatsBytes });
  expect(sizes.states).toEqual({ source: 'missing' });
  expect(sizes.handoffs).toEqual({ source: 'missing' });
  expect(sizes.notices).toEqual({ source: 'missing' });

  // A file past SEAT_FILE_MAX_BYTES still reports 'available' with its true
  // size — the capacity read measures the wall safe() trips, where the
  // count probe only reports the file unsafe.
  await writeFile(join(o.root, 'handoffs.jsonl'), 'x'.repeat(SEAT_FILE_MAX_BYTES + 1));
  const over = inspectSeatStoreSizes(o.home);
  expect(over.handoffs).toEqual({ source: 'available', bytes: SEAT_FILE_MAX_BYTES + 1 });

  // A path safe() would refuse for another reason — here a directory where
  // a file belongs — reports 'unavailable' for that file alone.
  await mkdir(join(o.root, 'seat-state.json'));
  const unsafe = inspectSeatStoreSizes(o.home);
  expect(unsafe.source).toBe('available');
  expect(unsafe.states).toEqual({ source: 'unavailable' });
  expect(unsafe.seats.source).toBe('available');

  // A file where the bots directory belongs makes the whole probe
  // unavailable — the same directory rule safe() enforces.
  const blocked = await mkdtemp(join(tmpdir(), 'bot-seat-sizes-')); homes.push(blocked);
  await writeFile(join(blocked, '.phantom'), 'not a directory');
  expect(inspectSeatStoreSizes(blocked).source).toBe('unavailable');
});
