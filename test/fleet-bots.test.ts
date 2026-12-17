import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetBots } from '../src/cli/fleet-bots.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { readAgentBusBot, readAgentBusBots } from '../src/core/agents/phantom-bot-mcp.js';
import type { PhantomBot } from '../src/core/agents/phantom-bot.js';

/**
 * `phm fleet bots list|show <id>|explain <id>`: the fleet-CLI spelling of
 * the PhantomBot definition reads — the same `readAgentBusBots`/
 * `readAgentBusBot` projections `phm bots list|show|explain` computes and
 * the `fleet_bots`/`fleet_bot`/`ashlr_agent_bus_bots`/`ashlr_agent_bus_bot`
 * MCP tools serve, so the surfaces can never disagree. The verb is the
 * read-only subset of `phm bots`: the seat roster, handoff plan, creation
 * plan and seat messaging stay on their own spellings. Hermetic:
 * ASHLR_HOME/HOME/ASHLR_RUNS_DIR/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; bots are written as `<home>/.phantom/bots/<id>/bot.json`
 * fixtures — the same verified-store layout `phm bots` reads.
 */

let home: string;
let botsDir: string;
let realNow: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-bots-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_RUNS_DIR', join(home, '.ashlr-runs'));
  vi.stubEnv('PHM_AGENT_ID', '');
  // A frozen read clock keeps explainPhantomBot's routing decision and the
  // envelope generatedAt identical across the parity read; new Date()
  // does not follow the Date.now spy, so generatedAt is still stripped.
  realNow = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => realNow);
  botsDir = join(home, '.phantom', 'bots');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const botRecord = (over: Record<string, unknown> = {}): PhantomBot => ({
  schema: 'phantom-bot.v1', id: 'helper', outcome: 'Review changes',
  repos: ['ashlrai/phantom'], triggers: [],
  lanePolicy: { needs: ['code'], min_tier: 'fast', max_tier: 'work', max_cost_class: 'included' },
  memory: { pointer: 'memory.md' }, channels: [], needsYou: [], profile: 'helper',
  ...over,
}) as PhantomBot;

function writeBot(id: string, over: Record<string, unknown> = {}) {
  const dir = join(botsDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = botRecord({ id, ...over });
  writeFileSync(join(dir, 'bot.json'), JSON.stringify(record), { mode: 0o600 });
  return record;
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

/** Drop decision.duration_ms, a per-call timing, wherever it appears. */
function withoutDecisionDuration(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutDecisionDuration);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== 'duration_ms')
      .map(([key, inner]) => [key, withoutDecisionDuration(inner)]));
  }
  return value;
}

describe('fleet bots', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bots')).toEqual({
      module: './fleet-bots.js', exportName: 'cmdFleetBots' });
    expect(FLEET_SUBCOMMAND_LOADERS['bots']).toBeTypeOf('function');
  });

  it('answers an honest verified-empty roster when the bot store is missing', async () => {
    const log = output();
    expect(await cmdFleetBots(['list', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom-bots.v1', persisted: false, bots: [],
    });
    expect(typeof result['generatedAt']).toBe('string');
    expect(Number.isFinite(Date.parse(result['generatedAt']))).toBe(true);
  });

  it('returns every verified record verbatim, sorted by id', async () => {
    const first = writeBot('alpha', { outcome: 'Triage the queue' });
    const second = writeBot('zeta', { outcome: 'Watch the fleet', repos: ['ashlrai/lexicon'] });
    const log = output();
    expect(await cmdFleetBots(['list', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result.schema).toBe('phantom-bots.v1');
    expect(result.persisted).toBe(false);
    expect(result.bots.map((bot: PhantomBot) => bot.id)).toEqual(['alpha', 'zeta']);
    expect(result.bots[0]).toEqual(first);
    expect(result.bots[1]).toEqual(second);
  });

  it('returns one bot record verbatim on show', async () => {
    const record = writeBot('helper', { outcome: 'Review changes' });
    const log = output();
    expect(await cmdFleetBots(['show', 'helper', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ schema: 'phantom-bot.v1', persisted: false });
    expect(result.bot).toEqual(record);
  });

  it('reports unavailable for a missing bot, never an invented record', async () => {
    writeBot('helper');
    const log = output();
    expect(await cmdFleetBots(['show', 'ghost', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable', reason: 'bot-unreadable' });
  });

  it('joins the deterministic routing explanation on explain', async () => {
    writeBot('helper');
    const log = output();
    expect(await cmdFleetBots(['explain', 'helper', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ schema: 'phantom-bot-explain.v1', persisted: false });
    expect(result.bot.id).toBe('helper');
    // explainPhantomBot never calls a model backend — the decision is the
    // deterministic fallback over the (empty) hermetic route sources.
    expect(result.explanation.record.id).toBe('helper');
    expect(result.explanation.routing.decision).toBeTypeOf('object');
    expect(result.explanation.primitives.schema).toBe('phantom-bot.v1 metadata');
  });

  it('prints the identical document the MCP reads serve', async () => {
    writeBot('helper');
    writeBot('reviewer', { profile: 'reviewer' });
    const log = output();
    expect(await cmdFleetBots(['list', '--json'])).toBe(0);
    const cli = lastJson(log);
    const mcp = await readAgentBusBots();
    // generatedAt stamps each read's own clock — compare the document
    // minus the timestamp so the surfaces provably cannot disagree.
    const { generatedAt: _cliAt, ...cliRest } = cli;
    const { generatedAt: _mcpAt, ...mcpRest } = mcp;
    expect(cliRest).toEqual(mcpRest);
    const detail = await readAgentBusBot({ id: 'helper', explain: true });
    expect(await cmdFleetBots(['explain', 'helper', '--json'])).toBe(0);
    const explained = lastJson(log);
    const { generatedAt: _eAt, ...eRest } = explained;
    const { generatedAt: _dAt, ...dRest } = detail;
    // decision.duration_ms times each read's own decideRoute call, so it can
    // differ by a millisecond between the two surfaces (Mac exhaustive 2/4,
    // run 49888565706: 1 vs 0). Compare everything else.
    expect(withoutDecisionDuration(eRest)).toEqual(withoutDecisionDuration(dRest));
  });

  it('frames the records as one bounded untrusted block under --frame', async () => {
    writeBot('helper', { outcome: 'Review <changes> & "friends"' });
    const log = output();
    expect(await cmdFleetBots(['list', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED BOT RECORDS');
    expect(framed).toContain('END UNTRUSTED BOT RECORDS');
    expect(framed).toContain('bots=1');
    expect(framed).toContain('bot=helper');
    // --json keeps the full document and carries the block as framed.
    expect(await cmdFleetBots(['show', 'helper', '--frame', 'codex', '--json'])).toBe(0);
    const result = lastJson(log);
    expect(result.schema).toBe('phantom-bot.v1');
    expect(result.framed).toContain('BEGIN UNTRUSTED BOT RECORDS');
    expect(result.framed).toContain('bot=helper');
  });

  it('frames nothing when the read cannot complete', async () => {
    mkdirSync(join(botsDir, 'helper'), { recursive: true, mode: 0o700 });
    writeFileSync(join(botsDir, 'helper', 'bot.json'), '{corrupt', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetBots(['list', '--frame', 'claude', '--json'])).toBe(1);
    const result = lastJson(log);
    expect(result).toMatchObject({ status: 'unavailable', reason: 'bot-roster-unreadable' });
    expect(result.framed).toBeUndefined();
  });

  it('refuses a malformed id through the shared MCP argument rule', async () => {
    const log = output();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['show', 'Bad_ID', '--json'], ['explain', '9lives', '--json'],
      ['show', 'x'.repeat(30), '--json'],
    ]) {
      expect(await cmdFleetBots(args)).toBe(2);
      expect(lastJson(log)).toMatchObject({
        schemaVersion: 1, command: 'bots', readOnly: true,
        error: { code: 'usage' },
      });
    }
  });

  it('rejects every usage error shape with exit 2', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      [], ['frobnicate'], ['list', 'helper'], ['show'], ['explain'],
      ['show', 'helper', 'extra'], ['list', '--bogus'], ['list', '--frame'],
      ['list', '--frame', 'not-a-cli'], ['list', '--json', '--json'],
      ['show', '--id', 'helper'], ['list', '--root', '/tmp'],
    ]) {
      expect(await cmdFleetBots(args)).toBe(2);
    }
    // Without --json the refusal is the prose usage on stderr; the one
    // argv carrying --json also answers the standard envelope on stdout.
    expect(err.mock.calls.length).toBe(12);
    expect(log.mock.calls.length).toBe(1);
    expect(lastJson(log)).toMatchObject({ command: 'bots', readOnly: true, error: { code: 'usage' } });
  });

  it('prints usage on stdout and exits 0 for --help and -h anywhere', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetBots(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bots');
    expect(await cmdFleetBots(['show', '-h'])).toBe(0);
    expect(await cmdFleetBots(['list', '--json', '--help'])).toBe(0);
    expect(err).not.toHaveBeenCalled();
  });
});
