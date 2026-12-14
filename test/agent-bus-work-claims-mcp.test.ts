/**
 * ashlr_agent_bus_work_claims: the durable per-envelope work-claim journal
 * read over the native MCP surface — the same `listBusWorkClaims`
 * projection `phm agents bus work claims` and the isolated fleet server's
 * `fleet_work_claims` serve, so an MCP-connected agent can answer "which
 * envelopes did I claim, and did each one finish" — live, completed and
 * expired rows the coordination claim list drops — with every journal
 * filter, without shelling out to `phm` or reaching for the isolated fleet
 * server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks and every malformed filter before any store read,
 * the KILL switch never gating a read, and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: envelopes land through
 * `appendBusInbox` and claims through `mutateBusWorkClaim`, the same
 * writes the work-claim verbs use, at the server-owned
 * `<ASHLR_HOME>/fleet` root `listBusWorkClaims` reads with no override.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root and Date.now is pinned so lease states are deterministic.
 * No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';

const NAME = 'ashlr_agent_bus_work_claims';
const NOW = 1_800_000_000_000;

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-work-claims-mcp-'));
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

/** Post one envelope received at `receivedAt` under the server-owned root. */
function post(id: string, receivedAt: number, ttl = 3_600_000): void {
  const res = appendBusInbox({ id, from: 'fake', to: 'shared', priority: 'P1', ttl, body: 'work' },
    { root: fleetRoot, now: () => receivedAt });
  expect(res.status).toBe('posted');
}
/** Post one routed envelope — explicit `from`/`to` labels — at `receivedAt`. */
function postRouted(id: string, from: string, to: string, receivedAt: number): void {
  const res = appendBusInbox({ id, from, to, priority: 'P1', ttl: 3_600_000, body: 'work' },
    { root: fleetRoot, now: () => receivedAt });
  expect(res.status).toBe('posted');
}
/** Acquire a claim at the pinned clock; returns the fencing token (never asserted into output). */
function acquire(id: string, owner: string, leaseMs = 60_000): string {
  const res = mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root: fleetRoot });
  expect(res.status).toBe('acquired');
  return res.token!;
}
function complete(id: string, token: string): void {
  expect(mutateBusWorkClaim({ action: 'complete', id, token, root: fleetRoot }).status).toBe('completed');
}
/**
 * Seed one journal row: post the envelope received at `receivedAt`, then
 * acquire at the pinned `NOW` so `leaseUntil = NOW + leaseMs`. `done`
 * settles it completed; `expired` acquires two minutes back so the lease
 * lapses before the read clock — the receipt must be older still, since
 * the acquire clock may not precede `receivedAt`.
 */
function seedClaim(id: string, owner: string,
  opts: { receivedAt?: number; leaseMs?: number; done?: boolean; expired?: boolean } = {}): void {
  post(id, opts.receivedAt ?? NOW - 5_000);
  if (opts.expired) {
    vi.mocked(Date.now).mockImplementation(() => NOW - 120_000);
    acquire(id, owner, opts.leaseMs ?? 60_000);
    vi.mocked(Date.now).mockImplementation(() => NOW);
    return;
  }
  const token = acquire(id, owner, opts.leaseMs ?? 60_000);
  if (opts.done) complete(id, token);
}

interface ClaimsPage {
  status?: string;
  source: string;
  claims: { id: string; owner: string; state: string; cursor: number; receivedAt: number;
    leaseUntil: number; completedAt: number | null;
    message?: { status: string; bodyKind?: string | null; claimKeys?: string[]; repo?: string } }[];
  matched?: number;
  omitted?: number;
  owner?: { ref: string; identity: string | null; registry: string };
  excludeOwner?: { ref: string; identity: string | null; registry: string };
  schemaVersion: number;
  snapshotKind: string;
  authority: string;
  generatedAt: string;
}

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result) as unknown as ClaimsPage;
};

/** Four rows covering live, completed and expired claims across two owners. */
function populatedClaims() {
  registerAgentIdentity({ handle: 'worker', aliases: ['lane-worker'] }, { root: fleetRoot });
  seedClaim('env-live-a', 'worker', { receivedAt: NOW - 30_000 });
  seedClaim('env-done', 'worker', { receivedAt: NOW - 20_000, done: true });
  seedClaim('env-live-b', 'agent:worker', { receivedAt: NOW - 10_000 });
  // Acquired two minutes back with a one-minute lease on a two-minute-old
  // receipt: leaseUntil sits a minute before the read clock — expired.
  seedClaim('env-exp', 'agent:other', { receivedAt: NOW - 130_000, expired: true });
}

describe('ashlr_agent_bus_work_claims registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        state: { type: 'string', enum: ['live', 'completed', 'expired'] },
        owner: { type: 'string' }, excludeOwner: { type: 'string' },
        id: { type: 'string' }, since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string' }, limit: { type: 'integer' },
        job: { type: 'string' }, key: { type: 'string' }, bodyKind: { type: 'string' },
        repo: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        to: { type: 'string' }, with: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
        thread: { type: 'string' }, inReplyTo: { type: 'string' },
        result: { type: 'string', enum: ['reserved', 'admitted', 'complete', 'failed'] },
        diverged: { type: 'boolean' },
        provider: { type: 'string', enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal',
          'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'] },
        status: { type: 'string', enum: ['queued', 'running', 'idle', 'rescheduled',
          'blocked', 'done', 'failed', 'terminated'] },
        tier: { type: 'string', enum: ['fast', 'mid', 'work', 'frontier'] },
        announcer: { type: 'string' }, excludeAnnouncer: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_work_claims argument gates', () => {
  it('refuses malformed states, labels, ids, needles, times and pages before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { state: 'bogus' }, { state: 'LIVE' }, { state: 1 }, { state: null },
      { owner: 'has space' }, { owner: '' }, { owner: 5 }, { owner: null },
      { excludeOwner: 'has space' }, { excludeOwner: '' }, { excludeOwner: 5 }, { excludeOwner: null },
      { id: 'has space' }, { id: '' }, { id: 'x'.repeat(129) }, { id: 5 }, { id: null },
      { since: 5 }, { since: 'bogus' }, { since: null }, { since: '' },
      { before: 5 }, { before: 'bogus' }, { before: null }, { before: '' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' }, { limit: null }, { limit: 1025 },
      { from: 'has space' }, { from: '' }, { from: 'x'.repeat(129) }, { from: 5 }, { from: null },
      { excludeFrom: 'has space' }, { excludeFrom: '' }, { excludeFrom: 5 }, { excludeFrom: null },
      { to: 'has space' }, { to: '' }, { to: 'x'.repeat(129) }, { to: 5 }, { to: null },
      { with: 'has space' }, { with: '' }, { with: 5 }, { with: null },
      // `with` binds the `to` ref into the pairwise exchange — with no
      // addressed agent there is no exchange for the peer to pair with.
      { with: 'peer' }, { with: 'peer', to: 'has space' },
      { channel: 'Bad Channel' }, { channel: 'has space' }, { channel: '' }, { channel: 5 }, { channel: null },
      { topic: 'has space' }, { topic: 'Bad Topic' }, { topic: '' }, { topic: 5 }, { topic: null },
      // `key` takes the wider v2 claim-key grammar — wider than the
      // printable routing-label bound `id`/`job`/`bodyKind` validate under.
      { key: 'bogus' }, { key: 'has space' }, { key: 'repo:bad' }, { key: '' }, { key: 5 }, { key: null },
      // `bodyKind` takes the same printable routing-label bound `id`/`job`
      // validate under — the kind discriminator is matched verbatim.
      { bodyKind: 'has space' }, { bodyKind: '' }, { bodyKind: 'x'.repeat(129) }, { bodyKind: 5 }, { bodyKind: null },
      // `repo` takes the owner/name slug grammar busWorkFeedRepoKey
      // validates every bus --repo under — normalized to the lowercase key.
      { repo: 'has space' }, { repo: 'noslash' }, { repo: 'a/b/c' }, { repo: '' }, { repo: 5 }, { repo: null },
      // `priority` is the closed P0..P3 band enum and `result` the closed
      // WORK_RESULT_OUTCOMES enum; `thread`/`inReplyTo` take the same
      // printable routing-label bound `id`/`job`/`bodyKind` validate under.
      { priority: 'P9' }, { priority: 'p1' }, { priority: '' }, { priority: 5 }, { priority: null },
      { result: 'bogus' }, { result: 'COMPLETE' }, { result: '' }, { result: 5 }, { result: null },
      { diverged: 'yes' }, { diverged: 1 }, { diverged: 0 }, { diverged: null }, { diverged: {} },
      // `provider`/`status`/`tier` are the cited feed job's closed-enum
      // attributes — PROVIDERS, WORK_STATUSES and WORK_TIERS, the same
      // vocabularies every sibling work read's feed-job filters take.
      { provider: 'bogus' }, { provider: 'Claude' }, { provider: '' }, { provider: 5 }, { provider: null },
      { status: 'bogus' }, { status: 'RUNNING' }, { status: '' }, { status: 5 }, { status: null },
      { tier: 'bogus' }, { tier: 'FRONTIER' }, { tier: '' }, { tier: 5 }, { tier: null },
      // `announcer`/`excludeAnnouncer` are the cited feed job's announcer
      // routing refs — the printable routing-label bound `id`/`job`
      // validate under, resolved through busWorkFeedOwnerMatcher inside
      // the shared read, never a closed enum.
      { announcer: 'has space' }, { announcer: '' }, { announcer: 'x'.repeat(129) },
      { announcer: 5 }, { announcer: null },
      { excludeAnnouncer: 'has space' }, { excludeAnnouncer: '' }, { excludeAnnouncer: 'x'.repeat(129) },
      { excludeAnnouncer: 5 }, { excludeAnnouncer: null },
      { thread: 'has space' }, { thread: '' }, { thread: 'x'.repeat(129) }, { thread: 5 }, { thread: null },
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { inReplyTo: 'x'.repeat(129) }, { inReplyTo: 5 }, { inReplyTo: null },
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

describe('ashlr_agent_bus_work_claims read', () => {
  it('reports a verified-empty journal on missing state — never an invented list', async () => {
    const page = await read({});
    expect(page['source']).toBe('missing');
    expect(page['claims']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists journaled claims newest-receivedAt first with computed lifecycle states', async () => {
    populatedClaims();
    const page = await read({});
    expect(page['source']).toBe('available');
    expect(page.claims.map(row => row.id)).toEqual(['env-live-b', 'env-done', 'env-live-a', 'env-exp']);
    expect(page.claims.map(row => row.state)).toEqual(['live', 'completed', 'live', 'expired']);
    expect(page.claims[0]).toMatchObject({ owner: 'agent:worker', cursor: expect.any(Number),
      receivedAt: NOW - 10_000, leaseUntil: NOW + 60_000, completedAt: null });
    expect(page.claims[1]!.completedAt).not.toBeNull();
    // The fencing token is a bearer capability: it never leaves the store.
    expect(JSON.stringify(page)).not.toMatch(/[a-f0-9]{64}/);
  });

  it('filters by lifecycle state and exact envelope id', async () => {
    populatedClaims();
    expect((await read({ state: 'live' })).claims.map(row => row.id).sort())
      .toEqual(['env-live-a', 'env-live-b']);
    expect((await read({ state: 'completed' })).claims.map(row => row.id)).toEqual(['env-done']);
    expect((await read({ state: 'expired' })).claims.map(row => row.id)).toEqual(['env-exp']);
    expect((await read({ id: 'env-live-a' })).claims)
      .toEqual([expect.objectContaining({ id: 'env-live-a', state: 'live' })]);
    expect((await read({ id: 'env-absent' })).claims).toEqual([]);
  });

  it('resolves owner and excludeOwner through the identity registry', async () => {
    populatedClaims();
    const workerId = stableAgentId('worker');
    for (const ref of ['worker', 'agent:worker', 'lane-worker', workerId]) {
      const page = await read({ owner: ref });
      expect(page.owner).toMatchObject({ ref, identity: workerId, registry: 'available' });
      expect(page.claims.map(row => row.owner).sort()).toEqual(['agent:worker', 'worker', 'worker']);
    }
    const others = await read({ excludeOwner: 'worker' });
    expect(others.excludeOwner).toMatchObject({ ref: 'worker', identity: workerId, registry: 'available' });
    expect(others.claims.map(row => row.id)).toEqual(['env-exp']);
    // An unresolvable ref keeps exact-label matching and says so.
    const labelOnly = await read({ owner: 'unregistered' });
    expect(labelOnly.owner).toMatchObject({ ref: 'unregistered', identity: null, registry: 'available' });
    expect(labelOnly.claims).toEqual([]);
  });

  it('applies the [since, before) window on receivedAt under the shared time grammar', async () => {
    populatedClaims();
    // receivedAt stamps: live-b -10s, done -20s, live-a -30s, exp -130s.
    const windowed = await read({ since: new Date(NOW - 25_000).toISOString(), before: new Date(NOW).toISOString() });
    expect(windowed.claims.map(row => row.id)).toEqual(['env-live-b', 'env-done']);
    const lower = await read({ since: '15s' });
    expect(lower.claims.map(row => row.id)).toEqual(['env-live-b']);
    const upper = await read({ before: '15s' });
    expect(upper.claims.map(row => row.id)).toEqual(['env-done', 'env-live-a', 'env-exp']);
  });

  it('searches the rendered row fields with contains and pages with limit', async () => {
    populatedClaims();
    const byId = await read({ contains: 'env-done' });
    expect(byId.claims.map(row => row.id)).toEqual(['env-done']);
    const byState = await read({ contains: 'expired' });
    expect(byState.claims.map(row => row.id)).toEqual(['env-exp']);
    const paged = await read({ limit: 2 });
    expect(paged.claims).toHaveLength(2);
    expect(paged.matched).toBe(4);
    expect(paged.omitted).toBe(2);
  });

  it('filters by the leased envelope\'s routing labels — from, to, exchange, channel and topic', async () => {
    registerAgentIdentity({ handle: 'planner', aliases: ['lane-planner'] }, { root: fleetRoot });
    registerAgentIdentity({ handle: 'ops' }, { root: fleetRoot });
    postRouted('env-from-planner', 'planner', 'agent:ops', NOW - 5_000);
    postRouted('env-room', 'fake', 'group:releases:deploys', NOW - 5_000);
    acquire('env-from-planner', 'worker');
    acquire('env-room', 'worker');
    // Sender refs resolve every label of one identity — handle and alias
    // name the same rows; excludeFrom inverts under the same rule.
    for (const ref of ['planner', 'lane-planner', 'agent:planner']) {
      expect((await read({ from: ref })).claims.map(row => row.id)).toEqual(['env-from-planner']);
    }
    expect((await read({ excludeFrom: 'planner' })).claims.map(row => row.id)).toEqual(['env-room']);
    // The recipient side matches the same identity labels; a group:
    // address resolves to no identity and never satisfies `to`.
    expect((await read({ to: 'ops' })).claims.map(row => row.id)).toEqual(['env-from-planner']);
    expect((await read({ to: 'ops', with: 'planner' })).claims.map(row => row.id)).toEqual(['env-from-planner']);
    // Channel and topic decide on the leased recipient's group: address.
    expect((await read({ channel: 'releases' })).claims.map(row => row.id)).toEqual(['env-room']);
    expect((await read({ topic: 'deploys' })).claims.map(row => row.id)).toEqual(['env-room']);
    expect((await read({ channel: 'releases', topic: 'deploys' })).claims.map(row => row.id)).toEqual(['env-room']);
    expect((await read({ channel: 'other' })).claims).toEqual([]);
  });

  it('filters by key on the leased body\'s declared claim keys', async () => {
    const posted = appendBusInbox({ id: 'env-key', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'job-key', title: 'Ship', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom', 'queue:lane-mcp'] } },
      { root: fleetRoot, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    acquire('env-key', 'worker');
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    // A repo: query overlaps the declared repo: key — the plain claim's
    // body names no provable keys and stays out.
    const byRepo = await read({ key: 'repo:ashlrai/phantom' });
    expect(byRepo.claims.map(row => row.id)).toEqual(['env-key']);
    expect(byRepo.claims[0]!.message).toMatchObject({ status: 'resolved',
      claimKeys: ['queue:lane-mcp', 'repo:ashlrai/phantom'] });
    const byQueue = await read({ key: 'queue:lane-mcp' });
    expect(byQueue.claims.map(row => row.id)).toEqual(['env-key']);
    // A well-formed key nothing declares is an honest empty match.
    expect((await read({ key: 'queue:absent' })).claims).toEqual([]);
  });

  it('filters by bodyKind on the leased body\'s kind discriminator', async () => {
    const posted = appendBusInbox({ id: 'env-note', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'note', thread: 't-mcp', text: 'ping' } },
      { root: fleetRoot, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    acquire('env-note', 'worker');
    // The plain claim's string body carries no discriminator and stays out.
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    const byKind = await read({ bodyKind: 'note' });
    expect(byKind.claims.map(row => row.id)).toEqual(['env-note']);
    expect(byKind.claims[0]!.message).toMatchObject({ status: 'resolved', bodyKind: 'note' });
    // Exact and case-sensitive: a kind nothing carries is an honest empty
    // match, and a case-differing needle never widens it.
    expect((await read({ bodyKind: 'work.post' })).claims).toEqual([]);
    expect((await read({ bodyKind: 'Note' })).claims).toEqual([]);
  });

  it('filters by priority, thread, inReplyTo and result on the leased envelope', async () => {
    const posted = (id: string, body: unknown, priority: 'P0' | 'P1' = 'P1'): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority,
        ttl: 3_600_000, body }, { root: fleetRoot, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      acquire(id, 'worker');
    };
    posted('env-p0', { kind: 'note', thread: 't-mcp', text: 'urgent' }, 'P0');
    posted('env-note', { kind: 'note', thread: 't-mcp', text: 'ping' });
    posted('env-reply', { kind: 'note', thread: 't-other', text: 'answer', inReplyTo: 'env-parent' });
    posted('env-result', { kind: 'work.result', jobId: 'job-mcp', claimKey: 'repo:ashlrai/phantom',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'complete' });
    // The plain claim's string body carries no thread, citation or outcome
    // and stays out of every content filter; --priority decides on the
    // leased envelope's own band.
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    expect((await read({ priority: 'P0' })).claims.map(row => row.id)).toEqual(['env-p0']);
    expect((await read({ thread: 't-mcp' })).claims.map(row => row.id).sort())
      .toEqual(['env-note', 'env-p0']);
    expect((await read({ thread: 't-absent' })).claims).toEqual([]);
    expect((await read({ inReplyTo: 'env-parent' })).claims.map(row => row.id)).toEqual(['env-reply']);
    expect((await read({ inReplyTo: 'env-par' })).claims).toEqual([]);
    expect((await read({ result: 'complete' })).claims.map(row => row.id)).toEqual(['env-result']);
    expect((await read({ result: 'failed' })).claims).toEqual([]);
    // The resolved message carries the evidence the filters matched.
    const page = await read({ id: 'env-reply' });
    expect(page.claims[0]!.message).toMatchObject({ status: 'resolved',
      inReplyTo: 'env-parent', thread: 't-other' });
  });

  it('filters by repo on the leased body\'s repo scope', async () => {
    const posted = appendBusInbox({ id: 'env-repo', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'job-repo', title: 'Ship',
        repo: 'AshlrAI/Phantom', claimKeys: ['queue:lane-mcp'] } },
      { root: fleetRoot, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    acquire('env-repo', 'worker');
    // The plain claim's string body names no repo and stays out.
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    // The own-slug leg matches case-insensitively — the arg normalizes to
    // the lowercase owner/name key before the read.
    for (const needle of ['ashlrai/phantom', 'AshlrAI/Phantom']) {
      const byRepo = await read({ repo: needle });
      expect(byRepo.claims.map(row => row.id)).toEqual(['env-repo']);
      expect(byRepo.claims[0]!.message).toMatchObject({ status: 'resolved', repo: 'AshlrAI/Phantom' });
    }
    // A well-formed slug nothing scopes to is an honest empty match.
    expect((await read({ repo: 'other/repo' })).claims).toEqual([]);
  });

  it('filters by diverged on the leased envelope\'s resolved job feed state', async () => {
    // RQ-DIV announces then reports a terminal result newer than the
    // announcement — the reconciliation verdict the sibling diverged
    // filters apply; RQ-OK never reported and the plain claim names no
    // job, so only the two RQ-DIV rows match.
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1',
        ttl: 3_600_000, body }, { root: fleetRoot, now: () => at });
    expect(append('env-post-div', post('RQ-DIV'), NOW - 30_000).status).toBe('posted');
    expect(append('env-result-div', { kind: 'work.result', jobId: 'RQ-DIV', claimKey: 'queue:RQ-DIV',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, NOW - 20_000).status).toBe('posted');
    expect(append('env-post-ok', post('RQ-OK'), NOW - 30_000).status).toBe('posted');
    for (const id of ['env-post-div', 'env-result-div', 'env-post-ok']) acquire(id, 'worker');
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    const page = await read({ diverged: true });
    expect(page.claims.map(row => row.id).sort()).toEqual(['env-post-div', 'env-result-div']);
    // The verdict composes with the citation filter under the same read.
    expect((await read({ diverged: true, job: 'RQ-DIV' })).claims.map(row => row.id).sort())
      .toEqual(['env-post-div', 'env-result-div']);
    expect((await read({ diverged: true, job: 'RQ-OK' })).claims).toEqual([]);
    // diverged:false parses but applies no filter — every retained row lists.
    expect((await read({ diverged: false })).claims).toHaveLength(4);
  });

  it('filters by provider, status and tier on the leased envelope\'s resolved job feed state', async () => {
    // RQ-CLAUDE announces for claude at frontier tier then moves to
    // running; RQ-DEVIN stays a queued devin mid-tier job; RQ-NODISP a
    // devin job announcing no dispatch spec declares no tier; the plain
    // claim names no job and stays out of every filter.
    const post = (jobId: string, provider: string, tier?: 'fast' | 'mid' | 'work' | 'frontier') => ({
      kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys: [`queue:${jobId}`], provider,
      ...(tier === undefined ? {} : { dispatch: { tier, scope: 's', acceptance: 'a' } }) });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1',
        ttl: 3_600_000, body }, { root: fleetRoot, now: () => at });
    expect(append('env-post-claude', post('RQ-CLAUDE', 'claude', 'frontier'), NOW - 40_000).status).toBe('posted');
    expect(append('env-status-claude', { kind: 'work.status', jobId: 'RQ-CLAUDE', status: 'running' },
      NOW - 35_000).status).toBe('posted');
    expect(append('env-post-devin', post('RQ-DEVIN', 'devin', 'mid'), NOW - 30_000).status).toBe('posted');
    expect(append('env-post-nodisp', post('RQ-NODISP', 'devin'), NOW - 25_000).status).toBe('posted');
    for (const id of ['env-post-claude', 'env-status-claude', 'env-post-devin', 'env-post-nodisp']) {
      acquire(id, 'worker');
    }
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    const ids = (page: ClaimsPage) => page.claims.map(row => row.id).sort();
    expect(ids(await read({ provider: 'claude' }))).toEqual(['env-post-claude', 'env-status-claude']);
    expect(ids(await read({ provider: 'devin' }))).toEqual(['env-post-devin', 'env-post-nodisp']);
    expect(ids(await read({ status: 'running' }))).toEqual(['env-post-claude', 'env-status-claude']);
    expect(ids(await read({ status: 'queued' }))).toEqual(['env-post-devin', 'env-post-nodisp']);
    expect(ids(await read({ tier: 'frontier' }))).toEqual(['env-post-claude', 'env-status-claude']);
    expect(ids(await read({ tier: 'mid' }))).toEqual(['env-post-devin']);
    // A job announcing no dispatch spec declares no tier — 'work' is an
    // honest empty, and the filters compose conjunctively with --job.
    expect((await read({ tier: 'work' })).claims).toEqual([]);
    expect(ids(await read({ provider: 'claude', status: 'running', tier: 'frontier' })))
      .toEqual(['env-post-claude', 'env-status-claude']);
    expect(ids(await read({ provider: 'devin', job: 'RQ-DEVIN' }))).toEqual(['env-post-devin']);
    expect((await read({ provider: 'claude', job: 'RQ-DEVIN' })).claims).toEqual([]);
    // Every retained row still lists without the filters.
    expect((await read({})).claims).toHaveLength(5);
  });

  it('filters by announcer and excludeAnnouncer on the leased envelope\'s resolved job feed state', async () => {
    // 'planner' announces RQ-PLAN and 'builder' announces RQ-BUILD — the
    // feed job's `owner` is the work.post sender, the job's announcer.
    // RQ-BUILD's status receipt must come from the same announcer or the
    // feed refuses it owner-mismatch; the orphan result and the plain
    // claim name no provable job and stay out of both filters.
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    const append = (id: string, from: string, body: unknown, at: number) =>
      appendBusInbox({ id, from, to: 'worker', priority: 'P1',
        ttl: 3_600_000, body }, { root: fleetRoot, now: () => at });
    expect(append('env-post-plan', 'planner', post('RQ-PLAN'), NOW - 40_000).status).toBe('posted');
    expect(append('env-post-build', 'builder', post('RQ-BUILD'), NOW - 35_000).status).toBe('posted');
    expect(append('env-status-build', 'builder', { kind: 'work.status', jobId: 'RQ-BUILD', status: 'running' },
      NOW - 30_000).status).toBe('posted');
    expect(append('env-result-orphan', 'planner', { kind: 'work.result', jobId: 'RQ-GONE',
      claimKey: 'queue:RQ-GONE', queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd', outcome: 'complete' }, NOW - 25_000).status).toBe('posted');
    for (const id of ['env-post-plan', 'env-post-build', 'env-status-build', 'env-result-orphan']) {
      acquire(id, 'worker');
    }
    seedClaim('env-plain', 'worker', { receivedAt: NOW - 4_000 });
    const ids = (page: ClaimsPage) => page.claims.map(row => row.id).sort();
    expect(ids(await read({ announcer: 'planner' }))).toEqual(['env-post-plan']);
    expect(ids(await read({ announcer: 'builder' }))).toEqual(['env-post-build', 'env-status-build']);
    // The exclusion keeps only rows whose cited job's announcer is a
    // provable ref OTHER than the excluded one — rows naming no provable
    // job satisfy neither verdict and stay out.
    expect(ids(await read({ excludeAnnouncer: 'planner' }))).toEqual(['env-post-build', 'env-status-build']);
    expect(ids(await read({ excludeAnnouncer: 'builder' }))).toEqual(['env-post-plan']);
    // The pair composes conjunctively with each other and the sibling
    // feed-job filters.
    expect(ids(await read({ announcer: 'builder', status: 'running' })))
      .toEqual(['env-post-build', 'env-status-build']);
    expect((await read({ announcer: 'builder', status: 'blocked' })).claims).toEqual([]);
    expect((await read({ announcer: 'builder', job: 'RQ-PLAN' })).claims).toEqual([]);
    expect((await read({ announcer: 'builder', excludeAnnouncer: 'builder' })).claims).toEqual([]);
    // Every retained row still lists without the filters.
    expect((await read({})).claims).toHaveLength(5);
  });

  it('keeps unavailable honest — a damaged journal never reads as an empty list', async () => {
    populatedClaims();
    mkdirSync(join(fleetRoot, 'bus-work-claims'), { recursive: true });
    writeFileSync(join(fleetRoot, 'bus-work-claims', 'claims.json'), 'invalid JSON');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['status']).toBe('unavailable');
    expect(page).not.toHaveProperty('claims');
  });
});
