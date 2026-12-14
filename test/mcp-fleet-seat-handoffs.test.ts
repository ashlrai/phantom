/**
 * fleet_seat_handoffs: the fleet-wide bot-seat handoff plan over the
 * isolated fleet MCP server — the same readSeatHandoffsPlan projection
 * `phm bots handoffs` serves, with the CLI dry-run filters (`seat`,
 * `state`, `pending`, `eligible`, `job`, `key`, `repo`, `contains`, `since`,
 * `before`) as its only
 * arguments. The
 * unified inbox seats source and `phm agents bus work mine`'s seats
 * section share the unfiltered planSeatHandoffs projection;
 * fleet_agent_work narrows it per agent and fleet_comms_inbox keeps only
 * eligible seats with pending records as inbox items; this is the
 * whole-roster read, filtered exactly like the CLI and with the plan's
 * honesty passed through untouched.
 *
 * Hermetic: injected readers, in-memory MCP transports, temp-home seat
 * fixtures; the real-projection test runs readSeatHandoffsPlan against a
 * temp home, never the real `~/.phantom` or `~/.ashlr`.
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseFleetSeatHandoffsArgs,
  readFleetSeatHandoffs,
} from '../src/mcp/fleet-seat-handoffs.js';
import {
  readSeatHandoffsPlan,
  type QuotaEvidence,
  type SeatHandoffsPlan,
  type SeatHandoffsPlanFilter,
} from '../src/core/bots/seats.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';

const connections: Client[] = [];
const homes: string[] = [];

const now = Date.parse('2026-11-18T12:00:00Z');
const iso = (n = now) => new Date(n).toISOString();
const unknownQuota: QuotaEvidence = { status: 'unknown', reason: 'missing-key', asOf: null };
const seat = () => ({
  id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' },
});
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

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'fleet-seat-handoffs-'));
  homes.push(home);
  const root = join(home, '.phantom', 'bots');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seat()] }));
  return { home, root };
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function connect(readers: FleetReaders = {
  status: async () => ({}),
  loop: async () => ({}),
}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer(readers);
  const client = new Client({ name: 'seat-handoffs-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callSeatHandoffs(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_seat_handoffs', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_seat_handoffs argument parsing', () => {
  it('accepts an empty argument object and every CLI filter', () => {
    expect(parseFleetSeatHandoffsArgs({})).toEqual({});
    expect(parseFleetSeatHandoffsArgs({
      seat: 'helper', state: 'draining', pending: true, eligible: true, job: 'RQ-JOB-1', key: 'pr:o/r#20', repo: 'O/R', contains: ' pr:o/r#20 ',
      since: '15m', before: '2026-11-18T00:00:00.000Z',
    })).toEqual({ seat: 'helper', state: 'draining', pending: true, eligible: true, job: 'RQ-JOB-1', key: 'pr:o/r#20', repo: 'o/r', contains: 'pr:o/r#20', since: expect.any(Number), before: expect.any(Number) });
    expect(parseFleetSeatHandoffsArgs({ pending: false })).toEqual({ pending: false });
    expect(parseFleetSeatHandoffsArgs({ eligible: false })).toEqual({ eligible: false });
    expect(parseFleetSeatHandoffsArgs({ since: '1h', before: '2h' }))
      .toEqual({ since: expect.any(Number), before: expect.any(Number) });
  });

  it('rejects caller roots, unknown keys and malformed values before any plan runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { limit: 1 }, { extra: 1 }, { json: true }, { agent: 'x' },
      { seat: 'Helper' }, { seat: 'has space' }, { seat: 'x'.repeat(25) }, { seat: 7 },
      { state: 'paused' }, { state: 'ACTIVE' }, { state: 1 },
      { pending: 'yes' }, { pending: 1 }, { eligible: 'yes' }, { eligible: 1 },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 3 },
      { key: '' }, { key: 'not-a-key' }, { key: 'bogus:thing' }, { key: 3 },
      { repo: '' }, { repo: 'not-a-repo' }, { repo: 'a/b/c' }, { repo: 3 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 9 },
      { since: '' }, { since: 'bogus' }, { since: 123 },
      { before: '' }, { before: 'not-a-time' }, { before: 456 },
    ]) expect(parseFleetSeatHandoffsArgs(bad)).toBeNull();
  });
});

describe('fleet_seat_handoffs reader', () => {
  it('runs the shared plan read with the parsed filter and spreads its seats beside the envelope', async () => {
    const seen: SeatHandoffsPlanFilter[] = [];
    const read = async (filter: SeatHandoffsPlanFilter) => {
      seen.push(filter);
      return plan();
    };
    const result = await readFleetSeatHandoffs({ seat: 'helper', pending: true }, { plan: read });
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
    const result = await readFleetSeatHandoffs({}, {
      plan: async (filter: SeatHandoffsPlanFilter) => { seen.push(filter); return plan(); },
    });
    expect(seen).toEqual([{}]);
    expect(result).toMatchObject({ schema: 'phantom-bot-handoffs-plan.v1', apply: false });
  });

  it('reports an unreadable plan as unavailable — never an invented empty roster', async () => {
    const result = await readFleetSeatHandoffs({ seat: 'helper' }, {
      plan: async () => { throw new Error('seat store unreadable'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'seat-handoff-plan-unreadable',
    });
    expect('seats' in result).toBe(false);
  });

  it('serves the real readSeatHandoffsPlan projection from a temp home, filtered and read-only', async () => {
    const { home, root } = await fixture();
    acquireCoordination({
      root: join(home, '.ashlr', 'fleet'), origin: 'resource', key: 'pr:o/r#20', owner: 'helper',
      sourceId: 'fleet-claim', leaseMs: 3_600_000, leaseUntil: now + 3_600_000, now,
    });
    await writeFile(join(root, 'seat-state.json'), JSON.stringify({
      helper: { state: 'draining', since: iso(), exhaustedReset: null },
    }));
    const options = { home, now: () => now, readQuota: async () => unknownQuota };
    const unfiltered = await readFleetSeatHandoffs({}, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect(unfiltered).toMatchObject({
      schema: 'phantom-bot-handoffs-plan.v1', apply: false,
      seats: [{ seatId: 'helper', participantId: 'helper', state: 'draining', eligible: true }],
    });
    const seats = (unfiltered as SeatHandoffsPlan).seats;
    expect(seats[0]!.handoffs).toHaveLength(1);
    expect(seats[0]!.handoffs[0]).toMatchObject({
      seatId: 'helper', work: { kind: 'bus-claim', ref: 'pr:o/r#20' },
    });
    expect(seats[0]!.handoffs[0]!.handoffId).toBeTruthy();
    // The same filters the CLI flags apply narrow the identical plan.
    const bySeat = await readFleetSeatHandoffs({ seat: 'helper' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((bySeat as SeatHandoffsPlan).seats.map(s => s.seatId)).toEqual(['helper']);
    const byMissedSeat = await readFleetSeatHandoffs({ seat: 'other' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byMissedSeat as SeatHandoffsPlan).seats).toEqual([]);
    const byState = await readFleetSeatHandoffs({ state: 'idle' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byState as SeatHandoffsPlan).seats).toEqual([]);
    const byPending = await readFleetSeatHandoffs({ pending: true }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byPending as SeatHandoffsPlan).seats).toHaveLength(1);
    // eligible is the --eligible/--ineligible verdict as one JSON boolean:
    // the draining seat a work handoff would accept survives true, misses false.
    const byEligible = await readFleetSeatHandoffs({ eligible: true }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byEligible as SeatHandoffsPlan).seats).toHaveLength(1);
    const byIneligible = await readFleetSeatHandoffs({ eligible: false }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byIneligible as SeatHandoffsPlan).seats).toEqual([]);
    // --key narrows records by claim-key overlap: the bus-claim ref pr:o/r#20
    // survives its own key and misses every other.
    const byKey = await readFleetSeatHandoffs({ key: 'pr:o/r#20' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byKey as SeatHandoffsPlan).seats).toHaveLength(1);
    expect((byKey as SeatHandoffsPlan).seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
    const byMissedKey = await readFleetSeatHandoffs({ key: 'pr:o/r#21' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byMissedKey as SeatHandoffsPlan).seats).toEqual([]);
    // --repo narrows records to the repo their claim keys scope to: the
    // bus-claim ref pr:o/r#20 names o/r and survives while another repo
    // matches nothing. The reader takes the already-normalized key the
    // shared parser produces — 'O/R' lowercases to 'o/r' there, never here.
    const byRepo = await readFleetSeatHandoffs({ repo: 'o/r' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byRepo as SeatHandoffsPlan).seats).toHaveLength(1);
    expect((byRepo as SeatHandoffsPlan).seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['pr:o/r#20']);
    expect((byRepo as SeatHandoffsPlan).filter).toEqual({ repo: 'o/r' });
    const byMissedRepo = await readFleetSeatHandoffs({ repo: 'other/repo' }, {
      plan: filter => readSeatHandoffsPlan(filter, options),
    });
    expect((byMissedRepo as SeatHandoffsPlan).seats).toEqual([]);
    expect((byMissedRepo as SeatHandoffsPlan).filter).toEqual({ repo: 'other/repo' });
    // Read-only: the plan writes no journal, state file or release.
    expect((await readdir(root)).sort()).toEqual(['seat-state.json', 'seats.json']);
    expect(JSON.parse(await readFile(join(root, 'seat-state.json'), 'utf8'))).toEqual({
      helper: { state: 'draining', since: iso(), exhaustedReset: null },
    });
  });
});

describe('fleet_seat_handoffs MCP tool', () => {
  it('is advertised read-only beside the bus reads with the ten filter arguments', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === 'fleet_seat_handoffs');
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('no caller root, path or cwd is accepted');
    expect(tool?.description).toContain('readSeatHandoffsPlan');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        seat: { type: 'string' },
        state: { type: 'string', enum: ['active', 'draining', 'idle'] },
        pending: { type: 'boolean' },
        eligible: { type: 'boolean' },
        job: { type: 'string' },
        key: { type: 'string' },
        repo: { type: 'string' },
        contains: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
      },
      additionalProperties: false,
    });
  });

  it.each([
    [{ root: '/tmp/fake-root' }], [{ path: '/tmp/x' }], [{ cwd: '/tmp' }],
    [{ home: '/tmp' }], [{ limit: 5 }], [{ extra: 1 }], [{ agent: 'x' }],
    [{ seat: 'Bad Seat' }], [{ state: 'paused' }], [{ pending: 'yes' }], [{ eligible: 'yes' }],
    [{ job: '' }], [{ key: 'not-a-key' }], [{ repo: 'not-a-repo' }], [{ contains: '   ' }],
    [{ since: 'bogus' }], [{ before: 'not-a-time' }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const seatHandoffs = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), seatHandoffs });
    await expect(client.callTool({ name: 'fleet_seat_handoffs', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(seatHandoffs).not.toHaveBeenCalled();
  });

  it('calls the injected reader with the parsed filters and returns its projection', async () => {
    const payload = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-01-01T00:00:00.000Z',
      ...plan({ seats: [{ seatId: 'idler', participantId: 'idler', state: 'idle', eligible: false, handoffs: [] }] }),
    };
    const seatHandoffs = vi.fn(async () => payload);
    const client = await connect({ status: async () => ({}), loop: async () => ({}), seatHandoffs });
    const { parsed } = await callSeatHandoffs(client, { seat: 'idler', pending: true, eligible: false, repo: 'O/R' });
    // repo arrives already normalized to the lowercase key the shared
    // parser produces — the same value the CLI's --repo validates to.
    expect(seatHandoffs).toHaveBeenCalledWith({ seat: 'idler', pending: true, eligible: false, repo: 'o/r' });
    expect(parsed).toEqual(payload);
    const seats = parsed.seats as SeatHandoffsPlan['seats'];
    expect(seats[0]).toMatchObject({ seatId: 'idler', state: 'idle', eligible: false, handoffs: [] });
  });

  it('accepts an omitted arguments object', async () => {
    const seatHandoffs = vi.fn(async () => ({ ok: true }));
    const client = await connect({ status: async () => ({}), loop: async () => ({}), seatHandoffs });
    const { parsed } = await callSeatHandoffs(client);
    expect(seatHandoffs).toHaveBeenCalledWith({});
    expect(parsed).toEqual({ ok: true });
  });

  it('keeps a throwing injected reader behind the sanitized fleet error', async () => {
    const client = await connect({
      status: async () => ({}), loop: async () => ({}),
      seatHandoffs: async () => { throw new Error('secret-shaped detail'); },
    });
    const result = await client.callTool({ name: 'fleet_seat_handoffs', arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });
});
