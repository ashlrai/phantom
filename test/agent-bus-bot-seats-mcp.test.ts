/**
 * ashlr_agent_bus_bot_seats: the bot-seat roster over the native MCP
 * surface — the same `readBotSeats` projection `phm bots seats --json`
 * and the isolated fleet server's `fleet_bot_seats` serve minus the
 * persist-on-read lifecycle write. `fleet_seat_handoffs` reports only
 * the handoff plan and `ashlr_agent_bus_identities` joins only the seat
 * participant labels; this is the whole-roster quota/lifecycle/
 * open-work read — "which seats can accept new work right now" — with
 * the `seat`/`key` read filters `phm bots seats --seat|--key` shares,
 * secret handles and adapter internals stripped, and the
 * non-persisting contract proven against a temp home.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema that refuses every unknown key before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the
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
import { acquireCoordination } from '../src/core/agents/claim-store.js';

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
  it('is a read-class native tool whose schema admits only the seat/key filters', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        seat: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        key: { type: 'string', description: expect.any(String) },
        state: { type: 'string', enum: ['active', 'draining', 'idle'], description: expect.any(String) },
        acceptsNewWork: { type: 'boolean', description: expect.any(String) },
      },
      required: [],
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts an empty argument object and the seat/key/state/acceptsNewWork filters — every other key stays server-owned', () => {
    expect(parseAgentBusBotSeatsArgs({})).toEqual({});
    expect(parseAgentBusBotSeatsArgs({ seat: 'helper' })).toEqual({ seat: 'helper' });
    expect(parseAgentBusBotSeatsArgs({ key: 'pr:o/r#20' })).toEqual({ key: 'pr:o/r#20' });
    expect(parseAgentBusBotSeatsArgs({ seat: 'helper', key: 'repo:o/r' })).toEqual({ seat: 'helper', key: 'repo:o/r' });
    expect(parseAgentBusBotSeatsArgs({ state: 'draining' })).toEqual({ state: 'draining' });
    expect(parseAgentBusBotSeatsArgs({ acceptsNewWork: true })).toEqual({ acceptsNewWork: true });
    expect(parseAgentBusBotSeatsArgs({ acceptsNewWork: false })).toEqual({ acceptsNewWork: false });
    expect(parseAgentBusBotSeatsArgs({ state: 'idle', acceptsNewWork: false, seat: 'helper' }))
      .toEqual({ state: 'idle', acceptsNewWork: false, seat: 'helper' });
  });

  it('rejects unknown keys, caller roots and malformed filter values before any roster read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' },
      { seat: 1 }, { seat: '' }, { seat: 'has space' }, { seat: 'line\nbreak' },
      { key: 1 }, { key: 'not a claim key' }, { key: 'repo:' }, { key: '' },
      { state: 'bogus' }, { state: 'ACTIVE' }, { state: 1 }, { state: '' }, { state: null },
      { acceptsNewWork: 'yes' }, { acceptsNewWork: 1 }, { acceptsNewWork: null },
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

  it('narrows the roster by seat ref — seat id or participantId, the `phm bots seats --seat` exact match', async () => {
    const view = roster({
      seats: [
        { ...roster().seats[0]!, id: 'helper', participantId: 'helper.bot:1' },
        { ...roster().seats[0]!, id: 'backup', participantId: 'backup' },
      ] as BotSeatsRoster['seats'],
    });
    const byId = await readAgentBusBotSeats({ seat: 'helper' }, { seats: async () => view });
    expect((byId as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['helper']);
    // A participantId outside the seat-id grammar still filters — the
    // printable-label bound covers the whole match domain.
    const byParticipant = await readAgentBusBotSeats({ seat: 'helper.bot:1' }, { seats: async () => view });
    expect((byParticipant as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['helper']);
    const none = await readAgentBusBotSeats({ seat: 'absent' }, { seats: async () => view });
    expect((none as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);
    expect(none).toMatchObject({ schema: 'phantom-bot-seats.v1', persisted: false, handoffsSkipped: 0 });
  });

  it('narrows the roster by claim-key overlap — only seats holding a live claim the key touches', async () => {
    const claim = { origin: 'resource', key: 'pr:o/r#20', owner: 'helper', leaseUntil: 9e15, sourceId: 's', live: true, repo: 'o/r', branch: null, path: null, started: null };
    const view = roster({
      seats: [
        { ...roster().seats[0]!, id: 'helper', participantId: 'helper', claims: [claim] },
        { ...roster().seats[0]!, id: 'idle', participantId: 'idle', claims: [] },
      ] as BotSeatsRoster['seats'],
    });
    const hit = await readAgentBusBotSeats({ key: 'pr:o/r#20' }, { seats: async () => view });
    expect((hit as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id)).toEqual(['helper']);
    // A repo: query never overlaps a pr: claim — unknown stays out.
    const miss = await readAgentBusBotSeats({ key: 'repo:o/r' }, { seats: async () => view });
    expect((miss as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);
    // seat and key compose conjunctively.
    const both = await readAgentBusBotSeats({ seat: 'idle', key: 'pr:o/r#20' }, { seats: async () => view });
    expect((both as { seats: AgentBusBotSeatEntry[] }).seats).toEqual([]);
  });

  it('narrows the roster by lifecycle state and new-work admission — the `phm bots seats --state|--accepts-new-work|--not-accepting-new-work` verdicts', async () => {
    const base = roster().seats[0]!;
    const view = roster({
      seats: [
        { ...base, id: 'helper', participantId: 'helper', state: 'active', acceptsNewWork: true },
        { ...base, id: 'drainer', participantId: 'drainer', state: 'draining', acceptsNewWork: false },
        { ...base, id: 'idler', participantId: 'idler', state: 'idle', acceptsNewWork: false },
      ] as BotSeatsRoster['seats'],
    });
    const seats = async () => view;
    const ids = async (args: Parameters<typeof readAgentBusBotSeats>[0]) =>
      ((await readAgentBusBotSeats(args, { seats })) as { seats: AgentBusBotSeatEntry[] }).seats.map(s => s.id);
    expect(await ids({ state: 'draining' })).toEqual(['drainer']);
    expect(await ids({ state: 'idle' })).toEqual(['idler']);
    expect(await ids({ acceptsNewWork: true })).toEqual(['helper']);
    expect(await ids({ acceptsNewWork: false })).toEqual(['drainer', 'idler']);
    // The filters compose conjunctively with seat/key like the CLI flags.
    expect(await ids({ state: 'active', acceptsNewWork: true })).toEqual(['helper']);
    expect(await ids({ state: 'active', acceptsNewWork: false })).toEqual([]);
    expect(await ids({ seat: 'idler', state: 'draining' })).toEqual([]);
    // A verdict or state no seat reports is an honest empty page — never a widened read.
    expect(await ids({ state: 'active', acceptsNewWork: false, seat: 'helper' })).toEqual([]);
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
});

describe('ashlr_agent_bus_bot_seats argument gates', () => {
  it('refuses unknown keys, roots, limits and malformed filter values before any store read', async () => {
    for (const args of [
      { agent: 'helper' }, { limit: 10 }, { extra: 1 }, { state: 'bogus' }, { acceptsNewWork: 'yes' },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
      { seat: '' }, { seat: 'has space' }, { key: 'bogus' }, { key: 'repo:' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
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

  it('filters the live roster by seat ref and claim-key overlap exactly like `phm bots seats --seat|--key`', async () => {
    writeSeats([localSeat(), localSeat({ id: 'backup', participantId: 'backup' })]);
    const bySeat = payload(await callNativeTool(NAME, { seat: 'backup' }));
    expect((bySeat['seats'] as AgentBusBotSeatEntry[]).map(s => s.id)).toEqual(['backup']);
    const absent = payload(await callNativeTool(NAME, { seat: 'absent' }));
    expect(absent['seats']).toEqual([]);
    expect(absent['handoffsSkipped']).toBe(0);

    // A live coordination claim owned by the seat's participantId joins
    // the roster; the key filter keeps only seats whose claims overlap.
    acquireCoordination({
      root: join(home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#20', owner: 'helper',
      sourceId: 'fleet-claim', leaseMs: 3_600_000, leaseUntil: Date.now() + 3_600_000,
    });
    const byKey = payload(await callNativeTool(NAME, { key: 'pr:o/r#20' }));
    expect((byKey['seats'] as AgentBusBotSeatEntry[]).map(s => s.id)).toEqual(['helper']);
    const repoMiss = payload(await callNativeTool(NAME, { key: 'repo:o/r' }));
    expect(repoMiss['seats']).toEqual([]);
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
