/**
 * ashlr_agent_bus_wakes: the wake-hint read over the native MCP surface —
 * the same `readAgentWakes`/`readAllWakes` projections `phm agents bus
 * wakes [--all]` and `fleet_agent_wakes` serve, off the one shared
 * implementation in `src/core/agents/bus-wakes-mcp.ts`. `agent` is
 * optional: supplied it selects the addressed read (identity scope for a
 * registered ref, label scope for an unresolvable printable one), omitted
 * it selects the fleet-wide `--all` read.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, and the shared secret scrub every native result passes — while
 * the wake queue itself runs against the hermetic HOME exactly as `phm`
 * resolves it: hints are appended through the same `enqueueBusWake` the
 * wake-enabled sends use and identities through `registerAgentIdentity`.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; wake rows land under <HOME>/.ashlr-runs/bus/ and the
 * identity registry under <ASHLR_HOME>/fleet. No real ~/.ashlr is
 * touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { enqueueBusWake } from '../src/core/fleet/bus-wake-queue.js';

const NAME = 'ashlr_agent_bus_wakes';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-wakes-mcp-'));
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

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

function wake(id: string, to: string, from = 'agent:atlas') {
  expect(enqueueBusWake({ kind: 'bus.send', id, from, to })).toBe('queued');
}

describe('ashlr_agent_bus_wakes registration', () => {
  it('is a read-class native tool with the shared wakes schema and no required keys', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        agent: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
        repo: { type: 'string' },
        referent: { enum: ['resolved', 'unresolved'] },
        channel: { type: 'string' },
        topic: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_wakes argument gates', () => {
  it('refuses a malformed agent before any store read', async () => {
    for (const args of [{ agent: 5 }, { agent: '' }, { agent: 'has space' }, { agent: 'x'.repeat(129) }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filter values before any store read', async () => {
    for (const args of [
      { job: 'has space' }, { job: 5 }, { from: 5 }, { excludeFrom: null },
      { to: 'has space' }, { with: 'has space' }, { id: 'has space' },
      { thread: 'has space' }, { inReplyTo: 'has space' }, { bodyKind: 'has space' },
      { channel: 'Bad Name' }, { topic: 'Has Space' }, { topic: 'deploy:extra' },
      { priority: 'P9' }, { priority: 'p0' },
      { result: 'bogus' }, { result: 'released' },
      { key: 'bogus' }, { key: 'repo:' }, { key: 'repo:o' }, { key: 'repo:o/n extra' },
      { key: 'path:o/n:../up' }, { key: 'queue:' }, { key: 'pr:o/n#0' }, { key: '' }, { key: 5 }, { key: null },
      { repo: 'o' }, { repo: 'o/n extra' }, { repo: 'has space' }, { repo: '' }, { repo: 'o//n' }, { repo: 5 }, { repo: null },
      { referent: 'unknown' }, { referent: 'maybe' },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: -1 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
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
  });
});

describe('ashlr_agent_bus_wakes read', () => {
  it('answers the fleet-wide page with every hint and its own addressee', async () => {
    wake('wk-a', 'agent:nova');
    wake('wk-b', 'agent:orion', 'agent:nova');
    wake('wk-c', 'group:ops:deploy');

    const page = payload(await callNativeTool(NAME, {}));
    expect(page['status']).toBe('ok');
    expect(page['scope']).toBe('fleet');
    expect(page['agent']).toBeUndefined();
    const wakes = page['wakes'] as { id: string; to: string; from: string; message?: { status: string } }[];
    expect(wakes.map(row => row.id).sort()).toEqual(['wk-a', 'wk-b', 'wk-c']);
    expect(page['matched']).toBe(3);
    expect(page['truncated']).toBe(false);
    expect(typeof page['skipped']).toBe('number');
    // No bus store was posted, so every bus.send referent is unresolved —
    // reported honestly, never an invented resolution.
    expect(wakes.every(row => row.message?.status === 'unresolved')).toBe(true);
  });

  it('answers an unregistered printable agent under label scope', async () => {
    wake('wk-a', 'agent:nova');
    wake('wk-b', 'agent:orion');

    const page = payload(await callNativeTool(NAME, { agent: 'agent:nova' }));
    expect(page['status']).toBe('ok');
    expect(page['scope']).toBe('label');
    expect(page['agent']).toBe('agent:nova');
    expect((page['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-a']);
  });

  it('answers a registered identity under identity scope across its labels', async () => {
    register('nova');
    wake('wk-a', 'agent:nova');
    wake('wk-b', 'agent:orion');

    const page = payload(await callNativeTool(NAME, { agent: 'nova' }));
    expect(page['status']).toBe('ok');
    expect(page['scope']).toBe('identity');
    expect(page['agent']).toBe('nova');
    expect((page['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-a']);
  });

  it('reports an honest empty page on a verified-missing queue', async () => {
    const page = payload(await callNativeTool(NAME, { agent: 'agent:nova' }));
    expect(page['status']).toBe('ok');
    expect(page['scope']).toBe('label');
    expect(page['wakes']).toEqual([]);
    expect(page['matched']).toBe(0);
    expect(page['truncated']).toBe(false);
    expect(page['skipped']).toBe(0);
  });

  it('narrows through the queue-row filters the shared read applies', async () => {
    wake('wk-a', 'agent:nova', 'agent:atlas');
    wake('wk-b', 'agent:nova', 'agent:orion');
    wake('wk-c', 'group:ops:deploy', 'agent:atlas');

    const byId = payload(await callNativeTool(NAME, { id: 'wk-b' }));
    expect((byId['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-b']);
    expect(byId['matched']).toBe(1);

    const byFrom = payload(await callNativeTool(NAME, { from: 'agent:atlas' }));
    expect((byFrom['wakes'] as { id: string }[]).map(row => row.id).sort()).toEqual(['wk-a', 'wk-c']);

    const byExclude = payload(await callNativeTool(NAME, { excludeFrom: 'agent:atlas' }));
    expect((byExclude['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-b']);

    const byTo = payload(await callNativeTool(NAME, { to: 'agent:nova' }));
    expect((byTo['wakes'] as { id: string }[]).map(row => row.id).sort()).toEqual(['wk-a', 'wk-b']);

    const byChannel = payload(await callNativeTool(NAME, { channel: 'ops' }));
    expect((byChannel['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-c']);

    const byTopic = payload(await callNativeTool(NAME, { topic: 'deploy' }));
    expect((byTopic['wakes'] as { id: string }[]).map(row => row.id)).toEqual(['wk-c']);

    // `with` needs an addressed agent — fleet-wide it is an honest empty match.
    const byWith = payload(await callNativeTool(NAME, { with: 'agent:atlas' }));
    expect(byWith['status']).toBe('ok');
    expect(byWith['matched']).toBe(0);
    expect(byWith['wakes']).toEqual([]);
  });

  it('passes the claim-key filter through and reports an honest empty match on unresolved referents', async () => {
    wake('wk-a', 'agent:nova', 'agent:atlas');
    // Every bus.send referent here resolves unresolved — no live message
    // was posted — so no hint can prove a declared claim scope.
    const page = payload(await callNativeTool(NAME, { agent: 'agent:nova', key: 'repo:o/n' }));
    expect(page['status']).toBe('ok');
    expect(page['matched']).toBe(0);
    expect(page['wakes']).toEqual([]);
    // A well-formed key the v2 grammar accepts but nothing declares is the
    // same honest empty page, never an invalid result.
    const spaced = payload(await callNativeTool(NAME, { key: 'path:o/n:src/my dir/**' }));
    expect(spaced['status']).toBe('ok');
    expect(spaced['matched']).toBe(0);
  });

  it('passes the repo filter through and reports an honest empty match on unresolved referents', async () => {
    wake('wk-a', 'agent:nova', 'agent:atlas');
    // Every bus.send referent here resolves unresolved — no live message
    // was posted — so no hint can prove a repo scope.
    const page = payload(await callNativeTool(NAME, { agent: 'agent:nova', repo: 'o/n' }));
    expect(page['status']).toBe('ok');
    expect(page['matched']).toBe(0);
    expect(page['wakes']).toEqual([]);
    // A well-formed slug nothing scopes to is the same honest empty page,
    // and the fleet-wide read answers identically.
    const fleet = payload(await callNativeTool(NAME, { repo: 'O/N' }));
    expect(fleet['status']).toBe('ok');
    expect(fleet['scope']).toBe('fleet');
    expect(fleet['matched']).toBe(0);
  });
});
