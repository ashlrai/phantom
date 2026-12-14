/**
 * `ashlr fleet owner-pair` — the fleet-CLI spelling of `phm owner pair
 * status`, the iMessage owner-pairing status read (`readOwnerPairStatus`).
 * Both spellings run the one core projection, so the surfaces can never
 * disagree: same `owner-pair.status.v1` object under --json, same one
 * plain `line` by default, same masked handle and sent-count honesty.
 * The gap this closes: the unified comms inbox's `owner-pair-waiting`
 * item deep-links `phm owner pair status` — a spelling an agent confined
 * to `ashlr fleet` could not run — while `fleet_owner_pair` and
 * `ashlr_comms_owner_pair` already serve the identical projection over
 * MCP.
 *
 * Hermetic: injected status reads and crafted pairing fixtures under
 * temp config dirs — never the real home, agent-network.toml,
 * comms.toml or owner-pair.json.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetOwnerPair, type FleetOwnerPairDeps } from '../src/cli/fleet-owner-pair.js';
import { cmdOwnerPair } from '../src/cli/owner-pair.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { readOwnerPairStatus, type OwnerPairStatusV1, type PairBridge } from '../src/core/comms/owner-pair.js';

const NOW = 1_700_000_000_000;
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const status = (over: Partial<OwnerPairStatusV1> = {}): OwnerPairStatusV1 => ({
  schema: 'owner-pair.status.v1',
  state: 'waiting',
  line: 'waiting for YES (sent to 2)',
  since: '2023-11-14T22:13:20.000Z',
  sent: 2,
  ...over,
});

/** A temp config dir; `pair` writes the state file, `network`/`comms` the bound-owner files. */
function configDir(fixtures: { pair?: unknown; network?: string; comms?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-owner-pair-'));
  roots.push(dir);
  if (fixtures.pair !== undefined) {
    mkdirSync(join(dir, 'comms'), { recursive: true });
    writeFileSync(join(dir, 'comms', 'owner-pair.json'),
      typeof fixtures.pair === 'string' ? fixtures.pair : JSON.stringify(fixtures.pair));
  }
  if (fixtures.network !== undefined) writeFileSync(join(dir, 'agent-network.toml'), fixtures.network);
  if (fixtures.comms !== undefined) writeFileSync(join(dir, 'comms.toml'), fixtures.comms);
  return dir;
}

/** The deps both spellings' reads run against: the real projection bound to the fixture dir. */
function deps(dir: string, over: Partial<FleetOwnerPairDeps> = {}): FleetOwnerPairDeps {
  return { status: () => readOwnerPairStatus(dir, NOW), ...over };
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

const fleet = (args: string[], d: FleetOwnerPairDeps = {}) =>
  capture(() => cmdFleetOwnerPair(args, d));

describe('fleet owner-pair', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('owner-pair')).toEqual({
      module: './fleet-owner-pair.js', exportName: 'cmdFleetOwnerPair' });
    expect('owner-pair' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    // --help through the real dispatcher prints usage and exits 0 — the
    // convention path hands argv to the module before the generic scan.
    const { code, out } = await capture(() => cmdFleet(['owner-pair', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet owner-pair');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(status);
    const { code, out, err } = await fleet(['--json', '--help'], { status: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet owner-pair');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const short = await fleet(['-h'], { status: spy });
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet owner-pair');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(status);
    for (const args of [['--bogus'], ['extra'], ['pair'], ['status'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x']]) {
      const { code, out, err } = await fleet(args, { status: spy });
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet owner-pair');
      expect(spy).not.toHaveBeenCalled();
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
    expect(err.join('\n')).toContain('Usage: ashlr fleet owner-pair');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'owner-pair', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet owner-pair --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet owner-pair');
  });

  it('prints the status line by default and the owner-pair.status.v1 object under --json', async () => {
    const d = { status: () => status() };
    const human = await fleet([], d);
    expect(human.code).toBe(0);
    expect(human.out).toEqual(['waiting for YES (sent to 2)']);
    expect(human.err).toHaveLength(0);
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(status());
  });

  it('is byte-identical to `phm owner pair status` for the same pairing fixture', async () => {
    const dir = configDir({
      network: '[mason]\nidentities = [{ channel = "imessage", id = "fake-owner" }]\n\n[team]\nidentities = []\n',
      comms: 'confirmedByMason = true\n',
    });
    // `phm owner pair status` never touches the bridge on the status path —
    // the stub only satisfies PairDeps' shape.
    const bridge: PairBridge = {
      ownHandles: async () => [], baseline: async () => null,
      send: async () => true, replies: async () => null,
    };
    const commsOut: string[] = [];
    const commsCode = await cmdOwnerPair(['pair', 'status', '--json'], {
      pair: { configDir: dir, bridge }, output: s => commsOut.push(s), error: () => {},
    });
    const fleetJson = await fleet(['--json'], deps(dir));
    const fleetHuman = await fleet([], deps(dir));
    // phm's --json spelling and the fleet --json spelling print the same
    // owner-pair.status.v1 object; both humans print the same line.
    expect(fleetJson.out).toEqual(commsOut);
    expect(JSON.parse(fleetJson.out[0]!)).toMatchObject({
      schema: 'owner-pair.status.v1', state: 'paired', line: 'paired (**er)', confirmed: true,
    });
    expect(fleetHuman.out).toEqual(['paired (**er)']);
    expect(commsCode).toBe(0);
    expect(fleetJson.code).toBe(0);
    expect(fleetHuman.code).toBe(0);
    // The bound handle never leaves the read — only its last two characters.
    expect(fleetJson.out[0]).not.toContain('fake-owner');
  });

  it('serves a live pending wait as waiting with the sent count — never the handles', async () => {
    const dir = configDir({
      pair: {
        pending: { handles: ['+15551234567', 'owner@example.com'], startedAt: NOW - 1_000, expiresAt: NOW + 3_600_000, afterRowId: 41 },
        lastStartAt: NOW - 1_000, autoOff: false, autoUnanswered: 0,
      },
    });
    const { code, out } = await fleet(['--json'], deps(dir));
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({
      state: 'waiting', line: 'waiting for YES (sent to 2)', sent: 2,
    });
    expect(out[0]).not.toContain('+15551234567');
    expect(out[0]).not.toContain('owner@example.com');
    expect(out[0]).not.toContain('handles');
  });

  it('serves an unreadable state file as unknown — never an invented not-paired', async () => {
    const dir = configDir({ pair: '{not json' });
    const { code, out } = await fleet(['--json'], deps(dir));
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({
      state: 'unknown', line: 'pairing state unreadable',
    });
    const human = await fleet([], deps(dir));
    expect(human.out).toEqual(['pairing state unreadable']);
  });

  it('serves a verified-empty config dir as not-paired', async () => {
    const dir = configDir();
    const { code, out } = await fleet(['--json'], deps(dir));
    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({
      schema: 'owner-pair.status.v1', state: 'not-paired', line: 'not paired',
    });
  });
});
