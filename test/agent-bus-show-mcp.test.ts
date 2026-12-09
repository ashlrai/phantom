/**
 * ashlr_agent_bus_show: the single-envelope bus lookup over the native MCP
 * surface — the same `readBusEnvelopeById` projection `phm agents bus show
 * <id>` and `fleet_bus_show` serve, so an MCP-connected agent can resolve the
 * wire ids every other bus read cites (inbox rows, work postId/statusId/
 * result receipts, handoff ids, dead-letter originalId values, wh-…
 * wake-hint ids) without shelling out to `phm` or reaching for the isolated
 * fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed id before any store read, and
 * the shared secret scrub every native result passes — while the lookup
 * itself runs against the hermetic ASHLR_HOME exactly as `phm` resolves it:
 * the bus store, registry, hold table, wake queue and feed roots stay
 * server-owned and envelopes are appended through the same `appendBusInbox`
 * the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and identities
 * through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_show';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-show-mcp-'));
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

function post(id: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to: 'agent:worker-a', priority: 'P2', ttl: 120_000,
    body: { kind: 'note', text: `mail ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_show registration', () => {
  it('is a read-class native tool requiring id with the shared lookup schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['id'], additionalProperties: false,
      properties: { id: { type: 'string' } },
    });
  });
});

describe('ashlr_agent_bus_show argument gates', () => {
  it('refuses a missing or malformed id before any store read', async () => {
    for (const args of [{}, { id: 5 }, { id: '' }, { id: 'has space' }, { id: 'x'.repeat(129) }, { id: null }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'agent', 'extra']) {
      const result = await callNativeTool(NAME, { id: 'm-1', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { id: 'm-1' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('not-found');
  });
});

describe('ashlr_agent_bus_show read', () => {
  it('resolves a retained envelope with its receipt, sender handle and skipped coverage', async () => {
    register('nova');
    post('m-1');

    const lookup = payload(await callNativeTool(NAME, { id: 'm-1' }));
    expect(lookup['status']).toBe('ok');
    expect(lookup['id']).toBe('m-1');
    const message = lookup['message'] as { cursor: number; receivedAt: number; fromAgent: string | null;
      envelope: { id: string; from: string; to: string; body: { kind: string } } };
    expect(message.envelope.id).toBe('m-1');
    expect(message.envelope.from).toBe('agent:nova');
    expect(message.envelope.to).toBe('agent:worker-a');
    expect(message.fromAgent).toBe('nova');
    expect(typeof message.cursor).toBe('number');
    expect(typeof message.receivedAt).toBe('number');
    expect(lookup['skipped']).toBe(0);
  });

  it('reports not-found for an expired, reclaimed or never-posted id — never an invented envelope', async () => {
    const lookup = payload(await callNativeTool(NAME, { id: 'never-posted' }));
    expect(lookup['status']).toBe('not-found');
    expect(lookup['id']).toBe('never-posted');
    expect(lookup['message']).toBeUndefined();
  });

  it('resolves a wh-… claim-holder wake-hint miss honestly rather than guessing a receipt', async () => {
    const lookup = payload(await callNativeTool(NAME, { id: 'wh-0123456789abcdef01234567' }));
    // A well-formed wh-… id with no retained wake row is a proven miss.
    expect(['not-found', 'unavailable']).toContain(lookup['status']);
    expect(lookup['message']).toBeUndefined();
  });

  it('annotates claimable work with held evidence and job-citing bodies with live feed state', async () => {
    register('nova');
    post('m-work', {
      body: { kind: 'work.post', jobId: 'RQ-SHOW', title: 'Show test', repo: 'ashlrai/phantom',
        claimKeys: ['path:ashlrai/phantom:docs/**'], provider: 'codex-cmp' },
    });
    post('m-claim', { body: { kind: 'work', text: 'claimable chore' } });

    const lookup = payload(await callNativeTool(NAME, { id: 'm-work' }));
    expect(lookup['status']).toBe('ok');
    // The body's declared claim scope reports verbatim beside the feed state.
    expect(lookup['claimKeys']).toEqual(['path:ashlrai/phantom:docs/**']);
    // The feed citation resolves to the live feed's own state.
    const job = lookup['job'] as { jobId: string; feed: string };
    expect(job.jobId).toBe('RQ-SHOW');
    expect(['ok', 'refused', 'unavailable', 'retryable', 'invalid']).toContain(job.feed);

    const claim = payload(await callNativeTool(NAME, { id: 'm-claim' }));
    expect(claim['status']).toBe('ok');
    // No hold store row covers the claimable receipt: held is a proven
    // false, never absent — unknown stays null, never an invented free.
    expect(claim['held']).toBe(false);
  });
});
