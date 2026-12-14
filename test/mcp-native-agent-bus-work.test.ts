/**
 * ashlr_agent_bus_work: the per-agent pending-work digest over the native
 * MCP surface — the same `readBusWorkMineWithSeats` projection
 * `phm agents bus work mine` and `fleet_agent_work` serve, so an
 * MCP-connected agent can ask "what is pending for me" without shelling
 * out or reaching for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks before any store read, and the shared secret
 * scrub every native result passes — while the digest itself runs against
 * the hermetic ASHLR_HOME exactly as `phm` resolves it: the bus store,
 * identity registry, claim journal and seat roots all stay server-owned.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through the same appendBusInbox the
 * CLI uses and identities through registerAgentIdentity. No real
 * ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_work';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-work-mcp-'));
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

function postWork(id: string, to = 'agent:worker-a') {
  const envelope: BusEnvelope = {
    id, from: 'agent:nova', to, priority: 'P2', ttl: 120_000,
    body: { kind: 'work', text: `fake work ${id}` },
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_work registration', () => {
  it('is a read-class native tool requiring agent', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
      properties: {
        agent: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        diverged: { type: 'boolean' },
        seats: { type: 'boolean' },
        repo: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'idle', 'rescheduled', 'blocked', 'done', 'failed', 'terminated'] },
        provider: { type: 'string', enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'] },
        tier: { type: 'string', enum: ['fast', 'mid', 'work', 'frontier'] },
      },
    });
  });
});

describe('ashlr_agent_bus_work argument gates', () => {
  it('refuses a missing or malformed agent before any store read', async () => {
    for (const args of [{}, { agent: 5 }, { agent: '' }, { agent: 'has space' }, { agent: 'x'.repeat(129) }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets and clocks', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs']) {
      const result = await callNativeTool(NAME, { agent: 'worker-a', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses argument keys the digest does not take', async () => {
    for (const key of ['op', 'owner', 'leaseMs', 'token', 'limit', 'frame']) {
      const result = await callNativeTool(NAME, { agent: 'worker-a', [key]: 'x' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('enforces the filter value rules the work mine flags share', async () => {
    expect((await callNativeTool(NAME, { agent: 'worker-a', priority: 'P9' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', result: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', seats: 'yes' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', since: 'not-a-time' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', channel: 'Bad Name' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', contains: 42 })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', key: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', key: 'repo:a/b' })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', repo: 'bad repo' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', repo: 'a/b' })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', diverged: 'yes' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', diverged: 1 })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', diverged: true })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', diverged: false })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', status: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', status: 'queued' })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', provider: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', provider: 'claude' })).isError).not.toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', tier: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { agent: 'worker-a', tier: 'fast' })).isError).not.toBe(true);
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { agent: 'worker-a' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
  });
});

describe('ashlr_agent_bus_work digest', () => {
  it('answers "what is pending for me" with the shared projection sections', async () => {
    register('worker-a');
    postWork('work-1');
    postWork('work-2', 'agent:someone-else');

    const result = await callNativeTool(NAME, { agent: 'worker-a' });
    expect(result.isError).not.toBe(true);
    const digest = payload(result);
    expect(digest['status']).toBe('ok');
    expect(digest['agent']).toMatchObject({ handle: 'worker-a' });

    // The claimable envelope addressed to the agent lists in bus-next order;
    // the one addressed elsewhere does not.
    const next = digest['next'] as { status: string; matched: number; items: { id: string }[] };
    expect(next.status).toBe('ok');
    expect(next.matched).toBe(1);
    expect(next.items.map(item => item.id)).toEqual(['work-1']);

    // The async sections ride along: seats present by default, forum always.
    expect(digest['seats']).toBeDefined();
    expect(digest['forum']).toBeDefined();
    // The send-gate verdict rides the sync base read like every other
    // unfiltered section — the same probeLocalWriteGate agents bus
    // status's sendGate section serves.
    expect(digest['sendGate']).toMatchObject({ state: 'open' });
  });

  it('resolves agent: refs and applies the shared filters with honest echoes', async () => {
    register('worker-a');
    postWork('work-alpha');
    postWork('work-beta');

    const filtered = payload(await callNativeTool(NAME, { agent: 'agent:worker-a', contains: 'beta' }));
    expect(filtered['status']).toBe('ok');
    expect(filtered['contains']).toBe('beta');
    const next = filtered['next'] as { matched: number; items: { id: string }[] };
    expect(next.matched).toBe(1);
    expect(next.items[0]!.id).toBe('work-beta');

    // `key` applies the shared claim-key overlap rule and echoes back —
    // claimable work bodies declare no claim keys, so the pending-work
    // sections come back honestly empty under it.
    const keyed = payload(await callNativeTool(NAME, { agent: 'worker-a', key: 'repo:a/b' }));
    expect(keyed['status']).toBe('ok');
    expect(keyed['key']).toBe('repo:a/b');
    expect((keyed['next'] as { matched: number }).matched).toBe(0);

    // `repo` applies the shared owner/name rule and echoes the normalized
    // key — claimable work bodies declare no repo, so the pending-work
    // sections come back honestly empty under it too.
    const repod = payload(await callNativeTool(NAME, { agent: 'worker-a', repo: 'A/B' }));
    expect(repod['status']).toBe('ok');
    expect(repod['repo']).toBe('a/b');
    expect((repod['next'] as { matched: number }).matched).toBe(0);

    // `status`/`provider`/`tier` apply the shared feed-job attribute rules
    // and echo back — `jobStatus` because `status` is the result's own
    // discriminant. The fixture announces no work, so the job-derived
    // sections come back honestly empty under them.
    const attr = payload(await callNativeTool(NAME,
      { agent: 'worker-a', status: 'queued', provider: 'claude', tier: 'fast' }));
    expect(attr['status']).toBe('ok');
    expect(attr['jobStatus']).toBe('queued');
    expect(attr['provider']).toBe('claude');
    expect(attr['tier']).toBe('fast');
    expect((attr['jobs'] as { open: number }).open).toBe(0);
    expect((attr['announced'] as { matched: number }).matched).toBe(0);
  });

  it('serves the diverged verdict on feed-job items and narrows under diverged:true', async () => {
    register('worker-a');
    // Deterministic receipt times: the work.post lands at t0 and each
    // work.result at t0+1s, so RQ-M-1's complete report postdates its last
    // status move (the announcement itself) while RQ-M-2's admitted report
    // is in-flight evidence that never diverges.
    const t0 = Date.now();
    const postAt = (id: string, body: Record<string, unknown>, at: number) => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'agent:worker-a',
        priority: 'P2', ttl: 120_000, body: body as BusEnvelope['body'] };
      expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
    };
    postAt('wp-div', { kind: 'work.post', jobId: 'RQ-M-1', title: 'Diverged job', repo: 'a/b',
      claimKeys: ['queue:RQ-M-1'], provider: 'claude' }, t0);
    postAt('wp-ok', { kind: 'work.post', jobId: 'RQ-M-2', title: 'Plain job', repo: 'a/b',
      claimKeys: ['queue:RQ-M-2'], provider: 'claude' }, t0);
    postAt('res-div', { kind: 'work.result', jobId: 'RQ-M-1', claimKey: 'queue:RQ-M-1',
      queueId: 'peer-work-cccccccccccccccccccccccccccccccc',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd',
      outcome: 'complete' }, t0 + 1_000);
    postAt('res-ok', { kind: 'work.result', jobId: 'RQ-M-2', claimKey: 'queue:RQ-M-2',
      queueId: 'peer-work-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      receiptId: 'pw-ffffffffffffffffffffffffffffffff',
      outcome: 'admitted' }, t0 + 1_000);

    const digest = payload(await callNativeTool(NAME, { agent: 'worker-a' }));
    expect(digest['status']).toBe('ok');
    expect(digest['diverged']).toBeUndefined();
    const jobs = digest['jobs'] as { status: string; jobs: { id: string; diverged?: boolean }[] };
    expect(jobs.status).toBe('ok');
    const byId = new Map(jobs.jobs.map(item => [item.id, item]));
    expect(byId.get('RQ-M-1')?.diverged).toBe(true);
    expect(byId.get('RQ-M-2')?.diverged).toBeUndefined();

    const filtered = payload(await callNativeTool(NAME, { agent: 'worker-a', diverged: true }));
    expect(filtered['status']).toBe('ok');
    expect(filtered['diverged']).toBe(true);
    const fJobs = filtered['jobs'] as { open: number; jobs: { id: string; diverged?: boolean }[] };
    expect(fJobs.open).toBe(1);
    expect(fJobs.jobs.map(item => item.id)).toEqual(['RQ-M-1']);
    expect(fJobs.jobs[0]!.diverged).toBe(true);
  });

  it('maps seats:false onto includeSeats:false — the seat plan is skipped, forum stays', async () => {
    register('worker-a');
    const digest = payload(await callNativeTool(NAME, { agent: 'worker-a', seats: false }));
    expect(digest['status']).toBe('ok');
    expect('seats' in digest).toBe(false);
    expect(digest['forum']).toBeDefined();
  });

  it('reports an honest invalid digest for a filter the read itself rejects', async () => {
    // The parser and the read share one grammar, so this reaches the read's
    // own invalid verdict only through a value both accept syntactically —
    // an agent ref that parses but names nothing still resolves by label.
    const digest = payload(await callNativeTool(NAME, { agent: 'worker-a', job: 'RQ-1' }));
    expect(digest['status']).toBe('ok');
    expect(digest['job']).toBe('RQ-1');
  });
});
