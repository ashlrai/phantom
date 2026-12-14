/**
 * ashlr_agent_bus_work_feed: the fleet-wide bus v2 work-feed read over the
 * native MCP surface — the same `readBusWorkFeed` + `projectBusWorkFeedView`
 * + `sliceBusWorkFeedView` projection `phm fleet work-feed`,
 * `phm agents bus work feed`, `fleet_work_feed` and GET
 * /api/verse/agent-bus/work-feed serve. Where `ashlr_agent_bus_work` answers
 * "what is pending for me" and `ashlr_agent_bus_work_write` announces or
 * moves a job, this tool answers "what jobs exist across the feed" — the
 * fleet-wide list an MCP-connected agent could not read without shelling
 * out to `phm` or reaching for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store read,
 * and the shared secret scrub every native result passes — while the feed
 * itself runs against the hermetic ASHLR_HOME exactly as `phm` resolves it:
 * the bus store and registry roots stay server-owned and jobs are appended
 * through the same `appendBusInbox` the work-write path uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; work.post envelopes are appended through appendBusInbox.
 * No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_work_feed';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-work-feed-mcp-'));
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

function postJob(jobId: string, over: Record<string, unknown> = {}, to = 'leaders') {
  const envelope: BusEnvelope = {
    id: `post-${jobId}`, from: 'agent:planner', to, priority: 'P2', ttl: 120_000,
    body: {
      kind: 'work.post', jobId, title: `Work ${jobId}`, repo: 'ashlrai/phantom',
      claimKeys: ['repo:ashlrai/phantom'], provider: 'devin', ...over,
    },
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

function postStatus(jobId: string, status: string, cursor: number) {
  const envelope: BusEnvelope = {
    id: `status-${jobId}-${cursor}`, from: 'agent:planner', to: 'leaders', priority: 'P2', ttl: 120_000,
    body: { kind: 'work.status', jobId, status },
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

describe('ashlr_agent_bus_work_feed registration', () => {
  it('is a read-class native tool with the shared feed filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        claims: { type: 'boolean' },
        open: { type: 'boolean' },
        claimable: { type: 'boolean' },
        diverged: { type: 'boolean' },
        status: { enum: expect.arrayContaining(['queued', 'running', 'done']) },
        provider: { enum: expect.arrayContaining(['devin', 'claude']) },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        tier: { enum: expect.arrayContaining(['fast', 'frontier']) },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
      },
    });
    // Unlike ashlr_agent_bus_work, no argument is required — an unfiltered
    // feed page is a valid read.
    expect((tool!.inputSchema as { required?: string[] }).required).toBeUndefined();
  });
});

describe('ashlr_agent_bus_work_feed argument gates', () => {
  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filter values before any store read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
      { claims: 'yes' }, { open: 1 }, { claimable: null }, { diverged: 'yes' }, { diverged: 1 }, { diverged: null },
      { status: 'bogus' }, { status: 5 }, { provider: 'bogus' }, { tier: 'bogus' },
      { priority: 'P4' }, { priority: 'p0' }, { priority: '' }, { priority: 0 }, { priority: null },
      { result: 'bogus' }, { result: 'COMPLETE' },
      { job: 'has space' }, { job: '' }, { repo: 'no-slash' }, { repo: 'a/b/c' },
      { to: 'has space' }, { owner: 5 }, { excludeOwner: 'has space' }, { holder: 'has space' }, { holder: 5 },
      { since: 'not-a-time' }, { before: 'not-a-time' }, { contains: '' }, { contains: '   ' },
      { channel: 'Bad Name' }, { topic: 'Has Space' }, { id: 'has space' },
      { key: 'bogus' }, { key: 'has space' }, { key: 'repo:no-slash' }, { key: 5 }, { key: null },
      { with: 'has space' }, { with: 5 },
      // `with` is the pairwise exchange peer — it requires `to`.
      { with: 'agent:planner' }, { to: 'leaders', with: 'has space' },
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

describe('ashlr_agent_bus_work_feed read', () => {
  it('answers the fleet-wide job list with honest matched/omitted counts', async () => {
    postJob('RQ-1');
    postJob('RQ-2');
    postJob('RQ-3');

    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const feed = payload(result);
    expect(feed['status']).toBe('ok');
    expect(feed['matched']).toBe(3);
    expect(feed['omitted']).toBe(0);
    const jobs = feed['jobs'] as { id: string; status: string; repo: string; provider: string }[];
    expect(jobs).toHaveLength(3);
    expect(new Set(jobs.map(job => job.id))).toEqual(new Set(['RQ-1', 'RQ-2', 'RQ-3']));
    // Every job carries its announced provider/repo and a receipt citation.
    for (const job of jobs) {
      expect(job.provider).toBe('devin');
      expect(job.repo).toBe('ashlrai/phantom');
      expect(typeof (job as Record<string, unknown>)['postId']).toBe('string');
    }
  });

  it('pages newest-first under limit with the honest truncation pair', async () => {
    postJob('RQ-1');
    postJob('RQ-2');
    postJob('RQ-3');

    const feed = payload(await callNativeTool(NAME, { limit: 2 }));
    expect(feed['status']).toBe('ok');
    expect(feed['matched']).toBe(3);
    expect(feed['omitted']).toBe(1);
    expect((feed['jobs'] as unknown[])).toHaveLength(2);
  });

  it('narrows through the shared feed filters', async () => {
    postJob('RQ-done', {}, 'leaders');
    postJob('RQ-live', {}, 'leaders');
    postStatus('RQ-done', 'done', 1);

    const done = payload(await callNativeTool(NAME, { status: 'done' }));
    expect(done['status']).toBe('ok');
    expect(done['matched']).toBe(1);
    expect((done['jobs'] as { id: string }[]).map(job => job.id)).toEqual(['RQ-done']);

    const byJob = payload(await callNativeTool(NAME, { job: 'RQ-live' }));
    expect(byJob['matched']).toBe(1);
    expect((byJob['jobs'] as { id: string }[])[0]!.id).toBe('RQ-live');

    const byRepo = payload(await callNativeTool(NAME, { repo: 'AshlrAI/Phantom' }));
    expect(byRepo['matched']).toBe(2);
  });

  it('narrows through the claim-key overlap filter like every other bus read', async () => {
    postJob('RQ-repo', { claimKeys: ['repo:ashlrai/phantom'] });
    postJob('RQ-path', { claimKeys: ['path:ashlrai/phantom:src/**'] });
    postJob('RQ-queue', { claimKeys: ['queue:RQ-queue'] });
    postJob('RQ-other', { claimKeys: ['repo:ashlrai/other'] });

    // A repo: query matches repo: and path: declarations in that repo only.
    const byRepo = payload(await callNativeTool(NAME, { key: 'repo:ashlrai/phantom' }));
    expect(byRepo['matched']).toBe(2);
    expect((byRepo['jobs'] as { id: string }[]).map(job => job.id).sort()).toEqual(['RQ-path', 'RQ-repo']);
    // A path: query matches overlapping path globs plus the covering repo: claim.
    const byPath = payload(await callNativeTool(NAME, { key: 'path:ashlrai/phantom:src/core/**' }));
    expect(byPath['matched']).toBe(2);
    // queue:/pr: queries match same-kind keys only — other kinds never cross.
    const byQueue = payload(await callNativeTool(NAME, { key: 'queue:RQ-queue' }));
    expect(byQueue['matched']).toBe(1);
    expect((byQueue['jobs'] as { id: string }[])[0]!.id).toBe('RQ-queue');
    // A well-formed key nothing overlaps is an honest empty match.
    const none = payload(await callNativeTool(NAME, { key: 'repo:ghost/repo' }));
    expect(none['matched']).toBe(0);
    expect(none['jobs']).toEqual([]);
    // The filter composes with the others like every feed dimension.
    const both = payload(await callNativeTool(NAME, { key: 'repo:ashlrai/phantom', status: 'done' }));
    expect(both['matched']).toBe(0);
  });

  it('narrows through the announcement priority band like every other bus read', async () => {
    const urgent: BusEnvelope = {
      id: 'post-RQ-urgent', from: 'agent:planner', to: 'leaders', priority: 'P0', ttl: 120_000,
      body: { kind: 'work.post', jobId: 'RQ-urgent', title: 'Page the owner', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom'], provider: 'devin' },
    };
    expect(appendBusInbox(urgent, { root: fleetRoot }).status).toBe('posted');
    postJob('RQ-quiet');

    const feed = payload(await callNativeTool(NAME, { priority: 'P0' }));
    expect(feed['status']).toBe('ok');
    expect(feed['matched']).toBe(1);
    expect((feed['jobs'] as { id: string; priority?: string }[]))
      .toEqual([expect.objectContaining({ id: 'RQ-urgent', priority: 'P0' })]);
    // P2 keeps only the default-band post; a band nothing announced is honest empty.
    expect((payload(await callNativeTool(NAME, { priority: 'P2' }))['jobs'] as { id: string }[])
      .map(job => job.id)).toEqual(['RQ-quiet']);
    expect(payload(await callNativeTool(NAME, { priority: 'P3' }))['matched']).toBe(0);
  });

  it('joins live coordination holds only when a hold flag asks for it', async () => {
    postJob('RQ-1');

    const plain = payload(await callNativeTool(NAME, {}));
    expect(plain['status']).toBe('ok');
    expect('claims' in plain).toBe(false);

    const joined = payload(await callNativeTool(NAME, { claims: true }));
    expect(joined['status']).toBe('ok');
    // No coordination table exists in this fixture — the join reports the
    // honest verified-empty 'missing' source with no holds, never an
    // invented 'available' claim list.
    expect(joined['claims']).toMatchObject({ source: 'missing', holds: [] });
  });

  it('filters to jobs whose newest work.result diverges, needing no claims join', async () => {
    const at = 1_800_000_000_000;
    const append = (envelope: BusEnvelope, when: number) =>
      expect(appendBusInbox(envelope, { root: fleetRoot, now: () => when }).status).toBe('posted');
    const post = (id: string, jobId: string, when: number) => append({
      id, from: 'agent:planner', to: 'leaders', priority: 'P2', ttl: 120_000,
      body: { kind: 'work.post', jobId, title: `Work ${jobId}`, repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom'], provider: 'devin' },
    }, when);
    const result = (id: string, jobId: string, outcome: string, when: number) => append({
      id, from: 'agent:worker', to: 'leaders', priority: 'P2', ttl: 120_000,
      body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome },
    }, when);
    const status = (id: string, jobId: string, value: string, when: number) => append({
      id, from: 'agent:planner', to: 'leaders', priority: 'P2', ttl: 120_000,
      body: { kind: 'work.status', jobId, status: value },
    }, when);
    // RQ-diverged: a complete report lands after the post with no status move.
    post('p-div', 'RQ-diverged', at);
    result('r-div', 'RQ-diverged', 'complete', at + 2_000);
    // RQ-reflected: the running status lands after the report — reconciled.
    post('p-ref', 'RQ-reflected', at);
    result('r-ref', 'RQ-reflected', 'complete', at + 1_000);
    status('s-ref', 'RQ-reflected', 'running', at + 2_000);
    // RQ-plain: no result at all — nothing to diverge.
    post('p-plain', 'RQ-plain', at);

    const feed = payload(await callNativeTool(NAME, { diverged: true }));
    expect(feed['status']).toBe('ok');
    expect(feed['matched']).toBe(1);
    expect((feed['jobs'] as { id: string }[]).map(job => job.id)).toEqual(['RQ-diverged']);
    // The verdict reads the job's own citations — no claims join is attached.
    expect('claims' in feed).toBe(false);
    // Composes with the other filters; an honest empty page when nothing diverges.
    const none = payload(await callNativeTool(NAME, { diverged: true, job: 'RQ-plain' }));
    expect(none['status']).toBe('ok');
    expect(none['matched']).toBe(0);
    expect(none['jobs']).toEqual([]);
  });

  it('reports an honest empty feed when nothing is announced', async () => {
    const feed = payload(await callNativeTool(NAME, {}));
    expect(feed['status']).toBe('ok');
    expect(feed['jobs']).toEqual([]);
    expect(feed['matched']).toBe(0);
    expect(feed['omitted']).toBe(0);
  });
});
