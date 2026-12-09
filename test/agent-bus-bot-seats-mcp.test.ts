/**
 * ashlr_agent_bus_bot_seats: the bot-seat roster over the native MCP
 * surface — the same `readBotSeats` projection `phm bots seats --json`
 * and the isolated fleet server's `fleet_bot_seats` serve minus the
 * persist-on-read lifecycle write. `fleet_seat_handoffs` reports only
 * the handoff plan and `ashlr_agent_bus_identities` joins only the seat
 * participant labels; this is the whole-roster quota/lifecycle/
 * open-work read — "which seats can accept new work right now" — with
 * secret handles and adapter internals stripped,
 * and the non-persisting contract proven against a temp home. `seat`
 * and `key` are the only arguments — the same `phm bots seats
 * --seat|--key` read filters — narrowing the roster exactly as the CLI
 * flags do while every other key, caller root and limit stays refused.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument schema that refuses every non-filter key before any
 * store read, the read-class KILL exemption and the shared secret scrub
 * every native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the seat store
 * (`~/.phantom/bots`), coordination root, runs dir and node store all
 * stay server-owned under the stubbed roots.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; seats are written as seats.json fixtures under
 * `<home>/.phantom/bots`. No real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusBotSeatsArgs, readAgentBusBotSeats, type AgentBusBotSeatEntry,
} from '../src/core/agents/bus-bot-seats-mcp.js';
import type { BotSeatsRoster, QuotaEvidence } from '../src/core/bots/seats.js';

const NAME = 'ashlr_agent_bus_bot_seats';

let home: string;
let botsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-bot-seats-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  botsDir = join(home, '.phantom', 'bots');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const unknownQuota: QuotaEvidence = { status: 'unknown', reason: 'no-quota-source', asOf: null };

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}

const localSeat = (over: Record<string, unknown> = {}) => ({
  id: 'helper', kind: 'local', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], quota: { source: 'none' }, ...over,
});

const roster = (over: Partial<BotSeatsRoster> = {}): BotSeatsRoster => ({
  schema: 'phantom-bot-seats.v1', handoffsSkipped: 0,
  seats: [{
    id: 'helper', kind: 'local', displayName: 'Helper', capabilities: ['code'],
    participantId: 'helper', provider: 'local', nodeId: undefined, secretHandle: 'phm_helper_key',
    participant: { participantId: 'helper', provider: 'local', displayName: 'Helper', capabilities: ['code'], wake: { kind: 'poll', target: 'helper' }, status: 'active' },
    state: 'active', acceptsNewWork: false, quota: unknownQuota,
    claims: [], claimsOwner: { ref: 'helper', identity: null, registry: 'missing' },
    inFlight: [], handoffs: [], adapter: { status: 'unknown', reason: 'advisory-only' },
  } as unknown as BotSeatsRoster['seats'][number]],
  ...over,
});

describe('ashlr_agent_bus_bot_seats registration', () => {
  it('is a read-class native tool whose only arguments are the seat/key read filters', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        seat: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        key: { type: 'string', description: expect.any(String) },
      },
      required: [],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the seat/key filters and an empty argument object — every seat, fleet, runs and node root stays server-owned', () => {
    expect(parseAgentBusBotSeatsArgs({})).toEqual({});
    expect(parseAgentBusBotSeatsArgs({ seat: 'helper' })).toEqual({ seat: 'helper' });
    expect(parseAgentBusBotSeatsArgs({ key: 'repo:ashlrai/phantom' })).toEqual({ key: 'repo:ashlrai/phantom' });
    expect(parseAgentBusBotSeatsArgs({ seat: 'helper', key: 'pr:ashlrai/phantom#12' })).toEqual({ seat: 'helper', key: 'pr:ashlrai/phantom#12' });
  });

  it('rejects every other key and malformed filter values before any roster read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' }, { state: 'active' },
      { seat: 'has space' }, { seat: '' }, { seat: 7 }, { key: 'not-a-claim-key' }, { key: 'team:x' }, { key: 3 },
      { seat: 'helper', bogus: 1 },
    ]) expect(parseAgentBusBotSeatsArgs(bad)).toBeNull();
  });
});

describe('adapter reader', () => {
  it('runs the shared roster read and strips secret handles and adapter internals', async () => {
    const seen: unknown[][] = [];
    const read = async () => {
      seen.push([]);
      return roster();
    };
    const result = await readAgentBusBotSeats({}, { seats: read });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom-bot-seats.v1', persisted: false, handoffsSkipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const seats = (result as { seats: AgentBusBotSeatEntry[] }).seats;
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({
      id: 'helper', participantId: 'helper', state: 'active', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source' },
    });
    expect('secretHandle' in seats[0]!).toBe(false);
    expect('adapter' in seats[0]!).toBe(false);
  });

  it('reports an unreadable roster as unavailable — never an invented empty roster', async () => {
    const result = await readAgentBusBotSeats({}, {
      seats: async () => { throw new Error('seat store unreadable'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'bot-seat-roster-unreadable',
    });
    expect('seats' in result).toBe(false);
  });

  it('narrows the roster by seat ref and claim key exactly as the CLI filters do', async () => {
    const claimed = {
      ...roster().seats[0]!,
      id: 'builder', participantId: 'builder-bot',
      participant: { ...roster().seats[0]!.participant, participantId: 'builder-bot' },
      claims: [{ key: 'repo:ashlrai/phantom', owner: 'builder-bot', origin: 'resource', leaseUntil: 0 }],
    } as unknown as BotSeatsRoster['seats'][number];
    const idle = {
      ...roster().seats[0]!,
      id: 'idler', participantId: 'idler-bot',
      participant: { ...roster().seats[0]!.participant, participantId: 'idler-bot' },
      claims: [],
    } as unknown as BotSeatsRoster['seats'][number];
    const two = roster({ seats: [claimed, idle] });
    const deps = { seats: async () => two };

    const bySeatId = await readAgentBusBotSeats({ seat: 'builder' }, deps);
    expect((bySeatId as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['builder']);
    // The roster filter matches participantId too — the CLI's exact rule.
    const byParticipant = await readAgentBusBotSeats({ seat: 'idler-bot' }, deps);
    expect((byParticipant as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['idler']);
    const miss = await readAgentBusBotSeats({ seat: 'ghost' }, deps);
    expect((miss as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);
    expect(miss).toMatchObject({ handoffsSkipped: 0 });

    const byKey = await readAgentBusBotSeats({ key: 'repo:ashlrai/phantom' }, deps);
    expect((byKey as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['builder']);
    // A kept seat still reports its full work lists — the filter selects
    // seats, never narrows a seat's own claims.
    const kept = (byKey as { seats: AgentBusBotSeatEntry[] }).seats[0]!;
    expect(kept.claims).toHaveLength(1);
    const keyMiss = await readAgentBusBotSeats({ key: 'queue:other' }, deps);
    expect((keyMiss as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);

    const both = await readAgentBusBotSeats({ seat: 'builder', key: 'repo:ashlrai/phantom' }, deps);
    expect((both as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['builder']);
    const conjunctiveMiss = await readAgentBusBotSeats({ seat: 'idler', key: 'repo:ashlrai/phantom' }, deps);
    expect((conjunctiveMiss as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);
  });
});

describe('ashlr_agent_bus_bot_seats argument gates', () => {
  it('refuses every non-filter key — roots, limits and malformed filters alike — before any store read', async () => {
    for (const args of [
      { agent: 'helper' }, { limit: 10 }, { extra: 1 }, { state: 'active' },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { seat: 'has space' }, { key: 'not-a-claim-key' }, { key: 'team:x' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('admits the seat/key filters — a well-formed filter runs the roster read', async () => {
    writeSeats([localSeat()]);
    for (const args of [{ seat: 'helper' }, { key: 'repo:ashlrai/phantom' }, { seat: 'helper', key: 'repo:ashlrai/phantom' }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).not.toBe(true);
      expect(payload(result)['schema']).toBe('phantom-bot-seats.v1');
    }
    // The filters narrow honestly: 'helper' matches the seat id, the
    // repo key matches no live claim on this fixture, so it empties.
    expect((payload(await callNativeTool(NAME, { seat: 'helper' }))['seats'] as unknown[])).toHaveLength(1);
    expect((payload(await callNativeTool(NAME, { key: 'repo:ashlrai/phantom' }))['seats'] as unknown[])).toHaveLength(0);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    writeSeats([localSeat()]);
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('phantom-bot-seats.v1');
  });
});

describe('ashlr_agent_bus_bot_seats read', () => {
  it('reports a missing seat store as a verified-empty roster — real zeros, never unavailable', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('phantom-bot-seats.v1');
    expect(page['persisted']).toBe(false);
    expect(page['seats']).toEqual([]);
    expect(page['handoffsSkipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists every configured seat with quota, lifecycle and admission state — handles and adapter internals stripped', async () => {
    writeSeats([localSeat({ secretHandle: 'phm_helper_key' })]);
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('phantom-bot-seats.v1');
    expect(page['persisted']).toBe(false);
    const seats = page['seats'] as AgentBusBotSeatEntry[];
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({
      id: 'helper', kind: 'local', participantId: 'helper', provider: 'local',
      state: 'active', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source', asOf: null },
      claims: [], inFlight: [], handoffs: [],
    });
    expect(seats[0]!['participant']).toMatchObject({ participantId: 'helper', provider: 'local' });
    expect('secretHandle' in seats[0]!).toBe(false);
    expect('adapter' in seats[0]!).toBe(false);
    // Non-persisting: readBotSeats never writes the lifecycle transition
    // `phm bots seats` persists — seat-state.json stays absent.
    expect(readdirSync(botsDir)).toEqual(['seats.json']);
  });

  it('keeps unknown quota evidence unknown — never an invented measured zero', async () => {
    writeSeats([localSeat()]);
    const page = payload(await callNativeTool(NAME, {}));
    const seats = page['seats'] as AgentBusBotSeatEntry[];
    expect(seats[0]).toMatchObject({
      state: 'active', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source', asOf: null },
    });
  });

  it('carries the verified damaged-journal count through handoffsSkipped', async () => {
    writeSeats([localSeat()]);
    writeFileSync(join(botsDir, 'handoffs.jsonl'), '{corrupt\nnull\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['handoffsSkipped']).toBe(2);
  });

  it('keeps unavailable honest — an unreadable roster never reads as an empty roster', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('unavailable');
    expect(page['reason']).toBe('bot-seat-roster-unreadable');
    expect(page['seats']).toBeUndefined();
    expect(page['persisted']).toBeUndefined();
  });
});
