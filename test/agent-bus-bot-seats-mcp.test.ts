/**
 * ashlr_agent_bus_bot_seats: the bot-seat roster over the native MCP
 * surface — the same `readBotSeats` projection `phm bots seats --json`
 * and the isolated fleet server's `fleet_bot_seats` serve minus the
 * persist-on-read lifecycle write. `fleet_seat_handoffs` reports only
 * the handoff plan and `ashlr_agent_bus_identities` joins only the seat
 * participant labels; this is the whole-roster quota/lifecycle/
 * open-work read — "which seats can accept new work right now" — with
 * no arguments accepted, secret handles and adapter internals stripped,
 * and the non-persisting contract proven against a temp home.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument schema that refuses every key before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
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
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts only an empty argument object — every seat, fleet, runs and node root stays server-owned', () => {
    expect(parseAgentBusBotSeatsArgs({})).toEqual({});
  });

  it('rejects every key before any roster read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { seat: 'helper' }, { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' },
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
    const result = await readAgentBusBotSeats({ seats: read });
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
    const result = await readAgentBusBotSeats({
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
  it('refuses every key — filters, roots and limits alike — before any store read', async () => {
    for (const args of [
      { agent: 'helper' }, { seat: 'helper' }, { limit: 10 }, { extra: 1 },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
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
