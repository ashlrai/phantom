/**
 * `ashlr fleet comms-health` — the fleet spelling of `phm comms health`,
 * the comms transport health read (`readCommsHealth` in
 * `src/core/comms/health-mcp.ts`). The fleet CLI, `phm comms health`,
 * `fleet_comms_health` and `ashlr_comms_health` all run the one shared
 * adapter and renderer, so the surfaces can never disagree: same
 * projection fields, same envelope, same human lines, same exit codes
 * (0 read — never-polled included, 1 unavailable, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout
 *   - --json prints the readCommsHealth document verbatim — the shared
 *     envelope plus the readTelegramHealth projection fields flat, or
 *     the honest {status:'unavailable', reason:'comms-health-unreadable'}
 *     member; the human view prints the same commsHealthLines `phm comms
 *     health` prints — byte-identical for the same stores
 *   - a throwing read reports unavailable — never an invented healthy
 *     status or raw exception text
 *   - seeded private stores let the real read report the poller's
 *     timestamps, liveness, update id, token presence and Leader tick —
 *     and match `phm comms health` byte for byte
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdComms } from '../src/cli/comms.js';
import { cmdFleetCommsHealth, type FleetCommsHealthDeps } from '../src/cli/fleet-comms-health.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import type { CommsHealthResult } from '../src/core/comms/health-mcp.js';
import type { AshlrConfig } from '../src/core/types.js';

const CFG = {
  comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fixture-token', chatId: '7' } },
} as AshlrConfig;

const HEALTH = {
  lastPoll: '2026-11-22T12:00:00.000Z', lastSuccess: '2026-11-22T11:59:00.000Z',
  error: null, leaderTick: 'completed' as const, pollerAlive: true,
  lastUpdateId: 41, tokenPresent: true,
};

let tmpHome: string;
let prevHome: string | undefined;
let prevAshlrHome: string | undefined;
let prevToken: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  prevAshlrHome = process.env.ASHLR_HOME;
  prevToken = process.env.TELEGRAM_BOT_TOKEN;
  tmpHome = mkdtempSync(join(tmpdir(), 'fleet-comms-health-'));
  process.env.HOME = tmpHome;
  // The projection's stores resolve through the process home — pin it per
  // test so a seeded store in one test can never leak into another's
  // honest never-polled verdict.
  process.env.ASHLR_HOME = join(tmpHome, '.ashlr');
  delete process.env.TELEGRAM_BOT_TOKEN;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME; else process.env.ASHLR_HOME = prevAshlrHome;
  if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevToken;
  rmSync(tmpHome, { recursive: true, force: true });
});

/** The shared read's seams injected — the same dep surface the MCP suite proves. */
function deps(overrides: Partial<FleetCommsHealthDeps> = {}): FleetCommsHealthDeps {
  return {
    cfg: () => CFG,
    health: () => HEALTH,
    ...overrides,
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

const fleet = (args: string[], d: FleetCommsHealthDeps = deps()) =>
  capture(() => cmdFleetCommsHealth(args, d));
const comms = (args: string[]) => capture(() => cmdComms(args));

/** Seed the real comms stores the shared read joins — the same shapes
 * `phm comms health` and both MCP tools read under the process home. */
function seedStores(): void {
  const commsDir = join(tmpHome, '.ashlr', 'comms');
  mkdirSync(commsDir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(commsDir, 'telegram-health.json'),
    JSON.stringify({ lastPoll: now, lastSuccess: now, error: null }));
  writeFileSync(join(commsDir, 'telegram-offset'), '42');
  const leaderDir = join(tmpHome, '.ashlr', 'vision', 'leader');
  mkdirSync(leaderDir, { recursive: true });
  writeFileSync(join(leaderDir, '.wake-result.json'), JSON.stringify({ status: 'completed' }));
  const configDir = join(tmpHome, '.ashlr');
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fixture-token', chatId: '7' } },
  }));
}

describe('fleet comms-health', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('comms-health')).toEqual({
      module: './fleet-comms-health.js', exportName: 'cmdFleetCommsHealth' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    // A throwing read would exit 1 if it ran — help must win.
    const d = deps({ read: async () => { throw new Error('must not run'); } });
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet comms-health');
    expect(err).toHaveLength(0);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet comms-health');
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    for (const args of [['--bogus'], ['extra'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet comms-health');
      if (args.includes('--json')) {
        // --json anywhere in a refused argv still answers the typed
        // envelope — a --json consumer never parses prose on stderr.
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
    expect(err.join('\n')).toContain('Usage: ashlr fleet comms-health');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'comms-health', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet comms-health --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet comms-health');
  });

  it('prints the readCommsHealth document verbatim under --json and exits 0', async () => {
    const { code, out, err } = await fleet(['--json']);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const result = JSON.parse(out[0]!) as CommsHealthResult;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ...HEALTH,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // The configured token value and temp paths never leave the projection.
    const text = JSON.stringify(result);
    expect(text).not.toContain('fixture-token');
    expect(text).not.toContain(tmpHome);
  });

  it('prints the shared human lines and exits 0 on a healthy read', async () => {
    const { code, out, err } = await fleet([]);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    // One console.log of the \n-joined commsHealthLines — the same bytes
    // `phm comms health` prints.
    expect(out).toEqual([
      'Telegram poller: alive (recent heartbeat)\n' +
      `Last poll: ${HEALTH.lastPoll}\n` +
      `Last update id: ${HEALTH.lastUpdateId}\n` +
      'Token present: yes\n' +
      'Error: none',
    ]);
  });

  it('reports a throwing read as unavailable — never an invented healthy status or raw exception text', async () => {
    const d = deps({ health: () => { throw new Error('fake private exception /secret/path'); } });
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(1);
    const result = JSON.parse(json.out[0]!) as CommsHealthResult;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'comms-health-unreadable',
    });
    expect(JSON.stringify(result)).not.toContain('fake private exception');
    expect('pollerAlive' in result).toBe(false);
    const human = await fleet([], d);
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: comms-health-unreadable']);
    expect(human.err).toHaveLength(0);
  });

  it('degrades an injected read that throws to the same unavailable verdict', async () => {
    const d = deps({ read: async () => { throw new Error('read blew up'); } });
    const { code, out } = await fleet(['--json'], d);
    expect(code).toBe(1);
    expect(JSON.parse(out[0]!)).toMatchObject({
      status: 'unavailable', reason: 'comms-health-unreadable',
    });
  });

  it('reports never-polled honestly through the real read — null timestamps, dead poller, exit 0', async () => {
    const { code, out } = await fleet(['--json'], { cfg: () => ({ comms: {} }) as AshlrConfig });
    expect(code).toBe(0);
    const result = JSON.parse(out[0]!) as CommsHealthResult & { error: string };
    expect(result).toMatchObject({
      lastPoll: null, lastSuccess: null, pollerAlive: false,
      lastUpdateId: null, tokenPresent: false, leaderTick: 'never',
    });
    expect(result.error).toContain('operator input disabled');
  });

  it('is byte-identical to `phm comms health` for the same seeded stores', async () => {
    seedStores();
    const fleetJson = await fleet(['--json'], {});
    const commsJson = await comms(['health', '--json']);
    expect(commsJson.code).toBe(0);
    // The comms spelling prints the bare projection; the fleet spelling
    // prints the shared envelope plus the identical projection fields —
    // every health field the comms document carries matches verbatim.
    const bare = JSON.parse(commsJson.out[0]!) as Record<string, unknown>;
    const wrapped = JSON.parse(fleetJson.out[0]!) as Record<string, unknown>;
    expect(fleetJson.code).toBe(0);
    expect(wrapped).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    });
    for (const key of ['lastPoll', 'lastSuccess', 'error', 'pollerAlive',
      'lastUpdateId', 'tokenPresent', 'leaderTick'] as const) {
      expect(wrapped[key], key).toEqual(bare[key]);
    }
    expect(wrapped['pollerAlive']).toBe(true);
    expect(wrapped['lastUpdateId']).toBe(41);
    expect(wrapped['tokenPresent']).toBe(true);
    expect(wrapped['leaderTick']).toBe('completed');
    // The human views are byte-identical for the same stores.
    const fleetHuman = await fleet([], {});
    const commsHuman = await comms(['health']);
    expect(fleetHuman.code).toBe(commsHuman.code);
    expect(fleetHuman.out).toEqual(commsHuman.out);
    expect(fleetHuman.out[0]).toContain('Telegram poller: alive (recent heartbeat)');
  });
});
