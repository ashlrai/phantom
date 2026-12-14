/**
 * ashlr_agent_bus_seat_handoffs: the fleet-wide bot-seat handoff plan
 * over the native MCP surface — the same `readSeatHandoffsPlan`
 * projection `phm bots handoffs` and the isolated fleet server's
 * `fleet_seat_handoffs` serve. `ashlr_agent_bus_bot_seats` reports only
 * the roster (state, quota, acceptsNewWork — never the pending records),
 * `ashlr_agent_bus_work`'s seats section narrows the plan to one agent's
 * seats and `ashlr_comms_inbox`'s seats source keeps only eligible seats
 * with pending records as ranked items; this is the whole-roster
 * lifecycle/eligibility/pending-record read — "which seats hold work a
 * drain would move" — with the CLI dry-run filters (`seat`, `state`,
 * `pending`, `eligible`, `job`, `key`, `repo`, `contains`, `since`, `before`), `apply` pinned false,
 * server-owned
 * roots and the unavailable verdict proven against a temp home.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument schema that refuses unknown keys and malformed values
 * before any store read, the read-class KILL exemption and the shared
 * secret scrub every native result passes — while the read itself runs
 * against the hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the
 * seat store (`~/.phantom/bots`), coordination root
 * (`<ashlrHome>/fleet`) and runs dir all stay server-owned under the
 * stubbed roots.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; seats are written as seats.json/seat-state.json fixtures
 * under `<home>/.phantom/bots` and the live claim through
 * `acquireCoordination` under `<home>/.ashlr/fleet`. No real ~/.ashlr or
 * ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusSeatHandoffsArgs, readAgentBusSeatHandoffs,
} from '../src/core/agents/bus-seat-handoffs-mcp.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import type { SeatHandoffsPlan, SeatHandoffsPlanFilter } from '../src/core/bots/seats.js';

const NAME = 'ashlr_agent_bus_seat_handoffs';

let home: string;
let botsDir: string;
let fleetDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-seat-handoffs-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  botsDir = join(home, '.phantom', 'bots');
  fleetDir = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const now = Date.now();
const iso = (n = now) => new Date(n).toISOString();

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}

function writeSeatState(states: Record<string, unknown>) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seat-state.json'), JSON.stringify(states), { mode: 0o600 });
}

const devinSeat = (over: Record<string, unknown> = {}) => ({
  id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' }, ...over,
});

/** A draining seat holding one live bus claim — the pending handoff the plan reports. */
function seedDrainingSeatWithClaim() {
  writeSeats([devinSeat()]);
  writeSeatState({ helper: { state: 'draining', since: iso(now - 60_000), exhaustedReset: null } });
  acquireCoordination({
    root: fleetDir, origin: 'resource', key: 'pr:o/r#20', owner: 'helper',
    sourceId: 'fleet-claim', leaseMs: 3_600_000, leaseUntil: now + 3_600_000, now,
  });
}

const plan = (over: Partial<SeatHandoffsPlan> = {}): SeatHandoffsPlan => ({
  schema: 'phantom-bot-handoffs-plan.v1', apply: false,
  seats: [{
    seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true,
    handoffs: [{
      schema: 'phantom-bot-handoff.v1', handoffId: 'handoff-1', seatId: 'helper',
      work: { kind: 'bus-claim', ref: 'pr:o/r#20' }, done: 'done', left: 'left',
      branch: null, pr: 'o/r#20', createdAt: iso(),
    }],
  }],
  ...over,
});

describe('ashlr_agent_bus_seat_handoffs registration', () => {
  it('is a read-class native tool with the ten optional plan filters', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        seat: { type: 'string', pattern: '^[a-z][a-z0-9-]{1,23}$', description: expect.any(String) },
        state: { type: 'string', enum: ['active', 'draining', 'idle'], description: expect.any(String) },
        pending: { type: 'boolean', description: expect.any(String) },
        eligible: { type: 'boolean', description: expect.any(String) },
        job: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        key: { type: 'string', description: expect.any(String) },
        repo: { type: 'string', description: expect.any(String) },
        contains: { type: 'string', minLength: 1, maxLength: 512, description: expect.any(String) },
        since: { type: 'string', description: expect.any(String) },
        before: { type: 'string', description: expect.any(String) },
      },
      required: [],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts an empty argument object and every CLI filter', () => {
    expect(parseAgentBusSeatHandoffsArgs({})).toEqual({});
    expect(parseAgentBusSeatHandoffsArgs({
      seat: 'helper', state: 'draining', pending: true, eligible: true, job: 'RQ-JOB-1', key: 'pr:o/r#20', repo: 'O/R', contains: ' pr:o/r#20 ',
      since: '15m', before: '2026-11-18T00:00:00.000Z',
    })).toEqual({ seat: 'helper', state: 'draining', pending: true, eligible: true, job: 'RQ-JOB-1', key: 'pr:o/r#20', repo: 'o/r', contains: 'pr:o/r#20', since: expect.any(Number), before: expect.any(Number) });
    expect(parseAgentBusSeatHandoffsArgs({ pending: false })).toEqual({ pending: false });
    expect(parseAgentBusSeatHandoffsArgs({ eligible: false })).toEqual({ eligible: false });
    expect(parseAgentBusSeatHandoffsArgs({ since: '1h', before: '2h' }))
      .toEqual({ since: expect.any(Number), before: expect.any(Number) });
  });

  it('rejects caller roots, unknown keys and malformed values before any plan runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' }, { apply: true },
      { seat: 'Helper' }, { seat: 'has space' }, { seat: 'x'.repeat(25) }, { seat: 7 },
      { state: 'paused' }, { state: 'ACTIVE' }, { state: 1 },
      { pending: 'yes' }, { pending: 1 }, { eligible: 'yes' }, { eligible: 1 },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 3 },
      { key: '' }, { key: 'not-a-key' }, { key: 'bogus:thing' }, { key: 3 },
      { repo: '' }, { repo: 'not-a-repo' }, { repo: 'a/b/c' }, { repo: 'has space/x' }, { repo: 3 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 9 },
      { since: '' }, { since: 'bogus' }, { since: 123 }, { since: '15m ' },
      { before: '' }, { before: 'not-a-time' }, { before: 456 },
    ]) expect(parseAgentBusSeatHandoffsArgs(bad)).toBeNull();
  });
});

describe('adapter reader', () => {
  it('runs the shared plan read with the parsed filter and spreads its seats beside the envelope', async () => {
    const seen: SeatHandoffsPlanFilter[] = [];
    const read = async (filter: SeatHandoffsPlanFilter) => {
      seen.push(filter);
      return plan();
    };
    const result = await readAgentBusSeatHandoffs({ seat: 'helper', pending: true }, { plan: read });
    expect(seen).toEqual([{ seat: 'helper', pending: true }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom-bot-handoffs-plan.v1', apply: false,
      seats: [{ seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true }],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const seats = (result as SeatHandoffsPlan).seats;
    expect(seats[0]!.handoffs[0]!.work).toEqual({ kind: 'bus-claim', ref: 'pr:o/r#20' });
  });

  it('defaults to an empty filter — the whole roster plan', async () => {
    const seen: SeatHandoffsPlanFilter[] = [];
    const result = await readAgentBusSeatHandoffs({}, {
      plan: async (filter: SeatHandoffsPlanFilter) => { seen.push(filter); return plan(); },
    });
    expect(seen).toEqual([{}]);
    expect(result).toMatchObject({ schema: 'phantom-bot-handoffs-plan.v1', apply: false });
  });

  it('reports an unreadable plan as unavailable — never an invented empty roster', async () => {
    const result = await readAgentBusSeatHandoffs({ seat: 'helper' }, {
      plan: async () => { throw new Error('seat store unreadable'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'seat-handoff-plan-unreadable',
    });
    expect('seats' in result).toBe(false);
  });
});

describe('ashlr_agent_bus_seat_handoffs argument gates', () => {
  it('refuses every key — filters, roots, apply and limits alike — before any store read', async () => {
    for (const args of [
      { agent: 'helper' }, { limit: 10 }, { extra: 1 }, { apply: true },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { seat: 'Bad Seat' }, { state: 'paused' }, { pending: 'yes' }, { eligible: 'yes' }, { job: '' }, { key: 'not-a-key' }, { repo: 'not-a-repo' }, { contains: '   ' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    seedDrainingSeatWithClaim();
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('phantom-bot-handoffs-plan.v1');
  });
});

describe('ashlr_agent_bus_seat_handoffs read', () => {
  it('reports a missing seat store as a verified-empty plan — apply stays false', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('phantom-bot-handoffs-plan.v1');
    expect(page['apply']).toBe(false);
    expect(page['seats']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists the draining seat with its pending bus-claim handoff — filters narrow the same plan', async () => {
    seedDrainingSeatWithClaim();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('phantom-bot-handoffs-plan.v1');
    expect(page['apply']).toBe(false);
    const seats = page['seats'] as SeatHandoffsPlan['seats'];
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({
      seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true,
    });
    expect(seats[0]!.handoffs).toHaveLength(1);
    expect(seats[0]!.handoffs[0]).toMatchObject({
      seatId: 'helper', work: { kind: 'bus-claim', ref: 'pr:o/r#20' }, pr: 'o/r#20',
    });
    expect(seats[0]!.handoffs[0]!.handoffId).toBeTruthy();

    const bySeat = payload(await callNativeTool(NAME, { seat: 'helper' }));
    expect((bySeat['seats'] as unknown[])).toHaveLength(1);
    const byMissedSeat = payload(await callNativeTool(NAME, { seat: 'other' }));
    expect(byMissedSeat['seats']).toEqual([]);
    const byState = payload(await callNativeTool(NAME, { state: 'idle' }));
    expect(byState['seats']).toEqual([]);
    const byPending = payload(await callNativeTool(NAME, { pending: true }));
    expect(byPending['seats']).toHaveLength(1);
    // eligible is the --eligible/--ineligible verdict as one JSON boolean:
    // the draining seat a work handoff would accept survives true, misses false.
    const byEligible = payload(await callNativeTool(NAME, { eligible: true }));
    expect(byEligible['seats']).toHaveLength(1);
    const byIneligible = payload(await callNativeTool(NAME, { eligible: false }));
    expect(byIneligible['seats']).toEqual([]);
    const byContains = payload(await callNativeTool(NAME, { contains: 'o/r#20' }));
    expect(byContains['seats']).toHaveLength(1);
    const byMissedContains = payload(await callNativeTool(NAME, { contains: 'nothing-here' }));
    expect(byMissedContains['seats']).toEqual([]);
    // --key narrows records by claim-key overlap: the bus-claim ref pr:o/r#20
    // survives its own key and misses every other.
    const byKey = payload(await callNativeTool(NAME, { key: 'pr:o/r#20' }));
    expect(byKey['seats']).toHaveLength(1);
    expect((byKey['seats'] as SeatHandoffsPlan['seats'])[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
    const byMissedKey = payload(await callNativeTool(NAME, { key: 'pr:o/r#21' }));
    expect(byMissedKey['seats']).toEqual([]);
    // --repo narrows records to the repo their claim keys scope to: the
    // bus-claim ref pr:o/r#20 names o/r and survives — uppercase input
    // normalizes to the lowercase key — while another repo matches nothing.
    const byRepo = payload(await callNativeTool(NAME, { repo: 'O/R' }));
    expect(byRepo['seats']).toHaveLength(1);
    expect((byRepo['seats'] as SeatHandoffsPlan['seats'])[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
    expect(byRepo['filter']).toEqual({ repo: 'o/r' });
    const byMissedRepo = payload(await callNativeTool(NAME, { repo: 'other/repo' }));
    expect(byMissedRepo['seats']).toEqual([]);
    expect(byMissedRepo['filter']).toEqual({ repo: 'other/repo' });
  });

  it('keeps the seats a work handoff would refuse under eligible false — the --ineligible slice', async () => {
    // helper drains with a live claim (eligible); reviewer stays active —
    // a work handoff refuses it, so it reports eligible false and no records.
    writeSeats([devinSeat(), {
      id: 'reviewer', kind: 'local', displayName: 'Rev', participantId: 'rev-bot',
      capabilities: ['review'], quota: { source: 'none' },
    }]);
    writeSeatState({
      helper: { state: 'draining', since: iso(now - 60_000), exhaustedReset: null },
      reviewer: { state: 'active', since: iso(now - 60_000), exhaustedReset: null },
    });
    acquireCoordination({
      root: fleetDir, origin: 'resource', key: 'pr:o/r#20', owner: 'helper',
      sourceId: 'fleet-claim', leaseMs: 3_600_000, leaseUntil: now + 3_600_000, now,
    });
    const accepted = payload(await callNativeTool(NAME, { eligible: true }));
    const acceptedSeats = accepted['seats'] as SeatHandoffsPlan['seats'];
    expect(acceptedSeats.map(entry => entry.seatId)).toEqual(['helper']);
    expect(acceptedSeats[0]).toMatchObject({ eligible: true });
    expect(acceptedSeats[0]!.handoffs).toHaveLength(1);
    const refused = payload(await callNativeTool(NAME, { eligible: false }));
    const refusedSeats = refused['seats'] as SeatHandoffsPlan['seats'];
    expect(refusedSeats.map(entry => entry.seatId)).toEqual(['reviewer']);
    expect(refusedSeats[0]).toMatchObject({
      seatId: 'reviewer', participantId: 'rev-bot', state: 'active',
      eligible: false, handoffs: [],
    });
    expect(refused['filter']).toEqual({ eligible: false });
    expect(refused['apply']).toBe(false);
  });

  it('keeps apply false and writes nothing — the plan is a pure read', async () => {
    seedDrainingSeatWithClaim();
    await callNativeTool(NAME, {});
    // Read-only: no handoff journal, no lifecycle persist, no release —
    // the bots dir still holds exactly the two fixture files.
    expect(readdirSync(botsDir).sort()).toEqual(['seat-state.json', 'seats.json']);
  });

  it('keeps unavailable honest — an unreadable roster or damaged journal never reads as an empty plan', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    const bad = payload(await callNativeTool(NAME, {}));
    expect(bad['status']).toBe('unavailable');
    expect(bad['reason']).toBe('seat-handoff-plan-unreadable');
    expect(bad['seats']).toBeUndefined();
    expect(bad['apply']).toBeUndefined();

    // A damaged handoffs.jsonl refuses the whole plan — eligibility and
    // dedup decide against the complete journal, so a partial one can
    // never prove what is pending (unlike the roster read, which counts
    // the skipped rows and still serves).
    rmSync(join(botsDir, 'seats.json'));
    writeSeats([devinSeat()]);
    writeFileSync(join(botsDir, 'handoffs.jsonl'), '{corrupt\n', { mode: 0o600 });
    const damaged = payload(await callNativeTool(NAME, {}));
    expect(damaged['status']).toBe('unavailable');
    expect(damaged['reason']).toBe('seat-handoff-plan-unreadable');
    expect(damaged['seats']).toBeUndefined();
  });
});
