import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import type { AgentBusBotSeatEntry, AgentBusBotSeatsResult } from '../src/core/agents/bus-bot-seats-mcp.js';
import { cmdFleetBotSeats } from '../src/cli/fleet-bot-seats.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

/**
 * `phm fleet bot-seats`: the fleet-CLI spelling of the fleet-wide
 * bot-seat roster — the same `readAgentBusBotSeats` projection
 * `fleet_bot_seats`/`ashlr_agent_bus_bot_seats` serve, which is the
 * `readBotSeats` seat view `phm bots seats --json` computes minus the
 * persist-on-read lifecycle write. The verb keeps the identical
 * `seat`/`key`/`state`/`acceptsNewWork` filter grammar through the same
 * `parseAgentBusBotSeatsArgs` parser the MCP tools run, `persisted:false`
 * on every result, the stripped secretHandle/adapter fields, the honest
 * `unavailable: bot-seat-roster-unreadable` verdict on a throwing roster
 * read and the bounded untrusted `--frame` block under the shared BOT
 * SEATS markers. Every root stays server-owned — the seat store
 * (`~/.phantom/bots`), coordination root, runs dir and node store take no
 * flags, the same boundary the MCP tools keep; tests inject the
 * `seats` dep or stub ASHLR_HOME/HOME/PHM_AGENT_ID into a mkdtemp root
 * and write seats.json/seat-state.json/budget-overrides.json fixtures
 * under `<home>` exactly as the MCP suite does.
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
  vi.stubEnv('PHM_AGENT_ID', '');
  realNow = Date.now();
  botsDir = join(home, '.phantom', 'bots');
  fleetDir = join(home, '.ashlr', 'fleet');
  runsDir = join(home, '.ashlr-runs');
  // The lane-budget quota fixture lives under the runs dir the read
  // resolves — pin it so an ambient ASHLR_RUNS_DIR cannot retarget it.
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const iso = (n = realNow) => new Date(n).toISOString();

const localSeat = (id: string, participantId = id, over: Record<string, unknown> = {}) => ({
  id, kind: 'local', displayName: id, participantId, capabilities: ['review'],
  quota: { source: 'none' }, ...over,
});
const devinSeat = (over: Record<string, unknown> = {}) => ({
  id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' }, ...over,
});

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}
function writeSeatState(states: Record<string, unknown>) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seat-state.json'), JSON.stringify(states), { mode: 0o600 });
}
function writeBudget(lane: string, usedPct: number) {
  const dir = join(runsDir, 'queue');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'budget-overrides.json'), JSON.stringify({
    [lane]: { as_of: iso(), weekly_used_pct: usedPct, reset_at: iso(realNow + 86_400_000) },
  }), { mode: 0o600 });
}
function claim(key: string, owner: string, sourceId: string) {
  expect(acquireCoordination({ root: fleetDir, origin: 'resource', key, owner, sourceId,
    leaseMs: 3_600_000, leaseUntil: realNow + 3_600_000, now: realNow }).status).toBe('acquired');
}

/**
 * Four-seat roster exercising every filter dimension and the lifecycle
 * projection: `helper` (a devin-bot) drains holding two live claims,
 * `reviewer` (participant label `rev-bot`) stays active on unmeasured
 * quota, `idler` is idle, and `earner` projects idle → active on fresh
 * measured lane-budget quota — the transition `listSeats` would persist
 * and this read must not.
 */
function seedRoster() {
  writeSeats([
    devinSeat({ secretHandle: 'phm_devin_api_key' }),
    localSeat('reviewer', 'rev-bot'),
    localSeat('idler'),
    localSeat('earner', 'earner', { quota: { source: 'lane-budget', lane: 'work' } }),
  ]);
  writeSeatState({
    helper: { state: 'draining', since: iso(realNow - 60_000), exhaustedReset: null },
    reviewer: { state: 'active', since: iso(realNow - 60_000), exhaustedReset: null },
    idler: { state: 'idle', since: iso(realNow - 60_000), exhaustedReset: null },
    // idle with a stale `since`: the fresh measured reading reactivates it
    // in the view — seat-state.json must still say idle after the read.
    earner: { state: 'idle', since: iso(realNow - 3_600_000), exhaustedReset: null },
  });
  writeBudget('work', 42);
  claim('pr:o/r#20', 'helper', 'helper-claim-one');
  claim('pr:o/r#21', 'rev-bot', 'reviewer-claim');
  writeFileSync(join(botsDir, 'handoffs.jsonl'), JSON.stringify({
    schema: 'phantom-bot-handoff.v1', handoffId: 'old-handoff', seatId: 'helper',
    work: { kind: 'bus-claim', ref: 'pr:o/r#9' }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: iso(realNow - 30_000),
  }) + '\n', { mode: 0o600 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, any>;
const seatIds = (page: { seats: { id: string }[] }) => page.seats.map(s => s.id);
const okPage = (wire: AgentBusBotSeatsResult) => wire as Extract<AgentBusBotSeatsResult, { schema: 'phantom-bot-seats.v1' }>;

describe('fleet bot-seats', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bot-seats')).toEqual({
      module: './fleet-bot-seats.js', exportName: 'cmdFleetBotSeats' });
  });

  it('answers an honest verified-empty roster when the seat store is missing', async () => {
    const log = output();
    expect(await cmdFleetBotSeats(['--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({
      schema: 'phantom-bot-seats.v1', persisted: false, seats: [], handoffsSkipped: 0,
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    });
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('reports every roster seat stripped — state, admission verdict, quota honesty and open work, never handles or adapter internals', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetBotSeats(['--json'])).toBe(0);
    const page = okPage(lastJson(log) as AgentBusBotSeatsResult);
    expect(page.schema).toBe('phantom-bot-seats.v1');
    expect(page.persisted).toBe(false);
    expect(seatIds(page)).toEqual(['helper', 'reviewer', 'idler', 'earner']);
    const [helper, reviewer, idler, earner] = page.seats as AgentBusBotSeatEntry[];
    expect(helper).toMatchObject({
      id: 'helper', kind: 'devin-bot', participantId: 'helper', provider: 'devin',
      state: 'draining', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source' },
    });
    expect(helper!.claims.map(c => c.key).sort()).toEqual(['pr:o/r#20']);
    expect(helper!.handoffs.map(h => h.handoffId)).toEqual(['old-handoff']);
    expect(reviewer).toMatchObject({
      id: 'reviewer', participantId: 'rev-bot', state: 'active', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source' },
    });
    expect(reviewer!.claims.map(c => c.key)).toEqual(['pr:o/r#21']);
    expect(idler).toMatchObject({ id: 'idler', state: 'idle', acceptsNewWork: false });
    // Fresh measured lane-budget quota reactivates the idle seat in the
    // view — acceptsNewWork is the seatMayClaim verdict, true only here.
    expect(earner).toMatchObject({
      id: 'earner', state: 'active', acceptsNewWork: true,
      quota: { status: 'measured', usedPct: 42, source: 'lane-budget' },
    });
    for (const seat of page.seats) {
      expect('secretHandle' in seat).toBe(false);
      expect('adapter' in seat).toBe(false);
    }
  });

  it('narrows the roster through the identical filter grammar the MCP arguments share', async () => {
    seedRoster();
    const log = output();
    const run = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetBotSeats([...args, '--json']), args.join(' ')).toBe(0);
      return okPage(lastJson(log) as AgentBusBotSeatsResult);
    };
    // --seat matches the config seat id or the participant label exactly.
    expect(seatIds(await run(['--seat', 'helper']))).toEqual(['helper']);
    expect(seatIds(await run(['--seat', 'rev-bot']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--seat', 'missing']))).toEqual([]);
    // --state keeps one projected lifecycle state.
    expect(seatIds(await run(['--state', 'draining']))).toEqual(['helper']);
    expect(seatIds(await run(['--state', 'idle']))).toEqual(['idler']);
    // The accepts pair is the seatMayClaim verdict — only earner's
    // measured quota admits new work; unmeasured-quota rows stay honest.
    expect(seatIds(await run(['--accepts-new-work']))).toEqual(['earner']);
    expect(seatIds(await run(['--not-accepting-new-work']))).toEqual(['helper', 'reviewer', 'idler']);
    // --key keeps only seats holding a live claim the v2 key overlaps.
    expect(seatIds(await run(['--key', 'pr:o/r#20']))).toEqual(['helper']);
    expect(seatIds(await run(['--key', 'pr:o/r#21']))).toEqual(['reviewer']);
    expect(seatIds(await run(['--key', 'repo:o/r']))).toEqual([]);
    // The filters compose conjunctively — a non-match is an honest empty
    // page carrying the same handoffsSkipped, never a widened read.
    const both = await run(['--seat', 'helper', '--state', 'active']);
    expect(both.seats).toEqual([]);
    expect(both.handoffsSkipped).toBe(0);
    expect(seatIds(await run(['--seat', 'earner', '--accepts-new-work']))).toEqual(['earner']);
    expect(seatIds(await run(['--key', 'pr:o/r#20', '--state', 'active']))).toEqual([]);
  });

  it('frames the roster as one bounded untrusted block under the shared BOT SEATS markers', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetBotSeats(['--state', 'draining', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    expect(framed).toContain('[draining seat=helper');
    expect(framed).toContain('newWork=no');
    expect(framed).toContain('persisted=false');
    expect(framed).toContain('claim pr:o/r#20');
    expect(framed).toContain('handoff id=old-handoff');
    // The adapter internals the bus surface strips never reach the frame.
    expect(framed).not.toContain('adapter=');
    expect(framed).toContain('END UNTRUSTED BOT SEATS');
    log.mockClear();
    expect(await cmdFleetBotSeats(['--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log) as { schema?: string; framed?: string };
    expect(wire.schema).toBe('phantom-bot-seats.v1');
    expect(wire.framed).toContain('BEGIN UNTRUSTED BOT SEATS');
    expect(wire.framed).toContain('END UNTRUSTED BOT SEATS');
  });

  it('keeps the read honest — a throwing roster read is unavailable, never an invented roster', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetBotSeats([])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unavailable: bot-seat-roster-unreadable');
    log.mockClear();
    expect(await cmdFleetBotSeats(['--json'])).toBe(1);
    expect(lastJson(log)).toEqual({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'bot-seat-roster-unreadable',
      generatedAt: expect.any(String),
    });
    // The injected dep answers the same verdict — the seam the MCP unit
    // tests use, never a different honesty rule.
    log.mockClear();
    expect(await cmdFleetBotSeats(['--json'], {
      seats: async () => { throw new Error('seat store unreadable'); },
    })).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable', reason: 'bot-seat-roster-unreadable' });
  });

  it('carries the verified damaged-journal count through handoffsSkipped', async () => {
    writeSeats([localSeat('helper')]);
    writeFileSync(join(botsDir, 'handoffs.jsonl'), '{corrupt\nnull\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetBotSeats(['--json'])).toBe(0);
    expect(lastJson(log)['handoffsSkipped']).toBe(2);
  });

  it('writes nothing — the roster read never persists lifecycle transitions, unlike listSeats', async () => {
    seedRoster();
    const log = output();
    expect(await cmdFleetBotSeats(['--json'])).toBe(0);
    expect(await cmdFleetBotSeats(['--accepts-new-work', '--json'])).toBe(0);
    log.mockRestore();
    // earner projected idle → active in the view, but seat-state.json
    // still holds the stored idle row — readBotSeats takes no writer
    // lock and persists nothing; the bots dir gained no files either.
    const states = JSON.parse(readFileSync(join(botsDir, 'seat-state.json'), 'utf8')) as Record<string, { state: string }>;
    expect(states['earner']!['state']).toBe('idle');
    expect(readdirSync(botsDir).sort()).toEqual(['handoffs.jsonl', 'seat-state.json', 'seats.json']);
  });

  it('refuses malformed flags, caller roots and contradictory filters as usage errors before any store read', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--json', '--json'], ['--seat'], ['--seat', 'a', '--seat', 'b'],
      ['--seat='], ['--key', 'not-a-key'], ['--key', 'bogus:thing'], ['--state', 'bogus'], ['--state', 'ACTIVE'],
      ['--accepts-new-work', '--not-accepting-new-work'], ['--accepts-new-work', '--accepts-new-work'],
      ['--seat', 'has space'], ['--seat', 'line\nbreak'],
      // Every root stays server-owned — the same refusal the MCP
      // argument gate applies to caller roots, paths and working dirs.
      ['--root', '/tmp/fake'], ['--home', '/tmp'], ['--runs-dir', '/tmp'], ['--fleet-root', '/tmp'],
      ['--frame', 'gemini'], ['--frame'],
    ]) {
      expect(await cmdFleetBotSeats(args), args.join(' ')).toBe(2);
    }
    // --help/-h anywhere prints usage on stdout and exits 0 without acting.
    expect(await cmdFleetBotSeats(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bot-seats');
    log.mockRestore();
    err.mockRestore();
  });
});
