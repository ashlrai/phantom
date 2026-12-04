/**
 * ashlr_agent_bus_hops: the bus hop-log audit over the native MCP
 * surface — the same `readBusHops` projection `phm fleet bus-hops`,
 * `ashlr fleet bus-hops --json` and the isolated fleet server's
 * `fleet_bus_hops` serve, off the one shared implementation in
 * `src/core/fleet/bus-hops.ts` behind the adapter in
 * `src/core/agents/bus-hops-mcp.ts`. Every other native bus read
 * answers message content — addressed mail, the pending digest, the
 * raw page, one envelope, room transcripts, the timeline, threads,
 * claims, the feed, dead letters, wakes, presence, the board and the
 * seats — and `phantom_agent_bus_status` reports only the older
 * inbox-capacity probe; none enumerates the append-ordered record of
 * recorded send attempts, so an MCP-connected agent verifying a send
 * it made — its route and reported token usage — had to shell out to
 * `phm` or reach for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the schema check plus the shared parser's strict allowlist that
 * refuses caller roots, runs dirs, clocks and every other key before
 * any store read, the read-class KILL exemption and the shared secret
 * scrub every native result passes — while the hop read itself runs
 * against the worker's relocated home exactly as `busHoplogPath()` and
 * the default registry root resolve them: the log and the identity
 * registry stay under the stubbed `ASHLR_HOME` and every store root
 * stays server-owned.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a
 * throwaway worker home; crafted hoplog and registry fixtures land
 * under it and are removed after each test. No real ~/.ashlr is
 * touched.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { ashlrHome } from '../src/core/cloud/store.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';
import { appendBusHop, busHoplogPath } from '../src/core/fleet/bus-hoplog.js';
import { readBusHops } from '../src/core/fleet/bus-hops.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { ensurePrivateDirectory } from '../src/core/verse/preferences.js';
import {
  handleAgentBusHopsTool, parseAgentBusHopsArgs, readAgentBusHopsTool,
} from '../src/core/agents/bus-hops-mcp.js';

const NAME = 'ashlr_agent_bus_hops';

const hop = (id: string, from: string, to: string, extra: Record<string, unknown> = {}) =>
  ({ id, from, to, inputTokens: null, outputTokens: null, ...extra });

function post(value: Parameters<typeof appendBusHop>[0]): void {
  expect(appendBusHop(value)).toBe(true);
}

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;
const hopIds = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  (payload(result)['hops'] as Array<Record<string, unknown>>).map(row => row['id']);

afterEach(() => {
  rmSync(busHoplogPath(), { force: true });
  rmSync(join(ashlrHome(), 'fleet', 'bus'), { recursive: true, force: true });
  rmSync(join(ashlrHome(), 'fleet', 'agent-identities'), { recursive: true, force: true });
});

describe('ashlr_agent_bus_hops registration', () => {
  it('is a read-class native tool with the shared hop filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: expect.any(String) },
        from: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        to: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        excludeFrom: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        with: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        channel: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$', description: expect.any(String) },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$', description: expect.any(String) },
      },
      required: [],
      additionalProperties: false,
    });
  });
});

describe('ashlr_agent_bus_hops argument gates', () => {
  it('refuses caller roots, clocks and every unknown key before any store read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'configDir', 'env', 'file', 'log', 'registry', 'extra', 'reader']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    const wrongType = await callNativeTool(NAME, { unexpected: 5 });
    expect(wrongType.isError).toBe(true);
  });

  it('refuses malformed filter values through the shared parser', async () => {
    for (const args of [
      { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '20' },
      { from: 'has space' }, { to: '' }, { id: 'x'.repeat(129) },
      { channel: 'Bad Room' }, { topic: 'UPPER' },
      { with: 'grok' },                       // with requires to
      { since: '15m' }, { before: '1d' },     // the hop log carries no timestamps
      { contains: 'x' },                      // hops carry no bodies to search
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    post(hop('hop-kill', 'a', 'b'));
    writeFileSync(killSwitchPath(), 'kill switch active\n');
    try {
      const result = await callNativeTool(NAME, {});
      expect(result.isError).not.toBe(true);
      expect(hopIds(result)).toEqual(['hop-kill']);
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('ashlr_agent_bus_hops read', () => {
  it('distinguishes a missing log from an empty one without inventing activity', async () => {
    const missing = await callNativeTool(NAME, {});
    expect(missing.isError).not.toBe(true);
    expect(payload(missing)).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'missing', hops: null, matched: null, omitted: null,
      usageSummary: null, returnedHops: null, skippedRows: null, truncated: null,
      limit: 20,
    });
    // An existing-but-empty log is verified empty, not missing. The hoplog's
    // custody check requires private directories, so build them the same way
    // appendBusHop does rather than a permissive mkdir.
    ensurePrivateDirectory(join(ashlrHome(), 'fleet'));
    ensurePrivateDirectory(join(ashlrHome(), 'fleet', 'bus'));
    writeFileSync(busHoplogPath(), '', { mode: 0o600 });
    const empty = await callNativeTool(NAME, {});
    expect(payload(empty)).toMatchObject({
      sourceState: 'ok', hops: [], returnedHops: 0, matched: 0, omitted: 0, skippedRows: 0,
    });
  });

  it('returns the newest validated hops in append order, bounded by limit', async () => {
    for (let i = 1; i <= 5; i++) post(hop(`hop-${i}`, 'codex-cmp', 'RQ-EVENTD', { inputTokens: i }));
    const bounded = await callNativeTool(NAME, { limit: 2 });
    expect(hopIds(bounded)).toEqual(['hop-4', 'hop-5']);
    expect(payload(bounded)).toMatchObject({
      returnedHops: 2, matched: 5, omitted: 3, limit: 2, truncated: true,
    });
    const hops = payload(bounded)['hops'] as Array<Record<string, unknown>>;
    expect(hops[1]).toEqual({ id: 'hop-5', from: 'codex-cmp', to: 'RQ-EVENTD', inputTokens: 5, outputTokens: null });
    const all = await callNativeTool(NAME, {});
    expect(payload(all)).toMatchObject({ returnedHops: 5, matched: 5, omitted: 0, truncated: false });
  });

  it('applies the shared from/to/excludeFrom/id/with filters with honest matched counts', async () => {
    post(hop('hop-a', 'codex-cmp', 'RQ-EVENTD'));
    post(hop('hop-b', 'claude', 'RQ-EVENTD'));
    post(hop('hop-c', 'codex-cmp', 'mason'));
    post(hop('hop-d', 'grok', 'mason'));
    expect(hopIds(await callNativeTool(NAME, { from: 'codex-cmp' }))).toEqual(['hop-a', 'hop-c']);
    expect(hopIds(await callNativeTool(NAME, { to: 'mason' }))).toEqual(['hop-c', 'hop-d']);
    expect(hopIds(await callNativeTool(NAME, { id: 'hop-b' }))).toEqual(['hop-b']);
    // --id is an exact match, never a substring.
    expect(payload(await callNativeTool(NAME, { id: 'hop-' }))).toMatchObject({ matched: 0, hops: [] });
    // A sender both included and excluded matches nothing.
    expect(payload(await callNativeTool(NAME, { from: 'codex-cmp', excludeFrom: 'codex-cmp' })))
      .toMatchObject({ matched: 0, returnedHops: 0, hops: [] });
    // `with` keeps only the peer→to leg of the named exchange and requires `to`.
    expect(hopIds(await callNativeTool(NAME, { to: 'mason', with: 'grok' }))).toEqual(['hop-d']);
    expect(hopIds(await callNativeTool(NAME, { to: 'mason', with: 'codex-cmp' }))).toEqual(['hop-c']);
  });

  it('applies the channel and topic room filters on the hop\'s own to label', async () => {
    post(hop('hop-a', 'a', 'group:eng:deploy'));
    post(hop('hop-b', 'b', 'group:eng:general'));
    post(hop('hop-c', 'c', 'group:ops:deploy'));
    post(hop('hop-d', 'd', 'RQ-EVENTD'));
    expect(hopIds(await callNativeTool(NAME, { channel: 'eng' }))).toEqual(['hop-a', 'hop-b']);
    expect(hopIds(await callNativeTool(NAME, { topic: 'deploy' }))).toEqual(['hop-a', 'hop-c']);
    expect(hopIds(await callNativeTool(NAME, { channel: 'eng', topic: 'deploy' }))).toEqual(['hop-a']);
    expect(payload(await callNativeTool(NAME, { topic: 'release' }))).toMatchObject({ matched: 0, hops: [] });
  });

  it('resolves address filters through the server-owned identity registry', async () => {
    expect(registerAgentIdentity({ handle: 'codex-cmp', aliases: ['cmp'] })).toMatchObject({ status: 'created' });
    post(hop('hop-a', 'codex-cmp', 'RQ-EVENTD'));
    post(hop('hop-b', 'agent:codex-cmp', 'RQ-EVENTD'));
    post(hop('hop-c', 'claude', 'RQ-EVENTD'));
    // The alias resolves to the identity, so it matches every registered label.
    expect(hopIds(await callNativeTool(NAME, { from: 'cmp' }))).toEqual(['hop-a', 'hop-b']);
    expect(hopIds(await callNativeTool(NAME, { excludeFrom: 'cmp' }))).toEqual(['hop-c']);
    // An unresolvable ref keeps exact-label matching.
    expect(hopIds(await callNativeTool(NAME, { from: 'claude' }))).toEqual(['hop-c']);
  });

  it('matches the CLI and fleet reads\' projection on the same store', async () => {
    post(hop('hop-a', 'agent-a', 'group:eng:deploy', { outputTokens: 0 }));
    post(hop('hop-b', 'agent-b', 'group:eng:general'));
    const viaTool = payload(await callNativeTool(NAME, { channel: 'eng', topic: 'deploy' }));
    const { generatedAt: _toolAt, ...toolRest } = viaTool;
    const { generatedAt: _coreAt, ...coreRest } = readBusHops({ channel: 'eng', topic: 'deploy' }) as unknown as Record<string, unknown>;
    expect(toolRest).toEqual(coreRest);
  });
});

describe('bus hops shared adapter', () => {
  it('parses only the documented argument keys with the shared rules', () => {
    expect(parseAgentBusHopsArgs({})).toEqual({ limit: 20 });
    expect(parseAgentBusHopsArgs({ limit: 50, from: 'a', to: 'b', channel: 'eng' }))
      .toEqual({ limit: 50, from: 'a', to: 'b', channel: 'eng' });
    for (const bad of [
      { root: '/tmp/fake' }, { cwd: '/tmp' }, { now: 1 }, { path: '/tmp/x' }, { env: {} },
      { limit: 0 }, { limit: 51 }, { limit: 'x' }, { from: 'a b' }, { with: 'grok' },
      { channel: 'Bad' }, { topic: 'X' }, { id: 5 }, { extra: 1 },
    ]) expect(parseAgentBusHopsArgs(bad)).toBeNull();
  });

  it('passes the core read through the deps seam untouched', () => {
    const sentinel = { sourceState: 'ok' as const, hops: [{ id: 'hop-x' }] };
    const seen: unknown[] = [];
    const result = readAgentBusHopsTool({ limit: 3 }, {
      read: (input) => { seen.push(input); return sentinel as never; },
    });
    expect(seen).toEqual([{ limit: 3 }]);
    expect(result).toBe(sentinel);
  });

  it('defaults to the shared readBusHops projection', () => {
    post(hop('hop-def', 'a', 'b'));
    const result = readAgentBusHopsTool({});
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', returnedHops: 1, matched: 1, omitted: 0,
    });
  });

  it('returns an error payload for malformed arguments and the hop read otherwise', async () => {
    expect(await handleAgentBusHopsTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleAgentBusHopsTool({ with: 'grok' })).toEqual({ error: 'invalid' });
    expect(await handleAgentBusHopsTool({ limit: 0 })).toEqual({ error: 'invalid' });
    const ok = await handleAgentBusHopsTool({});
    expect(ok).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'missing',
    });
  });
});
