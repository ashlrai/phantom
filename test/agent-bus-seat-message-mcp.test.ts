/**
 * ashlr_agent_bus_seat_message: seat messaging over the native MCP
 * surface — `sendSeatMessage`, the `phm bots message` verb, served as
 * the seat-to-seat bus DM and seat-to-owner thread notice an
 * MCP-connected agent previously had to shell out to `phm` for. The
 * seat reads (`ashlr_agent_bus_bot_seats`,
 * `ashlr_agent_bus_seat_handoffs`) and every bus send verb
 * (`ashlr_agent_bus_send`) already had MCP coverage; this is the write
 * that lets an agent speak AS a configured seat.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the append-class KILL refusal before the handler runs, the argument
 * allowlist that refuses every `SeatOptions` key, caller root, path and
 * working directory before any store read, and the shared secret scrub
 * every native result passes — while the send itself runs against the
 * hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the seat store
 * (`~/.phantom/bots`), fleet root (`$ASHLR_HOME/fleet`), runs dir and
 * owner-thread settings all stay server-owned under the stubbed roots.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; seats are written as seats.json fixtures under
 * `<home>/.phantom/bots` and bus identities register under
 * `<home>/.ashlr/fleet`. No real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusSeatMessageTool } from '../src/core/agents/bus-seat-message-mcp.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import { readOwnerThread } from '../src/core/comms/owner-thread.js';

const NAME = 'ashlr_agent_bus_seat_message';

let home: string;
let botsDir: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-seat-message-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  botsDir = join(home, '.phantom', 'bots');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function writeSeats(seats: unknown[]) {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }), { mode: 0o600 });
}

const localSeat = (over: Record<string, unknown> = {}) => ({
  id: 'helper', kind: 'local', displayName: 'Helper', participantId: 'helper',
  capabilities: ['code'], quota: { source: 'none' }, ...over,
});
const reviewerSeat = {
  id: 'reviewer', kind: 'local', displayName: 'Reviewer', participantId: 'seat-reviewer',
  capabilities: ['review'], quota: { source: 'none' },
};

function registerSeatIdentities(...handles: string[]) {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
  }
}

describe('ashlr_agent_bus_seat_message registration', () => {
  it('is an append-class native tool with the CLI flag set as its schema', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        from: { type: 'string', description: expect.any(String) },
        to: { type: 'string', description: expect.any(String) },
        text: { type: 'string', description: expect.any(String) },
        kind: { type: 'string', enum: ['note', 'context'], description: expect.any(String) },
        thread: { type: 'string', description: expect.any(String) },
        refs: { type: 'array', items: { type: 'string' }, description: expect.any(String) },
        replyTo: { type: 'string', description: expect.any(String) },
      },
      required: ['from', 'to', 'text'],
      additionalProperties: false,
    });
  });
});

describe('adapter argument gates', () => {
  it('refuses every key outside the CLI flag set — SeatOptions keys, roots and paths alike — before any store read', async () => {
    for (const args of [
      { from: 'helper', to: 'owner', text: 'hi', home: '/tmp/fake' },
      { from: 'helper', to: 'owner', text: 'hi', runs: '/tmp' },
      { from: 'helper', to: 'owner', text: 'hi', fleetRoot: '/tmp' },
      { from: 'helper', to: 'owner', text: 'hi', nodesStore: {} },
      { from: 'helper', to: 'owner', text: 'hi', readQuota: 'x' },
      { from: 'helper', to: 'owner', text: 'hi', ownerOptions: {} },
      { from: 'helper', to: 'owner', text: 'hi', ownerNotice: 'x' },
      { from: 'helper', to: 'owner', text: 'hi', busPost: 'x' },
      { from: 'helper', to: 'owner', text: 'hi', releaseNode: 'x' },
      { from: 'helper', to: 'owner', text: 'hi', now: 'x' },
      { from: 'helper', to: 'owner', text: 'hi', root: '/tmp/fake' },
      { from: 'helper', to: 'owner', text: 'hi', path: '/tmp/x' },
      { from: 'helper', to: 'owner', text: 'hi', cwd: '/tmp' },
      { from: 'helper', to: 'owner', text: 'hi', op: 'dm' },
      { from: 'helper', to: 'owner', text: 'hi', extra: 1 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses missing required fields and malformed optionals as call errors', async () => {
    for (const args of [
      { to: 'owner', text: 'hi' },
      { from: 'helper', text: 'hi' },
      { from: 'helper', to: 'owner' },
      { from: 'helper', to: 'owner', text: 'hi', kind: 'note-ish' },
      { from: 'helper', to: 'owner', text: 'hi', refs: 'pr:1' },
      { from: 'helper', to: 'owner', text: 'hi', refs: ['ok', 7] },
      { from: 'helper', to: 'owner', text: 'hi', refs: Array.from({ length: 33 }, (_, i) => `r${i}`) },
      { from: 'helper', to: 'owner', text: 'hi', thread: 4 },
      { from: 1, to: 'owner', text: 'hi' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps the handler throw path for direct calls — malformed args are call errors', async () => {
    await expect(handleAgentBusSeatMessageTool({ from: 'helper' })).rejects.toThrow('to is required.');
    await expect(handleAgentBusSeatMessageTool({ from: 'helper', to: 'owner', text: 'hi', root: '/x' }))
      .rejects.toThrow('Unexpected argument(s)');
  });

  it('is refused under KILL before the handler runs — append-class writes never reach the roster', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    writeSeats([localSeat()]);
    const result = await callNativeTool(NAME, { from: 'helper', to: 'owner', text: 'hi' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('kill switch');
  });
});

describe('ashlr_agent_bus_seat_message seat-to-seat', () => {
  it('posts the seat DM on the bus under the server-owned fleet root and clock', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    const result = await callNativeTool(NAME, { from: 'helper', to: 'reviewer', text: 'please review' });
    expect(result.isError).not.toBe(true);
    // --to accepts the seat id; the DM addresses the participantId.
    expect(payload(result)).toMatchObject({
      schema: 'agent-bus.seat-message.v1', target: 'seat',
      status: 'posted', to: 'agent:seat-reviewer',
    });
    const page = listBusInboxAfter(0, 100, { root: fleetRoot });
    expect(page.status).toBe('ok');
    const rows = page.status === 'ok' ? page.messages : [];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.from).toBe('agent:helper');
    expect(rows[0]!.envelope.to).toBe('agent:seat-reviewer');
  });

  it('carries the v2 note fields on the seat-to-seat body', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    const result = await callNativeTool(NAME, {
      from: 'helper', to: 'seat-reviewer', text: 'handoff notes',
      kind: 'context', thread: 'job:job-9', refs: ['pr:12'], replyTo: 'env-parent',
    });
    expect(payload(result)).toMatchObject({ status: 'posted' });
    const page = listBusInboxAfter(0, 100, { root: fleetRoot });
    const rows = page.status === 'ok' ? page.messages : [];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.body).toEqual({
      kind: 'context', text: 'handoff notes',
      thread: 'job:job-9', refs: ['pr:12'], inReplyTo: 'env-parent',
    });
  });

  it('resolves participantId-over-seat-id the same way the CLI does on both ends', async () => {
    // 'first' is seat one's id and seat two's participantId: the
    // participantId wins on both ends, so the from side cannot silently
    // swap seats by roster order.
    writeSeats([
      { id: 'first', kind: 'local', displayName: 'First', participantId: 'p-first', capabilities: ['code'], quota: { source: 'none' } },
      { id: 'second', kind: 'local', displayName: 'Second', participantId: 'first', capabilities: ['code'], quota: { source: 'none' } },
    ]);
    registerSeatIdentities('p-first', 'first');
    const result = await callNativeTool(NAME, { from: 'first', to: 'p-first', text: 'ping' });
    expect(payload(result)).toMatchObject({ status: 'posted' });
    const page = listBusInboxAfter(0, 100, { root: fleetRoot });
    const rows = page.status === 'ok' ? page.messages : [];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.from).toBe('agent:first');
    expect(rows[0]!.envelope.to).toBe('agent:p-first');
  });

  it('keeps unknown seat ends honest — unknown-sender and unknown-recipient, never a guessed match', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    expect(payload(await callNativeTool(NAME, { from: 'ghost', to: 'reviewer', text: 'hi' })))
      .toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
    expect(payload(await callNativeTool(NAME, { from: 'helper', to: 'ghost', text: 'hi' })))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
    // A configured seat whose participantId is not a registered bus
    // identity still refuses inside the DM — the seat roster grants no
    // registry membership.
    writeSeats([localSeat(), { ...reviewerSeat, participantId: 'unregistered-seat' }]);
    expect(payload(await callNativeTool(NAME, { from: 'helper', to: 'reviewer', text: 'hi' })))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
  });
});

describe('ashlr_agent_bus_seat_message owner notices', () => {
  it('posts the seat-to-owner notice on the owner thread and mirrors it onto the fleet root', async () => {
    writeSeats([localSeat()]);
    const result = await callNativeTool(NAME, { from: 'helper', to: 'owner', text: 'seat check-in' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      schema: 'agent-bus.seat-message.v1', target: 'owner', status: 'accepted',
    });
    const thread = readOwnerThread({ runsDir: join(home, '.ashlr-runs'), settings: emptyOwnerSettings() });
    expect(thread.messages.map(m => m.text)).toContain('seat check-in');
    const mirrored = listBusInboxAfter(0, 100, { root: fleetRoot });
    const mirrorRows = mirrored.status === 'ok' ? mirrored.messages : [];
    expect(mirrorRows.some(r => r.envelope.id.startsWith('ot-seat-message:'))).toBe(true);
  });

  it('refuses the v2 note fields on owner notices — they have no bus body', async () => {
    writeSeats([localSeat()]);
    const result = await callNativeTool(NAME, {
      from: 'helper', to: 'owner', text: 'hi', thread: 'job:x',
    });
    expect(payload(result)).toMatchObject({
      status: 'invalid', error: 'invalid', reason: 'Note fields need a seat recipient.',
    });
  });

  it('reports an unknown sender on the owner leg without a roster re-read ambiguity', async () => {
    writeSeats([localSeat()]);
    expect(payload(await callNativeTool(NAME, { from: 'ghost', to: 'owner', text: 'hi' })))
      .toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
  });
});

describe('ashlr_agent_bus_seat_message honest failures', () => {
  it('refuses secret-shaped text before any write — never a posted send', async () => {
    writeSeats([localSeat()]);
    const secret = `sk-${'A'.repeat(32)}`;
    const result = await callNativeTool(NAME, { from: 'helper', to: 'owner', text: secret });
    expect(payload(result)).toMatchObject({ status: 'refused', error: 'refused' });
    expect(result.content[0]!.text).not.toContain(secret);
  });

  it('keeps an unreadable or invalid roster unavailable — never an invented send', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    expect(payload(await callNativeTool(NAME, { from: 'helper', to: 'owner', text: 'hi' })))
      .toMatchObject({ status: 'unavailable', error: 'unavailable' });
  });

  it('reports a missing seat store as unknown seats, not unavailable', async () => {
    expect(payload(await callNativeTool(NAME, { from: 'helper', to: 'owner', text: 'hi' })))
      .toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
  });
});
