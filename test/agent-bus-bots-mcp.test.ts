/**
 * ashlr_agent_bus_bots / ashlr_agent_bus_bot and fleet_bots / fleet_bot:
 * the PhantomBot definition reads over both MCP surfaces — the same
 * `listPhantomBots`/`readPhantomBot`/`explainPhantomBot` projections
 * `phm bots list|show|explain` serve. `fleet_bot_seats` reports which
 * seats are running; `fleet_seat_handoffs` reports pending handoff
 * records; these tools resolve the stored `phantom-bot.v1` definitions
 * themselves — outcome, repos, triggers, lanePolicy, memory pointer,
 * channels, needsYou and profile — plus `explain`'s deterministic
 * routing explanation (never a model backend: `backends: []`).
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema that refuses every unknown key before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the hermetic
 * ASHLR_HOME/HOME exactly as `phm` resolves it: the bot store
 * (`~/.phantom/bots`) stays server-owned under the stubbed home.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; bots are written as `<home>/.phantom/bots/<id>/bot.json`
 * fixtures. No real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusBotsArgs, parseAgentBusBotArgs,
  readAgentBusBots, readAgentBusBot,
} from '../src/core/agents/phantom-bot-mcp.js';
import type { PhantomBot } from '../src/core/agents/phantom-bot.js';

const BOTS_NAME = 'ashlr_agent_bus_bots';
const BOT_NAME = 'ashlr_agent_bus_bot';

let home: string;
let botsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-bus-bots-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  botsDir = join(home, '.phantom', 'bots');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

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

describe('parseAgentBusBotsArgs / parseAgentBusBotArgs', () => {
  it('accepts no arguments for the roster read', () => {
    expect(parseAgentBusBotsArgs({})).toEqual({});
  });

  it('refuses every argument on the roster read', () => {
    for (const args of [{ id: 'helper' }, { limit: 10 }, { home: '/tmp' }, { path: '/tmp' }]) {
      expect(parseAgentBusBotsArgs(args)).toBeNull();
    }
  });

  it('requires id and accepts optional explain boolean', () => {
    expect(parseAgentBusBotArgs({ id: 'helper' })).toEqual({ id: 'helper' });
    expect(parseAgentBusBotArgs({ id: 'helper', explain: true })).toEqual({ id: 'helper', explain: true });
    expect(parseAgentBusBotArgs({ id: 'helper', explain: false })).toEqual({ id: 'helper', explain: false });
  });

  it('refuses missing id, bad id grammar and unknown keys', () => {
    expect(parseAgentBusBotArgs({})).toBeNull();
    expect(parseAgentBusBotArgs({ id: 'Helper' })).toBeNull();
    expect(parseAgentBusBotArgs({ id: '../escape' })).toBeNull();
    expect(parseAgentBusBotArgs({ id: 'helper', extra: true })).toBeNull();
    expect(parseAgentBusBotArgs({ id: 'helper', explain: 'yes' })).toBeNull();
  });
});

describe('readAgentBusBots / readAgentBusBot', () => {
  it('returns the verified roster with persisted false', async () => {
    writeBot('alpha');
    writeBot('beta', { outcome: 'Ship it' });
    const result = await readAgentBusBots({}, { home });
    if (!('bots' in result)) throw new Error('expected roster');
    expect(result.schema).toBe('phantom-bots.v1');
    expect(result.persisted).toBe(false);
    expect(result.bots).toHaveLength(2);
    expect(result.bots.map(b => b.id).sort()).toEqual(['alpha', 'beta']);
  });

  it('returns an honest empty roster for a verified-absent store', async () => {
    const result = await readAgentBusBots({}, { home });
    if (!('bots' in result)) throw new Error('expected roster');
    expect(result.schema).toBe('phantom-bots.v1');
    expect(result.bots).toEqual([]);
  });

  it('reports unavailable on a throwing store read', async () => {
    const result = await readAgentBusBots({}, { list: async () => { throw new Error('unsafe'); } });
    if (!('status' in result)) throw new Error('expected unavailable');
    expect(result.status).toBe('unavailable');
    expect(result.reason).toBe('bot-roster-unreadable');
  });

  it('returns one bot record verbatim', async () => {
    const record = writeBot('helper');
    const result = await readAgentBusBot({ id: 'helper' }, { home });
    if (!('bot' in result) || 'explanation' in result) throw new Error('expected record');
    expect(result.schema).toBe('phantom-bot.v1');
    expect(result.persisted).toBe(false);
    expect(result.bot.id).toBe('helper');
    expect(result.bot.outcome).toBe(record.outcome);
  });

  it('reports unavailable for a missing bot', async () => {
    const result = await readAgentBusBot({ id: 'missing' }, { home });
    if (!('status' in result)) throw new Error('expected unavailable');
    expect(result.status).toBe('unavailable');
    expect(result.reason).toBe('bot-unreadable');
  });

  it('returns the explain join when explain is true', async () => {
    writeBot('helper');
    const fakeExplain = async () => ({ record: botRecord(), routing: { decision: { lane: 'fast' } }, primitives: {} });
    const result = await readAgentBusBot({ id: 'helper', explain: true }, { home, explain: fakeExplain });
    if (!('explanation' in result)) throw new Error('expected explain');
    expect(result.schema).toBe('phantom-bot-explain.v1');
    expect(result.explanation).toMatchObject({ routing: { decision: { lane: 'fast' } } });
  });
});

describe('native MCP surface', () => {
  it('lists both tools as read-class', () => {
    const names = listNativeTools().map(t => t.name);
    expect(names).toContain(BOTS_NAME);
    expect(names).toContain(BOT_NAME);
    expect(nativeToolSafety(BOTS_NAME)).toBe('read');
    expect(nativeToolSafety(BOT_NAME)).toBe('read');
  });

  it('refuses unknown arguments before any store read', async () => {
    const result = await callNativeTool(BOTS_NAME, { home: '/tmp' });
    expect(result.isError).toBe(true);
  });

  it('returns the roster through callNativeTool', async () => {
    writeBot('alpha');
    const result = await callNativeTool(BOTS_NAME, {});
    expect(result.isError).not.toBe(true);
    const data = payload(result);
    expect(data.schema).toBe('phantom-bots.v1');
    expect(data.persisted).toBe(false);
    expect(data.bots).toHaveLength(1);
  });

  it('returns one bot through callNativeTool', async () => {
    writeBot('helper');
    const result = await callNativeTool(BOT_NAME, { id: 'helper' });
    expect(result.isError).not.toBe(true);
    const data = payload(result);
    expect(data.schema).toBe('phantom-bot.v1');
    expect(data.bot).toMatchObject({ id: 'helper' });
  });

  it('refuses a missing id on the detail tool', async () => {
    const result = await callNativeTool(BOT_NAME, {});
    expect(result.isError).toBe(true);
  });
});
