/**
 * ashlr_agent_bus_seat_handoffs: the fleet-wide bot-seat handoff plan over
 * the native MCP surface — the same `readSeatHandoffsPlan` projection
 * `phm bots handoffs` and the isolated fleet server's
 * `fleet_seat_handoffs` serve, where `ashlr_agent_bus_work`'s seats
 * section narrows the same plan to one agent and `ashlr_comms_inbox`'s
 * seats source keeps only eligible seats with pending records as ranked
 * items — the whole-roster read an MCP-connected agent previously could
 * not run without shelling out to `phm` or reaching for the isolated
 * fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, the shared secret scrub every native result passes and the
 * read-class safety that keeps the tool live under KILL — while the read
 * itself runs against the hermetic HOME/ASHLR_HOME exactly as `phm`
 * resolves it: the seat store under `~/.phantom/bots`, the coordination
 * table and identity registry under `<ASHLR_HOME>/fleet` and the work
 * feed the `job` filter's citation join reads all stay server-owned.
 *
 * Hermetic: HOME/ASHLR_HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; claims land through `acquireCoordination` and feed jobs
 * through `appendBusInbox`, never the real `~/.phantom` or `~/.ashlr`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import type { SeatHandoffsPlan } from '../src/core/bots/seats.js';

const NAME = 'ashlr_agent_bus_seat_handoffs';

let home: string;
let fleetRoot: string;
let botsRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-seat-handoffs-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
  botsRoot = join(home, '.phantom', 'bots');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const seat = () => ({
  id: 'helper', kind: 'devin-bot', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], secretHandle: 'phm_devin_api_key', quota: { source: 'none' },
});

/** A configured seat plus a live claim it owns — the pending handoff the plan reports. */
function seatFixture() {
  mkdirSync(botsRoot, { recursive: true });
  writeFileSync(join(botsRoot, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seat()] }));
  writeFileSync(join(botsRoot, 'seat-state.json'), JSON.stringify({
    helper: { state: 'draining', since: new Date().toISOString(), exhaustedReset: null },
  }));
  acquireCoordination({
    root: fleetRoot, origin: 'resource', key: 'pr:o/r#20', owner: 'helper',
    sourceId: 'fleet-claim', leaseMs: 3_600_000, leaseUntil: Date.now() + 3_600_000,
  });
}

/** An announced feed job whose declared claim key the seat's held claim provably blocks. */
function postFeedJob(jobId: string) {
  const envelope: BusEnvelope = {
    id: `env-${jobId}`, from: 'agent:leader', to: 'leaders', priority: 'P2', ttl: 86_400_000,
    body: { kind: 'work.post', jobId, title: 'Ship the seat work', repo: 'o/r',
      claimKeys: ['pr:o/r#20'], provider: 'devin' } as BusEnvelope['body'],
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_seat_handoffs registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        seat: { type: 'string' }, state: { type: 'string' }, pending: { type: 'boolean' },
        job: { type: 'string' }, contains: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_seat_handoffs argument gates', () => {
  it('refuses malformed values, caller roots and unknown keys before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/runs' }, { now: 1 }, { waitMs: 5 }, { limit: 1 }, { extra: 1 }, { agent: 'x' },
      { seat: 'Helper' }, { seat: 'has space' }, { seat: 'x'.repeat(25) }, { seat: 7 },
      { state: 'paused' }, { state: 'ACTIVE' }, { state: 1 },
      { pending: 'yes' }, { pending: 1 },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) }, { job: 3 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 9 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('phantom-bot-handoffs-plan.v1');
  });
});

describe('ashlr_agent_bus_seat_handoffs read', () => {
  it('reports a verified-empty plan on a missing seat store — never an invented error', async () => {
    const plan = payload(await callNativeTool(NAME, {}));
    expect(plan['schema']).toBe('phantom-bot-handoffs-plan.v1');
    expect(plan['apply']).toBe(false);
    expect(plan['seats']).toEqual([]);
    expect(plan['schemaVersion']).toBe(1);
    expect(plan['snapshotKind']).toBe('local-persisted');
    expect(plan['authority']).toBe('none');
    expect(typeof plan['generatedAt']).toBe('string');
  });

  it('reports the whole roster plan — eligible seats, pending records and honest ineligible rows', async () => {
    seatFixture();
    // A second seat with no state row and no work: active, ineligible, no records.
    const seats = JSON.parse(readFileSync(join(botsRoot, 'seats.json'), 'utf8')) as { seats: unknown[] };
    seats.seats.push({ ...seat(), id: 'idleb', participantId: 'idleb' });
    writeFileSync(join(botsRoot, 'seats.json'), JSON.stringify(seats));

    const plan = payload(await callNativeTool(NAME, {})) as unknown as SeatHandoffsPlan & Record<string, unknown>;
    expect(plan['schema']).toBe('phantom-bot-handoffs-plan.v1');
    expect(plan['apply']).toBe(false);
    const rows = plan.seats;
    expect(rows).toHaveLength(2);
    const helper = rows.find(row => row.seatId === 'helper')!;
    expect(helper).toMatchObject({ participantId: 'helper', state: 'draining', eligible: true });
    expect(helper.handoffs).toHaveLength(1);
    expect(helper.handoffs[0]).toMatchObject({
      schema: 'phantom-bot-handoff.v1', seatId: 'helper',
      work: { kind: 'bus-claim', ref: 'pr:o/r#20' }, pr: 'o/r#20',
    });
    expect(helper.handoffs[0]!.handoffId).toBeTruthy();
    const idleb = rows.find(row => row.seatId === 'idleb')!;
    expect(idleb).toMatchObject({ participantId: 'idleb', state: 'active', eligible: false, handoffs: [] });
  });

  it('applies the CLI filters — seat, state, pending, contains and the job feed citation', async () => {
    seatFixture();
    postFeedJob('RQ-SEAT1');
    const seatIds = async (args: Record<string, unknown>) => {
      const plan = payload(await callNativeTool(NAME, args)) as unknown as SeatHandoffsPlan;
      return plan.seats.map(row => row.seatId);
    };
    const handoffCounts = async (args: Record<string, unknown>) => {
      const plan = payload(await callNativeTool(NAME, args)) as unknown as SeatHandoffsPlan;
      return plan.seats.map(row => row.handoffs.length);
    };

    expect(await seatIds({})).toEqual(['helper']);
    expect(await seatIds({ seat: 'helper' })).toEqual(['helper']);
    expect(await seatIds({ seat: 'other' })).toEqual([]);
    expect(await seatIds({ state: 'draining' })).toEqual(['helper']);
    expect(await seatIds({ state: 'idle' })).toEqual([]);
    expect(await seatIds({ state: 'active' })).toEqual([]);
    expect(await seatIds({ pending: true })).toEqual(['helper']);
    expect(await seatIds({ pending: false })).toEqual(['helper']);
    // contains searches the record's scrubbed ref/branch/pr text.
    expect(await seatIds({ contains: 'o/r#20' })).toEqual(['helper']);
    expect(await seatIds({ contains: 'PR:O/R#20' })).toEqual(['helper']);
    expect(await seatIds({ contains: 'no such work' })).toEqual([]);
    // job keeps only records whose held work the feed proves blocks that job.
    expect(await seatIds({ job: 'RQ-SEAT1' })).toEqual(['helper']);
    expect(await handoffCounts({ job: 'RQ-SEAT1' })).toEqual([1]);
    expect(await seatIds({ job: 'RQ-OTHER' })).toEqual([]);
    // Filters compose conjunctively.
    expect(await seatIds({ seat: 'helper', state: 'draining', pending: true, contains: 'o/r#20' })).toEqual(['helper']);
    expect(await seatIds({ seat: 'helper', state: 'idle' })).toEqual([]);
  });

  it('keeps unavailable honest — a damaged handoff journal never reads as an empty roster', async () => {
    seatFixture();
    writeFileSync(join(botsRoot, 'handoffs.jsonl'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const plan = payload(result);
    expect(plan['status']).toBe('unavailable');
    expect(plan['reason']).toBe('seat-handoff-plan-unreadable');
    expect('seats' in plan).toBe(false);
    expect(plan['schemaVersion']).toBe(1);
  });

  it('keeps unavailable honest — an invalid roster never reads as an empty plan', async () => {
    mkdirSync(botsRoot, { recursive: true });
    writeFileSync(join(botsRoot, 'seats.json'), 'not json\n');
    const plan = payload(await callNativeTool(NAME, {}));
    expect(plan['status']).toBe('unavailable');
    expect(plan['reason']).toBe('seat-handoff-plan-unreadable');
    expect('seats' in plan).toBe(false);
  });
});

