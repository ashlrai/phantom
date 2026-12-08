/**
 * ashlr_agent_bus_join: the unified agent-bus registry writes over the
 * native MCP surface — the same `registerAgentIdentity` /
 * `attachBusCliSession` / `createAgentChannel` / `joinAgentChannel` /
 * `leaveAgentChannel` cores the `agents bus id register` and
 * `agents bus channel create|join|leave` CLIs dispatch to, with the
 * registry store, writer lock, private-storage checks, schema validation
 * and atomic replace all resolving server-side under the stubbed
 * ASHLR_HOME exactly as `phm` resolves them.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the per-op key allowlist, KILL refusal and the
 * shared secret scrub every native result passes — while
 * `handleAgentBusJoinTool` is exercised directly for the write
 * lifecycle, because refused writes carry an `error` field that surfaces
 * as an MCP call error by design; the adapter result itself keeps the
 * honest `agent-bus.join.v1` receipt either way.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities and channels are read back through
 * readAgentRegistry/resolveAgent/findAgentChannel — the same projections
 * the CLI verbs write into. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusJoinTool } from '../src/core/agents/bus-join-mcp.js';
import {
  createAgentChannel, findAgentChannel, readAgentRegistry, registerAgentIdentity, resolveAgent,
} from '../src/core/agents/bus-identity.js';

const NAME = 'ashlr_agent_bus_join';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-join-mcp-'));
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
const adapter = (args: Record<string, unknown>) =>
  handleAgentBusJoinTool(args) as Promise<Record<string, unknown>>;
// fleetRoot is assigned in beforeEach — resolve it per call, never at module load.
const options = () => ({ root: fleetRoot });

function registry() {
  const read = readAgentRegistry(options());
  if (read.status !== 'ok') throw new Error(`registry ${read.status}`);
  return read.registry;
}

function identity(ref: string) {
  return resolveAgent(registry(), ref);
}

function channel(name: string) {
  return findAgentChannel(registry(), name);
}

describe('ashlr_agent_bus_join registration', () => {
  it('is an append-class native tool with the four-op enum', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: { op: { enum: ['register', 'channel-create', 'channel-join', 'channel-leave'] } },
    });
  });
});

describe('ashlr_agent_bus_join argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 7 }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs and clocks on every op', async () => {
    for (const op of ['register', 'channel-create', 'channel-join', 'channel-leave']) {
      for (const key of ['root', 'runsDir', 'now', 'cwd']) {
        const result = await callNativeTool(NAME, { op, [key]: '/tmp/evil' });
        expect(result.isError, `${op} ${key}`).toBe(true);
      }
    }
  });

  it('refuses argument keys the op does not take', async () => {
    // channel/from/members belong to the channel ops only.
    for (const key of ['channel', 'from', 'members', 'agent']) {
      expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', [key]: 'x' })).isError, `register ${key}`).toBe(true);
    }
    // handle/displayName/aliases/cli/provider/model belong to register only.
    for (const key of ['handle', 'displayName', 'aliases', 'cli', 'provider', 'model']) {
      const result = await callNativeTool(NAME, { op: 'channel-join', channel: 'release', agent: 'atlas', [key]: 'x' });
      expect(result.isError, `channel-join ${key}`).toBe(true);
    }
    // from/members belong to channel-create only; agent belongs to join/leave only.
    expect((await callNativeTool(NAME, { op: 'channel-join', channel: 'release', agent: 'atlas', from: 'atlas' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-create', channel: 'release', from: 'atlas', agent: 'atlas' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-leave', channel: 'release', members: ['atlas'] })).isError).toBe(true);
  });

  it('requires the fields each op cannot default', async () => {
    expect((await callNativeTool(NAME, { op: 'register' })).isError).toBe(true); // no handle, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'channel-create' })).isError).toBe(true); // no channel
    expect((await callNativeTool(NAME, { op: 'channel-create', channel: 'release' })).isError).toBe(true); // no from, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'channel-join' })).isError).toBe(true); // no channel
    expect((await callNativeTool(NAME, { op: 'channel-join', channel: 'release' })).isError).toBe(true); // no agent, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'channel-leave', channel: 'release' })).isError).toBe(true);
  });

  it('enforces the enum and shape rules the CLI flag lists enforce', async () => {
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', cli: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', provider: 'bogus', cli: 'codex' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', aliases: 'x' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', aliases: ['ok', 7] })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-create', channel: 'release', from: 'atlas', members: 'x' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-create', channel: 'release', from: 'atlas', members: ['ok', 7] })).isError).toBe(true);
  });

  it('refuses provider and model without cli — a runtime cannot attach without its cli', async () => {
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', provider: 'codex-personal' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'register', handle: 'atlas', model: 'gpt-5' })).isError).toBe(true);
  });

  it('is refused on every op while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      { op: 'register', handle: 'atlas' },
      { op: 'channel-create', channel: 'release', from: 'atlas' },
      { op: 'channel-join', channel: 'release', agent: 'atlas' },
      { op: 'channel-leave', channel: 'release', agent: 'atlas' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_join op register', () => {
  it('creates an identity the registry read resolves, with handle defaulting to PHM_AGENT_ID', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    const args: Record<string, unknown> = { op: 'register', displayName: 'Atlas', aliases: ['at'] };
    const result = payload(await callNativeTool(NAME, args));
    expect(result).toMatchObject({ schema: 'agent-bus.join.v1', op: 'register', status: 'created' });
    expect(result['error']).toBeUndefined();
    const id = identity('atlas');
    expect(id).toBeDefined();
    expect(id).toMatchObject({ handle: 'atlas', displayName: 'Atlas', aliases: ['at'] });
    expect(id!.id).toMatch(/^agt_[a-f0-9]{20}$/);
  });

  it('is idempotent — re-registering merges aliases and reports unchanged on a no-op', async () => {
    const first = await adapter({ op: 'register', handle: 'atlas', aliases: ['at'] });
    expect(first).toMatchObject({ status: 'created' });
    const again = await adapter({ op: 'register', handle: 'atlas', aliases: ['at', 'atlas-2'] });
    expect(again).toMatchObject({ status: 'updated' });
    expect(again['error']).toBeUndefined();
    const noop = await adapter({ op: 'register', handle: 'atlas', aliases: ['at', 'atlas-2'] });
    expect(noop).toMatchObject({ status: 'unchanged' });
    expect(identity('atlas')!.aliases).toEqual(['at', 'atlas-2']);
  });

  it('records the runtime attach when cli is given — provider defaults to the cli first provider', async () => {
    const result = await adapter({
      op: 'register', handle: 'atlas', cli: 'codex', model: 'gpt-5-codex',
    });
    expect(result).toMatchObject({ status: 'created' });
    expect(identity('atlas')!.runtimes).toEqual([
      expect.objectContaining({ cli: 'codex', provider: 'codex-personal', model: 'gpt-5-codex' }),
    ]);
    // An explicit provider the cli supports is kept; a second runtime merges in place.
    await adapter({ op: 'register', handle: 'atlas', cli: 'claude', provider: 'glm' });
    const runtimes = identity('atlas')!.runtimes;
    expect(runtimes).toHaveLength(2);
    expect(runtimes).toEqual(expect.arrayContaining([
      expect.objectContaining({ cli: 'codex', provider: 'codex-personal' }),
      expect.objectContaining({ cli: 'claude', provider: 'glm', model: null }),
    ]));
  });

  it('reports an invalid cli/provider pair honestly like the CLI attach path', async () => {
    const result = await adapter({ op: 'register', handle: 'atlas', cli: 'codex', provider: 'claude' });
    expect(result).toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(result['reason']).toContain('not valid for codex');
    expect(identity('atlas')).toBeUndefined();
  });

  it('reports handle grammar refusals honestly', async () => {
    expect(await adapter({ op: 'register', handle: 'Atlas' })).toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(await adapter({ op: 'register', handle: 'agent:nova' })).toMatchObject({ status: 'invalid', error: 'invalid' });
  });
});

describe('ashlr_agent_bus_join channel ops', () => {
  function twoAgents() {
    registerAgentIdentity({ handle: 'atlas' }, options());
    registerAgentIdentity({ handle: 'nova' }, options());
  }

  it('channel-create makes the creator a member and resolves member refs', async () => {
    twoAgents();
    const result = payload(await callNativeTool(NAME, {
      op: 'channel-create', channel: 'release', from: 'atlas', members: ['nova', 'agent:nova'],
    }));
    expect(result).toMatchObject({ schema: 'agent-bus.join.v1', op: 'channel-create', status: 'created' });
    expect(result['error']).toBeUndefined();
    expect(channel('release')).toMatchObject({ name: 'release', createdBy: 'atlas', members: ['atlas', 'nova'] });
  });

  it('channel-create defaults the creator to PHM_AGENT_ID and refuses an unresolvable creator or member', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    registerAgentIdentity({ handle: 'atlas' }, options());
    registerAgentIdentity({ handle: 'nova' }, options());
    expect(await adapter({ op: 'channel-create', channel: 'release' })).toMatchObject({ status: 'created' });
    expect(channel('release')!.createdBy).toBe('atlas');
    expect(await adapter({ op: 'channel-create', channel: 'other', from: 'ghost' }))
      .toMatchObject({ status: 'not-found', error: 'not-found' });
    expect(await adapter({ op: 'channel-create', channel: 'third', from: 'atlas', members: ['ghost'] }))
      .toMatchObject({ status: 'not-found', error: 'not-found' });
    expect(channel('third')).toBeUndefined();
  });

  it('channel-create on an existing channel under a different creator is an honest conflict', async () => {
    twoAgents();
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas' }, options()).status).toBe('created');
    expect(await adapter({ op: 'channel-create', channel: 'release', from: 'nova' }))
      .toMatchObject({ status: 'conflict', error: 'conflict' });
    // The same creator re-creating merges members instead.
    expect(await adapter({ op: 'channel-create', channel: 'release', from: 'atlas', members: ['nova'] }))
      .toMatchObject({ status: 'updated' });
    expect(channel('release')!.members).toEqual(['atlas', 'nova']);
  });

  it('channel-join adds the resolved member and channel-leave removes it', async () => {
    twoAgents();
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas' }, options()).status).toBe('created');
    const joined = await adapter({ op: 'channel-join', channel: 'release', agent: 'nova' });
    expect(joined).toMatchObject({ status: 'updated' });
    expect(joined['error']).toBeUndefined();
    expect(channel('release')!.members).toEqual(['atlas', 'nova']);
    // Joining twice is a verified no-op; leaving a non-member is too.
    expect(await adapter({ op: 'channel-join', channel: 'release', agent: 'nova' })).toMatchObject({ status: 'unchanged' });
    const left = await adapter({ op: 'channel-leave', channel: 'release', agent: 'agent:nova' });
    expect(left).toMatchObject({ status: 'updated' });
    expect(channel('release')!.members).toEqual(['atlas']);
    expect(await adapter({ op: 'channel-leave', channel: 'release', agent: 'nova' })).toMatchObject({ status: 'unchanged' });
  });

  it('channel ops resolve agent refs through the registry and report misses honestly', async () => {
    twoAgents();
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas' }, options()).status).toBe('created');
    expect(await adapter({ op: 'channel-join', channel: 'release', agent: 'ghost' }))
      .toMatchObject({ status: 'not-found', error: 'not-found' });
    expect(await adapter({ op: 'channel-join', channel: 'ghost-room', agent: 'nova' }))
      .toMatchObject({ status: 'not-found', error: 'not-found' });
    expect(await adapter({ op: 'channel-join', channel: 'BAD NAME!', agent: 'nova' }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(channel('release')!.members).toEqual(['atlas']);
  });

  it('the full loop: register, create, join — then the send gates the writes exist for open', async () => {
    // The gap this tool closes: an MCP-only agent could not satisfy the
    // registered-sender and membership gates ashlr_agent_bus_send applies.
    const { postChannelMessage, sendDirectMessage } = await import('../src/core/agents/bus-unified.js');
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    // Before registering, every send refuses unknown-sender.
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'hi' }, options()))
      .toMatchObject({ status: 'unknown-sender' });
    expect(await adapter({ op: 'register', handle: 'atlas' })).toMatchObject({ status: 'created' });
    expect(await adapter({ op: 'register', handle: 'nova' })).toMatchObject({ status: 'created' });
    // A registered sender still needs channel membership to post.
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas' }, options()).status).toBe('created');
    expect(await postChannelMessage({ from: 'nova', channel: 'release', text: 'hi' }, options()))
      .toMatchObject({ status: 'not-member' });
    expect(await adapter({ op: 'channel-join', channel: 'release', agent: 'nova' })).toMatchObject({ status: 'updated' });
    expect(channel('release')!.members).toEqual(['atlas', 'nova']);
    expect(await postChannelMessage({ from: 'nova', channel: 'release', text: 'hi' }, options()))
      .toMatchObject({ status: 'posted' });
  });
});
