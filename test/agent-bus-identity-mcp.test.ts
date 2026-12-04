/**
 * ashlr_agent_bus_identity: one agent's bus identity card over the
 * native MCP surface — the same `busAgentView` projection `phm agents
 * bus id show <ref>` and the isolated fleet server's
 * `fleet_agent_identity` serve, so an MCP-connected agent can turn a
 * from/to/owner label, claim owner or channel member it saw in a bus
 * row into the canonical `agt_` id, handle, display name, aliases,
 * runtimes, `agent:<handle>` address and member channels — without
 * shelling out to `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed ref before any registry
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME exactly as `phm` resolves it: the identity
 * registry root stays server-owned and identities/channels are written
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

const NAME = 'ashlr_agent_bus_identity';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-identity-mcp-'));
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

describe('ashlr_agent_bus_identity registration', () => {
  it('is a read-class native tool with the required agent ref', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
      properties: {
        agent: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
      },
    });
  });
});

describe('ashlr_agent_bus_identity argument gates', () => {
  it('refuses a missing agent, wrong types, malformed labels and extra keys before any registry read', async () => {
    const bad: Record<string, unknown>[] = [
      {}, { agent: 5 }, { agent: '' }, { agent: null }, { agent: true },
      { agent: 'has space' }, { agent: 'x'.repeat(129) },
      { agent: 'devin', extra: 1 }, { agent: 'devin', root: '/tmp/fake' },
      { agent: 'devin', path: '/tmp/x' }, { agent: 'devin', cwd: '/tmp' },
      { agent: 'devin', runsDir: '/tmp' }, { agent: 'devin', home: '/tmp' },
      { agent: 'devin', channel: 'ops' }, { agent: 'devin', limit: 10 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { agent: 'devin' });
    expect(result.isError).not.toBe(true);
    // A missing registry answers unknown for every ref — the same
    // verified-empty verdict the CLI read reports, never an error.
    expect(payload(result)['status']).toBe('unknown');
  });
});

describe('ashlr_agent_bus_identity read', () => {
  it('answers unknown on a missing registry — a verified-empty verdict, never a guessed match', async () => {
    const page = payload(await callNativeTool(NAME, { agent: 'devin' }));
    expect(page['status']).toBe('unknown');
    expect(page['ref']).toBe('devin');
    expect(page['self']).toBe(false);
    expect(typeof page['reason']).toBe('string');
    expect(page['identity']).toBeUndefined();
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('resolves a registered identity by handle, agent address, stable id and alias', async () => {
    seedRegistry();
    const stableId = stableAgentId('devin');
    for (const ref of ['devin', 'agent:devin', stableId, 'devin-cli']) {
      const page = payload(await callNativeTool(NAME, { agent: ref }));
      expect(page['status'], ref).toBe('ok');
      expect(page['ref']).toBe(ref);
      expect(page['self']).toBe(false);
      expect(page['address']).toBe('agent:devin');
      expect(page['channels']).toEqual(['ops']);
      expect(page['identity']).toMatchObject({
        id: stableId, handle: 'devin', displayName: 'Devin',
        aliases: ['devin-cli'], createdAt: expect.any(Number),
      });
      const identity = page['identity'] as Record<string, unknown>;
      expect(identity['runtimes']).toEqual([
        { cli: 'devin', provider: 'devin', model: null, lastSeenAt: expect.any(Number) },
      ]);
    }
    // An alias resolves to the same card; a label naming no identity is unknown.
    const ghost = payload(await callNativeTool(NAME, { agent: 'ghost' }));
    expect(ghost['status']).toBe('unknown');
    expect(ghost['ref']).toBe('ghost');
  });

  it('keeps unavailable honest — an unreadable registry never reads as an unknown identity', async () => {
    seedRegistry();
    // A malformed registry file fails the private-path or schema check —
    // unavailable with its own reason, never an invented unknown card.
    const registryFile = join(fleetRoot, 'agent-identities', 'registry.json');
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, { agent: 'devin' }));
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['identity']).toBeUndefined();
  });
});
