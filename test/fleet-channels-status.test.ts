/**
 * `ashlr fleet channels-status` — the fleet spelling of `phm channels
 * status`, the per-inbound-channel rollup (`buildChannelsStatus` →
 * ChannelsStatus v:1). Both spellings run the one core projection and
 * print through the one `channelsStatusLines` renderer, so the surfaces
 * can never disagree: same rows, same counts, same 'unknown's, same
 * lines, same exit codes (0 completed read, 1 unreadable, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout
 *   - --json prints the ChannelsStatus object the comms spelling
 *     prints; the human view prints the same table `phm channels
 *     status` prints, byte-identical for the same facts
 *   - a throwing read answers unavailable — never an invented all-ready
 *     rollup; 'unknown' counts and lastSeenAt stay unknown, never a
 *     fabricated 0 or a guessed time
 */

import { describe, expect, it, vi } from 'vitest';

import {
  buildChannelsStatus,
  channelsStatusLines,
  type ChannelStatusRow,
  type ChannelsStatus,
} from '../src/core/fleet/channels.js';
import { cmdChannels } from '../src/cli/channels.js';
import { cmdFleetChannelsStatus, type FleetChannelsStatusDeps } from '../src/cli/fleet-channels-status.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = new Date('2026-12-12T12:00:00.000Z');

function statusRow(kind: ChannelStatusRow['kind'], patch: Partial<ChannelStatusRow> = {}): ChannelStatusRow {
  return {
    kind, configured: true, credential: 'none-needed', paired: null, received: 0, lastSeenAt: null,
    pendingOutbound: 0, ready: true, ...patch,
  };
}

/** A mixed-state fixture: measured rows, one unknown count, floored received. */
function cannedStatus(): ChannelsStatus {
  return {
    v: 1, at: NOW.toISOString(), inbox: 'healthy', inboxTailTruncated: true,
    channels: [
      statusRow('telegram', { credential: 'environment', paired: true, received: 4, lastSeenAt: '2026-12-12 10:00', pendingOutbound: 1 }),
      statusRow('email', { credential: 'file', paired: 'unknown', received: 'unknown', lastSeenAt: 'unknown', pendingOutbound: 'unknown', ready: false, paused: true, next: 'the saved email-drop config sets "enabled": false' }),
      statusRow('imessage', { received: 2, lastSeenAt: '2026-12-12 09:30', pendingOutbound: 3 }),
      statusRow('mobile'), statusRow('desktop'), statusRow('page'), statusRow('cli'),
    ],
  };
}

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetChannelsStatusDeps = {}) =>
  capture(() => cmdFleetChannelsStatus(args, d));

describe('fleet channels-status', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channels-status')).toEqual({
      module: './fleet-channels-status.js', exportName: 'cmdFleetChannelsStatus' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    let ran = false;
    const d: FleetChannelsStatusDeps = { read: async () => { ran = true; return cannedStatus(); } };
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet channels-status');
    expect(err).toHaveLength(0);
    expect(ran).toBe(false);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet channels-status');
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    for (const args of [['--bogus'], ['extra'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x'], ['--runs-dir', '/tmp']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet channels-status');
      // --json anywhere in a refused argv still answers the typed envelope —
      // a --json consumer never parses prose on stderr for the verdict.
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet channels-status');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'channels-status', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet channels-status --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet channels-status');
  });

  it('prints the ChannelsStatus projection verbatim under --json', async () => {
    const status = cannedStatus();
    const { code, out, err } = await fleet(['--json'], { read: async () => status });
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toEqual(status);
    expect(status.v).toBe(1);
    expect(status.channels).toHaveLength(7);
  });

  it('prints the shared channelsStatusLines table — floors, unknowns and next steps intact', async () => {
    const status = cannedStatus();
    const { code, out, err } = await fleet([], { read: async () => status });
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toEqual(channelsStatusLines(status));
    expect(out[0]).toBe('inbox: healthy  (bounded tail truncated — received counts are floors)');
    const table = out.join('\n');
    // A floor count reads ≥n — never a complete total passed off as fact.
    expect(table).toContain('≥4');
    expect(table).toContain('≥2');
    // Unknown stays unknown — never a fabricated 0.
    expect(table).toContain('unknown');
    expect(table).toContain('email: the saved email-drop config sets "enabled": false');
  });

  it('prints the same lines `phm channels status` prints — byte-identical', async () => {
    // Both spellings run the real buildChannelsStatus read under the
    // hermetic test home; warm the config bootstrap once so the two
    // reads see identical state (only `at` may differ, and the human
    // view never prints it).
    await buildChannelsStatus();
    const fleetHuman = await fleet([], { read: () => buildChannelsStatus() });
    const channelsHuman = await capture(() => cmdChannels(['status']));
    expect(fleetHuman.code).toBe(0);
    expect(channelsHuman.code).toBe(0);
    expect(fleetHuman.out).toEqual(channelsHuman.out);
    expect(fleetHuman.out[0]).toMatch(/^inbox: (healthy|missing|degraded) {2}\(/);
    expect(fleetHuman.out.length).toBeGreaterThan(8);
  });

  it('prints the same JSON object `phm channels status --json` prints', async () => {
    await buildChannelsStatus();
    const fleetJson = await fleet(['--json'], { read: () => buildChannelsStatus() });
    const channelsJson = await capture(() => cmdChannels(['status', '--json']));
    expect(fleetJson.code).toBe(0);
    expect(channelsJson.code).toBe(0);
    const stripAt = (raw: string): unknown => {
      const parsed = JSON.parse(raw) as ChannelsStatus;
      const { at: _at, ...rest } = parsed;
      return rest;
    };
    expect(stripAt(fleetJson.out[0]!)).toEqual(stripAt(channelsJson.out[0]!));
  });

  it('answers a throwing read unavailable — never an invented all-ready rollup', async () => {
    const boom = async (): Promise<ChannelsStatus> => { throw new Error('store exploded'); };
    const json = await fleet(['--json'], { read: boom });
    expect(json.code).toBe(1);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual({ status: 'unavailable', reason: 'channels-status-unreadable' });
    const human = await fleet([], { read: boom });
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: channels-status-unreadable']);
    expect(human.err).toHaveLength(0);
  });
});
