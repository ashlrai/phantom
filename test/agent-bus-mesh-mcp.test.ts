/**
 * ashlr_agent_bus_mesh: the flat agent mesh over the native MCP surface —
 * the same `readAgentMesh` projection `phm agents mesh status [--json]`
 * and the isolated fleet server's `fleet_agent_mesh` serve through the one
 * shared adapter in `src/core/agents/bus-mesh-mcp.ts`. Every other native
 * bus read answers one slice of the bus — addressed mail, the pending-work
 * digest, wake hints, the classified timeline, the channel and identity
 * rosters, the grouped threads, the message-link topology, one room's
 * presence, the health probe — and `phm_agent_roster` probes live sessions;
 * none answers the bus-native observation question an agent asks before it
 * addresses or waits on anyone: "which registered identities are observable
 * right now, under which direct `agent:<handle>` address, lane, last-seen,
 * current task and status" — without shelling out to `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument schema that refuses every key before any store read,
 * the read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the hermetic
 * ASHLR_HOME/HOME exactly as `phm` resolves it: the identity registry and
 * retained bus store stay server-owned under the stubbed roots.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities register and observations publish through the
 * same `registerAgentIdentity`/`publishMeshObservation` the CLI uses. No
 * real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusMeshArgs, readAgentBusMesh, handleAgentBusMeshTool,
} from '../src/core/agents/bus-mesh-mcp.js';
import {
  publishMeshObservation, readAgentMesh, type MeshAgent, type MeshObservation,
} from '../src/core/agents/mesh.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';

const NAME = 'ashlr_agent_bus_mesh';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-bus-mesh-mcp-'));
  // Mirror the bus-status fixture: ASHLR_HOME relocates the data root while
  // the policy authority (KILL sentinel) stays under HOME/.ashlr.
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

const meshAgent = (over: Partial<MeshAgent> = {}): MeshAgent => ({
  agent: 'devin', address: 'agent:devin', displayName: 'Devin',
  provider: 'devin', lane: 'codex', lastSeen: 1_800_000_000_000,
  currentTask: 'bus work', status: 'active', source: 'cli', observedAt: 1_800_000_000_000,
  ...over,
});

const okMesh = (): ReturnType<typeof readAgentMesh> => ({
  schema: 'agent-mesh.v1', status: 'ok', asOf: 1_800_000_000_000, skipped: 0,
  agents: [
    meshAgent(),
    meshAgent({
      agent: 'mason', address: 'agent:mason', displayName: 'Mason',
      provider: null, lane: 'unknown', lastSeen: null, currentTask: null,
      status: 'unknown', source: 'registry', observedAt: null,
    }),
  ],
});

const observation = (): MeshObservation => {
  const realNow = Date.now();
  return {
    source: 'cli', agent: 'claude', displayName: 'Claude', lane: 'claude',
    provider: 'claude', lastSeen: realNow - 1000, currentTask: 'RQ-MESH',
    status: 'active', expiresAt: realNow + 60_000,
  };
};

describe('ashlr_agent_bus_mesh registration', () => {
  it('is a read-class native tool whose only arguments are the four row filters', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties).sort())
      .toEqual(['contains', 'lane', 'provider', 'status']);
  });
});

describe('adapter argument parsing', () => {
  it('accepts the empty argument object and every row filter', () => {
    expect(parseAgentBusMeshArgs({})).toEqual({});
    expect(parseAgentBusMeshArgs({ provider: 'devin' })).toEqual({ provider: 'devin' });
    expect(parseAgentBusMeshArgs({ lane: 'codex' })).toEqual({ lane: 'codex' });
    expect(parseAgentBusMeshArgs({ status: 'active' })).toEqual({ status: 'active' });
    expect(parseAgentBusMeshArgs({ contains: 'RQ-MESH' })).toEqual({ contains: 'rq-mesh' });
    expect(parseAgentBusMeshArgs({ provider: 'claude', lane: 'claude', status: 'idle', contains: 'bus' }))
      .toEqual({ provider: 'claude', lane: 'claude', status: 'idle', contains: 'bus' });
  });

  it('rejects roots, refs, limits and unknown keys before any store read', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp' }, { agent: 'devin' }, { limit: 1 }, { extra: 1 }, { json: true },
      { since: '1h' }, { from: 'devin' }, { frame: 'codex' },
    ]) expect(parseAgentBusMeshArgs(bad)).toBeNull();
  });

  it('rejects malformed filter values before any store read', () => {
    for (const bad of [
      { provider: 'not-a-provider' }, { provider: 7 }, { provider: null },
      { lane: 'has space' }, { lane: '' }, { lane: 'x'.repeat(129) }, { lane: 3 },
      { status: 'disabled' }, { status: 'ACTIVE' }, { status: 1 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 9 },
    ]) expect(parseAgentBusMeshArgs(bad)).toBeNull();
  });

  it('refuses malformed calls at the handler with the invalid verdict', async () => {
    await expect(handleAgentBusMeshTool({ root: '/tmp/fake' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleAgentBusMeshTool({ provider: 'nope' })).resolves.toEqual({ error: 'invalid' });
  });
});

describe('adapter reader', () => {
  it('runs the shared mesh read and spreads its agent-mesh.v1 view beside the envelope', async () => {
    const seen: unknown[][] = [];
    const mesh = () => {
      seen.push([]);
      return okMesh();
    };
    const result = await readAgentBusMesh({}, { mesh });
    expect(seen).toEqual([[]]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'agent-mesh.v1', status: 'ok', asOf: 1_800_000_000_000, skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const agents = (result as { agents: MeshAgent[] }).agents;
    expect(agents).toHaveLength(2);
    expect(agents[0]).toMatchObject({ agent: 'devin', address: 'agent:devin', source: 'cli', status: 'active' });
    expect(agents[1]).toMatchObject({ agent: 'mason', source: 'registry', status: 'unknown', provider: null });
  });

  it('forwards the parsed filters as the projection\'s second argument — store roots stay server-owned', async () => {
    const seen: unknown[][] = [];
    const mesh = (...call: unknown[]) => {
      seen.push(call);
      return okMesh();
    };
    const filters = { provider: 'devin' as const, lane: 'codex', status: 'active' as const, contains: 'bus' };
    await readAgentBusMesh(filters, { mesh });
    expect(seen).toEqual([[{}, filters]]);
  });

  it('passes a refused mesh through untouched — unknown stays unknown, never an invented roster', async () => {
    const mesh = (): ReturnType<typeof readAgentMesh> => ({ status: 'unavailable', agents: [] });
    const result = await readAgentBusMesh({}, { mesh });
    expect(result).toMatchObject({ status: 'unavailable', agents: [] });
    expect((result as { schema?: string }).schema).toBeUndefined();
    expect(result.schemaVersion).toBe(1);
  });

  it('reports unavailable with an empty list and its own reason when the shared read throws', async () => {
    const result = await readAgentBusMesh({}, {
      mesh: () => { throw new Error('store detail'); },
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'agent-mesh-unreadable', agents: [],
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('ashlr_agent_bus_mesh argument gates', () => {
  it('refuses roots, refs and limits before any store read while the row filters pass', async () => {
    // Keys outside the contract answer the shared parser's JSON invalid verdict.
    for (const args of [
      { agent: 'devin' }, { limit: 10 }, { extra: 1 },
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' }, { home: '/tmp' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
    // Malformed filter values are refused before any store read — at the
    // advertised inputSchema layer or the shared parser, both an error verdict.
    for (const args of [
      { provider: 'nope' }, { status: 'paused' }, { lane: 'two words' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    for (const args of [
      { provider: 'devin' }, { lane: 'codex' }, { status: 'unknown' }, { contains: 'RQ-MESH' },
      { provider: 'claude', status: 'active', contains: 'bus work' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).not.toBe(true);
      expect(payload(result)['status']).toBe('ok');
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['schema']).toBe('agent-mesh.v1');
    expect(page['status']).toBe('ok');
    expect(page['agents']).toEqual([]);
  });
});

describe('ashlr_agent_bus_mesh read', () => {
  it('reports a missing registry and store as an honest empty mesh — verified empty, never unavailable', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
    expect(page['schema']).toBe('agent-mesh.v1');
    expect(page['status']).toBe('ok');
    expect(typeof page['asOf']).toBe('number');
    expect(page['skipped']).toBe(0);
    expect(page['agents']).toEqual([]);
  });

  it('reads the stubbed fleet root — a registered identity and a fresh cli observation join into one row', async () => {
    registerAgentIdentity({ handle: 'claude', displayName: 'Claude' }, { root: fleetRoot });
    expect(publishMeshObservation(observation(), { root: fleetRoot }).status).toBe('posted');
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    const agents = page['agents'] as MeshAgent[];
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      agent: 'claude', address: 'agent:claude', displayName: 'Claude',
      provider: 'claude', lane: 'claude', status: 'active', source: 'cli',
      currentTask: 'RQ-MESH',
    });
    expect(agents[0]!.lastSeen).not.toBeNull();
    expect(agents[0]!.observedAt).not.toBeNull();
  });

  it('keeps a registered identity visible as unknown when no observation is fresh', async () => {
    registerAgentIdentity({ handle: 'mason', displayName: 'Mason' }, { root: fleetRoot });
    const page = payload(await callNativeTool(NAME, {}));
    const agents = page['agents'] as MeshAgent[];
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      agent: 'mason', address: 'agent:mason', status: 'unknown',
      source: 'registry', provider: null, lane: 'unknown',
      lastSeen: null, currentTask: null, observedAt: null,
    });
  });

  it('narrows the agents list by provider, lane, status and contains — echoing the applied filters', async () => {
    registerAgentIdentity({ handle: 'claude', displayName: 'Claude' }, { root: fleetRoot });
    registerAgentIdentity({ handle: 'codex', displayName: 'Codex' }, { root: fleetRoot });
    const realNow = Date.now();
    expect(publishMeshObservation({ ...observation(), agent: 'claude', lane: 'claude',
      provider: 'claude', currentTask: 'Review the parser', status: 'active',
      lastSeen: realNow - 1000, expiresAt: realNow + 60_000 }, { root: fleetRoot }).status).toBe('posted');
    expect(publishMeshObservation({ ...observation(), agent: 'codex', lane: 'codex',
      provider: 'codex-personal', currentTask: 'Ship the fix', status: 'idle',
      lastSeen: realNow - 2000, expiresAt: realNow + 60_000 }, { root: fleetRoot }).status).toBe('posted');

    const byProvider = payload(await callNativeTool(NAME, { provider: 'claude' }));
    expect(byProvider['filters']).toEqual({ provider: 'claude' });
    expect((byProvider['agents'] as MeshAgent[]).map(row => row.agent)).toEqual(['claude']);

    const byLane = payload(await callNativeTool(NAME, { lane: 'codex' }));
    expect((byLane['agents'] as MeshAgent[]).map(row => row.agent)).toEqual(['codex']);

    const byStatus = payload(await callNativeTool(NAME, { status: 'idle' }));
    expect((byStatus['agents'] as MeshAgent[]).map(row => row.agent)).toEqual(['codex']);

    const byContains = payload(await callNativeTool(NAME, { contains: 'parser' }));
    expect((byContains['agents'] as MeshAgent[]).map(row => row.agent)).toEqual(['claude']);

    const combined = payload(await callNativeTool(NAME, { provider: 'claude', status: 'active', contains: 'review' }));
    expect((combined['agents'] as MeshAgent[]).map(row => row.agent)).toEqual(['claude']);
    const miss = payload(await callNativeTool(NAME, { provider: 'claude', status: 'idle' }));
    expect(miss['agents']).toEqual([]);
    expect(miss['filters']).toEqual({ provider: 'claude', status: 'idle' });

    // An honest empty page: no row's provider is ever null-matched.
    const nullProvider = payload(await callNativeTool(NAME, { provider: 'local' }));
    expect(nullProvider['agents']).toEqual([]);
  });
});
