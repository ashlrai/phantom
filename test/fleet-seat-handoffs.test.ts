import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import type { SeatHandoffsPlan } from '../src/core/bots/seats.js';
import { cmdFleetSeatHandoffs } from '../src/cli/fleet-seat-handoffs.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runBotsCli } from '../src/cli/bots.js';

/**
 * `phm fleet seat-handoffs`: the fleet-CLI spelling of the fleet-wide
 * bot-seat handoff plan — the same `readSeatHandoffsPlan` projection
 * `phm bots handoffs` (dry run) and both seat-handoffs MCP tools
 * (`fleet_seat_handoffs`, `ashlr_agent_bus_seat_handoffs`) serve. The
 * verb keeps the identical dry-run filter grammar, `apply:false` on
 * every result, the honest unavailable verdict on a throwing plan read
 * and the bounded untrusted `--frame` block; `--root <absolute>`
 * retargets the fleet root (coordination table, identity registry,
 * work feed) while the seat store stays `<home>/.phantom/bots` — the
 * same split `phm bots` keeps. Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID
 * are stubbed per test into a mkdtemp root; seats are written as
 * seats.json/seat-state.json fixtures under `<home>/.phantom/bots` and
 * live claims through `acquireCoordination` under `<home>/.ashlr/fleet`,
 * which `--root` names explicitly.
 */

let home: string;
let botsDir: string;
let fleetDir: string;
let realNow: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-seat-handoffs-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  realNow = Date.now();
  // A frozen plan clock keeps the pending records' journaled createdAt
  // identical across the parity read; claims lease against realNow so
  // they stay live under it (now < leaseUntil).
  vi.spyOn(Date, 'now').mockImplementation(() => realNow);
  botsDir = join(home, '.phantom', 'bots');
  fleetDir = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const iso = (n = realNow) => new Date(n).toISOString();

const devinSeat = (over: Record<string, unknown> = {}) => ({
  id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' }, ...over,
});
const localSeat = (id: string, participantId = id) => ({
  id, kind: 'local', displayName: id, participantId, capabilities: ['review'], quota: { source: 'none' },
});

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}
function writeSeatState(states: Record<string, unknown>) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seat-state.json'), JSON.stringify(states), { mode: 0o600 });
}
function claim(key: string, owner: string, sourceId: string) {
  expect(acquireCoordination({ root: fleetDir, origin: 'resource', key, owner, sourceId,
    leaseMs: 3_600_000, leaseUntil: realNow + 3_600_000, now: realNow }).status).toBe('acquired');
}

/**
 * Three-seat roster exercising every filter dimension: `helper` drains
 * holding two live bus claims, `reviewer` (participant label `rev-bot`)
 * stays active and ineligible, `idler` is eligible through handoff
 * history with an owed notice-debt record and nothing pending.
 */
function seedRoster() {
  writeSeats([devinSeat(), localSeat('reviewer', 'rev-bot'), localSeat('idler')]);
  writeSeatState({
    helper: { state: 'draining', since: iso(realNow - 60_000), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(realNow - 60_000), exhaustedReset: null },
    idler: { state: 'idle', since: iso(realNow - 60_000), exhaustedReset: null },
  });
  claim('pr:o/r#20', 'helper', 'helper-claim-one');
  claim('pr:o/r#21', 'helper', 'helper-claim-two');
  claim('pr:o/r#22', 'rev-bot', 'reviewer-claim');
  writeFileSync(join(botsDir, 'handoffs.jsonl'), JSON.stringify({
    schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'idler',
    work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: iso(realNow - 30_000),
  }) + '\n', { mode: 0o600 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, any>;
const seatIds = (plan: { seats: { seatId: string }[] }) => plan.seats.map(s => s.seatId);

describe('fleet seat-handoffs', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('seat-handoffs')).toEqual({
      module: './fleet-seat-handoffs.js', exportName: 'cmdFleetSeatHandoffs' });
  });

  it('answers an honest verified-empty plan when the seat store is missing', async () => {
    const log = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(0);
    const plan = lastJson(log);
    expect(plan).toMatchObject({
      schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats: [],
    });
    expect(plan['filter']).toBeUndefined();
    expect(plan['notices']).toMatchObject({ status: 'missing' });
  });

  it('reports every roster seat with state, eligibility and pending records plus the notice debt', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(0);
    const plan = lastJson(log) as SeatHandoffsPlan & { filter?: unknown };
    expect(plan.schema).toBe('phantom-bot-handoffs-plan.v1');
    expect(plan.apply).toBe(false);
    expect(plan.filter).toBeUndefined();
    expect(seatIds(plan)).toEqual(['helper', 'reviewer', 'idler']);
    const helper = plan.seats[0]!;
    expect(helper).toMatchObject({ seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true });
    expect(helper.handoffs.map(h => h.work.ref).sort()).toEqual(['pr:o/r#20', 'pr:o/r#21']);
    for (const record of helper.handoffs) {
      expect(record.work.kind).toBe('bus-claim');
      expect(record.handoffId).toBeTruthy();
      expect(record.createdAt).toBe(iso());
    }
    // The active seat apply would refuse stays ineligible with no records —
    // its live claim never becomes a pending handoff.
    expect(plan.seats[1]).toMatchObject({
      seatId: 'reviewer', participantId: 'rev-bot', state: 'active', eligible: false, handoffs: [],
    });
    // idler is eligible through handoff history but holds nothing pending.
    expect(plan.seats[2]).toMatchObject({ seatId: 'idler', state: 'idle', eligible: true, handoffs: [] });
    // The journaled notice-debt ledger: old-handoff's bus and owner notices
    // never confirmed, so both channels stay owed — the set the next
    // eligible apply retries.
    expect(plan.notices).toMatchObject({ status: 'ok', skipped: 0 });
    const owed = plan.notices?.status === 'ok' ? plan.notices.owed : [];
    expect(owed).toHaveLength(1);
    expect(owed[0]).toMatchObject({ handoffId: 'old-handoff', seatId: 'idler', owed: ['bus', 'owner'] });
  });

  it('narrows the plan through the identical dry-run filter grammar', async () => {
    seedRoster();
    const log = output();
    const run = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetSeatHandoffs(['--root', fleetDir, ...args, '--json']), args.join(' ')).toBe(0);
      return lastJson(log) as SeatHandoffsPlan & { filter?: Record<string, unknown> };
    };
    // --seat matches the config seat id or the participant label exactly.
    expect(seatIds(await run(['--seat', 'helper']))).toEqual(['helper']);
    expect(seatIds(await run(['--seat', 'rev-bot']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--seat', 'missing']))).toEqual([]);
    const bySeat = await run(['--seat', 'rev-bot']);
    expect(bySeat.filter).toEqual({ seat: 'rev-bot' });
    // --state and the eligibility verdict.
    expect(seatIds(await run(['--state', 'draining']))).toEqual(['helper']);
    expect(seatIds(await run(['--state', 'idle']))).toEqual(['idler']);
    expect(seatIds(await run(['--eligible']))).toEqual(['helper', 'idler']);
    expect(seatIds(await run(['--ineligible']))).toEqual(['reviewer']);
    expect((await run(['--ineligible'])).filter).toEqual({ eligible: false });
    // --pending keeps only seats still carrying records — the "what would move" slice.
    expect(seatIds(await run(['--pending']))).toEqual(['helper']);
    // --contains narrows held-work records; a seat left with no match drops out.
    const byContains = await run(['--pending', '--contains', 'o/r#21']);
    expect(byContains.seats).toHaveLength(1);
    expect(byContains.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#21']);
    expect(seatIds(await run(['--contains', 'nothing-matches']))).toEqual([]);
    // --key narrows records by claim-key overlap and echoes normalized.
    const byKey = await run(['--key', 'pr:o/r#20']);
    expect(byKey.seats).toHaveLength(1);
    expect(byKey.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
    expect(byKey.filter).toEqual({ key: 'pr:o/r#20' });
    expect(seatIds(await run(['--key', 'pr:o/r#99']))).toEqual([]);
    // --repo narrows records to the repo their claim keys scope to —
    // uppercase input normalizes to the lowercase key every bus --repo read shares.
    const byRepo = await run(['--repo', 'O/R']);
    expect(byRepo.seats).toHaveLength(1);
    expect(byRepo.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20', 'pr:o/r#21']);
    expect(byRepo.filter).toEqual({ repo: 'o/r' });
    expect(seatIds(await run(['--repo', 'other/repo']))).toEqual([]);
    // --job keeps records whose held work the feed proves blocks — with no
    // announced feed job nothing cites, so the honest answer is an empty plan.
    const byJob = await run(['--job', 'RQ-NOTHING']);
    expect(byJob.seats).toEqual([]);
    expect(byJob.filter).toEqual({ job: 'RQ-NOTHING' });
    // --since/--before bound the notice ledger's journaled createdAt on the
    // shared [since, before) window — old-handoff stamped inside the window
    // stays owed, outside it drops; pending records carry the plan clock and
    // never narrow under the window.
    const inWindow = await run(['--since', String(realNow - 60_000)]);
    expect(inWindow.notices?.status === 'ok' ? inWindow.notices.owed : ['x']).toHaveLength(1);
    const beforeWindow = await run(['--before', String(realNow - 60_000)]);
    expect(beforeWindow.notices?.status === 'ok' ? beforeWindow.notices.owed : ['x']).toEqual([]);
    // The window never touches pending records: helper's claims still report.
    expect(seatIds(beforeWindow)).toEqual(['helper', 'reviewer', 'idler']);
    // No match is an honestly empty filtered view, not an error.
    expect(seatIds(await run(['--seat', 'ghost']))).toEqual([]);
  });

  it('frames the plan as one bounded untrusted block under the shared markers', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--state', 'draining', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    expect(framed).toContain('seat=helper');
    expect(framed).toContain('state=draining');
    expect(framed).toContain('apply=false');
    expect(framed).toContain('END UNTRUSTED BOT SEATS');
    log.mockClear();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log) as { schema?: string; framed?: string };
    expect(wire.schema).toBe('phantom-bot-handoffs-plan.v1');
    expect(wire.framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    expect(wire.framed).toContain('END UNTRUSTED BOT SEATS');
  });

  it('keeps the read honest — a throwing plan read is unavailable, never an invented roster', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unavailable: seat-handoff-plan-unreadable');
    log.mockClear();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(1);
    expect(lastJson(log)).toEqual({ status: 'unavailable', reason: 'seat-handoff-plan-unreadable' });
    // A damaged handoffs.jsonl refuses the whole plan the same way —
    // eligibility and dedup decide against the complete journal.
    rmSync(join(botsDir, 'seats.json'));
    writeSeats([devinSeat()]);
    writeSeatState({ helper: { state: 'draining', since: iso(realNow - 60_000), exhaustedReset: null } });
    writeFileSync(join(botsDir, 'handoffs.jsonl'), '{corrupt\n', { mode: 0o600 });
    log.mockClear();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(1);
    expect(lastJson(log)).toEqual({ status: 'unavailable', reason: 'seat-handoff-plan-unreadable' });
  });

  it('writes nothing — the plan is a pure read', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(0);
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--eligible', '--pending', '--json'])).toBe(0);
    log.mockRestore();
    // No handoff journal growth, no lifecycle persist, no release — the
    // bots dir still holds exactly the fixture files.
    expect(readdirSync(botsDir).sort()).toEqual(['handoffs.jsonl', 'seat-state.json', 'seats.json']);
  });

  it('refuses malformed flags as usage errors before any store read', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--json', '--json'], ['--seat'], ['--seat', 'a', '--seat', 'b'],
      ['--state', 'bogus'], ['--state', 'ACTIVE'], ['--eligible', '--ineligible'],
      ['--key', 'not-a-key'], ['--key', 'bogus:thing'], ['--repo', 'not-a-repo'], ['--repo', 'a/b/c'],
      ['--repo', ''], ['--since', 'not a time'], ['--before', 'bogus'],
      ['--contains', ''], ['--contains', 'x'.repeat(513)],
      ['--frame', 'gemini'], ['--root', 'relative/path'], ['--root', ''],
      ['--pending', '--pending'], ['--ineligible', '--ineligible'],
    ]) {
      expect(await cmdFleetSeatHandoffs(['--root', fleetDir, ...args]), args.join(' ')).toBe(2);
    }
    // --help/-h anywhere prints usage on stdout and exits 0 without acting.
    expect(await cmdFleetSeatHandoffs(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet seat-handoffs');
    log.mockRestore();
    err.mockRestore();
  });

  it('answers the same projection the phm bots handoffs dry run serves', async () => {
    seedRoster();
    const fleet = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--json'])).toBe(0);
    const fleetWire = lastJson(fleet);
    fleet.mockRestore();
    const out: string[] = [];
    const code = await runBotsCli(['handoffs', '--json'], t => out.push(t), home);
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    // The filtered read is the same projection too.
    const fleetFiltered = output();
    expect(await cmdFleetSeatHandoffs(['--root', fleetDir, '--key', 'pr:o/r#20', '--json'])).toBe(0);
    const fleetFilteredWire = lastJson(fleetFiltered);
    fleetFiltered.mockRestore();
    const outFiltered: string[] = [];
    const codeFiltered = await runBotsCli(['handoffs', '--key', 'pr:o/r#20', '--json'], t => outFiltered.push(t), home);
    expect(codeFiltered).toBe(0);
    expect(JSON.parse(outFiltered.join('\n'))).toEqual(fleetFilteredWire);
  });
});
