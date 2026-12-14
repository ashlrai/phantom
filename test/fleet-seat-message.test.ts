/**
 * `ashlr fleet seat-message` — the fleet-CLI spelling of seat messaging:
 * `sendSeatMessage`, the `phm bots message` verb and the
 * `ashlr_agent_bus_seat_message` MCP tool's shared send, served on the
 * surface fleet agents actually run. Until this verb existed an agent
 * confined to `ashlr fleet` could read every seat projection — the
 * roster (`fleet bot-seats`), the handoff plan (`fleet seat-handoffs`)
 * and the bot definitions (`fleet bots`) — and send conversational bus
 * messages (`fleet bus-send`), but had to shell out to `phm` or reach
 * for an MCP server to speak AS a configured seat.
 *
 * The verb delegates to the same `runAgentBusSeatMessage` runner the MCP
 * tool dispatches to, so the suite proves the fleet surface lands the
 * same `agent-bus.seat-message.v1` receipt the MCP tool returns: a
 * posted seat DM reads back through the bus inbox under the `--root`
 * fleet root, the v2 note fields ride the seat-to-seat body, an owner
 * notice lands on the owner thread and mirrors onto the fleet root, and
 * every honest verdict keeps its status — `unknown-sender`/
 * `unknown-recipient` for unresolvable seat ends, `invalid` for note
 * fields on an owner notice, `refused` for secret-shaped text or the
 * send gate, `unavailable` for an unreadable roster.
 *
 * The honest verdicts are the contract: `posted`/`duplicate`/`accepted`/
 * `sent` exit 0, `invalid` or a usage error exits 2 (the fleet
 * write-verb convention `fleet bus-send` keeps), every other refused or
 * failed status exits 1 — and every usage error exits 2 before any store
 * write. `--root <abs>` retargets only the fleet root the send resolves;
 * the seat store (`~/.phantom/bots`), runs dir and owner-thread settings
 * stay server-owned under the stubbed HOME, the same split `phm bots
 * message` keeps. Hermetic: HOME/ASHLR_HOME/PHM_AGENT_ID are stubbed per
 * test into a mkdtemp home, seats are seats.json fixtures under
 * `<home>/.phantom/bots`, and bus identities register under the `--root`
 * dir. No real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSeatMessage } from '../src/cli/fleet-seat-message.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import { readOwnerThread } from '../src/core/comms/owner-thread.js';

let home: string;
let busRoot: string;
let botsDir: string;
let log: ReturnType<typeof vi.spyOn>;
let err: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-seat-message-'));
  busRoot = mkdtempSync(join(tmpdir(), 'fleet-seat-message-bus-'));
  // Mirror the MCP suite: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  botsDir = join(home, '.phantom', 'bots');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(busRoot, { recursive: true, force: true });
});

const send = (args: string[]) => cmdFleetSeatMessage([...args, '--root', busRoot]);
const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;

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
    expect(registerAgentIdentity({ handle }, { root: busRoot }).status).toBe('created');
  }
}

const busRows = (root: string) => {
  const page = listBusInboxAfter(0, 100, { root });
  return page.status === 'ok' ? page.messages : [];
};

describe('fleet seat-message registration and help', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('seat-message')).toEqual({
      module: './fleet-seat-message.js', exportName: 'cmdFleetSeatMessage',
    });
  });

  it('answers --help and -h with usage and writes nothing', async () => {
    expect(await cmdFleetSeatMessage(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet seat-message');
    log.mockClear();
    expect(await cmdFleetSeatMessage(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet seat-message');
  });
});

describe('fleet seat-message usage errors', () => {
  it('exits 2 on missing required flags, bad values and stray operands before any write', async () => {
    for (const args of [
      [],
      ['--to', 'owner', '--text', 'hi'],
      ['--from', 'helper', '--text', 'hi'],
      ['--from', 'helper', '--to', 'owner'],
      ['--from', 'helper', '--to', 'owner', '--text', 'hi', '--kind', 'note-ish'],
      ['--from', 'helper', '--to', 'owner', '--text', 'hi', '--root', 'relative/path'],
      ['--from', 'helper', '--to', 'owner', '--text', 'hi', '--bogus'],
      ['--from', 'helper', '--to', 'owner', '--text', 'hi', 'extra'],
      ['--from', 'helper', '--from', 'other', '--to', 'owner', '--text', 'hi'],
      ['--from', 'helper', '--to', 'owner', '--text', 'hi',
        ...Array.from({ length: 33 }, (_, i) => ['--ref', `r${i}`]).flat()],
    ]) {
      log.mockClear();
      const code = await cmdFleetSeatMessage(args);
      expect(code, JSON.stringify(args)).toBe(2);
      expect(String(err.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet seat-message');
    }
    // No seat store was written and no bus message landed anywhere.
    expect(busRows(busRoot)).toHaveLength(0);
    expect(busRows(join(home, '.ashlr', 'fleet'))).toHaveLength(0);
  });
});

describe('fleet seat-message seat-to-seat', () => {
  it('posts the seat DM on the bus under the --root fleet root and prints the shared receipt', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    expect(await send(['--from', 'helper', '--to', 'reviewer', '--text', 'please review', '--json'])).toBe(0);
    // --to accepts the seat id; the DM addresses the participantId.
    expect(lastJson()).toMatchObject({
      schema: 'agent-bus.seat-message.v1', target: 'seat',
      status: 'posted', to: 'agent:seat-reviewer',
    });
    const rows = busRows(busRoot);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.from).toBe('agent:helper');
    expect(rows[0]!.envelope.to).toBe('agent:seat-reviewer');
    // --root retargeted the fleet root: the server-owned default stays empty.
    expect(busRows(join(home, '.ashlr', 'fleet'))).toHaveLength(0);
  });

  it('carries the v2 note fields on the seat-to-seat body', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    expect(await send(['--from', 'helper', '--to', 'seat-reviewer', '--text', 'handoff notes',
      '--kind', 'context', '--thread', 'job:job-9', '--ref', 'pr:12', '--reply-to', 'env-parent'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted' });
    const rows = busRows(busRoot);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.body).toEqual({
      kind: 'context', text: 'handoff notes',
      thread: 'job:job-9', refs: ['pr:12'], inReplyTo: 'env-parent',
    });
  });

  it('resolves participantId-over-seat-id the same way the other spellings do', async () => {
    writeSeats([
      { id: 'first', kind: 'local', displayName: 'First', participantId: 'p-first', capabilities: ['code'], quota: { source: 'none' } },
      { id: 'second', kind: 'local', displayName: 'Second', participantId: 'first', capabilities: ['code'], quota: { source: 'none' } },
    ]);
    registerSeatIdentities('p-first', 'first');
    expect(await send(['--from', 'first', '--to', 'p-first', '--text', 'ping'])).toBe(0);
    const rows = busRows(busRoot);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.envelope.from).toBe('agent:first');
    expect(rows[0]!.envelope.to).toBe('agent:p-first');
  });

  it('keeps unknown seat ends honest — unknown-sender and unknown-recipient at exit 1', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    expect(await send(['--from', 'ghost', '--to', 'reviewer', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
    log.mockClear();
    expect(await send(['--from', 'helper', '--to', 'ghost', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
    // A configured seat whose participantId is not a registered bus
    // identity still refuses inside the DM — the seat roster grants no
    // registry membership.
    writeSeats([localSeat(), { ...reviewerSeat, participantId: 'unregistered-seat' }]);
    log.mockClear();
    expect(await send(['--from', 'helper', '--to', 'reviewer', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
  });

  it('refuses under the send gate — KILL answers refused at exit 1, never a posted send', async () => {
    writeSeats([localSeat(), reviewerSeat]);
    registerSeatIdentities('helper', 'seat-reviewer');
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    expect(await send(['--from', 'helper', '--to', 'reviewer', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'refused' });
    expect(busRows(busRoot)).toHaveLength(0);
  });
});

describe('fleet seat-message owner notices', () => {
  it('posts the seat-to-owner notice on the owner thread and mirrors it onto the --root fleet root', async () => {
    writeSeats([localSeat()]);
    expect(await send(['--from', 'helper', '--to', 'owner', '--text', 'seat check-in'])).toBe(0);
    expect(lastJson()).toMatchObject({
      schema: 'agent-bus.seat-message.v1', target: 'owner', status: 'accepted',
    });
    const thread = readOwnerThread({ runsDir: join(home, '.ashlr-runs'), settings: emptyOwnerSettings() });
    expect(thread.messages.map(m => m.text)).toContain('seat check-in');
    const mirrorRows = busRows(busRoot);
    expect(mirrorRows.some(r => r.envelope.id.startsWith('ot-seat-message:'))).toBe(true);
  });

  it('refuses the v2 note fields on owner notices — invalid at exit 2', async () => {
    writeSeats([localSeat()]);
    expect(await send(['--from', 'helper', '--to', 'owner', '--text', 'hi', '--thread', 'job:x'])).toBe(2);
    expect(lastJson()).toMatchObject({
      status: 'invalid', error: 'invalid', reason: 'Note fields need a seat recipient.',
    });
  });

  it('reports an unknown sender on the owner leg at exit 1', async () => {
    writeSeats([localSeat()]);
    expect(await send(['--from', 'ghost', '--to', 'owner', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
  });
});

describe('fleet seat-message honest failures', () => {
  it('refuses secret-shaped text before any write — never a posted send, never echoed', async () => {
    writeSeats([localSeat()]);
    const secret = `sk-${'A'.repeat(32)}`;
    expect(await send(['--from', 'helper', '--to', 'owner', '--text', secret])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'refused', error: 'refused' });
    expect(String(log.mock.calls.at(-1)?.[0])).not.toContain(secret);
  });

  it('keeps an unreadable roster unavailable — never an invented send', async () => {
    mkdirSync(botsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'seats.json'), 'not json\n', { mode: 0o600 });
    expect(await send(['--from', 'helper', '--to', 'owner', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unavailable', error: 'unavailable' });
  });

  it('reports a missing seat store as unknown seats, not unavailable', async () => {
    expect(await send(['--from', 'helper', '--to', 'owner', '--text', 'hi'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
  });
});
