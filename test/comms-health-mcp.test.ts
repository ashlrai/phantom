/**
 * ashlr_comms_health: the comms transport health read over the native
 * MCP surface — the same `readTelegramHealth` projection `phm comms
 * health --json` and the isolated fleet server's `fleet_comms_health`
 * serve (through the `src/mcp/fleet-comms-health.ts` shim re-exporting
 * the shared `src/core/comms/comms-health-mcp.ts` adapter), where
 * `ashlr_comms_channels` reports each owner channel's
 * connected/not-set-up/failing/unknown row from message-flow evidence,
 * `ashlr_comms_channel_health` the Slack and iMessage bridges'
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdicts with request-coverage proof,
 * `ashlr_comms_diagnose` the fixed-code comms rollup (the Telegram
 * poller leg reduced to one ok/blocked check) and
 * `ashlr_comms_status` the owner-thread adapters' rollup — none
 * answers "is the Telegram poller actually polling, when did it last
 * succeed, which update id did it last see and what state is the
 * Leader tick in" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument-free rule that refuses every key, caller root, path,
 * cwd or option before any store read, the read-class KILL exemption
 * and the shared secret scrub every native result passes — while the
 * read itself runs against the hermetic HOME exactly as `phm` resolves
 * it: `config.json`, `comms/telegram-health.json`,
 * `comms/telegram-offset` and `vision/leader/.wake-result.json` under
 * `<home>/.ashlr`, the same server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR and
 * TELEGRAM_BOT_TOKEN are stubbed per test into a mkdtemp root;
 * fixtures are written through the same on-disk shapes the collector
 * reads. No Telegram, transport or provider calls; the token itself
 * never leaves the process — only its presence boolean.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsHealthTool, parseCommsHealthArgs, readCommsHealth,
} from '../src/core/comms/comms-health-mcp.js';
import {
  parseFleetCommsHealthArgs, readFleetCommsHealth,
} from '../src/mcp/fleet-comms-health.js';
import type { AshlrConfig } from '../src/core/types.js';

const TOOL_NAME = 'ashlr_comms_health';

let home: string;
let ashlarHome: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-health-mcp-'));
  ashlarHome = join(home, '.ashlr');
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('ASHLR_HOME', ashlarHome);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const cfg = (over: Record<string, unknown> = {}): AshlrConfig => ({
  comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fixture-token', chatId: '7' }, ...over },
} as AshlrConfig);

/** Same on-disk shapes under the stubbed HOME for the real native read. */
function writeHomeFixture(opts: {
  config?: Record<string, unknown>;
  health?: Record<string, unknown>;
  offset?: string;
  leaderTick?: string;
} = {}): void {
  if (opts.config !== undefined) {
    mkdirSync(ashlarHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(ashlarHome, 'config.json'), JSON.stringify(opts.config), { mode: 0o600 });
  }
  if (opts.health !== undefined || opts.offset !== undefined) {
    const commsDir = join(ashlarHome, 'comms');
    mkdirSync(commsDir, { recursive: true, mode: 0o700 });
    if (opts.health !== undefined) {
      writeFileSync(join(commsDir, 'telegram-health.json'), JSON.stringify(opts.health), { mode: 0o600 });
    }
    if (opts.offset !== undefined) {
      writeFileSync(join(commsDir, 'telegram-offset'), opts.offset, { mode: 0o600 });
    }
  }
  if (opts.leaderTick !== undefined) {
    const leaderDir = join(ashlarHome, 'vision', 'leader');
    mkdirSync(leaderDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(leaderDir, '.wake-result.json'), JSON.stringify({ status: opts.leaderTick }), { mode: 0o600 });
  }
}

const configured = {
  comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fixture-token', chatId: '7' } },
};

describe('ashlr_comms_health registration', () => {
  it('is a read-class native tool with the shared empty, closed input schema', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the empty argument set and refuses every key', () => {
    expect(parseCommsHealthArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { configDir: '/tmp' }, { home: '/tmp' }, { busRoot: '/tmp' }, { env: 'x' },
      { token: 'x' }, { send: true }, { poll: true }, { limit: 5 }, { extra: 1 },
    ]) expect(parseCommsHealthArgs(bad)).toBeNull();
  });

  it('keeps the fleet-facing parser identical', () => {
    expect(parseFleetCommsHealthArgs({})).toEqual({});
    expect(parseFleetCommsHealthArgs({ root: '/tmp' })).toBeNull();
  });
});

describe('adapter readers', () => {
  it('spreads the shared projection beside the envelope metadata', async () => {
    const health = {
      lastPoll: '2026-11-22T12:00:00.000Z', lastSuccess: '2026-11-22T11:59:00.000Z',
      error: null, leaderTick: 'completed' as const, pollerAlive: true,
      lastUpdateId: 41, tokenPresent: true,
    };
    const seen: AshlrConfig[] = [];
    const result = await readCommsHealth({
      cfg: () => { const c = cfg(); seen.push(c); return c; },
      health: c => { expect(c).toBe(seen[0]); return health; },
    });
    const { error, ...report } = health;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ...report, pollError: error,
    });
    expect(result).not.toHaveProperty('error');
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readCommsHealth({
      cfg: () => cfg(),
      health: () => { throw new Error('fake private exception /secret/path'); },
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-health-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });

  it('fails closed when the config read itself throws', async () => {
    const report = await readCommsHealth({
      cfg: () => { throw new Error('config boom'); },
      health: () => { throw new Error('must not run'); },
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-health-unreadable' });
  });
});

describe('handleCommsHealthTool', () => {
  it('refuses malformed arguments as an error payload and accepts the empty call', async () => {
    await expect(handleCommsHealthTool({ root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsHealthTool({ limit: 5 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsHealthTool({ configPath: '/tmp/x.json' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsHealthTool({})).resolves.toMatchObject({ schemaVersion: 1, snapshotKind: 'local-persisted' });
  });
});

describe('ashlr_comms_health argument gates', () => {
  it('refuses every argument before any store read', async () => {
    for (const args of [
      { root: '/tmp/x' }, { cwd: '.' }, { path: '/etc' }, { runsDir: '/tmp' },
      { configDir: '/tmp' }, { home: '/tmp' }, { env: 'x' }, { token: 'x' },
      { poll: true }, { send: true }, { limit: 5 }, { extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(ashlarHome, { recursive: true });
    writeFileSync(join(ashlarHome, 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schemaVersion']).toBe(1);
  });
});

describe('ashlr_comms_health read', () => {
  it('reports a never-configured, never-polled state honestly — nulls, dead poller, no invented health', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(page['lastPoll']).toBeNull();
    expect(page['lastSuccess']).toBeNull();
    expect(page['pollerAlive']).toBe(false);
    expect(page['lastUpdateId']).toBeNull();
    expect(page['tokenPresent']).toBe(false);
    expect(page['leaderTick']).toBe('never');
    expect(String(page['pollError'])).toContain('operator input disabled');
    expect(page['error']).toBeUndefined();
    expect(JSON.stringify(page)).not.toContain(home);
    expect(JSON.stringify(page)).not.toContain('fixture-token');
  });

  it('serves the configured report: live poller, offset-derived update id, leader tick, token presence only', async () => {
    const now = new Date().toISOString();
    writeHomeFixture({
      config: configured,
      health: { lastPoll: now, lastSuccess: now, error: null },
      offset: '42',
      leaderTick: 'completed',
    });
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['lastPoll']).toBe(now);
    expect(page['lastSuccess']).toBe(now);
    expect(page['pollError']).toBeNull();
    expect(page['pollerAlive']).toBe(true);
    expect(page['lastUpdateId']).toBe(41);
    expect(page['tokenPresent']).toBe(true);
    expect(page['leaderTick']).toBe('completed');
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain('fixture-token');
    expect(serialized).not.toContain('botToken');
    expect(serialized).not.toContain(home);
  });

  it('marks a stale poll dead even with a recorded success — a degraded read is never a refused call', async () => {
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    writeHomeFixture({
      config: configured,
      health: { lastPoll: stale, lastSuccess: stale, error: 'poll failed; inspect value-free poll log' },
      offset: '9',
      leaderTick: 'failed',
    });
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['pollerAlive']).toBe(false);
    expect(page['lastPoll']).toBe(stale);
    expect(page['lastSuccess']).toBe(stale);
    expect(page['pollError']).toBe('poll failed; inspect value-free poll log');
    expect(page['error']).toBeUndefined();
    expect(page['lastUpdateId']).toBe(8);
    expect(page['tokenPresent']).toBe(true);
    expect(page['leaderTick']).toBe('failed');
  });
});

describe('fleet shim parity', () => {
  it('serves the identical report through the fleet-facing reader', async () => {
    const health = {
      lastPoll: null, lastSuccess: null, error: 'poll failed; inspect value-free poll log',
      leaderTick: 'failed' as const, pollerAlive: false, lastUpdateId: null, tokenPresent: false,
    };
    const viaDeps = await readCommsHealth({ cfg: () => cfg(), health: () => health });
    const viaFleet = await readFleetCommsHealth({ cfg: () => cfg(), health: () => health });
    expect(viaFleet).toEqual(viaDeps);
    // The default read resolves the same server-owned roots on both
    // surfaces — identical apart from the per-call generatedAt stamp.
    const native = await readCommsHealth();
    const fleet = await readFleetCommsHealth();
    expect(fleet).toEqual({ ...native, generatedAt: expect.any(String) });
  });

  it('keeps the fleet degraded verdict identical to the native read', async () => {
    const throwing = {
      cfg: () => cfg(),
      health: () => { throw new Error('boom'); },
    };
    const nativeThrow = await readCommsHealth(throwing);
    const fleetThrow = await readFleetCommsHealth(throwing);
    expect(fleetThrow).toEqual(nativeThrow);
    expect(fleetThrow).toEqual({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: expect.any(String), status: 'unavailable', reason: 'comms-health-unreadable',
    });
  });
});
