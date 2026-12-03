/**
 * ashlr_agent_bus_work_write: the unified agent-bus work-feed write verbs
 * over the native MCP surface — the same `announceWork` /
 * `updateWorkStatus` cores the `agents bus work post` and
 * `agents bus work status` CLIs dispatch to, with the bus store, identity
 * registry, work feed, coordination table and wake queue all resolving
 * server-side under the stubbed ASHLR_HOME exactly as `phm` resolves them.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the per-op key allowlist, KILL refusal and the shared
 * secret scrub every native result passes — while `handleAgentBusWorkWriteTool`
 * is exercised directly for the announce/status lifecycle, because refused
 * and failed sends carry an `error` field that surfaces as an MCP call
 * error by design; the adapter result itself keeps the honest
 * `agent-bus.work-write.v1` receipt either way.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities register through registerAgentIdentity and the
 * feed is read back through readBusWorkFeed — the same projections the
 * CLI verbs write into. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusWorkWriteTool } from '../src/core/agents/bus-work-write-mcp.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readBusWorkFeed } from '../src/core/agents/bus-work-feed-read.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';

const NAME = 'ashlr_agent_bus_work_write';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-work-write-mcp-'));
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
  handleAgentBusWorkWriteTool(args) as Promise<Record<string, unknown>>;

function register(handle: string, runtime?: { cli: 'devin'; provider: 'devin' }) {
  expect(registerAgentIdentity(runtime === undefined ? { handle } : { handle, runtime }, { root: fleetRoot }).status)
    .toBe('created');
}

function feed() {
  const read = readBusWorkFeed({ root: fleetRoot });
  if (read.status !== 'ok') throw new Error(`feed ${read.status}`);
  return read.jobs;
}

const POST = { op: 'post', from: 'worker-a', job: 'RQ-W1', title: 'Write-tool job', repo: 'a/b',
  claimKeys: ['queue:RQ-W1', 'repo:a/b'] };

describe('ashlr_agent_bus_work_write registration', () => {
  it('is an append-class native tool with the post/status op enum', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: { op: { enum: ['post', 'status'] } },
    });
  });
});

describe('ashlr_agent_bus_work_write argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 7 }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets and clocks on every op', async () => {
    for (const op of ['post', 'status']) {
      for (const key of ['root', 'runsDir', 'waitMs', 'now', 'cwd']) {
        const result = await callNativeTool(NAME, { op, [key]: '/tmp/evil' });
        expect(result.isError, `${op} ${key}`).toBe(true);
      }
    }
  });

  it('refuses argument keys the op does not take', async () => {
    // status/detail belong to op status only.
    expect((await callNativeTool(NAME, { ...POST, status: 'done', detail: 'x' })).isError).toBe(true);
    // title/repo/claimKeys/provider/dispatch belong to op post only.
    for (const key of ['title', 'repo', 'claimKeys', 'provider', 'dispatch']) {
      const result = await callNativeTool(NAME, { op: 'status', from: 'worker-a', job: 'RQ-1', status: 'running', [key]: 'x' });
      expect(result.isError, `status ${key}`).toBe(true);
    }
  });

  it('requires the fields each op cannot default', async () => {
    expect((await callNativeTool(NAME, { op: 'post', from: 'worker-a' })).isError).toBe(true); // no job/title/repo
    expect((await callNativeTool(NAME, { op: 'post', from: 'worker-a', job: 'RQ-1', title: 't' })).isError).toBe(true); // no repo
    expect((await callNativeTool(NAME, { op: 'status', from: 'worker-a', job: 'RQ-1' })).isError).toBe(true); // no status
    expect((await callNativeTool(NAME, { op: 'post', job: 'RQ-1', title: 't', repo: 'a/b' })).isError).toBe(true); // no from, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'status', job: 'RQ-1', status: 'running' })).isError).toBe(true);
  });

  it('enforces the enum and shape rules the CLI flag lists enforce', async () => {
    expect((await callNativeTool(NAME, { ...POST, priority: 'P9' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, provider: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'status', from: 'worker-a', job: 'RQ-1', status: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, claimKeys: 'repo:a/b' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, claimKeys: ['not-a-key'] })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, claimKeys: ['repo:a/b', 7] })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, repo: 'no-slash' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, dispatch: { tier: 'work' } })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, dispatch: { tier: 'bogus', scope: 's', acceptance: 'a' } })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, dispatch: { tier: 'work', scope: 's', acceptance: 'a', extra: 1 } })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, wake: 'yes' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...POST, ttlMs: 1.5 })).isError).toBe(true);
  });

  it('is refused on every op while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      { ...POST, job: 'RQ-K1' },
      { op: 'status', from: 'worker-a', job: 'RQ-K1', status: 'running' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_work_write op post', () => {
  it('announces a work.post the feed projects, with from defaulting to PHM_AGENT_ID', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'worker-a');
    register('worker-a', { cli: 'devin', provider: 'devin' });
    const rest: Record<string, unknown> = { ...POST };
    delete rest['from'];
    const result = payload(await callNativeTool(NAME, rest));
    expect(result).toMatchObject({ schema: 'agent-bus.work-write.v1', op: 'post', status: 'posted', to: 'leaders' });
    expect(result['id']).toMatch(/^ab-/);
    expect(result['wake']).toBe('not-requested');
    expect(result['error']).toBeUndefined();

    const job = feed().find(candidate => candidate.id === 'RQ-W1');
    expect(job).toMatchObject({ id: 'RQ-W1', status: 'queued', owner: 'agent:worker-a', provider: 'devin' });
    expect(job!.claimKeys).toEqual(['queue:RQ-W1', 'repo:a/b']);
  });

  it('carries provider, dispatch, to, id, priority, ttlMs and wake through to the feed', async () => {
    register('worker-a');
    register('worker-b');
    const result = payload(await callNativeTool(NAME, {
      ...POST, job: 'RQ-W2', provider: 'claude', to: 'fleet-work', id: 'ww-post-2',
      priority: 'P1', ttlMs: 60_000, wake: true,
      dispatch: { tier: 'work', scope: 'src/**', acceptance: 'tests green' },
    }));
    expect(result).toMatchObject({ status: 'posted', to: 'fleet-work', wake: 'queued' });
    const job = feed().find(candidate => candidate.id === 'RQ-W2');
    expect(job).toMatchObject({ status: 'queued', provider: 'claude', dispatch: { tier: 'work' } });
  });

  it('refuses a live job-id conflict honestly, and a status retry dedupes on its stable id', async () => {
    register('worker-a', { cli: 'devin', provider: 'devin' });
    expect(await adapter({ ...POST, id: 'ww-stable-1' })).toMatchObject({ status: 'posted' });
    // The feed conflict check runs before the append, so an announce retry
    // reports the job as already shown — the same verdict the CLI gives.
    const retry = await adapter({ ...POST, id: 'ww-stable-1' });
    expect(retry).toMatchObject({ status: 'conflict', error: 'conflict' });

    const conflict = await adapter({ ...POST, job: 'RQ-W1', id: 'ww-other' });
    expect(conflict).toMatchObject({ status: 'conflict', error: 'conflict' });
    // The refused post never entered the feed: still exactly one RQ-W1 job.
    expect(feed().filter(job => job.id === 'RQ-W1')).toHaveLength(1);

    // work.status has no job-id conflict to hit first, so the stable id's
    // envelope dedupe is what a retry lands on — posted once, duplicate after.
    const status = { op: 'status', from: 'worker-a', job: 'RQ-W1', status: 'running', id: 'ww-st-1' };
    expect(await adapter(status)).toMatchObject({ status: 'posted' });
    const again = await adapter(status);
    expect(again).toMatchObject({ status: 'duplicate' });
    expect(again['error']).toBeUndefined();
    // A duplicate adds no cursor, so it never overwrites the recorded status.
    expect('statusRecorded' in again).toBe(false);
  });

  it('reports unknown-sender, invalid content and the dead-letter route honestly', async () => {
    register('worker-a', { cli: 'devin', provider: 'devin' });
    expect(await adapter({ ...POST, from: 'ghost' })).toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
    // A 300-char title is outside the v2 contract — an honest invalid send, not a call error.
    expect(await adapter({ ...POST, job: 'RQ-W3', title: 'x'.repeat(300) }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(await adapter({ ...POST, job: 'RQ-W4', to: 'bus.dead-letter' }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
    // No provider anywhere: no arg and no runtime on the sender identity.
    register('worker-c');
    expect(await adapter({ ...POST, from: 'worker-c', job: 'RQ-W5' }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
  });
});

describe('ashlr_agent_bus_work_write op status', () => {
  it('moves a feed-shown job through the honest status lifecycle', async () => {
    register('worker-a', { cli: 'devin', provider: 'devin' });
    expect(await adapter({ ...POST })).toMatchObject({ status: 'posted' });

    const running = await adapter({ op: 'status', from: 'worker-a', job: 'RQ-W1', status: 'running', detail: 'halfway' });
    expect(running).toMatchObject({ schema: 'agent-bus.work-write.v1', op: 'status', status: 'posted', statusRecorded: true });
    expect(feed().find(job => job.id === 'RQ-W1')).toMatchObject({ status: 'running' });

    const done = await adapter({ op: 'status', from: 'worker-a', job: 'RQ-W1', status: 'done' });
    expect(done).toMatchObject({ status: 'posted' });
    expect(done['claimHoldersWoken']).toBe(0);
    expect(done['claimHolders']).toBe(0);
    expect(feed().find(job => job.id === 'RQ-W1')).toMatchObject({ status: 'done' });
  });

  it('enforces the announcing-identity owner rule and the feed-shown job rule', async () => {
    register('worker-a', { cli: 'devin', provider: 'devin' });
    register('worker-b', { cli: 'devin', provider: 'devin' });
    expect(await adapter({ ...POST })).toMatchObject({ status: 'posted' });

    // Only the identity that announced the job may move it.
    expect(await adapter({ op: 'status', from: 'worker-b', job: 'RQ-W1', status: 'running' }))
      .toMatchObject({ status: 'refused', error: 'refused' });
    // A status naming a job the feed does not show is an honest invalid.
    expect(await adapter({ op: 'status', from: 'worker-a', job: 'RQ-GONE', status: 'running' }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(feed().find(job => job.id === 'RQ-W1')).toMatchObject({ status: 'queued' });
  });

  it('fans out claim-holder wake hints on a terminal status and honors wake:false', async () => {
    register('worker-a', { cli: 'devin', provider: 'devin' });
    register('worker-b', { cli: 'devin', provider: 'devin' });
    expect(await adapter({ ...POST })).toMatchObject({ status: 'posted' });
    // worker-b holds the job's queue: key in the shared coordination table.
    const now = Date.now();
    expect(acquireCoordination({ root: fleetRoot, origin: 'resource', key: 'queue:RQ-W1',
      owner: 'worker-b', leaseMs: 600_000, leaseUntil: now + 600_000,
      sourceId: 'ww-test', now, started: new Date(now).toISOString() }).status).toBe('acquired');

    const done = await adapter({ op: 'status', from: 'worker-a', job: 'RQ-W1', status: 'done' });
    expect(done).toMatchObject({ status: 'posted', claimHoldersWoken: 1, claimHolders: 1 });

    // A second terminal status with wake:false posts but skips the fan-out fields.
    const quiet = await adapter({ op: 'status', from: 'worker-a', job: 'RQ-W1', status: 'terminated', wake: false });
    expect(quiet).toMatchObject({ status: 'posted' });
    expect('claimHoldersWoken' in quiet).toBe(false);
    expect('claimHolders' in quiet).toBe(false);
  });
});
