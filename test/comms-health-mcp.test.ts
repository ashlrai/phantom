/**
 * ashlr_comms_health: the comms transport health read over the native
 * MCP surface — the same `readTelegramHealth` projection `phm comms
 * health --json` and `fleet_comms_health` serve, off the one shared
 * implementation in `src/core/comms/health-mcp.ts`. `ashlr_comms_channels`
 * reports each owner channel's connected/not-set-up/failing/unknown row
 * (the poller folded into one summary state), `ashlr_comms_channel_health`
 * the Slack/iMessage bridge proof blocks, `ashlr_comms_diagnose` the
 * fixed-code comms rollup and `ashlr_comms_readiness` the cutover
 * capability verdicts; none answers "is the Telegram poller actually
 * polling, when did it last poll and succeed, which update id is it on,
 * is a bot token configured and what state is the Leader tick in" in
 * one call, so an MCP-connected agent previously had to shell out to
 * `phm comms health` or reach for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the empty-argument schema that refuses every key, caller root, path,
 * cwd or environment override before any store read, the read-class
 * safety that keeps working under KILL, and the shared secret scrub
 * every native result passes — while the read itself is exercised
 * through the shared adapter's injected cfg/health seams and, for the
 * live call, against crafted comms-state files under a temp home
 * exactly as the server-owned roots resolve. The fleet shim's
 * `readFleetCommsHealth`/`parseFleetCommsHealthArgs` names are proven
 * to delegate to the same implementation so the two surfaces can
 * never disagree.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a
 * throwaway worker home; crafted telegram-health/offset/leader-tick
 * files live under a per-test temp home — never the real home, config,
 * telegram stores or leader tick file.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';
import type { AshlrConfig } from '../src/core/types.js';
import {
  handleCommsHealthTool, parseCommsHealthArgs, readCommsHealth,
} from '../src/core/comms/health-mcp.js';
import {
  parseFleetCommsHealthArgs, readFleetCommsHealth,
} from '../src/mcp/fleet-comms-health.js';

const NAME = 'ashlr_comms_health';
const homes: string[] = [];
const savedHome = process.env['HOME'];
const savedToken = process.env['TELEGRAM_BOT_TOKEN'];

afterEach(() => {
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env['HOME']; else process.env['HOME'] = savedHome;
  if (savedToken === undefined) delete process.env['TELEGRAM_BOT_TOKEN']; else process.env['TELEGRAM_BOT_TOKEN'] = savedToken;
});

/** A temp home the health projection reads through the relocated homedir(). */
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'comms-health-'));
  homes.push(dir);
  process.env['HOME'] = dir;
  return dir;
}

const cfg = (over: Record<string, unknown> = {}): AshlrConfig => ({
  comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fixture-token', chatId: '7' }, ...over },
} as AshlrConfig);

const HEALTH = {
  lastPoll: '2026-11-22T12:00:00.000Z', lastSuccess: '2026-11-22T11:59:00.000Z',
  error: null, leaderTick: 'completed' as const, pollerAlive: true,
  lastUpdateId: 41, tokenPresent: true,
};

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_health registration', () => {
  it('is a read-class native tool with the empty-argument schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('ashlr_comms_health argument gates', () => {
  it('refuses every key — caller roots, runs dirs, paths, cwds and unknown arguments — before any store read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'home', 'env', 'extra', 'json', 'limit']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(dirname(fixedOwnerRunsDir()), '.ashlr'), { recursive: true });
    writeFileSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const report = payload(result);
    expect(report['schemaVersion']).toBe(1);
    expect(report['snapshotKind']).toBe('local-persisted');
    expect(report['authority']).toBe('none');
    expect(typeof report['generatedAt']).toBe('string');
    // The hermetic home has no trusted chat id, so the projection's own
    // `error` field carries the operator-input-disabled notice — poll-state
    // data under `health`, never a top-level refusal that would flag the
    // read `isError`.
    expect(report['health']).toMatchObject({
      pollerAlive: false, lastPoll: null, leaderTick: 'never',
      error: expect.stringContaining('operator input disabled'),
    });
  });
});

describe('ashlr_comms_health read', () => {
  it('serves the shared readTelegramHealth projection with the MCP envelope', async () => {
    const result = await readCommsHealth({
      cfg: () => cfg(),
      health: c => { expect(c).toBeDefined(); return HEALTH; },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ...HEALTH,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reports a throwing read as unavailable — never an invented healthy status or raw exception text', async () => {
    const result = await readCommsHealth({
      cfg: () => cfg(),
      health: () => { throw new Error('fake private exception /secret/path'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'comms-health-unreadable',
    });
    expect(JSON.stringify(result)).not.toContain('fake private exception');
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect('pollerAlive' in result).toBe(false);
  });

  it('reads the real projection: health file, offset and leader tick under the process home', async () => {
    const dir = home();
    const commsDir = join(dir, '.ashlr', 'comms');
    mkdirSync(commsDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(commsDir, 'telegram-health.json'),
      JSON.stringify({ lastPoll: now, lastSuccess: now, error: null }));
    writeFileSync(join(commsDir, 'telegram-offset'), '42');
    const leaderDir = join(dir, '.ashlr', 'vision', 'leader');
    mkdirSync(leaderDir, { recursive: true });
    writeFileSync(join(leaderDir, '.wake-result.json'), JSON.stringify({ status: 'completed' }));
    delete process.env['TELEGRAM_BOT_TOKEN'];

    const result = await readCommsHealth({ cfg: () => cfg() });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      lastPoll: now, lastSuccess: now, error: null,
      pollerAlive: true, lastUpdateId: 41, tokenPresent: true, leaderTick: 'completed',
    });
  });

  it('reports never-polled honestly: null timestamps, dead poller, no invented health', async () => {
    home();
    delete process.env['TELEGRAM_BOT_TOKEN'];
    const result = await readCommsHealth({ cfg: () => ({ comms: {} }) as AshlrConfig });
    expect(result).toMatchObject({
      lastPoll: null, lastSuccess: null, error: expect.any(String),
      pollerAlive: false, lastUpdateId: null, tokenPresent: false, leaderTick: 'never',
    });
    expect((result as { error: string }).error).toContain('operator input disabled');
  });

  it('runs the real projection through the native pipeline', async () => {
    const result = await callNativeTool(NAME, {});
    // The hermetic home has no trusted chat id, so `health.error` carries
    // the operator-input-disabled notice — a degraded-but-valid read that
    // must NOT surface as a tool error.
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const report = payload(result);
    expect(report['schemaVersion']).toBe(1);
    expect(report['snapshotKind']).toBe('local-persisted');
    expect(report['authority']).toBe('none');
    expect(typeof report['generatedAt']).toBe('string');
    // Unknown stays unknown: a never-polled home reports null
    // timestamps and a dead poller, never an invented healthy status.
    expect(report['health']).toMatchObject({
      pollerAlive: false,
      lastPoll: null,
      leaderTick: 'never',
      tokenPresent: false,
      error: expect.stringContaining('operator input disabled'),
    });
  });
});

describe('ashlr_comms_health shared adapter', () => {
  it('parses the empty argument set and refuses everything else', () => {
    expect(parseCommsHealthArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { cwd: '.' }, { path: '/etc' },
      { limit: 5 }, { channel: 'telegram' }, { extra: 1 }, { json: true },
    ]) expect(parseCommsHealthArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and nests the projection under health', async () => {
    expect(await handleCommsHealthTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsHealthTool({ limit: 1 })).toEqual({ error: 'invalid' });
    const report = await handleCommsHealthTool({}) as Record<string, unknown>;
    expect(report).toMatchObject({ schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none' });
    // The projection's own `error` field stays inside `health` — never a
    // top-level refusal marker.
    expect(report['error']).toBeUndefined();
    expect(report['health']).toMatchObject({ pollerAlive: expect.any(Boolean) });
  });
});

describe('fleet_comms_health shim parity', () => {
  it('delegates argument parsing and the read to the same shared implementation', async () => {
    expect(parseFleetCommsHealthArgs({})).toEqual({});
    for (const bad of [{ root: '/tmp/fake' }, { path: '/tmp/x' }, { limit: 1 }]) {
      expect(parseFleetCommsHealthArgs(bad)).toBeNull();
    }
    const result = await readFleetCommsHealth({
      cfg: () => cfg(),
      health: () => HEALTH,
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ...HEALTH,
    });
  });
});
