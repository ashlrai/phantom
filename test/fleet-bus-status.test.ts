import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetBusStatus } from '../src/cli/fleet-bus-status.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-bus-status-'));
  fleetRoot = join(base, 'fleet');
  runsRoot = join(base, 'runs');
  vi.stubEnv('ASHLR_RUNS_DIR', runsRoot);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

describe('fleet bus-status', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-status')).toEqual({ module: './fleet-bus-status.js', exportName: 'cmdFleetBusStatus' });
  });

  it('prints usage on --help without probing', async () => {
    const log = output();
    expect(await cmdFleetBusStatus(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('fleet bus-status');
    log.mockRestore();
    expect(await cmdFleetBusStatus(['-h'])).toBe(0);
  });

  it('probes every bus dependency on a verified-empty root, unknown staying unknown', async () => {
    const log = output();
    expect(await cmdFleetBusStatus(['--root', fleetRoot])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    // The message store under --root is verifiably absent: source missing,
    // counts unknown — never an invented zero.
    expect(text).toContain('store missing retained=unknown/');
    expect(text).toContain('registry missing');
    expect(text).toContain('claimDrift VERIFIED');
    expect(text).toContain('feed ok jobs=0');
    expect(text).toContain('sendGate open');
    expect(text).toMatch(/as-of=\d{4}-\d{2}-\d{2}T/);
    // The async composition sections are always present on the probe.
    expect(text).toContain('channelHealth ');
    expect(text).toContain('agentSessions ');
    expect(text).toContain('commsAgent ');
    log.mockClear();
    expect(await cmdFleetBusStatus(['--root', fleetRoot, '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    for (const key of ['asOf', 'store', 'registry', 'wakes', 'hoplog', 'coordination',
      'workClaims', 'claimDrift', 'feed', 'conversations', 'mailbox', 'ownerChat',
      'board', 'seats', 'peerDispatch', 'peerLedger', 'peerBindings',
      'peerDispatchPolicy', 'peerInbox', 'deadLetters', 'workerHandoffs',
      'contextReplies', 'sessionHandoffs', 'fleetCoordination', 'orgOutbox',
      'forum', 'subagents', 'trail', 'busMirror', 'inboundMirror', 'channels',
      'channelHealth', 'agentSessions', 'commsAgent', 'sendGate']) {
      expect(wire, key).toHaveProperty(key);
    }
    expect((wire['store'] as { source: string }).source).toBe('missing');
    expect((wire['sendGate'] as { state: string }).state).toBe('open');
  });

  it('frames the probe as one bounded untrusted block under the shared markers', async () => {
    const log = output();
    expect(await cmdFleetBusStatus(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS STATUS');
    expect(framed).toContain('store missing');
    expect(framed).toContain('END UNTRUSTED AGENT BUS STATUS');
    log.mockClear();
    expect(await cmdFleetBusStatus(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { framed?: string };
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS STATUS');
    expect(await cmdFleetBusStatus(['--root', fleetRoot, '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and operands as usage errors', async () => {
    const log = output();
    const err = errors();
    for (const args of [
      ['extra'], ['--root', 'relative/path'], ['--root'], ['--frame'],
      ['--frame', 'gemini'], ['--unknown-flag'], ['--json', '--json'],
    ]) {
      log.mockClear(); err.mockClear();
      expect(await cmdFleetBusStatus(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
      // A --json usage refusal answers the typed command envelope on
      // stdout; every other refusal stays stderr-only.
      if (args.includes('--json')) {
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          schemaVersion: 1, command: 'bus-status', readOnly: true,
          error: { code: 'usage', fix: 'Run: phm fleet bus-status --help' } });
      } else {
        expect(log).not.toHaveBeenCalled();
      }
      expect(err).toHaveBeenCalled();
    }
  });

  it('prints the identical probe lines the agents bus status read serves', async () => {
    const fleet = output();
    expect(await cmdFleetBusStatus(['--root', fleetRoot])).toBe(0);
    const fleetLines = fleet.mock.calls.map(call => String(call[0])).join('\n').split('\n');
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['status', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const busLines = out.join('\n').split('\n');
    // Every section line is identical; only the probe's own as-of stamp
    // differs between the two reads.
    const strip = (lines: string[]) => lines.filter(line => !line.startsWith('as-of='));
    expect(strip(fleetLines)).toEqual(strip(busLines));
  });
});
