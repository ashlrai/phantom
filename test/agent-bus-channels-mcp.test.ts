/**
 * ashlr_agent_bus_channels: the agent-bus channel roster over the
 * native MCP surface — the same `listBusChannels` projection
 * `phm agents bus channel list [--agent]` and the isolated fleet
 * server's `fleet_agent_channels` serve, so an MCP-connected agent can
 * answer "which `group:` channels exist and which is this identity a
 * member of" — the directory it needs before posting to a room or
 * choosing a channel-scoped `to` address — without shelling out to
 * `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks and every malformed ref before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the registry root stays
 * server-owned and records are written through the same
 * `registerAgentIdentity`/`createAgentChannel` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities and channels are written through the same
 * registry mutations the CLI runs. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  createAgentChannel, registerAgentIdentity, stableAgentId,
} from '../src/core/agents/bus-identity.js';

const NAME = 'ashlr_agent_bus_channels';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-channels-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

interface ChannelRow {
  name: string;
  createdBy: string;
  createdAt: number;
  members: string[];
}

/** Three identities, three channels — every ref spelling and every
 * membership verdict has a live target; `ghost` belongs to none. */
function seedRegistry() {
  expect(registerAgentIdentity({
    handle: 'devin', displayName: 'Devin', aliases: ['devin-cli'],
    runtime: { cli: 'devin', provider: 'devin', model: null },
  }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'comms' }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'ghost' }, { root: fleetRoot }).status).toBe('created');
  // The creator is always a member: ops = [devin, comms], alerts =
  // [comms, devin], dev-notes = [devin] only.
  expect(createAgentChannel({ name: 'ops', createdBy: 'devin', members: ['comms'] }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'alerts', createdBy: 'comms', members: ['devin'] }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'dev-notes', createdBy: 'devin' }, { root: fleetRoot }).status).toBe('created');
}

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

describe('ashlr_agent_bus_channels registration', () => {
  it('is a read-class native tool with the shared agent-ref schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        agent: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
      },
    });
  });
});

describe('ashlr_agent_bus_channels argument gates', () => {
  it('refuses malformed agent refs before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { agent: 5 }, { agent: '' }, { agent: 'has space' }, { agent: null }, { agent: true },
      { agent: 'x'.repeat(129) },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'channel', 'limit', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses a contains value the shared bus-read rule rejects before any store read', async () => {
    for (const args of [
      { contains: '   ' }, { contains: '' }, { contains: 5 }, { contains: null },
      { contains: 'x'.repeat(600) }, { agent: 'devin', contains: '  ' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({});
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_channels read', () => {
  it('reports a missing registry as a verified-empty roster — never unavailable, never invented', async () => {
    const page = await read({});
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('missing');
    expect(page['agent']).toBeNull();
    expect(page['channels']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists every registry channel fleet-wide, name-sorted, with full membership', async () => {
    seedRegistry();
    const page = await read({});
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('available');
    expect(page['agent']).toBeNull();
    const channels = page['channels'] as ChannelRow[];
    expect(channels.map(channel => channel.name)).toEqual(['alerts', 'dev-notes', 'ops']);
    expect(channels[0]).toMatchObject({ name: 'alerts', createdBy: 'comms', members: ['comms', 'devin'] });
    expect(channels[1]).toMatchObject({ name: 'dev-notes', createdBy: 'devin', members: ['devin'] });
    expect(channels[2]).toMatchObject({ name: 'ops', createdBy: 'devin', members: ['devin', 'comms'] });
    for (const channel of channels) expect(typeof channel.createdAt).toBe('number');
  });

  it('narrows the roster to one identity under every ref spelling', async () => {
    seedRegistry();
    for (const ref of ['comms', 'agent:comms', stableAgentId('comms')]) {
      const page = await read({ agent: ref });
      expect(page['status'], ref).toBe('ok');
      expect(page['agent'], ref).toBe('comms');
      const channels = page['channels'] as ChannelRow[];
      expect(channels.map(channel => channel.name), ref).toEqual(['alerts', 'ops']);
    }
    // An alias resolves to the same identity and the same membership.
    const aliased = await read({ agent: 'devin-cli' });
    expect(aliased['agent']).toBe('devin');
    expect((aliased['channels'] as ChannelRow[]).map(channel => channel.name))
      .toEqual(['alerts', 'dev-notes', 'ops']);
  });

  it('narrows the roster to channel names carrying the contains needle', async () => {
    seedRegistry();
    const page = await read({ contains: 'OPS' });
    expect(page['status']).toBe('ok');
    expect(page['contains']).toBe('ops');
    expect((page['channels'] as ChannelRow[]).map(channel => channel.name)).toEqual(['ops']);
    // The needle composes conjunctively with the agent membership filter.
    const mine = await read({ agent: 'devin', contains: 'alert' });
    expect(mine['agent']).toBe('devin');
    expect(mine['contains']).toBe('alert');
    expect((mine['channels'] as ChannelRow[]).map(channel => channel.name)).toEqual(['alerts']);
    // A needle nothing carries is an honest empty roster, never the whole directory.
    const none = await read({ contains: 'zzz' });
    expect(none['status']).toBe('ok');
    expect(none['contains']).toBe('zzz');
    expect(none['channels']).toEqual([]);
    // An unfiltered read carries no contains field at all.
    const all = await read({});
    expect(all['status']).toBe('ok');
    expect('contains' in all).toBe(false);
  });

  it('answers an honest empty roster for a registered non-member', async () => {
    seedRegistry();
    const page = await read({ agent: 'ghost' });
    expect(page['status']).toBe('ok');
    expect(page['agent']).toBe('ghost');
    expect(page['source']).toBe('available');
    expect(page['channels']).toEqual([]);
  });

  it('answers unknown-agent for a ref that resolves to no identity — never a guessed roster', async () => {
    seedRegistry();
    const page = await read({ agent: 'nobody' });
    expect(page['status']).toBe('unknown-agent');
    expect(page['reason']).toBe('Agent is not a registered identity.');
    expect(page['channels']).toBeUndefined();
    expect(page['source']).toBeUndefined();
    expect(page['agent']).toBeUndefined();
  });

  it('keeps unavailable honest — an unreadable registry never reads as an empty roster', async () => {
    seedRegistry();
    const registryFile = join(fleetRoot, 'agent-identities', 'registry.json');
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });
    const page = await read({});
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['channels']).toBeUndefined();
    expect(page['source']).toBeUndefined();
  });
});
