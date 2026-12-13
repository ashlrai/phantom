import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import { readAgentBusBotSeats } from '../src/core/agents/bus-bot-seats-mcp.js';
import { cmdFleetBotSeats } from '../src/cli/fleet-bot-seats.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

/**
 * `phm fleet bot-seats`: the fleet-CLI spelling of the fleet-wide
 * bot-seat roster — the same filtered `readBotSeats` projection
 * `phm bots seats --json` computes minus its persist-on-read lifecycle
 * write, served with the `fleet_bot_seats`/`ashlr_agent_bus_bot_seats`
 * stripping (secretHandle names and adapter internals stay out,
 * `persisted:false` on every ok result). The verb keeps the identical
 * read-filter grammar (`--seat`/`--key`/`--state`/
 * `--accepts-new-work`/`--not-accepting-new-work`), the honest
 * unavailable verdict on a throwing roster read, the bounded untrusted
 * `--frame` block and `--root <absolute>` retargeting the fleet root
 * (coordination table, identity registry) while the seat store stays
 * `<home>/.phantom/bots` — the same split `phm bots` keeps. Hermetic:
 * ASHLR_HOME/HOME/ASHLR_RUNS_DIR/PHM_AGENT_ID are stubbed per test into
 * a mkdtemp root; seats are written as seats.json/seat-state.json
 * fixtures under `<home>/.phantom/bots`, lane-budget quota evidence
 * under `<home>/.ashlr-runs/queue/budget-overrides.json` and live claims
 * through `acquireCoordination` under `<home>/.ashlr/fleet`, which
 * `--root` names explicitly.
 */

let home: string;
let botsDir: string;
let fleetDir: string;
let runsDir: string;
let realNow: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-bot-seats-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_RUNS_DIR', join(home, '.ashlr-runs'));
  vi.stubEnv('PHM_AGENT_ID', '');
  realNow = Date.now();
  // A frozen read clock keeps quota as_of/reset_at and generatedAt
  // identical across the parity read; claims lease against realNow so
  // they stay live under it (now < leaseUntil).
  vi.spyOn(Date, 'now').mockImplementation(() => realNow);
  botsDir = join(home, '.phantom', 'bots');
  fleetDir = join(home, '.ashlr', 'fleet');
  runsDir = join(home, '.ashlr-runs');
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
const localSeat = (id: string, participantId = id, over: Record<string, unknown> = {}) => ({
  id, kind: 'local', displayName: id, participantId, capabilities: ['review'],
  quota: { source: 'none' }, ...over,
});

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}
function writeSeatState(states: Record<string, unknown>) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seat-state.json'), JSON.stringify(states), { mode: 0o600 });
}
function writeBudget(entries: Record<string, unknown>) {
  const dir = join(runsDir, 'queue');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'budget-overrides.json'), JSON.stringify(entries), { mode: 0o600 });
}
function claim(key: string, owner: string, sourceId: string) {
  expect(acquireCoordination({ root: fleetDir, origin: 'resource', key, owner, sourceId,
    leaseMs: 3_600_000, leaseUntil: realNow + 3_600_000, now: realNow }).status).toBe('acquired');
}

/**
 * Three-seat roster exercising every filter dimension: `helper` drains
 * holding two live bus claims and a journaled handoff, `reviewer`
 * (participant label `rev-bot`) stays active on measured lane-budget
 * quota — the one seat that accepts new work — and `idler` is idle with
 * unknown quota.
 */
function seedRoster() {
  writeSeats([
    devinSeat(),
    localSeat('reviewer', 'rev-bot', { quota: { source: 'lane-budget', lane: 'omlx' } }),
    localSeat('idler'),
  ]);
  writeSeatState({
    helper: { state: 'draining', since: iso(realNow - 60_000), exhaustedReset: null },
    idler: { state: 'idle', since: iso(realNow - 60_000), exhaustedReset: null },
  });
  writeBudget({
    omlx: { weekly_used_pct: 42, as_of: iso(realNow - 1_000), reset_at: iso(realNow + 86_400_000), source: 'test' },
  });
  claim('pr:o/r#20', 'helper', 'helper-claim-one');
  claim('pr:o/r#21', 'helper', 'helper-claim-two');
  claim('pr:o/r#22', 'rev-bot', 'reviewer-claim');
  writeFileSync(join(botsDir, 'handoffs.jsonl'), JSON.stringify({
    schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'helper',
    work: { kind: 'bus-claim', ref: 'pr:o/r#20' }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: iso(realNow - 30_000),
  }) + '\n{corrupt\n', { mode: 0o600 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));
const seatIds = (result: { seats: Record<string, any>[] }) => result.seats.map(s => s.id);

describe('fleet bot-seats', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bot-seats')).toEqual({
      module: './fleet-bot-seats.js', exportName: 'cmdFleetBotSeats' });
  });

  it('answers an honest verified-empty roster when the seat store is missing', async () => {
    const log = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom-bot-seats.v1', persisted: false, seats: [], handoffsSkipped: 0,
    });
    // generatedAt stamps the real read clock — new Date() does not follow
    // the Date.now spy, so assert the envelope field, never a frozen value.
    expect(typeof result['generatedAt']).toBe('string');
    expect(Number.isFinite(Date.parse(result['generatedAt']))).toBe(true);
  });

  it('reports every roster seat with quota evidence, state, claims and stripped fields', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result.schema).toBe('phantom-bot-seats.v1');
    expect(result.persisted).toBe(false);
    // The damaged handoffs.jsonl row is skipped and counted, never fatal —
    // the per-seat handoff lists cover only the verified record.
    expect(result.handoffsSkipped).toBe(1);
    expect(seatIds(result)).toEqual(['helper', 'reviewer', 'idler']);
    const helper = result.seats[0]!;
    expect(helper).toMatchObject({
      id: 'helper', kind: 'devin-bot', participantId: 'helper', state: 'draining',
      acceptsNewWork: false, claimsOwner: { ref: 'helper', identity: null, registry: 'missing' },
    });
    expect(helper.quota).toMatchObject({ status: 'unknown', reason: 'no-quota-source' });
    expect(helper.claims.map((c: { key: string }) => c.key).sort()).toEqual(['pr:o/r#20', 'pr:o/r#21']);
    expect(helper.handoffs).toHaveLength(1);
    // The fleet surface strips the configured secret handle name and the
    // adapter internals exactly like the MCP tools.
    expect(helper.secretHandle).toBeUndefined();
    expect(helper.adapter).toBeUndefined();
    const reviewer = result.seats[1]!;
    expect(reviewer).toMatchObject({ id: 'reviewer', participantId: 'rev-bot', state: 'active', acceptsNewWork: true });
    expect(reviewer.quota).toMatchObject({ status: 'measured', usedPct: 42, source: 'lane-budget' });
    expect(reviewer.claims.map((c: { key: string }) => c.key)).toEqual(['pr:o/r#22']);
    expect(result.seats[2]).toMatchObject({ id: 'idler', state: 'idle', acceptsNewWork: false });
  });

  it('narrows the roster through the identical read-filter grammar', async () => {
    seedRoster();
    const log = output();
    const run = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetBotSeats(['--root', fleetDir, ...args, '--json']), args.join(' ')).toBe(0);
      return lastJson(log) as { seats: Record<string, any>[]; handoffsSkipped: number };
    };
    // --seat matches the config seat id or the participant label exactly.
    expect(seatIds(await run(['--seat', 'helper']))).toEqual(['helper']);
    expect(seatIds(await run(['--seat', 'rev-bot']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--seat', 'missing']))).toEqual([]);
    // --key keeps only seats holding a live claim overlapping the key.
    expect(seatIds(await run(['--key', 'pr:o/r#20']))).toEqual(['helper']);
    expect(seatIds(await run(['--key', 'pr:o/r#99']))).toEqual([]);
    // --state keeps one projected lifecycle state.
    expect(seatIds(await run(['--state', 'draining']))).toEqual(['helper']);
    expect(seatIds(await run(['--state', 'idle']))).toEqual(['idler']);
    expect(seatIds(await run(['--state', 'active']))).toEqual(['reviewer']);
    // The accepts pair keeps one admission verdict — reviewer alone accepts.
    expect(seatIds(await run(['--accepts-new-work']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--not-accepting-new-work']))).toEqual(['helper', 'idler']);
    // Filters compose conjunctively and never fabricate rows.
    expect(seatIds(await run(['--state', 'active', '--accepts-new-work']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--state', 'draining', '--accepts-new-work']))).toEqual([]);
    expect(seatIds(await run(['--seat', 'helper', '--key', 'pr:o/r#21']))).toEqual(['helper']);
    // A filtered read keeps the same journal coverage count.
    expect((await run(['--seat', 'helper'])).handoffsSkipped).toBe(1);
  });

  it('frames the roster as one bounded untrusted block under the shared markers', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--state', 'draining', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    // The frame head leads with the bare projected state, then seat=.
    expect(framed).toContain('[draining seat=helper');
    expect(framed).toContain('seats=1');
    expect(framed).toContain('handoffsSkipped=1');
    expect(framed).toContain('END UNTRUSTED BOT SEATS');
    log.mockClear();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log) as { schema?: string; framed?: string };
    expect(wire.schema).toBe('phantom-bot-seats.v1');
    expect(wire.framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    expect(wire.framed).toContain('END UNTRUSTED BOT SEATS');
  });

  it('keeps the read honest — a throwing roster read is unavailable, never an invented roster', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unavailable: bot-seat-roster-unreadable');
    log.mockClear();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--json'])).toBe(1);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'unavailable', reason: 'bot-seat-roster-unreadable' });
    expect(result['seats']).toBeUndefined();
  });

  it('writes nothing — the roster read never persists lifecycle state', async () => {
    seedRoster();
    // Drop the persisted state file: readBotSeats must not recreate it —
    // unlike `phm bots seats` (listSeats), this surface never mutates.
    rmSync(join(botsDir, 'seat-state.json'));
    const log = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--json'])).toBe(0);
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--accepts-new-work', '--json'])).toBe(0);
    log.mockRestore();
    expect(readdirSync(botsDir).sort()).toEqual(['handoffs.jsonl', 'seats.json']);
    expect(readdirSync(runsDir).sort()).toEqual(['queue']);
  });

  it('refuses malformed flags as usage errors before any store read', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--json', '--json'], ['--seat'], ['--seat', 'a', '--seat', 'b'],
      ['--seat', 'has space'], ['--state', 'bogus'], ['--state', 'ACTIVE'],
      ['--accepts-new-work', '--not-accepting-new-work'],
      ['--key', 'not-a-key'], ['--key', 'bogus:thing'],
      ['--frame', 'gemini'], ['--root', 'relative/path'], ['--root', ''],
      ['--accepts-new-work', '--accepts-new-work'], ['--not-accepting-new-work', '--not-accepting-new-work'],
    ]) {
      expect(await cmdFleetBotSeats(['--root', fleetDir, ...args]), args.join(' ')).toBe(2);
    }
    // --help/-h anywhere prints usage on stdout and exits 0 without acting.
    expect(await cmdFleetBotSeats(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bot-seats');
    log.mockRestore();
    err.mockRestore();
  });

  it('answers the same projection the two bot-seats MCP tools serve', async () => {
    seedRoster();
    const fleet = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--json'])).toBe(0);
    const fleetWire = lastJson(fleet);
    fleet.mockRestore();
    // readAgentBusBotSeats is the shared adapter both MCP tools run — the
    // fleet CLI's --json is the identical result object. generatedAt stamps
    // each surface's own read clock (new Date() ignores the Date.now spy),
    // so it is the one field two honest reads may differ on.
    const mcpWire = await readAgentBusBotSeats({}) as Record<string, any>;
    expect({ ...fleetWire, generatedAt: null }).toEqual({ ...mcpWire, generatedAt: null });
    expect(typeof fleetWire['generatedAt']).toBe('string');
    expect(typeof mcpWire['generatedAt']).toBe('string');
    // The filtered read is the same projection too.
    const fleetFiltered = output();
    expect(await cmdFleetBotSeats(['--root', fleetDir, '--key', 'pr:o/r#20', '--json'])).toBe(0);
    const fleetFilteredWire = lastJson(fleetFiltered);
    fleetFiltered.mockRestore();
    const mcpFilteredWire = await readAgentBusBotSeats({ key: 'pr:o/r#20' }) as Record<string, any>;
    expect({ ...fleetFilteredWire, generatedAt: null }).toEqual({ ...mcpFilteredWire, generatedAt: null });
  });
});
