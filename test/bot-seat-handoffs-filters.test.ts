import { mkdtemp, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { filterSeatHandoffsPlan, planSeatHandoffs, readSeatHandoffsPlan, seatHandoffFeedCitation, type QuotaEvidence, type SeatHandoffsFilter, type SeatHandoffsPlan, type SeatOptions } from '../src/core/bots/seats.js';
import { acquireCoordination, teamClaimKey } from '../src/core/agents/claim-store.js';
import type { BusWorkFeedReadResult } from '../src/core/agents/bus-work-feed-read.js';
import { runBotsCli } from '../src/cli/bots.js';

const homes: string[] = [];
const now = Date.parse('2026-11-18T12:00:00Z');
const iso = (n = now) => new Date(n).toISOString();
const unknown: QuotaEvidence = { status: 'unknown', reason: 'missing-key', asOf: null };
const devinSeat = () => ({ id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper', capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' } });
const localSeat = (id: string, participantId = id) => ({ id, kind: 'local', displayName: id, participantId, capabilities: ['review'], quota: { source: 'none' } });

/**
 * Three-seat roster exercising every filter dimension: `helper` drains with
 * two pending claims, `rev-bot` (seat id `reviewer`, a distinct participant
 * label) stays active and ineligible, `idler` is eligible through handoff
 * history with nothing pending.
 */
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'bot-seat-filters-')); homes.push(home);
  const root = join(home, '.phantom', 'bots');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1',
    seats: [devinSeat(), localSeat('reviewer', 'rev-bot'), localSeat('idler')] }));
  const fleetRoot = join(home, '.ashlr', 'fleet');
  // Claims lease against the real clock: the CLI reads plans at Date.now()
  // while the core tests inject the frozen `now` — liveness is only an
  // upper bound (`now < leaseUntil`), so a real-time lease stays live under
  // both reads.
  const claim = (key: string, owner: string, sourceId: string) => {
    const realNow = Date.now();
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key, owner, sourceId,
      leaseMs: 3_600_000, leaseUntil: realNow + 3_600_000, now: realNow }).status).toBe('acquired');
  };
  claim('pr:o/r#20', 'helper', 'helper-claim-one');
  claim('pr:o/r#21', 'helper', 'helper-claim-two');
  claim('pr:o/r#22', 'rev-bot', 'reviewer-claim');
  await writeFile(join(root, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: iso(), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(), exhaustedReset: null },
    idler: { state: 'idle', since: iso(), exhaustedReset: null },
  }));
  // idler is eligible only through prior handoff history: apply retries its unfinished notices.
  await writeFile(join(root, 'handoffs.jsonl'), JSON.stringify({ schema: 'phantom-bot-handoff.v1',
    handoffId: 'old-handoff', seatId: 'idler', work: { kind: 'bus-claim', ref: 'pr:o/r#9' },
    done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() }) + '\n');
  const o: SeatOptions = { home, now: () => now, runs: join(home, 'runs'), readQuota: async () => unknown };
  return { home, root, o };
}
afterEach(async () => { await Promise.all(homes.splice(0).map(h => rm(h, { recursive: true, force: true }))); });

const seatIds = (plan: { seats: { seatId: string }[] }) => plan.seats.map(s => s.seatId);

it('narrows the fleet handoff plan by seat id and participant label', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  expect(seatIds(plan)).toEqual(['helper', 'reviewer', 'idler']);
  // --seat matches the config seat id or the bus participant label exactly.
  expect(seatIds(filterSeatHandoffsPlan(plan, { seat: 'helper' }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { seat: 'rev-bot' }))).toEqual(['reviewer']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { seat: 'missing' }))).toEqual([]);
});

it('narrows by lifecycle state and eligibility verdict', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  expect(seatIds(filterSeatHandoffsPlan(plan, { state: 'draining' }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { state: 'idle' }))).toEqual(['idler']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { state: 'active' }))).toEqual(['reviewer']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { eligible: true }))).toEqual(['helper', 'idler']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { eligible: false }))).toEqual(['reviewer']);
});

it('narrows by pending work and contains over held-work text', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  // Only eligible seats carry records, so --pending is the "what would move" slice.
  expect(seatIds(filterSeatHandoffsPlan(plan, { pending: true }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { pending: false }))).toEqual(['reviewer', 'idler']);
  // --contains is record-level: helper keeps only the matching claim, seats
  // left with no matching record drop out entirely.
  const narrowed = filterSeatHandoffsPlan(plan, { contains: 'O/R#20' });
  expect(narrowed.seats).toHaveLength(1);
  expect(narrowed.seats[0]).toMatchObject({ seatId: 'helper' });
  expect(narrowed.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { contains: 'nothing-matches' }))).toEqual([]);
  // pending composes after contains: a seat whose only records miss the
  // needle is not pending for this query.
  expect(seatIds(filterSeatHandoffsPlan(plan, { contains: 'o/r#20', pending: true }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { contains: 'o/r#20', state: 'idle' }))).toEqual([]);
});

it('narrows pending handoff records by claim-key overlap', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  // helper's two pending bus-claim refs are pr: claim keys; --key keeps only
  // the records whose ref overlaps under the shared claimKeysOverlap verdict.
  const byPr = filterSeatHandoffsPlan(plan, { key: 'pr:o/r#20' });
  expect(byPr.seats).toHaveLength(1);
  expect(byPr.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
  expect(byPr.filter).toEqual({ key: 'pr:o/r#20' });
  // A key no record's work touches returns the honest empty plan — including
  // a value no bus claim key parses, which claimKeysOverlap never matches.
  expect(filterSeatHandoffsPlan(plan, { key: 'pr:o/r#99' }).seats).toEqual([]);
  expect(filterSeatHandoffsPlan(plan, { key: 'queue:nope' }).seats).toEqual([]);
  expect(filterSeatHandoffsPlan(plan, { key: 'not-a-key' }).seats).toEqual([]);
  // --key composes with the seat/state predicates and the other record filters.
  expect(seatIds(filterSeatHandoffsPlan(plan, { key: 'pr:o/r#20', seat: 'helper' }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { key: 'pr:o/r#20', state: 'idle' }))).toEqual([]);
  expect(seatIds(filterSeatHandoffsPlan(plan, { key: 'pr:o/r#20', contains: 'o/r#21' }))).toEqual([]);
});

it('matches node-job handoff refs through the feed jobs the key blocks', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  // A synthetic node-job record isolates the feed-citation half of --key:
  // the record's ref is a job id, not a claim key, so only the caller's
  // keyBlockedJobIds thunk can prove the overlap.
  const nodePlan: SeatHandoffsPlan = {
    schema: plan.schema, apply: false,
    seats: [{
      seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true,
      handoffs: [{
        schema: 'phantom-bot-handoff.v1', handoffId: 'nh-1', seatId: 'helper',
        work: { kind: 'node-job', ref: 'job-1' }, done: 'unknown', left: 'unknown',
        branch: null, pr: null, createdAt: iso(),
      }],
    }],
  };
  const cited = filterSeatHandoffsPlan(nodePlan, { key: 'repo:o/r' }, undefined, () => ['job-1']);
  expect(cited.seats).toHaveLength(1);
  expect(cited.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['job-1']);
  // No citation — or one naming other jobs — a node-job cites nothing provable.
  expect(filterSeatHandoffsPlan(nodePlan, { key: 'repo:o/r' }).seats).toEqual([]);
  expect(filterSeatHandoffsPlan(nodePlan, { key: 'repo:o/r' }, undefined, () => ['job-2']).seats).toEqual([]);
  // The thunk runs lazily: bus-claim records decide on key text alone and
  // never pay the feed citation.
  let calls = 0;
  const thunk = () => { calls++; return ['job-1']; };
  filterSeatHandoffsPlan(plan, { key: 'pr:o/r#20' }, undefined, thunk);
  expect(calls).toBe(0);
  filterSeatHandoffsPlan(nodePlan, { key: 'repo:o/r' }, undefined, thunk);
  expect(calls).toBeGreaterThan(0);
});

it('narrows pending handoff records by the repo their claim keys scope to', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  // helper's pending bus-claim refs are pr: keys scoping to o/r — --repo
  // keeps records whose claim-key scope names the repo, the same
  // claimKeyRepoMatch verdict every bus --repo read applies, and decides on
  // the claim key's own text: no feed citation ever runs for it.
  let calls = 0;
  const byRepo = filterSeatHandoffsPlan(plan, { repo: 'o/r' },
    () => { calls++; return []; }, () => { calls++; return []; });
  expect(calls).toBe(0);
  expect(byRepo.seats).toHaveLength(1);
  expect(byRepo.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20', 'pr:o/r#21']);
  expect(byRepo.filter).toEqual({ repo: 'o/r' });
  // A repo no record's work scopes to returns the honest empty plan.
  expect(filterSeatHandoffsPlan(plan, { repo: 'other/repo' }).seats).toEqual([]);
  // --repo composes with the seat/state predicates and the other record filters.
  expect(seatIds(filterSeatHandoffsPlan(plan, { repo: 'o/r', seat: 'helper' }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { repo: 'o/r', state: 'idle' }))).toEqual([]);
  expect(seatIds(filterSeatHandoffsPlan(plan, { repo: 'o/r', key: 'pr:o/r#20' }))).toEqual(['helper']);
  expect(seatIds(filterSeatHandoffsPlan(plan, { repo: 'o/r', contains: 'o/r#21' }))).toEqual(['helper']);
  // A node-job ref is a job id proving no repo — it never matches, so a
  // seat holding only node-job work drops out under --repo entirely.
  const nodePlan: SeatHandoffsPlan = {
    schema: plan.schema, apply: false,
    seats: [{
      seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true,
      handoffs: [{
        schema: 'phantom-bot-handoff.v1', handoffId: 'nh-1', seatId: 'helper',
        work: { kind: 'node-job', ref: 'job-1' }, done: 'unknown', left: 'unknown',
        branch: null, pr: null, createdAt: iso(),
      }],
    }],
  };
  expect(filterSeatHandoffsPlan(nodePlan, { repo: 'o/r' }).seats).toEqual([]);
});

it('echoes the applied filter and treats an empty filter as the whole roster', async () => {
  const { o } = await fixture();
  const plan = await planSeatHandoffs(o);
  const whole = filterSeatHandoffsPlan(plan, {});
  expect(whole).toEqual(plan);
  expect(whole.filter).toBeUndefined();
  const filtered = filterSeatHandoffsPlan(plan, { seat: 'helper', contains: '  PR:O/R#21  ' } satisfies SeatHandoffsFilter);
  expect(filtered.filter).toEqual({ seat: 'helper', contains: 'pr:o/r#21' });
  expect(filtered.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#21']);
  // A needle that normalizes to nothing is no predicate: no filter echo.
  const blank = filterSeatHandoffsPlan(plan, { contains: '   ' });
  expect(blank.filter).toBeUndefined();
  expect(seatIds(blank)).toEqual(['helper', 'reviewer', 'idler']);
});

it('CLI handoffs honors the read filters and refuses them under --apply', async () => {
  const { home, root } = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  const run = async (args: string[]) => {
    out.length = 0;
    const code = await runBotsCli(['handoffs', ...args, '--json'], emit, home);
    return { code, body: JSON.parse(out.pop()!) };
  };
  // --seat was accepted but silently ignored before; now it narrows the plan.
  let result = await run(['--seat', 'rev-bot']);
  expect(result.code).toBe(0);
  expect(seatIds(result.body)).toEqual(['reviewer']);
  expect(result.body.filter).toEqual({ seat: 'rev-bot' });
  result = await run(['--state', 'idle']);
  expect(seatIds(result.body)).toEqual(['idler']);
  result = await run(['--ineligible']);
  expect(seatIds(result.body)).toEqual(['reviewer']);
  expect(result.body.filter).toEqual({ eligible: false });
  result = await run(['--pending', '--contains', 'o/r#21']);
  expect(result.body.seats).toHaveLength(1);
  expect(result.body.seats[0].handoffs.map((h: { work: { ref: string } }) => h.work.ref)).toEqual(['pr:o/r#21']);
  // --key narrows records by claim-key overlap: helper's pr:o/r#20 record
  // survives, pr:o/r#21 does not, and the applied filter echoes back.
  result = await run(['--key', 'pr:o/r#20']);
  expect(result.code).toBe(0);
  expect(result.body.seats).toHaveLength(1);
  expect(result.body.seats[0].handoffs.map((h: { work: { ref: string } }) => h.work.ref)).toEqual(['pr:o/r#20']);
  expect(result.body.filter).toEqual({ key: 'pr:o/r#20' });
  result = await run(['--key', 'pr:o/r#99']);
  expect(result.code).toBe(0);
  expect(result.body.seats).toEqual([]);
  expect(result.body.filter).toEqual({ key: 'pr:o/r#99' });
  // --repo narrows records to the repo their claim keys scope to: both of
  // helper's pr:o/r#2x records survive under o/r — the value normalizes to
  // the lowercase key every bus --repo read shares — none under another
  // repo, and the applied filter echoes back.
  result = await run(['--repo', 'O/R']);
  expect(result.code).toBe(0);
  expect(result.body.seats).toHaveLength(1);
  expect(result.body.seats[0].handoffs.map((h: { work: { ref: string } }) => h.work.ref)).toEqual(['pr:o/r#20', 'pr:o/r#21']);
  expect(result.body.filter).toEqual({ repo: 'o/r' });
  result = await run(['--repo', 'other/repo']);
  expect(result.code).toBe(0);
  expect(result.body.seats).toEqual([]);
  expect(result.body.filter).toEqual({ repo: 'other/repo' });
  // No match is an honestly empty filtered view, not an error.
  result = await run(['--seat', 'missing']);
  expect(result.code).toBe(0);
  expect(result.body.seats).toEqual([]);
  expect(result.body.filter).toEqual({ seat: 'missing' });
  // Filters are read-only: they never combine with the fleet apply.
  for (const args of [['--apply', '--seat', 'helper'], ['--apply', '--state', 'idle'], ['--apply', '--pending'], ['--apply', '--contains', 'x'], ['--apply', '--key', 'pr:o/r#20'], ['--apply', '--repo', 'o/r']]) {
    result = await run(args);
    expect(result.code).toBe(1);
    expect(result.body.ok).toBe(false);
    expect(result.body.error).toContain('--apply');
  }
  // Invalid values and the contradictory pair fail before any store read.
  for (const args of [['--state', 'bogus'], ['--eligible', '--ineligible'], ['--contains', ''], ['--contains', 'x'.repeat(513)], ['--key', 'not-a-key'], ['--key', 'bogus:thing'], ['--repo', 'not-a-repo'], ['--repo', 'a/b/c'], ['--repo', '']]) {
    result = await run(args);
    expect(result.code).toBe(1);
    expect(result.body.ok).toBe(false);
  }
  // The unfiltered read is unchanged and still writes nothing.
  result = await run([]);
  expect(result.code).toBe(0);
  expect(seatIds(result.body)).toEqual(['helper', 'reviewer', 'idler']);
  expect(result.body.filter).toBeUndefined();
  expect((await readdir(root)).sort()).toEqual(['handoffs.jsonl', 'seat-state.json', 'seats.json']);
});

it('cites feed jobs a live team claim provably blocks, matching claim list --job', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bot-seat-cite-')); homes.push(home);
  const fleetRoot = join(home, '.ashlr', 'fleet');
  const realNow = Date.now();
  // A live team lease on path 'src' is a prefix claim covering the announced
  // job's 'src/**' declaration; a second lease on 'docs' blocks nothing.
  const teamKey = teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' });
  const idleKey = teamClaimKey({ repo: 'ashlrai/phantom', path: 'docs' });
  for (const [key, path, sourceId] of [[teamKey, 'src', 'team-src'], [idleKey, 'docs', 'team-docs']] as const) {
    expect(acquireCoordination({ root: fleetRoot, origin: 'team', key, owner: 'helper', sourceId,
      teamTarget: { repo: 'ashlrai/phantom', path },
      leaseMs: 3_600_000, leaseUntil: realNow + 3_600_000, now: realNow }).status).toBe('acquired');
  }
  const feed: BusWorkFeedReadResult = { status: 'ok', receipts: 1, skipped: 0, asOf: iso(realNow),
    jobs: [{ id: 'job-1', owner: 'planner', to: 'fleet', provider: 'devin', repo: 'ashlrai/phantom',
      title: 'Ship the thing', claimKeys: ['path:ashlrai/phantom:src/**'], status: 'queued',
      updatedAt: realNow, postId: 'm-1', statusId: null }] };
  const cite = seatHandoffFeedCitation({ root: fleetRoot, now: () => realNow,
    readFeed: () => feed });
  // The team-scope ref resolves through the live coordination row and cites
  // the job its target provably blocks — the verdict `claim list --job` gives.
  expect(cite(teamKey)).toEqual(['job-1']);
  expect(cite(idleKey)).toEqual([]);
  // Claim-key refs still decide on key text alone, and a `board:`-shaped ref
  // with no live row cites nothing.
  expect(cite('path:ashlrai/phantom:src/**')).toEqual(['job-1']);
  expect(cite('board:o/r:x')).toEqual([]);
  // Once the lease expires the same ref proves nothing — unknown stays out.
  const expired = seatHandoffFeedCitation({ root: fleetRoot, now: () => realNow + 7_200_000,
    readFeed: () => feed });
  expect(expired(teamKey)).toEqual([]);
  // A feed that cannot complete leaves every citation absent, never guessed.
  const blind = seatHandoffFeedCitation({ root: fleetRoot, now: () => realNow,
    readFeed: () => ({ status: 'unavailable', asOf: iso(realNow) }) });
  expect(blind(teamKey)).toEqual([]);
  expect(blind('path:ashlrai/phantom:src/**')).toEqual([]);
});

it('joins the journaled notice-debt ledger into the handoffs plan read', async () => {
  const { o, root } = await fixture();
  // The fixture journals old-handoff for idler with no receipts file, so both
  // channels are owed — the same ledger work mine and the inbox seats source read.
  const plan = await readSeatHandoffsPlan({}, o);
  expect(plan.notices).toMatchObject({ status: 'ok', skipped: 0 });
  const owed = plan.notices?.status === 'ok' ? plan.notices.owed : [];
  expect(owed).toHaveLength(1);
  expect(owed[0]).toMatchObject({ handoffId: 'old-handoff', seatId: 'idler',
    work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, owed: ['bus', 'owner'] });
  // A confirmed receipt retires its channel; the failed one stays owed with
  // its last recorded status.
  await writeFile(join(root, 'handoff-notices.json'), JSON.stringify({ 'old-handoff': { bus: 'posted', owner: 'failed' } }));
  const partial = await readSeatHandoffsPlan({}, o);
  const partialOwed = partial.notices?.status === 'ok' ? partial.notices.owed : [];
  expect(partialOwed).toHaveLength(1);
  expect(partialOwed[0]).toMatchObject({ owed: ['owner'], owner: 'failed' });
  // Both channels confirmed retires the record from the debt ledger entirely.
  await writeFile(join(root, 'handoff-notices.json'), JSON.stringify({ 'old-handoff': { bus: 'posted', owner: 'sent' } }));
  const settled = await readSeatHandoffsPlan({}, o);
  expect(settled.notices?.status === 'ok' ? settled.notices.owed : ['x']).toEqual([]);
});

it('narrows the joined notice ledger by seat and held-work filters only', async () => {
  const { o, root } = await fixture();
  // A second journaled record for reviewer exercises participant-label seat
  // matching on the debt side alongside the idler bus-claim record.
  const record = { schema: 'phantom-bot-handoff.v1', handoffId: 'rev-handoff', seatId: 'reviewer',
    work: { kind: 'node-job', ref: 'job-77' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() };
  await writeFile(join(root, 'handoffs.jsonl'),
    `${JSON.stringify({ schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'idler', work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: iso() })}\n${JSON.stringify(record)}\n`);
  const owedIds = (plan: SeatHandoffsPlan) => plan.notices?.status === 'ok' ? plan.notices.owed.map(n => n.handoffId) : [];
  // --seat matches the seat id or the bus participant label, the same rule
  // the pending records obey — resolved through the roster, not the slice.
  expect(owedIds(await readSeatHandoffsPlan({ seat: 'idler' }, o))).toEqual(['old-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ seat: 'rev-bot' }, o))).toEqual(['rev-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ seat: 'helper' }, o))).toEqual([]);
  // Record filters decide on the held-work ref: --key overlaps the bus-claim
  // ref on claimKeysOverlap, --contains matches the node-job ref text, --job
  // cites a node-job by equality and a bus-claim only through the feed —
  // absent a citation it never matches, so pr:o/r#9 as a job id stays out.
  expect(owedIds(await readSeatHandoffsPlan({ key: 'pr:o/r#9' }, o))).toEqual(['old-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ contains: 'job-77' }, o))).toEqual(['rev-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ job: 'job-77' }, o))).toEqual(['rev-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ job: 'pr:o/r#9' }, o))).toEqual([]);
  // --repo narrows on the same claim-key scope verdict: the bus-claim ref
  // pr:o/r#9 names o/r and survives, the node-job ref job-77 is a job id
  // proving no repo and drops — under any other repo the debt is empty.
  expect(owedIds(await readSeatHandoffsPlan({ repo: 'o/r' }, o))).toEqual(['old-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ repo: 'other/repo' }, o))).toEqual([]);
  // Seat-posture predicates select pending-work seats and never narrow debt:
  // idler and reviewer owe their notices whether or not the state filter
  // keeps their seats in the plan slice.
  const byState = await readSeatHandoffsPlan({ state: 'active' }, o);
  expect(byState.seats.map(s => s.seatId)).toEqual(['reviewer']);
  expect(owedIds(byState)).toEqual(['old-handoff', 'rev-handoff']);
  const byPending = await readSeatHandoffsPlan({ pending: true }, o);
  expect(owedIds(byPending)).toEqual(['old-handoff', 'rev-handoff']);
});

it('narrows the notice-debt ledger by the journaled createdAt window only', async () => {
  const { o, root } = await fixture();
  // Two journaled handoffs at distinct creation times; with no receipts file
  // both owe every channel, so the window selects purely by createdAt.
  const older = Date.parse('2026-11-17T00:00:00Z');
  const newer = Date.parse('2026-11-18T06:00:00Z');
  const record = (handoffId: string, createdAt: string) => JSON.stringify({ schema: 'phantom-bot-handoff.v1',
    handoffId, seatId: 'idler', work: { kind: 'bus-claim', ref: `pr:o/r#${handoffId}` },
    done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt });
  await writeFile(join(root, 'handoffs.jsonl'),
    `${record('older-handoff', iso(older))}\n${record('newer-handoff', iso(newer))}\n`);
  const owedIds = (plan: SeatHandoffsPlan) => plan.notices?.status === 'ok' ? plan.notices.owed.map(n => n.handoffId) : [];
  const mid = Date.parse('2026-11-18T00:00:00Z');
  // --since keeps only the newer journaled record; --before only the older —
  // the pair reads one [since, before) window on the journaled stamp.
  expect(owedIds(await readSeatHandoffsPlan({ since: mid }, o))).toEqual(['newer-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ before: mid }, o))).toEqual(['older-handoff']);
  expect(owedIds(await readSeatHandoffsPlan({ since: older, before: mid }, o))).toEqual(['older-handoff']);
  // A record whose journal stamp is absent or unparseable never satisfies a
  // bounded window — unknown stays out, never counted as in-window.
  await writeFile(join(root, 'handoffs.jsonl'),
    `${record('unstamped', 'not-a-date')}\n${record('newer-handoff', iso(newer))}\n`);
  expect(owedIds(await readSeatHandoffsPlan({ since: 0 }, o))).toEqual(['newer-handoff']);
  // The window narrows the notice ledger alone: pending seat records carry
  // no journal time, so the seat plan slice is unaffected and the applied
  // window still echoes on the read's filter.
  const windowed = await readSeatHandoffsPlan({ since: mid }, o);
  expect(windowed.seats.map(s => s.seatId)).toContain('helper');
  expect(windowed.filter).toEqual({ since: mid });
});

it('CLI handoffs honors --since/--before on the notice ledger and refuses them under --apply', async () => {
  const { home } = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  const run = async (args: string[]) => {
    out.length = 0;
    const code = await runBotsCli(['handoffs', ...args, '--json'], emit, home);
    return { code, body: JSON.parse(out.pop()!) };
  };
  // The fixture's old-handoff is journaled at 2026-11-18T12:00:00Z; ISO
  // cutoffs make the window deterministic regardless of the real clock.
  let result = await run(['--since', '2026-11-18T00:00:00.000Z']);
  expect(result.code).toBe(0);
  expect(result.body.notices.owed.map((n: { handoffId: string }) => n.handoffId)).toEqual(['old-handoff']);
  expect(result.body.filter).toEqual({ since: Date.parse('2026-11-18T00:00:00.000Z') });
  result = await run(['--since', '2026-11-19T00:00:00.000Z']);
  expect(result.body.notices.owed).toEqual([]);
  expect(result.body.seats.length).toBeGreaterThan(0);
  result = await run(['--before', '2026-11-19T00:00:00.000Z', '--since', '2026-11-18T00:00:00.000Z']);
  expect(result.body.notices.owed.map((n: { handoffId: string }) => n.handoffId)).toEqual(['old-handoff']);
  // --since/--before are read filters: refused under --apply like the rest.
  for (const args of [['--apply', '--since', '1h'], ['--apply', '--before', '1d']]) {
    result = await run(args);
    expect(result.code).toBe(1);
    expect(result.body.ok).toBe(false);
    expect(result.body.error).toContain('--apply');
  }
  // Malformed windows fail before any store read.
  for (const args of [['--since', 'bogus'], ['--before', 'not-a-time'], ['--since', '']]) {
    result = await run(args);
    expect(result.code).toBe(1);
    expect(result.body.ok).toBe(false);
  }
});

it('reports missing and unreadable notice ledgers honestly, never empty debt', async () => {
  const { o, root } = await fixture();
  // No journal at all: no handoff was ever applied, so no notice can be owed.
  await rm(join(root, 'handoffs.jsonl'));
  expect(await readSeatHandoffsPlan({}, o).then(p => p.notices)).toEqual({ status: 'missing' });
  // A receipts file that is not the plain object saveReceipts writes degrades
  // the whole ledger read — unknown stays unknown, never an empty owed list.
  const { o: o2, root: root2 } = await fixture();
  await writeFile(join(root2, 'handoff-notices.json'), '[]');
  expect(await readSeatHandoffsPlan({}, o2).then(p => p.notices)).toEqual({ status: 'unavailable' });
});

it('CLI handoffs carries the notice-debt ledger in JSON and frame', async () => {
  const { home } = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  expect(await runBotsCli(['handoffs', '--json'], emit, home)).toBe(0);
  const body = JSON.parse(out.pop()!);
  expect(body.notices).toMatchObject({ status: 'ok', skipped: 0 });
  expect(body.notices.owed.map((n: { handoffId: string }) => n.handoffId)).toEqual(['old-handoff']);
  // --seat narrows the ledger the same way it narrows pending records.
  expect(await runBotsCli(['handoffs', '--seat', 'helper', '--json'], emit, home)).toBe(0);
  expect(JSON.parse(out.pop()!).notices.owed).toEqual([]);
  // The framed read marks the same debt under BOT SEATS markers.
  expect(await runBotsCli(['handoffs', '--frame', 'claude'], emit, home)).toBe(0);
  const framed = out.join('\n');
  expect(framed).toContain('notice id=old-handoff');
  expect(framed).toContain('notices=owed:1');
});

it('keeps the read filters off the other bots verbs', async () => {
  const { home } = await fixture();
  const out: string[] = [], emit = (text: string) => out.push(text);
  // seats cannot apply a handoff filter — the flag is an invalid option, not
  // a silently ignored one.
  expect(await runBotsCli(['seats', '--pending', '--json'], emit, home)).toBe(1);
  expect(JSON.parse(out.pop()!).error).toBe('Invalid option: --pending');
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--contains', 'x'], emit, home)).toBe(1);
  expect(JSON.parse(out.pop()!).error).toBe('Invalid option: --contains');
  // --repo belongs to the fleet plan read alone: seats and handoff refuse it.
  expect(await runBotsCli(['seats', '--repo', 'o/r', '--json'], emit, home)).toBe(1);
  expect(JSON.parse(out.pop()!).error).toBe('Invalid option: --repo');
  expect(await runBotsCli(['handoff', '--seat', 'helper', '--repo', 'o/r'], emit, home)).toBe(1);
  expect(JSON.parse(out.pop()!).error).toBe('Invalid option: --repo');
});
