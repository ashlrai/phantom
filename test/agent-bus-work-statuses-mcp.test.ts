/**
 * ashlr_agent_bus_work_statuses: the durable per-job work-status registry
 * read over the native MCP surface — the same `listBusWorkStatuses`
 * projection `phm agents bus work statuses` and the isolated fleet
 * server's `fleet_work_statuses` serve, so an MCP-connected agent can
 * answer "what status did job X last report" after the feed's retained
 * envelopes roll off — the coordination `statuses` table `setWorkStatus`
 * upserts survives feed retention where the receipts do not — with every
 * registry filter, without shelling out to `phm` or reaching for the
 * isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks and every malformed filter before any store read,
 * the KILL switch never gating a read, and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: rows land through
 * `setWorkStatus`, the same write an accepted `work.status` post runs,
 * at the server-owned `<ASHLR_HOME>/fleet` root `listBusWorkStatuses`
 * reads with no override.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root and Date.now is pinned so ordering is deterministic.
 * No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { acquireCoordination, setWorkStatus } from '../src/core/agents/claim-store.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import type { WorkResultOutcome } from '../src/core/agents/bus-v2-schema.js';

const NAME = 'ashlr_agent_bus_work_statuses';
const NOW = 1_800_000_000_000;

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-work-statuses-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Record one registry row at the pinned clock through the same write a work.status send runs. */
function record(jobId: string, over: Partial<Parameters<typeof setWorkStatus>[0]> = {}): void {
  const res = setWorkStatus({ root: fleetRoot, jobId, owner: 'dot-main', provider: 'devin',
    repo: 'ashlrai/phantom', claimKeys: [`queue:${jobId}`], status: 'running', updatedAt: NOW, ...over });
  expect(res.status).toBe('acquired');
}

let resultSeq = 0;
/** Append one retained `work.result` receipt at a controlled receivedAt into the server-owned fleet root. */
function workResult(jobId: string, outcome: WorkResultOutcome, receivedAt: number): void {
  const envelope: BusEnvelope = {
    id: `result-${++resultSeq}`, from: 'agent:worker', to: 'leaders', priority: 'P2', ttl: 600_000,
    body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
      queueId: 'peer-work-0123456789abcdef0123456789abcdef',
      receiptId: 'pw-0123456789abcdef0123456789abcdef', outcome },
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => receivedAt }).status).toBe('posted');
}

let postSeq = 0;
/** Append one retained `work.post` announcement into the server-owned fleet root — the feed job the announcement-scoped filters match the row's job id against. */
function workPost(jobId: string, body: Record<string, unknown> = {},
    envelope: Record<string, unknown> = {}): string {
  const id = `post-${++postSeq}`;
  const appended = {
    id, from: 'agent:announcer', to: 'agent:worker', priority: 'P2', ttl: 600_000,
    body: { kind: 'work.post', jobId, title: `Job ${jobId}`, repo: 'ashlrai/phantom',
      claimKeys: [`queue:${jobId}`], provider: 'devin', ...body },
    ...envelope,
  } as BusEnvelope;
  expect(appendBusInbox(appended, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
  return id;
}

interface StatusesPage {
  status?: string;
  source: string;
  statuses: { jobId: string; owner: string; provider: string; repo: string;
    claimKeys: string[]; status: string; updatedAt: number;
    freeKeys?: string[] | null; heldKeys?: string[] | null; claimable?: boolean | null;
    result?: { id: string; from: string; outcome: string; reason?: string; receivedAt: number };
    diverged?: true }[];
  claims?: { source: string; holds: { jobId: string; claimKey: string; owner: string;
    leaseUntil: number; origin: string; sourceId: string }[]; truncated: boolean };
  results?: { source: string; skipped: number };
  feed?: { skipped: number };
  matched?: number;
  omitted?: number;
  owner?: { ref: string; identity: string | null; registry: string };
  excludeOwner?: { ref: string; identity: string | null; registry: string };
  holder?: { ref: string; identity: string | null; registry: string };
  schemaVersion: number;
  snapshotKind: string;
  authority: string;
  generatedAt: string;
}

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result) as unknown as StatusesPage;
};

/** Four rows covering several statuses, owners and repos. */
function populatedStatuses() {
  registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root: fleetRoot });
  record('RQ-NEW', { updatedAt: NOW, status: 'running' });
  record('RQ-MID', { updatedAt: NOW - 30_000, status: 'blocked', owner: 'agent:atlas' });
  record('RQ-OLD', { updatedAt: NOW - 60_000, status: 'done', owner: 'lane-atlas',
    provider: 'claude', repo: 'ashlrai/other', claimKeys: ['queue:RQ-OLD', 'path:ashlrai/other:src/**'] });
  record('RQ-DONE', { updatedAt: NOW - 90_000, status: 'terminated', owner: 'unregistered' });
}

describe('ashlr_agent_bus_work_statuses registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        job: { type: 'string' }, owner: { type: 'string' }, excludeOwner: { type: 'string' },
        holder: { type: 'string' },
        status: { type: 'string' }, provider: { type: 'string' }, repo: { type: 'string' },
        key: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string' }, claims: { type: 'boolean' },
        open: { type: 'boolean' }, claimable: { type: 'boolean' },
        result: { type: 'string' }, diverged: { type: 'boolean' },
        to: { type: 'string' }, with: { type: 'string' },
        priority: { type: 'string' }, tier: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' }, id: { type: 'string' },
        limit: { type: 'integer' },
      },
    });
  });
});

describe('ashlr_agent_bus_work_statuses argument gates', () => {
  it('refuses malformed jobs, labels, statuses, repos, needles, times and pages before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { job: 'has space' }, { job: '' }, { job: 5 }, { job: null },
      { owner: 'has space' }, { owner: '' }, { owner: 5 }, { owner: null },
      { excludeOwner: 'has space' }, { excludeOwner: '' }, { excludeOwner: 5 }, { excludeOwner: null },
      { holder: 'has space' }, { holder: '' }, { holder: 5 }, { holder: null },
      { status: 'bogus' }, { status: 'RUNNING' }, { status: 1 }, { status: null },
      { provider: 'bogus' }, { provider: 'Devin' }, { provider: 5 }, { provider: null },
      { repo: 'not a slug' }, { repo: 'has space/x' }, { repo: 5 }, { repo: null },
      { key: 'not a key' }, { key: 'repo:bad' }, { key: '' }, { key: 5 }, { key: null },
      { since: 5 }, { since: 'bogus' }, { since: null }, { since: '' },
      { before: 5 }, { before: 'bogus' }, { before: null }, { before: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { claims: 'yes' }, { claims: 1 }, { claims: 0 }, { claims: null }, { claims: {} },
      { open: 'yes' }, { open: 1 }, { open: 0 }, { open: null }, { open: {} },
      { claimable: 'yes' }, { claimable: 1 }, { claimable: 0 }, { claimable: null }, { claimable: {} },
      { result: 'bogus' }, { result: 'COMPLETE' }, { result: 5 }, { result: null }, { result: {} },
      { diverged: 'yes' }, { diverged: 1 }, { diverged: 0 }, { diverged: null }, { diverged: {} },
      { to: 'has space' }, { to: '' }, { to: 5 }, { to: null },
      { with: 'has space' }, { with: '' }, { with: 5 }, { with: null },
      { with: 'agent:peer' }, // --with without --to is refused like every bus --with read
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 }, { priority: null },
      { tier: 'bogus' }, { tier: 'standard' }, { tier: 1 }, { tier: null },
      { channel: 'Bad Room' }, { channel: '' }, { channel: 5 }, { channel: null },
      { topic: 'Bad Topic' }, { topic: '' }, { topic: 5 }, { topic: null },
      { id: 'has space' }, { id: '' }, { id: 5 }, { id: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' }, { limit: null }, { limit: 513 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'fleetRoot', 'agent', 'extra', 'op']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({});
    expect(page['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_work_statuses read', () => {
  it('reports a verified-empty registry on missing state — never an invented list', async () => {
    const page = await read({});
    expect(page['source']).toBe('missing');
    expect(page['statuses']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists recorded statuses newest-updatedAt first — one row per job id', async () => {
    populatedStatuses();
    const page = await read({});
    expect(page['source']).toBe('available');
    expect(page.statuses.map(row => row.jobId)).toEqual(['RQ-NEW', 'RQ-MID', 'RQ-OLD', 'RQ-DONE']);
    expect(page.statuses[0]).toMatchObject({ jobId: 'RQ-NEW', owner: 'dot-main', provider: 'devin',
      repo: 'ashlrai/phantom', status: 'running', updatedAt: NOW, claimKeys: ['queue:RQ-NEW'] });
    // Every registry field is structured — the free-text status detail never leaves the store.
    expect(Object.keys(page.statuses[0]!).sort())
      .toEqual(['claimKeys', 'jobId', 'owner', 'provider', 'repo', 'status', 'updatedAt']);
  });

  it('keeps one row per job id — a reposted status upserts the recorded row', async () => {
    record('RQ-1', { status: 'queued', updatedAt: NOW - 10_000 });
    record('RQ-1', { status: 'running', updatedAt: NOW, owner: 'other-seat' });
    const page = await read({ job: 'RQ-1' });
    expect(page.statuses).toEqual([expect.objectContaining({ jobId: 'RQ-1', status: 'running',
      owner: 'other-seat', updatedAt: NOW })]);
  });

  it('filters by job, status and repo', async () => {
    populatedStatuses();
    expect((await read({ job: 'RQ-MID' })).statuses.map(row => row.jobId)).toEqual(['RQ-MID']);
    expect((await read({ job: 'RQ-ABSENT' })).statuses).toEqual([]);
    expect((await read({ status: 'done' })).statuses.map(row => row.jobId)).toEqual(['RQ-OLD']);
    expect((await read({ status: 'terminated' })).statuses.map(row => row.jobId)).toEqual(['RQ-DONE']);
    // repo normalizes to the lowercase owner/name slug — RQ-OLD's ashlr/other row only.
    expect((await read({ repo: 'AshlrAI/Other' })).statuses.map(row => row.jobId)).toEqual(['RQ-OLD']);
    expect((await read({ repo: 'ashlrai/phantom' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-NEW', 'RQ-MID', 'RQ-DONE']);
  });

  it('filters by key claim-key overlap under the claimKeysOverlap verdict', async () => {
    record('RQ-SCOPE', { claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**'],
      updatedAt: NOW - 10_000 });
    record('RQ-QUEUE', { claimKeys: ['queue:RQ-QUEUE'], updatedAt: NOW });
    // repo: matches repo:/path: declarations in that repo.
    expect((await read({ key: 'repo:ashlrai/phantom' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-SCOPE']);
    // path: matches overlapping path globs plus the covering whole-repo claim.
    expect((await read({ key: 'path:ashlrai/phantom:src/core/**' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-SCOPE']);
    // queue: matches same-kind keys only; a well-formed miss is an honest empty page.
    expect((await read({ key: 'queue:RQ-QUEUE' })).statuses.map(row => row.jobId)).toEqual(['RQ-QUEUE']);
    expect((await read({ key: 'pr:ashlrai/phantom#7' })).statuses).toEqual([]);
  });

  it('filters by provider under the same PROVIDERS enum the work feed shares', async () => {
    populatedStatuses();
    // RQ-OLD is the only claude row; the rest record devin.
    expect((await read({ provider: 'claude' })).statuses.map(row => row.jobId)).toEqual(['RQ-OLD']);
    expect((await read({ provider: 'devin' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-NEW', 'RQ-MID', 'RQ-DONE']);
    // Provider composes with the other filters like every bus read's args do.
    expect((await read({ provider: 'devin', status: 'blocked' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-MID']);
  });

  it('resolves owner and excludeOwner through the identity registry', async () => {
    populatedStatuses();
    const atlasId = stableAgentId('atlas');
    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const page = await read({ owner: ref });
      expect(page.owner).toMatchObject({ ref, identity: atlasId, registry: 'available' });
      expect(page.statuses.map(row => row.jobId).sort()).toEqual(['RQ-MID', 'RQ-OLD']);
    }
    const others = await read({ excludeOwner: 'atlas' });
    expect(others.excludeOwner).toMatchObject({ ref: 'atlas', identity: atlasId, registry: 'available' });
    expect(others.statuses.map(row => row.jobId).sort()).toEqual(['RQ-DONE', 'RQ-NEW']);
    // An unresolvable ref keeps exact-label matching and says so.
    const labelOnly = await read({ owner: 'unregistered' });
    expect(labelOnly.owner).toMatchObject({ ref: 'unregistered', identity: null, registry: 'available' });
    expect(labelOnly.statuses.map(row => row.jobId)).toEqual(['RQ-DONE']);
  });

  it('applies the [since, before) window on updatedAt under the shared time grammar', async () => {
    populatedStatuses();
    // updatedAt stamps: NEW NOW, MID -30s, OLD -60s, DONE -90s.
    const windowed = await read({ since: new Date(NOW - 45_000).toISOString(), before: new Date(NOW).toISOString() });
    expect(windowed.statuses.map(row => row.jobId)).toEqual(['RQ-MID']);
    const lower = await read({ since: '45s' });
    expect(lower.statuses.map(row => row.jobId)).toEqual(['RQ-NEW', 'RQ-MID']);
    const upper = await read({ before: '45s' });
    expect(upper.statuses.map(row => row.jobId)).toEqual(['RQ-OLD', 'RQ-DONE']);
  });

  it('searches the rendered row fields with contains and pages with limit', async () => {
    populatedStatuses();
    const byJob = await read({ contains: 'RQ-OLD' });
    expect(byJob.statuses.map(row => row.jobId)).toEqual(['RQ-OLD']);
    const byStatus = await read({ contains: 'terminated' });
    expect(byStatus.statuses.map(row => row.jobId)).toEqual(['RQ-DONE']);
    const byKey = await read({ contains: 'src/**' });
    expect(byKey.statuses.map(row => row.jobId)).toEqual(['RQ-OLD']);
    const paged = await read({ limit: 2 });
    expect(paged.statuses).toHaveLength(2);
    expect(paged.matched).toBe(4);
    expect(paged.omitted).toBe(2);
  });

  it('joins live coordination holds under claims and annotates open rows only', async () => {
    record('RQ-OPEN', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    record('RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    const claim = { root: fleetRoot, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    const page = await read({ claims: true });
    expect(page['claims']).toMatchObject({ source: 'available', truncated: false });
    const holds = (page['claims'] as { holds: unknown[] }).holds;
    expect(holds).toHaveLength(2);
    const open = page.statuses.find(row => row.jobId === 'RQ-OPEN');
    expect(open).toMatchObject({ claimable: false, heldKeys: ['repo:fake/repo'], freeKeys: [] });
    const done = page.statuses.find(row => row.jobId === 'RQ-DONE');
    expect(done).not.toHaveProperty('claimable');
    // claims:false is the same as absent — no join fields anywhere.
    const plain = await read({ claims: false });
    expect(plain).not.toHaveProperty('claims');
    expect(plain.statuses.every(row => !('claimable' in row))).toBe(true);
  });

  it('filters open candidates and provably-claimable rows under the feed rules', async () => {
    record('RQ-HELD', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 40_000 });
    record('RQ-FREE', { status: 'rescheduled', claimKeys: ['repo:fake/repo', 'queue:RQ-FREE'], updatedAt: NOW - 30_000 });
    record('RQ-DONE', { status: 'done', claimKeys: ['queue:RQ-DONE'], updatedAt: NOW - 20_000 });
    record('RQ-NOKEY', { status: 'queued', claimKeys: [], updatedAt: NOW - 10_000 });
    const claim = { root: fleetRoot, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    // open keeps queued/rescheduled rows still declaring claim scope whose
    // every declared key is not provably held — RQ-HELD drops (its only key is
    // held), RQ-FREE stays (queue:RQ-FREE is free), non-open and keyless rows drop.
    const open = await read({ open: true });
    expect(open.statuses.map(row => row.jobId)).toEqual(['RQ-FREE']);
    expect(open.claims).toMatchObject({ source: 'available' });
    // claimable keeps only rows whose claimable verdict is provably true.
    const claimable = await read({ claimable: true });
    expect(claimable.statuses.map(row => row.jobId)).toEqual(['RQ-FREE']);
    expect(claimable.statuses[0]).toMatchObject({ claimable: true, heldKeys: ['repo:fake/repo'],
      freeKeys: ['queue:RQ-FREE'] });
    // Both imply the claims join and compose with the other filters.
    const both = await read({ open: true, claimable: true, limit: 1 });
    expect(both).toMatchObject({ matched: 1, omitted: 0 });
    expect((await read({ open: true, status: 'done' })).statuses).toEqual([]);
    // false is the same as absent — the unfiltered read lists every row.
    const plain = await read({ open: false, claimable: false });
    expect(plain.statuses).toHaveLength(4);
    expect(plain.statuses.every(row => !('claimable' in row))).toBe(true);
  });

  it('filters by holder over the implied claims join and reports the resolution', async () => {
    record('RQ-OPEN', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    record('RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    record('RQ-FREE', { status: 'queued', claimKeys: ['queue:RQ-FREE'], updatedAt: NOW - 20_000 });
    const claim = { root: fleetRoot, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    // holder implies the claims join — the feed's holder answer on the
    // durable registry: only rows the holder's live lease blocks list.
    const page = await read({ holder: 'fake-holder' });
    expect(page.holder).toMatchObject({ ref: 'fake-holder', identity: null, registry: 'missing' });
    expect(page['claims']).toMatchObject({ source: 'available', truncated: false });
    expect(page.statuses.map(row => row.jobId)).toEqual(['RQ-OPEN', 'RQ-DONE']);
    const holds = (page['claims'] as { holds: { jobId: string; owner: string }[] }).holds;
    expect(holds).toHaveLength(2);
    expect(holds.every(hold => hold.owner === 'fake-holder')).toBe(true);
    // A holder nothing leases is an honest empty page; the filter composes.
    expect((await read({ holder: 'nobody' })).statuses).toEqual([]);
    expect((await read({ holder: 'fake-holder', status: 'done' })).statuses.map(row => row.jobId))
      .toEqual(['RQ-DONE']);
  });

  it('joins retained work.result citations under result/diverged like the CLI read', async () => {
    record('RQ-DIVERGED', { status: 'running', updatedAt: NOW - 50_000 });
    workResult('RQ-DIVERGED', 'complete', NOW - 10_000);
    record('RQ-DONE', { status: 'done', updatedAt: NOW - 50_000 });
    workResult('RQ-DONE', 'failed', NOW - 10_000);
    record('RQ-SILENT', { status: 'running', updatedAt: NOW - 50_000 });

    const diverged = await read({ diverged: true });
    expect(diverged.statuses.map(row => row.jobId)).toEqual(['RQ-DIVERGED']);
    expect(diverged.statuses[0]).toMatchObject({ diverged: true,
      result: { outcome: 'complete', receivedAt: NOW - 10_000, from: 'agent:worker' } });
    expect(diverged['results']).toMatchObject({ source: 'available', skipped: 0 });

    const failed = await read({ result: 'failed' });
    expect(failed.statuses.map(row => row.jobId)).toEqual(['RQ-DONE']);
    expect(failed.statuses[0]).toMatchObject({ result: { outcome: 'failed' } });
    expect(failed.statuses[0]).not.toHaveProperty('diverged');
    // A well-formed outcome nothing reported is an honest empty page.
    expect((await read({ result: 'admitted' })).statuses).toEqual([]);
    // The filters compose with the rest of the grammar.
    expect((await read({ diverged: true, status: 'done' })).statuses).toEqual([]);
  });

  it('filters by announcement evidence through the retained feed join like the CLI read', async () => {
    record('RQ-DM', { status: 'running', updatedAt: NOW - 40_000 });
    record('RQ-ROOM', { status: 'queued', updatedAt: NOW - 30_000 });
    record('RQ-FORGOTTEN', { status: 'running', updatedAt: NOW });
    const dmPost = workPost('RQ-DM', {}, { to: 'agent:worker', priority: 'P0' });
    workPost('RQ-ROOM',
      { dispatch: { tier: 'work', scope: 'the scope', acceptance: 'the check' } },
      { to: 'group:release:general' });
    // RQ-FORGOTTEN keeps a registry row but its announcement already rolled
    // off the retained store — it can never prove an announcement match.

    const addressed = await read({ to: 'agent:worker' });
    expect(addressed.statuses.map(row => row.jobId)).toEqual(['RQ-DM']);
    expect(addressed['feed']).toMatchObject({ skipped: 0 });
    const exchange = await read({ to: 'agent:worker', with: 'agent:announcer' });
    expect(exchange.statuses.map(row => row.jobId)).toEqual(['RQ-DM']);
    expect((await read({ priority: 'P0' })).statuses.map(row => row.jobId)).toEqual(['RQ-DM']);
    expect((await read({ tier: 'work' })).statuses.map(row => row.jobId)).toEqual(['RQ-ROOM']);
    expect((await read({ channel: 'release' })).statuses.map(row => row.jobId)).toEqual(['RQ-ROOM']);
    expect((await read({ topic: 'general' })).statuses.map(row => row.jobId)).toEqual(['RQ-ROOM']);
    expect((await read({ id: dmPost })).statuses.map(row => row.jobId)).toEqual(['RQ-DM']);
    // The filters compose and page honestly; without one the feed join never runs.
    expect((await read({ to: 'agent:worker', status: 'done' })).statuses).toEqual([]);
    expect((await read({}))).not.toHaveProperty('feed');
  });

  it('keeps unavailable honest — a damaged registry never reads as an empty list', async () => {
    populatedStatuses();
    mkdirSync(join(fleetRoot, 'coordination'), { recursive: true });
    writeFileSync(join(fleetRoot, 'coordination', 'claims.json'), 'invalid JSON');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['status']).toBe('unavailable');
    expect(page).not.toHaveProperty('statuses');
  });
});
