/**
 * ashlr_agent_bus_identities: the agent-bus identity roster over the
 * native MCP surface — the same `readAgentRegistry` + `seatParticipants`
 * join `phm agents bus id list` and the isolated fleet server's
 * `fleet_agent_identities` serve, so an MCP-connected agent can answer
 * "which identities are registered on this bus, under which handles,
 * aliases and runtimes, and which seat participants answer alongside
 * them" — the directory every other bus read resolves its refs through
 * — without shelling out to `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the provider/cli-only schema that refuses every other key before any
 * store read, the read-class KILL exemption and the shared secret scrub
 * every native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME/HOME exactly as `phm` resolves it: the registry
 * and seat-store roots stay server-owned and records are written
 * through the same `registerAgentIdentity`/`createAgentChannel` the CLI
 * uses.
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

const NAME = 'ashlr_agent_bus_identities';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-identities-mcp-'));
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

function seedRegistry() {
  expect(registerAgentIdentity({
    handle: 'devin', displayName: 'Devin', aliases: ['devin-cli'],
    runtime: { cli: 'devin', provider: 'devin', model: null },
  }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'comms' }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'ops', createdBy: 'devin', members: ['comms'] }, { root: fleetRoot }).status).toBe('created');
}

describe('ashlr_agent_bus_identities registration', () => {
  it('is a read-class native tool whose only arguments are the provider, cli and contains filters', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        provider: {
          type: 'string',
          enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'],
        },
        cli: {
          type: 'string',
          enum: ['claude', 'codex', 'devin', 'cursor', 'grok'],
        },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
      },
    });
    expect((tool!.inputSchema as { required?: unknown }).required).toBeUndefined();
  });
});

describe('ashlr_agent_bus_identities argument gates', () => {
  it('refuses every key but provider, cli and contains — filters, roots and limits alike — before any store read', async () => {
    for (const args of [
      { agent: 'devin' }, { channel: 'ops' }, { limit: 10 }, { extra: 1 },
      { provider: 'bogus' }, { provider: 'Devin' }, { provider: 7 }, { provider: null },
      { cli: 'bogus' }, { cli: 'Devin' }, { cli: 7 }, { cli: null },
      { provider: 'devin', agent: 'devin' }, { cli: 'devin', agent: 'devin' },
      { contains: 7 }, { contains: null }, { contains: '   ' }, { contains: 'x'.repeat(600) },
      { provider: 'devin', contains: 7 }, { cli: 'devin', contains: '   ' },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
    expect(payload(result)['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_identities read', () => {
  it('reports a missing registry as a verified-empty roster — never unavailable, never invented', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('missing');
    expect(page['identities']).toEqual([]);
    expect(page['channels']).toEqual([]);
    expect(page['participants']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists every registered identity, channel and seat participant', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    expect(page['source']).toBe('available');
    const identities = page['identities'] as Record<string, unknown>[];
    expect(identities.map(identity => identity['handle'])).toEqual(['devin', 'comms']);
    expect(identities[0]).toMatchObject({
      id: stableAgentId('devin'), handle: 'devin', displayName: 'Devin',
      aliases: ['devin-cli'], createdAt: expect.any(Number),
    });
    expect(identities[0]!['runtimes']).toEqual([
      { cli: 'devin', provider: 'devin', model: null, lastSeenAt: expect.any(Number) },
    ]);
    expect(page['channels']).toEqual([{
      name: 'ops', members: ['devin', 'comms'], createdBy: 'devin',
      createdAt: expect.any(Number),
    }]);
    // No seats.json under the stubbed HOME — a verified-empty participant list.
    expect(page['participants']).toEqual([]);
  });

  it('narrows the roster to one provider — the id list --provider parity', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { provider: 'devin' }));
    expect(page['status']).toBe('ok');
    expect(page['provider']).toBe('devin');
    // devin recorded a devin runtime; comms registered no runtimes — the
    // same agentIdentityRunsOnProvider verdict the CLI filter applies.
    expect((page['identities'] as Record<string, unknown>[]).map(identity => identity['handle']))
      .toEqual(['devin']);
    // Channels carry no provider and stay whole context either way.
    expect(page['channels']).toEqual([{
      name: 'ops', members: ['devin', 'comms'], createdBy: 'devin',
      createdAt: expect.any(Number),
    }]);
  });

  it('narrows the roster to one cli — the id list --cli parity', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { cli: 'devin' }));
    expect(page['status']).toBe('ok');
    expect(page['cli']).toBe('devin');
    // devin recorded a devin runtime; comms registered no runtimes — the
    // same agentIdentityRunsOnCli verdict the CLI filter applies.
    expect((page['identities'] as Record<string, unknown>[]).map(identity => identity['handle']))
      .toEqual(['devin']);
    // Seat participants carry no cli and channels carry none either —
    // both stay whole context exactly like the unfiltered read.
    expect(page['channels']).toEqual([{
      name: 'ops', members: ['devin', 'comms'], createdBy: 'devin',
      createdAt: expect.any(Number),
    }]);
    expect(page['participants']).toEqual([]);
  });

  it('composes provider and cli conjunctively on identities', async () => {
    seedRegistry();
    const both = payload(await callNativeTool(NAME, { provider: 'devin', cli: 'devin' }));
    expect(both['provider']).toBe('devin');
    expect(both['cli']).toBe('devin');
    expect((both['identities'] as Record<string, unknown>[]).map(identity => identity['handle']))
      .toEqual(['devin']);
    const miss = payload(await callNativeTool(NAME, { provider: 'devin', cli: 'claude' }));
    expect(miss['status']).toBe('ok');
    expect(miss['identities']).toEqual([]);
    expect((miss['channels'] as unknown[]).length).toBe(1);
  });

  it('reports an honest empty cli slice — never an invented roster', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { cli: 'claude' }));
    expect(page['status']).toBe('ok');
    expect(page['cli']).toBe('claude');
    expect(page['identities']).toEqual([]);
    expect(page['participants']).toEqual([]);
    expect((page['channels'] as unknown[]).length).toBe(1);
  });

  it('reports an honest empty provider slice — never an invented roster', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { provider: 'claude' }));
    expect(page['status']).toBe('ok');
    expect(page['provider']).toBe('claude');
    expect(page['identities']).toEqual([]);
    expect(page['participants']).toEqual([]);
    expect((page['channels'] as unknown[]).length).toBe(1);
  });

  it('narrows every roster section by name needle — the id list --contains parity', async () => {
    seedRegistry();
    // 'dev' hits devin's handle, display name, alias and id — comms, the
    // ops channel and the (empty) participant list carry no such name.
    const dev = payload(await callNativeTool(NAME, { contains: ' DEV ' }));
    expect(dev['status']).toBe('ok');
    expect(dev['contains']).toBe('dev');
    expect((dev['identities'] as Record<string, unknown>[]).map(identity => identity['handle']))
      .toEqual(['devin']);
    expect(dev['channels']).toEqual([]);
    expect(dev['participants']).toEqual([]);
    // 'ops' hits only the channel name — identities and participants stay out.
    const ops = payload(await callNativeTool(NAME, { contains: 'ops' }));
    expect(ops['contains']).toBe('ops');
    expect(ops['identities']).toEqual([]);
    expect((ops['channels'] as Record<string, unknown>[]).map(channel => channel['name']))
      .toEqual(['ops']);
    expect(ops['participants']).toEqual([]);
    // 'comms' hits the comms identity's handle and default display name.
    const comms = payload(await callNativeTool(NAME, { contains: 'comms' }));
    expect((comms['identities'] as Record<string, unknown>[]).map(identity => identity['handle']))
      .toEqual(['comms']);
    expect(comms['channels']).toEqual([]);
    // The needle composes conjunctively with the enum filters.
    const both = payload(await callNativeTool(NAME, { provider: 'devin', contains: 'comms' }));
    expect(both['provider']).toBe('devin');
    expect(both['contains']).toBe('comms');
    expect(both['identities']).toEqual([]);
    expect(both['channels']).toEqual([]);
    // A needle nothing carries is an honest empty roster, never an error.
    const none = payload(await callNativeTool(NAME, { contains: 'zzz' }));
    expect(none['status']).toBe('ok');
    expect(none['contains']).toBe('zzz');
    expect(none['identities']).toEqual([]);
    expect(none['channels']).toEqual([]);
    expect(none['participants']).toEqual([]);
  });

  it('keeps unavailable honest — an unreadable registry never reads as an empty roster', async () => {
    seedRegistry();
    const registryFile = join(fleetRoot, 'agent-identities', 'registry.json');
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['identities']).toBeUndefined();
    expect(page['channels']).toBeUndefined();
    expect(page['participants']).toBeUndefined();
  });
});
