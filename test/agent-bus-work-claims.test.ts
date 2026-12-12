import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBusWorkClaims } from '../src/core/agents/bus-work-claims-list.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

const dirs: string[] = [];
let now = NOW;
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
beforeEach(() => {
  now = NOW;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Post one bus envelope received at `receivedAt`; returns nothing. */
function post(root: string, id: string, receivedAt: number, ttl = 3_600_000): void {
  const res = appendBusInbox({ id, from: 'fake', to: 'shared', priority: 'P1', ttl, body: 'work' },
    { root, now: () => receivedAt });
  expect(res.status).toBe('posted');
}
/** Acquire a claim on `id` at the current mocked `now`; returns the fencing token. */
function acquire(root: string, id: string, owner: string, leaseMs = 60_000): string {
  const res = mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root });
  expect(res.status).toBe('acquired');
  return res.token!;
}
function complete(root: string, id: string, token: string): void {
  expect(mutateBusWorkClaim({ action: 'complete', id, token, root }).status).toBe('completed');
}
/**
 * Seed one claim: post the envelope received at `receivedAt`, then acquire at
 * mock-time `at` so `leaseUntil = at + leaseMs`. `done` settles it completed.
 * The acquire clock must not precede the receipt's receivedAt.
 */
function seedClaim(root: string, id: string, owner: string,
  opts: { receivedAt: number; at?: number; leaseMs?: number; done?: boolean } = { receivedAt: NOW }): string {
  post(root, id, opts.receivedAt);
  now = opts.at ?? NOW;
  const token = acquire(root, id, owner, opts.leaseMs ?? 60_000);
  if (opts.done) complete(root, id, token);
  now = NOW;
  return token;
}
/** Narrow an ok result to its claim rows; any other status is a test failure. */
function claimsOf(result: ReturnType<typeof listBusWorkClaims>) {
  if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
  return result.claims;
}
/** A four-row fixture covering live, completed and expired claims. */
function seedFixture(root: string): void {
  seedClaim(root, 'msg-live-a', 'worker-a', { receivedAt: NOW - 30_000 });
  seedClaim(root, 'msg-done', 'worker-a', { receivedAt: NOW - 20_000, done: true });
  seedClaim(root, 'msg-live-b', 'worker-b', { receivedAt: NOW - 10_000 });
  // Acquired far enough back that its lease lapsed before the read clock.
  seedClaim(root, 'msg-exp', 'worker-b', { receivedAt: NOW - 130_000, at: NOW - 120_000 });
}

describe('listBusWorkClaims', () => {
  it('reports a verified-empty store as missing, then lists rows newest-receivedAt first', () => {
    const root = tempDir('bus-claims-');
    expect(listBusWorkClaims({ root, now: NOW }))
      .toEqual({ status: 'ok', source: 'missing', claims: [], asOf: new Date(NOW).toISOString() });
    seedFixture(root);
    const listed = listBusWorkClaims({ root, now: NOW });
    expect(listed).toMatchObject({ status: 'ok', source: 'available' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims.map(row => row.id)).toEqual(['msg-live-b', 'msg-done', 'msg-live-a', 'msg-exp']);
    expect(listed.claims.map(row => row.state)).toEqual(['live', 'completed', 'live', 'expired']);
    expect(listed.claims[0]).toMatchObject({ id: 'msg-live-b', owner: 'worker-b', state: 'live',
      cursor: expect.any(Number), receivedAt: NOW - 10_000, leaseUntil: NOW + 60_000, completedAt: null });
    expect(listed.claims[1]).toMatchObject({ id: 'msg-done', owner: 'worker-a', state: 'completed' });
    expect(listed.claims[1]!.completedAt).not.toBeNull();
  });

  it('computes state against the read clock, not the write clock', () => {
    const root = tempDir('bus-claims-');
    seedClaim(root, 'msg-1', 'worker', { receivedAt: NOW - 5_000 });
    // leaseUntil = NOW + 60_000: live before it, expired after, never completed.
    expect(claimsOf(listBusWorkClaims({ root, now: NOW + 30_000 }))[0]).toMatchObject({ state: 'live' });
    expect(claimsOf(listBusWorkClaims({ root, now: NOW + 60_001 }))[0]).toMatchObject({ state: 'expired' });
    // A completed tombstone stays completed even past its lease.
    const root2 = tempDir('bus-claims-');
    seedClaim(root2, 'msg-2', 'worker', { receivedAt: NOW - 5_000, done: true });
    expect(claimsOf(listBusWorkClaims({ root: root2, now: NOW + 999_999 }))[0]).toMatchObject({ state: 'completed' });
  });

  it('filters by state, id and the receivedAt window', () => {
    const root = tempDir('bus-claims-');
    seedFixture(root);
    expect(listBusWorkClaims({ root, now: NOW, state: 'live' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-live-b' }, { id: 'msg-live-a' }] });
    expect(listBusWorkClaims({ root, now: NOW, state: 'completed' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-done' }] });
    expect(listBusWorkClaims({ root, now: NOW, state: 'expired' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-exp' }] });
    expect(listBusWorkClaims({ root, now: NOW, id: 'msg-live-a' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-live-a', state: 'live' }] });
    // [since, before) on receivedAt: live-b and done sit inside, live-a is before since.
    const windowed = listBusWorkClaims({ root, now: NOW, since: NOW - 25_000, before: NOW });
    expect(windowed).toMatchObject({ status: 'ok' });
    if (windowed.status !== 'ok') throw new Error('expected ok');
    expect(windowed.claims.map(row => row.id)).toEqual(['msg-live-b', 'msg-done']);
    expect(listBusWorkClaims({ root, now: NOW, state: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, id: 'bad id' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, since: -1 })).toMatchObject({ status: 'invalid' });
  });

  it('filters by owner through the identity registry and excludes one holder', () => {
    const root = tempDir('bus-claims-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    seedClaim(root, 'msg-1', 'atlas', { receivedAt: NOW - 4_000 });
    seedClaim(root, 'msg-2', 'agent:atlas', { receivedAt: NOW - 3_000 });
    seedClaim(root, 'msg-3', 'lane-atlas', { receivedAt: NOW - 2_000 });
    seedClaim(root, 'msg-4', 'unregistered', { receivedAt: NOW - 1_000 });
    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusWorkClaims({ root, now: NOW, owner: ref });
      expect(listed).toMatchObject({ status: 'ok',
        owner: { ref, identity: atlasId, registry: 'available' } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.claims.map(row => row.id).sort()).toEqual(['msg-1', 'msg-2', 'msg-3']);
    }
    const excluded = listBusWorkClaims({ root, now: NOW, excludeOwner: 'atlas' });
    if (excluded.status !== 'ok') throw new Error('expected ok');
    expect(excluded.claims.map(row => row.id)).toEqual(['msg-4']);
    // Owner and state filters compose.
    expect(listBusWorkClaims({ root, now: NOW, owner: 'atlas', state: 'live' }))
      .toMatchObject({ status: 'ok' });
    // An unresolvable owner falls back to the exact label and says so.
    const labelOnly = listBusWorkClaims({ root, now: NOW, owner: 'unregistered' });
    expect(labelOnly).toMatchObject({ status: 'ok',
      owner: { ref: 'unregistered', identity: null, registry: 'available' } });
    // A missing store stays an honest empty list; malformed labels are invalid.
    expect(listBusWorkClaims({ root: tempDir('bus-claims-'), now: NOW, owner: 'atlas' }))
      .toMatchObject({ status: 'ok', source: 'missing', claims: [],
        owner: { ref: 'atlas', identity: null, registry: 'missing' } });
    expect(listBusWorkClaims({ root, now: NOW, owner: 'bad owner' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact owner label when the registry is unreadable', () => {
    const root = tempDir('bus-claims-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    seedClaim(root, 'msg-1', 'atlas', { receivedAt: NOW - 4_000 });
    seedClaim(root, 'msg-2', 'agent:atlas', { receivedAt: NOW - 3_000 });
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    const listed = listBusWorkClaims({ root, now: NOW, owner: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      owner: { ref: 'atlas', identity: null, registry: 'unavailable' } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims.map(row => row.id)).toEqual(['msg-1']);
  });

  it('searches the rendered row fields with --contains and pages with --limit', () => {
    const root = tempDir('bus-claims-');
    seedClaim(root, 'msg-alpha', 'worker-a', { receivedAt: NOW - 30_000 });
    seedClaim(root, 'msg-beta', 'beta-seat', { receivedAt: NOW - 10_000 });
    seedClaim(root, 'msg-gamma', 'worker-c', { receivedAt: NOW });
    // An owner needle matches the row that names it.
    const byOwner = listBusWorkClaims({ root, now: NOW, contains: 'beta-seat' });
    if (byOwner.status !== 'ok') throw new Error('expected ok');
    expect(byOwner.claims.map(row => row.id)).toEqual(['msg-beta']);
    // A state needle matches every row reporting it.
    expect(listBusWorkClaims({ root, now: NOW, contains: 'live' }))
      .toMatchObject({ status: 'ok' });
    const live = listBusWorkClaims({ root, now: NOW, contains: 'live' });
    if (live.status !== 'ok') throw new Error('expected ok');
    expect(live.claims.every(row => row.state === 'live')).toBe(true);
    // An id needle matches the exact envelope.
    expect(listBusWorkClaims({ root, now: NOW, contains: 'msg-gamma' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-gamma' }] });
    // --limit pages newest-first and reports the honest truncation pair.
    const paged = listBusWorkClaims({ root, now: NOW, limit: 2 });
    expect(paged).toMatchObject({ status: 'ok', matched: 3, omitted: 1 });
    if (paged.status !== 'ok') throw new Error('expected ok');
    expect(paged.claims.map(row => row.id)).toEqual(['msg-gamma', 'msg-beta']);
    expect(listBusWorkClaims({ root, now: NOW, contains: '   ' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, limit: 0 })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, limit: 1025 })).toMatchObject({ status: 'invalid' });
  });

  it('keeps an unreadable table unavailable rather than zero', () => {
    const root = tempDir('bus-claims-');
    seedClaim(root, 'msg-1', 'worker', { receivedAt: NOW - 5_000 });
    writeFileSync(join(root, 'bus-work-claims', 'claims.json'), 'invalid JSON', { mode: 0o600 });
    expect(listBusWorkClaims({ root, now: NOW })).toEqual({ status: 'unavailable', asOf: new Date(NOW).toISOString() });
    expect(listBusWorkClaims({ root, now: NOW, id: 'msg-1' })).toMatchObject({ status: 'unavailable' });
    expect(listBusWorkClaims({ root, now: NOW, owner: 'worker' })).toMatchObject({ status: 'unavailable' });
  });

  it('resolves each row\'s leased envelope into a message annotation', () => {
    const root = tempDir('bus-claims-');
    const body = { kind: 'work.post', jobId: 'job-7', title: 'Ship the fix', repo: 'ashlrai/phantom' };
    const res = appendBusInbox({ id: 'msg-job', from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
      { root, now: () => NOW - 5_000 });
    expect(res.status).toBe('posted');
    now = NOW;
    acquire(root, 'msg-job', 'worker-a');
    now = NOW;
    const listed = listBusWorkClaims({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims).toHaveLength(1);
    const message = listed.claims[0]!.message;
    expect(message).toMatchObject({ status: 'resolved', id: 'msg-job',
      to: 'worker', from: 'planner', bodyKind: 'work.post', jobIds: ['job-7'] });
    if (message.status !== 'resolved') throw new Error('expected resolved');
    expect(message.ts).toBe(new Date(NOW - 5_000).toISOString());
    expect(message.expiresAt).toBe(new Date(NOW - 5_000 + 3_600_000).toISOString());
    expect(message.summary.length).toBeGreaterThan(0);
    // The primary citation resolves the live feed state — no work.post feed
    // row exists here, so the feed reports the job absent under feed:'ok'.
    expect(message.job).toMatchObject({ jobId: 'job-7' });
  });

  it('reports not-found when the pinned envelope is no longer live', () => {
    const root = tempDir('bus-claims-');
    // A 1s-TTL envelope claimed while live; read after it expired.
    post(root, 'msg-ttl', NOW - 5_000, 1_000);
    now = NOW - 4_500;
    acquire(root, 'msg-ttl', 'worker');
    now = NOW;
    const listed = listBusWorkClaims({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // The lease clamps to the receipt TTL, so the claim row itself reads expired too.
    expect(listed.claims[0]).toMatchObject({ id: 'msg-ttl', state: 'expired',
      message: { status: 'not-found', id: 'msg-ttl' } });
  });

  it('filters by --job on the leased body\'s citations and --contains on the summary', () => {
    const root = tempDir('bus-claims-');
    const jobBody = { kind: 'work.post', jobId: 'job-9', title: 'Deploy the lane' };
    appendBusInbox({ id: 'msg-job9', from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body: jobBody },
      { root, now: () => NOW - 6_000 });
    post(root, 'msg-plain', NOW - 5_000);
    now = NOW;
    acquire(root, 'msg-job9', 'worker-a');
    acquire(root, 'msg-plain', 'worker-b');
    now = NOW;
    const byJob = listBusWorkClaims({ root, now: NOW, job: 'job-9' });
    if (byJob.status !== 'ok') throw new Error('expected ok');
    expect(byJob.claims.map(row => row.id)).toEqual(['msg-job9']);
    expect(listBusWorkClaims({ root, now: NOW, job: 'job-absent' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // A summary needle matches the resolved message text, not just row fields.
    const byText = listBusWorkClaims({ root, now: NOW, contains: 'deploy' });
    if (byText.status !== 'ok') throw new Error('expected ok');
    expect(byText.claims.map(row => row.id)).toEqual(['msg-job9']);
    expect(listBusWorkClaims({ root, now: NOW, job: 'bad job' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by the leased envelope\'s routing labels — from, to, exchange, channel and topic', () => {
    const root = tempDir('bus-claims-');
    expect(registerAgentIdentity({ handle: 'planner', aliases: ['lane-planner'] }, { root }).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'ops', aliases: ['lane-ops'] }, { root }).status).toBe('created');
    /** Post one routed envelope received at NOW-5s and claim it for `owner`. */
    const routed = (id: string, from: string, to: string, owner: string): void => {
      const res = appendBusInbox({ id, from, to, priority: 'P1', ttl: 3_600_000, body: 'work' },
        { root, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, owner);
      now = NOW;
    };
    routed('msg-planner-to-ops', 'planner', 'agent:ops', 'worker-a');
    routed('msg-alias-to-ops', 'lane-planner', 'ops', 'worker-a');
    routed('msg-fake-to-ops', 'fake', 'agent:ops', 'worker-b');
    routed('msg-planner-to-peer', 'planner', 'agent:peer', 'worker-b');
    routed('msg-room-deploys', 'planner', 'group:releases:deploys', 'worker-a');
    routed('msg-room-incidents', 'fake', 'group:releases:incidents', 'worker-b');
    routed('msg-other-room', 'planner', 'group:other:deploys', 'worker-a');
    // Sender filters resolve every label of one identity: handle, alias
    // and agent: address all name planner's rows, never fake's.
    for (const ref of ['planner', 'lane-planner', 'agent:planner']) {
      const byFrom = listBusWorkClaims({ root, now: NOW, from: ref });
      if (byFrom.status !== 'ok') throw new Error('expected ok');
      expect(byFrom.claims.map(row => row.id).sort())
        .toEqual(['msg-alias-to-ops', 'msg-other-room', 'msg-planner-to-ops', 'msg-planner-to-peer', 'msg-room-deploys']);
    }
    const excluded = listBusWorkClaims({ root, now: NOW, excludeFrom: 'planner' });
    if (excluded.status !== 'ok') throw new Error('expected ok');
    expect(excluded.claims.map(row => row.id).sort())
      .toEqual(['msg-fake-to-ops', 'msg-room-incidents']);
    // Recipient filters match the same identity labels on the `to` side;
    // a group: address resolves to no identity and never satisfies --to.
    const byTo = listBusWorkClaims({ root, now: NOW, to: 'ops' });
    if (byTo.status !== 'ok') throw new Error('expected ok');
    expect(byTo.claims.map(row => row.id).sort())
      .toEqual(['msg-alias-to-ops', 'msg-fake-to-ops', 'msg-planner-to-ops']);
    // `with`+`to` is the exchange read: both legs of the ops↔planner
    // exchange list, replacing the plain --to recipient predicate.
    const exchange = listBusWorkClaims({ root, now: NOW, to: 'ops', with: 'planner' });
    if (exchange.status !== 'ok') throw new Error('expected ok');
    expect(exchange.claims.map(row => row.id).sort())
      .toEqual(['msg-alias-to-ops', 'msg-planner-to-ops']);
    // Channel and topic decide on the leased recipient's group: address —
    // composing into one room AND one topic.
    const byChannel = listBusWorkClaims({ root, now: NOW, channel: 'releases' });
    if (byChannel.status !== 'ok') throw new Error('expected ok');
    expect(byChannel.claims.map(row => row.id).sort())
      .toEqual(['msg-room-deploys', 'msg-room-incidents']);
    const byTopic = listBusWorkClaims({ root, now: NOW, topic: 'deploys' });
    if (byTopic.status !== 'ok') throw new Error('expected ok');
    expect(byTopic.claims.map(row => row.id).sort())
      .toEqual(['msg-other-room', 'msg-room-deploys']);
    expect(listBusWorkClaims({ root, now: NOW, channel: 'releases', topic: 'deploys' }))
      .toMatchObject({ status: 'ok' });
    const roomDeploys = listBusWorkClaims({ root, now: NOW, channel: 'releases', topic: 'deploys' });
    if (roomDeploys.status !== 'ok') throw new Error('expected ok');
    expect(roomDeploys.claims.map(row => row.id)).toEqual(['msg-room-deploys']);
    // An unresolvable ref keeps exact-label matching on the envelope's raw
    // labels — 'fake' names no identity, so only the literal label matches.
    const labelOnly = listBusWorkClaims({ root, now: NOW, from: 'fake' });
    if (labelOnly.status !== 'ok') throw new Error('expected ok');
    expect(labelOnly.claims.map(row => row.id).sort())
      .toEqual(['msg-fake-to-ops', 'msg-room-incidents']);
    // A row whose pinned generation is gone names no provable endpoint and
    // never satisfies a routing filter — unknown stays out.
    post(root, 'msg-gone', NOW - 5_000, 1_000);
    now = NOW - 4_500;
    acquire(root, 'msg-gone', 'worker-a');
    now = NOW;
    const withGone = listBusWorkClaims({ root, now: NOW, from: 'fake' });
    if (withGone.status !== 'ok') throw new Error('expected ok');
    expect(withGone.claims.map(row => row.id)).not.toContain('msg-gone');
    // Malformed values are invalid before any store read.
    expect(listBusWorkClaims({ root, now: NOW, from: 'has space' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, with: 'planner' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, channel: 'Bad Channel' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, topic: 'has space' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by --key on the leased body\'s declared claim keys', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope carrying `body` and claim it for worker-a. */
    const claimed = (id: string, body: unknown): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    claimed('msg-repo', { kind: 'work.post', jobId: 'job-1', title: 'Ship', repo: 'ashlrai/phantom',
      claimKeys: ['repo:ashlrai/phantom', 'queue:lane-1'] });
    claimed('msg-path', { kind: 'work.post', jobId: 'job-2', title: 'Fix', repo: 'ashlrai/phantom',
      claimKeys: ['path:ashlrai/phantom:src/**'] });
    claimed('msg-queue', { kind: 'work.post', jobId: 'job-3', title: 'Queue', repo: 'ashlrai/phantom',
      claimKeys: ['queue:lane-2'] });
    // A work.result body's own claimKey joins the same declared-key set.
    claimed('msg-result', { kind: 'work.result', jobId: 'job-4', claimKey: 'repo:ashlrai/phantom',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'complete' });
    claimed('msg-plain', 'work');
    // A repo: query overlaps declared repo: and path: keys in that repo —
    // the same verdict claim acquire and every sibling --key read apply.
    const byRepo = listBusWorkClaims({ root, now: NOW, key: 'repo:ashlrai/phantom' });
    if (byRepo.status !== 'ok') throw new Error('expected ok');
    expect(byRepo.claims.map(row => row.id).sort()).toEqual(['msg-path', 'msg-repo', 'msg-result']);
    // queue: matches same-kind keys only — never the repo/path rows.
    const byQueue = listBusWorkClaims({ root, now: NOW, key: 'queue:lane-1' });
    if (byQueue.status !== 'ok') throw new Error('expected ok');
    expect(byQueue.claims.map(row => row.id)).toEqual(['msg-repo']);
    // A path: query overlaps path globs in that repo plus the covering
    // whole-repo repo: declaration — msg-plain names no provable keys.
    const byPath = listBusWorkClaims({ root, now: NOW, key: 'path:ashlrai/phantom:src/core/**' });
    if (byPath.status !== 'ok') throw new Error('expected ok');
    expect(byPath.claims.map(row => row.id).sort()).toEqual(['msg-path', 'msg-repo', 'msg-result']);
    // A well-formed key nothing declares is an honest empty match.
    expect(listBusWorkClaims({ root, now: NOW, key: 'queue:absent' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // The resolved message carries the declared set the filter matched —
    // sorted and deduplicated, absent on a body naming no key.
    const row = byRepo.claims.find(candidate => candidate.id === 'msg-repo');
    expect(row?.message).toMatchObject({ status: 'resolved', claimKeys: ['queue:lane-1', 'repo:ashlrai/phantom'] });
    const plain = listBusWorkClaims({ root, now: NOW, id: 'msg-plain' });
    if (plain.status !== 'ok') throw new Error('expected ok');
    const plainMessage = plain.claims[0]!.message;
    expect(plainMessage.status).toBe('resolved');
    if (plainMessage.status !== 'resolved') throw new Error('expected resolved');
    expect(plainMessage.claimKeys).toBeUndefined();
    // A row whose pinned generation is gone names no provable claim keys
    // and never satisfies the filter — unknown stays out.
    post(root, 'msg-gone', NOW - 5_000, 1_000);
    now = NOW - 4_500;
    acquire(root, 'msg-gone', 'worker-a');
    now = NOW;
    const withGone = listBusWorkClaims({ root, now: NOW, key: 'repo:ashlrai/phantom' });
    if (withGone.status !== 'ok') throw new Error('expected ok');
    expect(withGone.claims.map(row => row.id)).not.toContain('msg-gone');
    // A malformed claim key is invalid before any store read.
    expect(listBusWorkClaims({ root, now: NOW, key: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, key: 'has space' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by --body-kind on the leased body\'s kind discriminator', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope carrying `body` and claim it for worker-a. */
    const claimed = (id: string, body: unknown): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    claimed('msg-note', { kind: 'note', thread: 't-1', text: 'hi' });
    claimed('msg-v2claim', { kind: 'work.claim', claimKey: 'pr:ashlrai/phantom#1' });
    claimed('msg-proto', { protocol: { version: 1, kind: 'task' }, text: 'wrapped' });
    claimed('msg-typed', { type: 'handoff', text: 'typed' });
    // Bodies carrying no discriminator — a kindless object and a bare
    // string — name no provable kind and never match.
    claimed('msg-kindless', { text: 'no discriminator' });
    claimed('msg-plain', 'work');
    // The v2 kind field, the protocol.kind wrapper and the type/schema
    // notice discriminator each match their own value — exact and
    // case-sensitive like every own-field bus filter.
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'note' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-note' }] });
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'work.claim' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-v2claim' }] });
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'task' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-proto' }] });
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'handoff' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-typed' }] });
    // 'text' is a body field, never a discriminator; case differs; and a
    // well-formed kind nothing carries is an honest empty match.
    for (const needle of ['text', 'Note', 'missing', 'work']) {
      expect(listBusWorkClaims({ root, now: NOW, bodyKind: needle }))
        .toMatchObject({ status: 'ok', claims: [] });
    }
    // The resolved message carries the discriminator the filter matched.
    const row = claimsOf(listBusWorkClaims({ root, now: NOW, bodyKind: 'note' }))[0]!;
    expect(row.message).toMatchObject({ status: 'resolved', bodyKind: 'note' });
    // A row whose pinned generation is gone names no provable kind and
    // never satisfies the filter — unknown stays out, even when its
    // retained body would have matched.
    const gone = appendBusInbox({ id: 'msg-gone', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 1_000, body: { kind: 'note', thread: 't-9', text: 'gone' } },
      { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'msg-gone', 'worker-a');
    now = NOW;
    const withGone = listBusWorkClaims({ root, now: NOW, bodyKind: 'note' });
    if (withGone.status !== 'ok') throw new Error('expected ok');
    expect(withGone.claims.map(row => row.id)).toEqual(['msg-note']);
    // Malformed values are invalid before any store read — the same
    // printable routing-label bound id/job validate under.
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'has space' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: 'x'.repeat(129) })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, bodyKind: '' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by --repo on the leased body\'s repo scope', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope carrying `body` and claim it for worker-a. */
    const claimed = (id: string, body: unknown): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    // The work.post body's own repo slug matches case-insensitively.
    claimed('msg-own', { kind: 'work.post', jobId: 'job-1', title: 'Ship', repo: 'AshlrAI/Phantom' });
    // A different own slug still matches through a repo-scoped claim key —
    // the queue: entry names no repo and never widens the match.
    claimed('msg-key', { kind: 'work.post', jobId: 'job-2', title: 'Fix', repo: 'other/repo',
      claimKeys: ['path:ashlrai/phantom:src/**', 'queue:lane-9'] });
    // A work.result body's own claimKey joins the same declared-key set —
    // pr: keys name their repo too.
    claimed('msg-result', { kind: 'work.result', jobId: 'job-4', claimKey: 'pr:ashlrai/phantom#7',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'complete' });
    // queue: is the only repo evidence here — it names no repo, so the row
    // never matches even though a work.post body carries claimKeys.
    claimed('msg-queue', { kind: 'work.post', jobId: 'job-3', title: 'Queue',
      claimKeys: ['queue:lane-2'] });
    // Bodies naming no repo — a kindless object and a bare string — never match.
    claimed('msg-kindless', { text: 'no repo' });
    claimed('msg-plain', 'work');
    // The own-slug leg and both repo-scoped key legs match; the query's
    // case folds into the normalized owner/name key.
    for (const needle of ['ashlrai/phantom', 'AshlrAI/Phantom']) {
      const byRepo = listBusWorkClaims({ root, now: NOW, repo: needle });
      if (byRepo.status !== 'ok') throw new Error('expected ok');
      expect(byRepo.claims.map(row => row.id).sort()).toEqual(['msg-key', 'msg-own', 'msg-result']);
    }
    // The body's other own slug answers its own --repo read.
    const byOther = listBusWorkClaims({ root, now: NOW, repo: 'other/repo' });
    if (byOther.status !== 'ok') throw new Error('expected ok');
    expect(byOther.claims.map(row => row.id)).toEqual(['msg-key']);
    // A well-formed slug nothing scopes to is an honest empty match.
    expect(listBusWorkClaims({ root, now: NOW, repo: 'ashlr-ai/phantom' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // The resolved message carries the repo slug the filter read — the
    // work.post body's field verbatim, absent on a body naming none.
    const row = claimsOf(listBusWorkClaims({ root, now: NOW, repo: 'ashlrai/phantom' }))
      .find(candidate => candidate.id === 'msg-own')!;
    expect(row.message).toMatchObject({ status: 'resolved', repo: 'AshlrAI/Phantom' });
    const plain = claimsOf(listBusWorkClaims({ root, now: NOW, id: 'msg-plain' }))[0]!;
    expect(plain.message.status).toBe('resolved');
    if (plain.message.status !== 'resolved') throw new Error('expected resolved');
    expect(plain.message.repo).toBeUndefined();
    // A row whose pinned generation is gone names no provable repo scope
    // and never satisfies the filter — unknown stays out.
    const gone = appendBusInbox({ id: 'msg-gone', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 1_000, body: { kind: 'work.post', jobId: 'job-9', title: 'Gone', repo: 'ashlrai/phantom' } },
      { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'msg-gone', 'worker-a');
    now = NOW;
    const withGone = listBusWorkClaims({ root, now: NOW, repo: 'ashlrai/phantom' });
    if (withGone.status !== 'ok') throw new Error('expected ok');
    expect(withGone.claims.map(row => row.id)).not.toContain('msg-gone');
    // A malformed repo slug is invalid before any store read — the same
    // owner/name grammar busWorkFeedRepoKey validates every bus --repo under.
    for (const needle of ['has space', 'noslash', 'a/b/c', '']) {
      expect(listBusWorkClaims({ root, now: NOW, repo: needle })).toMatchObject({ status: 'invalid' });
    }
  });

  it('filters by --priority, --thread, --in-reply-to and --result on the leased envelope', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope at `priority` carrying `body` and claim it for worker-a. */
    const claimed = (id: string, body: unknown, priority: 'P0' | 'P1' | 'P2' | 'P3' = 'P1'): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority, ttl: 3_600_000, body },
        { root, now: () => NOW - 5_000 });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    claimed('msg-p0', { kind: 'note', thread: 't-1', text: 'urgent' }, 'P0');
    claimed('msg-note', { kind: 'note', thread: 't-1', text: 'hi' });
    claimed('msg-note2', { kind: 'context', thread: 't-2', text: 'ctx' });
    claimed('msg-reply', { kind: 'note', thread: 't-9', text: 'answer', inReplyTo: 'msg-parent' });
    claimed('msg-result-ok', { kind: 'work.result', jobId: 'job-1', claimKey: 'repo:ashlrai/phantom',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'complete' });
    claimed('msg-result-fail', { kind: 'work.result', jobId: 'job-2', claimKey: 'repo:ashlrai/phantom',
      queueId: 'peer-work-cccccccccccccccccccccccccccccccc', receiptId: 'pw-dddddddddddddddddddddddddddddddd',
      outcome: 'failed' });
    claimed('msg-plain', 'work');
    // --priority keeps only rows whose leased envelope reports that band —
    // the resolved message's own priority, the same band equality every
    // bus read applies; a P1 query keeps every P1 row, P0 only the one.
    expect(listBusWorkClaims({ root, now: NOW, priority: 'P0' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-p0' }] });
    const byP1 = listBusWorkClaims({ root, now: NOW, priority: 'P1' });
    if (byP1.status !== 'ok') throw new Error('expected ok');
    expect(byP1.claims.map(row => row.id).sort())
      .toEqual(['msg-note', 'msg-note2', 'msg-plain', 'msg-reply', 'msg-result-fail', 'msg-result-ok']);
    // --thread keeps only note/context bodies carrying that v2 label —
    // every other body kind and a threadless body never matches.
    expect(listBusWorkClaims({ root, now: NOW, thread: 't-1' }))
      .toMatchObject({ status: 'ok' });
    const byThread = listBusWorkClaims({ root, now: NOW, thread: 't-1' });
    if (byThread.status !== 'ok') throw new Error('expected ok');
    expect(byThread.claims.map(row => row.id).sort()).toEqual(['msg-note', 'msg-p0']);
    expect(listBusWorkClaims({ root, now: NOW, thread: 't-absent' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // --in-reply-to keeps only bodies citing that envelope id through
    // their own inReplyTo field — the replyTo alias and substrings never
    // match, and a body citing nothing never does.
    expect(listBusWorkClaims({ root, now: NOW, inReplyTo: 'msg-parent' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-reply' }] });
    expect(listBusWorkClaims({ root, now: NOW, inReplyTo: 'msg-par' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // --result keeps only work.result bodies reporting that outcome —
    // every other body kind and a resultless body never matches.
    expect(listBusWorkClaims({ root, now: NOW, result: 'complete' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-result-ok' }] });
    expect(listBusWorkClaims({ root, now: NOW, result: 'failed' }))
      .toMatchObject({ status: 'ok', claims: [{ id: 'msg-result-fail' }] });
    // The resolved message carries the evidence the filters matched.
    const row = claimsOf(listBusWorkClaims({ root, now: NOW, id: 'msg-reply' }))[0]!;
    expect(row.message).toMatchObject({ status: 'resolved', inReplyTo: 'msg-parent', thread: 't-9' });
    const resultRow = claimsOf(listBusWorkClaims({ root, now: NOW, id: 'msg-result-ok' }))[0]!;
    expect(resultRow.message).toMatchObject({ status: 'resolved', resultOutcome: 'complete' });
    const plain = claimsOf(listBusWorkClaims({ root, now: NOW, id: 'msg-plain' }))[0]!;
    expect(plain.message.status).toBe('resolved');
    if (plain.message.status !== 'resolved') throw new Error('expected resolved');
    expect(plain.message.inReplyTo).toBeUndefined();
    expect(plain.message.thread).toBeUndefined();
    expect(plain.message.resultOutcome).toBeUndefined();
    // A row whose pinned generation is gone names no provable band,
    // thread, citation or outcome and never satisfies any of the filters.
    const gone = appendBusInbox({ id: 'msg-gone', from: 'planner', to: 'worker', priority: 'P0',
      ttl: 1_000, body: { kind: 'note', thread: 't-gone', text: 'gone', inReplyTo: 'msg-parent' } },
      { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'msg-gone', 'worker-a');
    now = NOW;
    for (const options of [{ priority: 'P0' as const }, { thread: 't-gone' },
      { inReplyTo: 'msg-parent' }, { result: 'complete' as const }]) {
      const withGone = listBusWorkClaims({ root, now: NOW, ...options });
      if (withGone.status !== 'ok') throw new Error('expected ok');
      expect(withGone.claims.map(row => row.id)).not.toContain('msg-gone');
    }
    // Malformed values are invalid before any store read.
    expect(listBusWorkClaims({ root, now: NOW, priority: 'P9' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, thread: 'has space' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, inReplyTo: 'has space' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, result: 'bogus' as never })).toMatchObject({ status: 'invalid' });
  });

  it('filters by --diverged on the leased body\'s resolved job feed state', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope carrying `body` at `receivedAt` and claim it for worker-a. */
    const claimed = (id: string, body: unknown, receivedAt = NOW - 5_000): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => receivedAt });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    // RQ-DIV announces then reports a terminal result newer than the
    // announcement — the reported-done-but-unreconciled verdict every
    // sibling --diverged read applies. RQ-DONE reconciled the same outcome
    // into a terminal status, RQ-OK never reported, and RQ-GONE's result
    // cites no announced job — none of them diverge.
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    const result = (jobId: string, receiptId: string) => ({ kind: 'work.result', jobId,
      claimKey: `queue:${jobId}`,
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId, outcome: 'complete' });
    claimed('env-post-div', post('RQ-DIV'), NOW - 30_000);
    claimed('env-result-div', result('RQ-DIV', 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), NOW - 20_000);
    claimed('env-post-done', post('RQ-DONE'), NOW - 30_000);
    claimed('env-status-done', { kind: 'work.status', jobId: 'RQ-DONE', status: 'done' }, NOW - 25_000);
    claimed('env-result-done', result('RQ-DONE', 'pw-cccccccccccccccccccccccccccccccc'), NOW - 15_000);
    claimed('env-post-ok', post('RQ-OK'), NOW - 30_000);
    claimed('env-result-gone', result('RQ-GONE', 'pw-dddddddddddddddddddddddddddddddd'), NOW - 10_000);
    claimed('env-plain', 'work');
    // Only the rows whose leased envelope's primary job citation resolves
    // to the diverged feed job match — the announcement and the result
    // receipt itself both name RQ-DIV; every other row names no provable
    // divergence and stays out.
    const diverged = listBusWorkClaims({ root, now: NOW, diverged: true });
    if (diverged.status !== 'ok') throw new Error('expected ok');
    expect(diverged.claims.map(row => row.id).sort()).toEqual(['env-post-div', 'env-result-div']);
    // The verdict composes with the citation filter: --job RQ-DIV keeps
    // the same two rows, --job RQ-OK proves nothing diverged there.
    const scoped = listBusWorkClaims({ root, now: NOW, diverged: true, job: 'RQ-DIV' });
    if (scoped.status !== 'ok') throw new Error('expected ok');
    expect(scoped.claims.map(row => row.id).sort()).toEqual(['env-post-div', 'env-result-div']);
    expect(listBusWorkClaims({ root, now: NOW, diverged: true, job: 'RQ-OK' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // Without the filter every retained row still lists.
    const plain = listBusWorkClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.claims).toHaveLength(8);
    // A row whose pinned generation is gone names no provable feed state
    // and never satisfies the filter — unknown stays out, even though its
    // retained body cited the diverged job.
    const gone = appendBusInbox({ id: 'env-gone-div', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 1_000, body: post('RQ-DIV') }, { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'env-gone-div', 'worker-a');
    now = NOW;
    const withGone = listBusWorkClaims({ root, now: NOW, diverged: true });
    if (withGone.status !== 'ok') throw new Error('expected ok');
    expect(withGone.claims.map(row => row.id)).not.toContain('env-gone-div');
  });

  it('filters by --provider/--status/--tier on the leased body\'s resolved job feed state', () => {
    const root = tempDir('bus-claims-');
    /** Post one envelope carrying `body` at `receivedAt` and claim it for worker-a. */
    const claimed = (id: string, body: unknown, receivedAt = NOW - 5_000): void => {
      const res = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => receivedAt });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    // Four announced jobs covering the filter space: RQ-CLAUDE is a claude
    // job dispatched at frontier tier whose status moved to running;
    // RQ-DEVIN a devin job at mid tier still queued; RQ-NODISP a devin job
    // announcing no dispatch spec — it declares no tier and never matches
    // --tier; RQ-LOCAL a local job at fast tier moved to blocked.
    const post = (jobId: string, provider: string, tier?: 'fast' | 'mid' | 'work' | 'frontier') => ({
      kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys: [`queue:${jobId}`], provider,
      ...(tier === undefined ? {} : { dispatch: { tier, scope: 's', acceptance: 'a' } }) });
    claimed('env-post-claude', post('RQ-CLAUDE', 'claude', 'frontier'), NOW - 40_000);
    claimed('env-status-claude', { kind: 'work.status', jobId: 'RQ-CLAUDE', status: 'running' }, NOW - 35_000);
    claimed('env-post-devin', post('RQ-DEVIN', 'devin', 'mid'), NOW - 30_000);
    claimed('env-post-nodisp', post('RQ-NODISP', 'devin'), NOW - 25_000);
    claimed('env-post-local', post('RQ-LOCAL', 'local', 'fast'), NOW - 20_000);
    claimed('env-status-local', { kind: 'work.status', jobId: 'RQ-LOCAL', status: 'blocked' }, NOW - 15_000);
    // An orphan result cites a job no work.post announced — the feed
    // projects no such job, so the row's feed annotation can never prove
    // an attribute and it stays out of every filter.
    claimed('env-result-orphan', { kind: 'work.result', jobId: 'RQ-GONE', claimKey: 'queue:RQ-GONE',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd', outcome: 'complete' }, NOW - 10_000);
    claimed('env-plain', 'work');
    // --provider keeps only rows whose resolved primary job citation
    // carries that provider — the announcement and its status receipt
    // both cite the same job, so both rows match.
    expect(listBusWorkClaims({ root, now: NOW, provider: 'claude' }))
      .toMatchObject({ status: 'ok' });
    const byClaude = listBusWorkClaims({ root, now: NOW, provider: 'claude' });
    if (byClaude.status !== 'ok') throw new Error('expected ok');
    expect(byClaude.claims.map(row => row.id).sort()).toEqual(['env-post-claude', 'env-status-claude']);
    const byDevin = listBusWorkClaims({ root, now: NOW, provider: 'devin' });
    if (byDevin.status !== 'ok') throw new Error('expected ok');
    expect(byDevin.claims.map(row => row.id).sort()).toEqual(['env-post-devin', 'env-post-nodisp']);
    const byLocal = listBusWorkClaims({ root, now: NOW, provider: 'local' });
    if (byLocal.status !== 'ok') throw new Error('expected ok');
    expect(byLocal.claims.map(row => row.id).sort()).toEqual(['env-post-local', 'env-status-local']);
    // --status keeps only rows whose cited feed job reads that status —
    // queued jobs list their announcement rows, the two moved jobs list
    // theirs under running/blocked.
    const byRunning = listBusWorkClaims({ root, now: NOW, status: 'running' });
    if (byRunning.status !== 'ok') throw new Error('expected ok');
    expect(byRunning.claims.map(row => row.id).sort()).toEqual(['env-post-claude', 'env-status-claude']);
    const byQueued = listBusWorkClaims({ root, now: NOW, status: 'queued' });
    if (byQueued.status !== 'ok') throw new Error('expected ok');
    expect(byQueued.claims.map(row => row.id).sort()).toEqual(['env-post-devin', 'env-post-nodisp']);
    const byBlocked = listBusWorkClaims({ root, now: NOW, status: 'blocked' });
    if (byBlocked.status !== 'ok') throw new Error('expected ok');
    expect(byBlocked.claims.map(row => row.id).sort()).toEqual(['env-post-local', 'env-status-local']);
    // --tier keeps only rows whose cited job's announcement declared that
    // dispatch tier — RQ-NODISP declares none and never matches, and no
    // job declares 'work' so that filter is an honest empty.
    const byFrontier = listBusWorkClaims({ root, now: NOW, tier: 'frontier' });
    if (byFrontier.status !== 'ok') throw new Error('expected ok');
    expect(byFrontier.claims.map(row => row.id).sort()).toEqual(['env-post-claude', 'env-status-claude']);
    const byMid = listBusWorkClaims({ root, now: NOW, tier: 'mid' });
    if (byMid.status !== 'ok') throw new Error('expected ok');
    expect(byMid.claims.map(row => row.id)).toEqual(['env-post-devin']);
    const byWork = listBusWorkClaims({ root, now: NOW, tier: 'work' });
    if (byWork.status !== 'ok') throw new Error('expected ok');
    expect(byWork.claims).toEqual([]);
    // The filters compose conjunctively with each other and with --job.
    const composed = listBusWorkClaims({ root, now: NOW, provider: 'claude', status: 'running', tier: 'frontier' });
    if (composed.status !== 'ok') throw new Error('expected ok');
    expect(composed.claims.map(row => row.id).sort()).toEqual(['env-post-claude', 'env-status-claude']);
    expect(listBusWorkClaims({ root, now: NOW, provider: 'devin', status: 'running' }))
      .toMatchObject({ status: 'ok', claims: [] });
    const scoped = listBusWorkClaims({ root, now: NOW, provider: 'claude', job: 'RQ-CLAUDE' });
    if (scoped.status !== 'ok') throw new Error('expected ok');
    expect(scoped.claims.map(row => row.id).sort()).toEqual(['env-post-claude', 'env-status-claude']);
    expect(listBusWorkClaims({ root, now: NOW, provider: 'claude', job: 'RQ-DEVIN' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // Without the filters every retained row still lists — the orphan
    // result, the plain claim and the jobless rows included.
    const plain = listBusWorkClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.claims).toHaveLength(8);
    // A row whose pinned generation is gone names no provable feed state
    // and never satisfies the filters — unknown stays out, even though its
    // retained body cited the claude job.
    const gone = appendBusInbox({ id: 'env-gone-prov', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 1_000, body: post('RQ-CLAUDE', 'claude', 'frontier') }, { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'env-gone-prov', 'worker-a');
    now = NOW;
    for (const options of [{ provider: 'claude' as const }, { status: 'running' as const },
      { tier: 'frontier' as const }]) {
      const withGone = listBusWorkClaims({ root, now: NOW, ...options });
      if (withGone.status !== 'ok') throw new Error('expected ok');
      expect(withGone.claims.map(row => row.id)).not.toContain('env-gone-prov');
    }
    // Malformed values are invalid before any store read — the same
    // closed enums the sibling work reads validate under.
    expect(listBusWorkClaims({ root, now: NOW, provider: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, provider: 'Claude' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, status: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkClaims({ root, now: NOW, tier: 'bogus' as never })).toMatchObject({ status: 'invalid' });
  });

  it('filters by --announcer/--exclude-announcer on the leased body\'s resolved job feed state', () => {
    const root = tempDir('bus-claims-');
    registerAgentIdentity({ handle: 'architect', aliases: ['lane-arch'] }, { root });
    /** Post one envelope carrying `body` from `from` at `receivedAt` and claim it for worker-a. */
    const claimed = (id: string, from: string, body: unknown, receivedAt = NOW - 5_000): void => {
      const res = appendBusInbox({ id, from, to: 'worker', priority: 'P1', ttl: 3_600_000, body },
        { root, now: () => receivedAt });
      expect(res.status).toBe('posted');
      now = NOW;
      acquire(root, id, 'worker-a');
      now = NOW;
    };
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    // planner announces RQ-ALPHA; architect announces RQ-BETA under its
    // handle and RQ-GAMMA under the lane-arch alias — both labels of the
    // one registered identity, so either ref names the same announcer.
    // The RQ-BETA result receipt arrives from worker — peer outcome
    // evidence carries no owner check where a work.status would refuse
    // the whole feed — proving the filter decides on the CITED job's
    // owner, never the leased envelope's own sender.
    claimed('env-post-planner', 'planner', post('RQ-ALPHA'), NOW - 40_000);
    claimed('env-post-arch', 'architect', post('RQ-BETA'), NOW - 30_000);
    claimed('env-post-alias', 'lane-arch', post('RQ-GAMMA'), NOW - 20_000);
    claimed('env-result-arch', 'worker', { kind: 'work.result', jobId: 'RQ-BETA',
      claimKey: 'queue:RQ-BETA', queueId: 'peer-work-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      receiptId: 'pw-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', outcome: 'complete' }, NOW - 15_000);
    // An orphan result cites a job no work.post announced and the plain
    // claim names no job — neither can prove an announcer, so both stay
    // out of every announcer verdict, excludeAnnouncer included.
    claimed('env-result-orphan', 'architect', { kind: 'work.result', jobId: 'RQ-GONE', claimKey: 'queue:RQ-GONE',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd', outcome: 'complete' }, NOW - 10_000);
    claimed('env-plain', 'planner', 'work');
    const ids = (listed: ReturnType<typeof listBusWorkClaims>) => {
      if (listed.status !== 'ok') throw new Error('expected ok');
      return listed.claims.map(row => row.id).sort();
    };
    // --announcer keeps only rows whose cited feed job's owner label
    // matches the ref under the busWorkFeedOwnerMatcher identity-label
    // rule — the alias resolves to the same identity's announced jobs.
    expect(ids(listBusWorkClaims({ root, now: NOW, announcer: 'planner' })))
      .toEqual(['env-post-planner']);
    expect(ids(listBusWorkClaims({ root, now: NOW, announcer: 'architect' })))
      .toEqual(['env-post-alias', 'env-post-arch', 'env-result-arch']);
    expect(ids(listBusWorkClaims({ root, now: NOW, announcer: 'lane-arch' })))
      .toEqual(['env-post-alias', 'env-post-arch', 'env-result-arch']);
    // A ref no job announced and no identity resolves is an honest empty.
    expect(listBusWorkClaims({ root, now: NOW, announcer: 'agent-9' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // --exclude-announcer inverts the same match: only rows whose cited
    // job a ref OTHER than the excluded one announced survive — rows that
    // cannot prove their job's announcer drop out too.
    expect(ids(listBusWorkClaims({ root, now: NOW, excludeAnnouncer: 'architect' })))
      .toEqual(['env-post-planner']);
    expect(ids(listBusWorkClaims({ root, now: NOW, excludeAnnouncer: 'planner' })))
      .toEqual(['env-post-alias', 'env-post-arch', 'env-result-arch']);
    // The pair composes conjunctively with each other and with --job.
    expect(ids(listBusWorkClaims({ root, now: NOW, announcer: 'architect', excludeAnnouncer: 'planner' })))
      .toEqual(['env-post-alias', 'env-post-arch', 'env-result-arch']);
    expect(ids(listBusWorkClaims({ root, now: NOW, announcer: 'architect', job: 'RQ-BETA' })))
      .toEqual(['env-post-arch', 'env-result-arch']);
    // Without the filters every retained row still lists.
    expect(listBusWorkClaims({ root, now: NOW })).toMatchObject({ status: 'ok' });
    const plain = listBusWorkClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.claims).toHaveLength(6);
    // A row whose pinned generation is gone names no provable feed state
    // and never satisfies either filter — unknown stays out.
    const gone = appendBusInbox({ id: 'env-gone-ann', from: 'architect', to: 'worker', priority: 'P1',
      ttl: 1_000, body: post('RQ-BETA') }, { root, now: () => NOW - 5_000 });
    expect(gone.status).toBe('posted');
    now = NOW - 4_500;
    acquire(root, 'env-gone-ann', 'worker-a');
    now = NOW;
    for (const options of [{ announcer: 'architect' }, { excludeAnnouncer: 'planner' }]) {
      const withGone = listBusWorkClaims({ root, now: NOW, ...options });
      if (withGone.status !== 'ok') throw new Error('expected ok');
      expect(withGone.claims.map(row => row.id)).not.toContain('env-gone-ann');
    }
    // Malformed values are invalid before any store read — the same
    // printable routing-label bound --job/--id validate under.
    for (const options of [{ announcer: 'bad label' }, { announcer: '' },
      { announcer: 'x'.repeat(129) }, { excludeAnnouncer: 'bad label' },
      { excludeAnnouncer: 'x'.repeat(129) }]) {
      expect(listBusWorkClaims({ root, now: NOW, ...options })).toMatchObject({ status: 'invalid' });
    }
  });

  it('degrades message annotations to unavailable when the bus store cannot be read', () => {
    const root = tempDir('bus-claims-');
    seedClaim(root, 'msg-1', 'worker', { receivedAt: NOW - 5_000 });
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'corrupt', { mode: 0o600 });
    const listed = listBusWorkClaims({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims[0]).toMatchObject({ id: 'msg-1',
      message: { status: 'unavailable', id: 'msg-1' } });
    expect(listed.messageSkipped).toBeUndefined();
    // The journal rows themselves still list — only the annotation degraded.
    expect(listed.claims[0]!.state).toBe('live');
  });
});

describe('agents bus work claims', () => {
  let root: string;
  const previousRuns = process.env['ASHLR_RUNS_DIR'];
  beforeEach(() => {
    root = tempDir('bus-claims-cli-');
    process.env['ASHLR_RUNS_DIR'] = join(root, 'runs');
  });
  afterEach(() => {
    if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  });

  async function cli(args: string[], json = true) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, ...(json ? ['--json'] : []), '--root', root],
      t => out.push(t), t => err.push(t), {});
    const text = out.length ? out.join('\n') : err.join('\n');
    return { code, json: json && out.length ? JSON.parse(text) : undefined, text };
  }

  it('lists journaled claims as JSON and as a human summary', async () => {
    seedClaim(root, 'msg-cli', 'worker-cli', { receivedAt: NOW - 5_000 });
    seedClaim(root, 'msg-done', 'worker-cli', { receivedAt: NOW - 4_000, done: true });
    const listed = await cli(['work', 'claims']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok', source: 'available' });
    if (listed.json === undefined) throw new Error('expected json');
    expect(listed.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-done', 'msg-cli']);
    expect(listed.json.claims.map((row: { state: string }) => row.state)).toEqual(['completed', 'live']);
    const human = await cli(['work', 'claims', '--state', 'live'], false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('msg-cli owner=worker-cli state=live');
    expect(human.text).toContain('claims=1 source=available');
    expect(human.text).not.toContain('msg-done');
  });

  it('filters by --job on the leased body\'s citations', async () => {
    // The leased envelope's work.post body cites job-cli; the plain claim
    // names no job, so --job keeps only the citing row — the same verdict
    // the core read and the MCP surface already report.
    const posted = appendBusInbox({ id: 'msg-job-cli', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'job-cli', title: 'Ship the lane' } },
      { root, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    now = NOW - 4_000;
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-job-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    now = NOW;
    seedClaim(root, 'msg-plain', 'worker-cli', { receivedAt: NOW - 3_000 });
    const byJob = await cli(['work', 'claims', '--job', 'job-cli']);
    expect(byJob.code).toBe(0);
    expect(byJob.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-job-cli']);
    const absent = await cli(['work', 'claims', '--job', 'job-absent']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    // A malformed --job is a core 'invalid', still exit 2 — the same
    // routing-label grammar --id validates under.
    expect(await cli(['work', 'claims', '--job', 'bad job'])).toMatchObject({ code: 2 });
  });

  it('filters by the leased envelope\'s routing labels over the CLI flags', async () => {
    registerAgentIdentity({ handle: 'planner', aliases: ['lane-planner'] }, { root });
    const posted = appendBusInbox({ id: 'msg-route-cli', from: 'planner', to: 'agent:ops', priority: 'P1',
      ttl: 3_600_000, body: 'work' }, { root, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    const room = appendBusInbox({ id: 'msg-room-cli', from: 'fake', to: 'group:releases:deploys', priority: 'P1',
      ttl: 3_600_000, body: 'work' }, { root, now: () => NOW - 5_000 });
    expect(room.status).toBe('posted');
    now = NOW;
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-route-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-room-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    now = NOW;
    const byFrom = await cli(['work', 'claims', '--from', 'planner']);
    expect(byFrom.code).toBe(0);
    expect(byFrom.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-route-cli']);
    const byChannel = await cli(['work', 'claims', '--channel', 'releases']);
    expect(byChannel.code).toBe(0);
    expect(byChannel.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-room-cli']);
    const byTopic = await cli(['work', 'claims', '--topic', 'deploys']);
    expect(byTopic.code).toBe(0);
    expect(byTopic.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-room-cli']);
    // --with without --to and malformed routing values are usage errors.
    expect(await cli(['work', 'claims', '--with', 'peer'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--channel', 'Bad Channel'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--from', 'has space'])).toMatchObject({ code: 2 });
  });

  it('filters by --key on the leased body\'s declared claim keys', async () => {
    const posted = appendBusInbox({ id: 'msg-key-cli', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'job-cli', title: 'Ship the lane', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom', 'queue:lane-cli'] } },
      { root, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    now = NOW;
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-key-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    now = NOW;
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    // A repo: query overlaps the declared repo: and path: keys — the
    // plain claim names no provable keys and stays out.
    const byKey = await cli(['work', 'claims', '--key', 'repo:ashlrai/phantom']);
    expect(byKey.code).toBe(0);
    expect(byKey.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-key-cli']);
    const byQueue = await cli(['work', 'claims', '--key', 'queue:lane-cli']);
    expect(byQueue.code).toBe(0);
    expect(byQueue.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-key-cli']);
    const absent = await cli(['work', 'claims', '--key', 'queue:absent']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    // A malformed --key is a usage error — the same v2 claim-key grammar
    // claim list --key and claim acquire validate under.
    expect(await cli(['work', 'claims', '--key', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--key', 'has space'])).toMatchObject({ code: 2 });
  });

  it('filters by --body-kind on the leased body\'s kind discriminator', async () => {
    const posted = appendBusInbox({ id: 'msg-kind-cli', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'note', thread: 't-cli', text: 'ping' } },
      { root, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    now = NOW;
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-kind-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    now = NOW;
    // The plain claim's string body carries no discriminator and stays out.
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    const byKind = await cli(['work', 'claims', '--body-kind', 'note']);
    expect(byKind.code).toBe(0);
    expect(byKind.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-kind-cli']);
    const absent = await cli(['work', 'claims', '--body-kind', 'work.post']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    // A malformed --body-kind is a core 'invalid', still exit 2 — the same
    // printable routing-label grammar --id/--job validate under.
    expect(await cli(['work', 'claims', '--body-kind', 'has space'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--body-kind', 'x'.repeat(129)])).toMatchObject({ code: 2 });
  });

  it('filters by --repo on the leased body\'s repo scope', async () => {
    const posted = appendBusInbox({ id: 'msg-repo-cli', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'job-cli', title: 'Ship the lane',
        repo: 'AshlrAI/Phantom', claimKeys: ['queue:lane-cli'] } },
      { root, now: () => NOW - 5_000 });
    expect(posted.status).toBe('posted');
    now = NOW;
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'msg-repo-cli', owner: 'worker-cli',
      leaseMs: 60_000, root }).status).toBe('acquired');
    now = NOW;
    // The plain claim's string body names no repo and stays out.
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    const byRepo = await cli(['work', 'claims', '--repo', 'ashlrai/phantom']);
    expect(byRepo.code).toBe(0);
    expect(byRepo.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-repo-cli']);
    // The slug normalizes case-insensitively like every bus --repo read.
    const upper = await cli(['work', 'claims', '--repo', 'AshlrAI/Phantom']);
    expect(upper.code).toBe(0);
    expect(upper.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-repo-cli']);
    const absent = await cli(['work', 'claims', '--repo', 'other/repo']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    // A malformed --repo is a usage error — the same owner/name slug
    // grammar work feed's --repo validates under.
    expect(await cli(['work', 'claims', '--repo', 'has space'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--repo', 'noslash'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--repo', 'a/b/c'])).toMatchObject({ code: 2 });
  });

  it('filters by --priority, --thread, --in-reply-to and --result over the CLI flags', async () => {
    const postClaimed = async (id: string, body: unknown, priority: 'P0' | 'P1' = 'P1'): Promise<void> => {
      const posted = appendBusInbox({ id, from: 'planner', to: 'worker', priority,
        ttl: 3_600_000, body }, { root, now: () => NOW - 5_000 });
      expect(posted.status).toBe('posted');
      now = NOW;
      expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'worker-cli',
        leaseMs: 60_000, root }).status).toBe('acquired');
      now = NOW;
    };
    await postClaimed('msg-band-cli', { kind: 'note', thread: 't-cli', text: 'ping' }, 'P0');
    await postClaimed('msg-reply-cli', { kind: 'note', thread: 't-cli', text: 'answer', inReplyTo: 'msg-parent-cli' });
    await postClaimed('msg-result-cli', { kind: 'work.result', jobId: 'job-cli', claimKey: 'repo:ashlrai/phantom',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'failed' });
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    // Each flag keeps only the rows whose leased envelope proves the dim —
    // the plain claim's string body carries none of them and stays out.
    const byPriority = await cli(['work', 'claims', '--priority', 'P0']);
    expect(byPriority.code).toBe(0);
    expect(byPriority.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-band-cli']);
    const byThread = await cli(['work', 'claims', '--thread', 't-cli']);
    expect(byThread.code).toBe(0);
    expect(byThread.json.claims.map((row: { id: string }) => row.id).sort())
      .toEqual(['msg-band-cli', 'msg-reply-cli']);
    const byReply = await cli(['work', 'claims', '--in-reply-to', 'msg-parent-cli']);
    expect(byReply.code).toBe(0);
    expect(byReply.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-reply-cli']);
    const byResult = await cli(['work', 'claims', '--result', 'failed']);
    expect(byResult.code).toBe(0);
    expect(byResult.json.claims.map((row: { id: string }) => row.id)).toEqual(['msg-result-cli']);
    const absent = await cli(['work', 'claims', '--result', 'complete']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    // Malformed values are usage errors — the same enum and printable-label
    // grammars the sibling bus reads validate under.
    expect(await cli(['work', 'claims', '--priority', 'P9'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--thread', 'has space'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--in-reply-to', 'has space'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--result', 'bogus'])).toMatchObject({ code: 2 });
  });

  it('filters by --diverged on the leased envelope\'s resolved job feed state', async () => {
    // RQ-DIV announces then reports a terminal result newer than the
    // announcement — the reconciliation verdict --diverged narrows to;
    // the plain claim names no job and stays out.
    const posted = appendBusInbox({ id: 'msg-post-div', from: 'planner', to: 'worker', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.post', jobId: 'RQ-DIV', title: 'T', repo: 'a/b',
        claimKeys: ['queue:RQ-DIV'], provider: 'devin' } },
      { root, now: () => NOW - 30_000 });
    expect(posted.status).toBe('posted');
    const reported = appendBusInbox({ id: 'msg-result-div', from: 'worker', to: 'planner', priority: 'P1',
      ttl: 3_600_000, body: { kind: 'work.result', jobId: 'RQ-DIV', claimKey: 'queue:RQ-DIV',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' } },
      { root, now: () => NOW - 20_000 });
    expect(reported.status).toBe('posted');
    now = NOW;
    for (const id of ['msg-post-div', 'msg-result-div']) {
      expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'worker-cli',
        leaseMs: 60_000, root }).status).toBe('acquired');
    }
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    const diverged = await cli(['work', 'claims', '--diverged']);
    expect(diverged.code).toBe(0);
    expect(diverged.json.claims.map((row: { id: string }) => row.id).sort())
      .toEqual(['msg-post-div', 'msg-result-div']);
    // The verdict composes with --job: RQ-OK was never announced, so
    // nothing diverged under it.
    const scoped = await cli(['work', 'claims', '--diverged', '--job', 'RQ-DIV']);
    expect(scoped.code).toBe(0);
    expect(scoped.json.claims.map((row: { id: string }) => row.id).sort())
      .toEqual(['msg-post-div', 'msg-result-div']);
    const absent = await cli(['work', 'claims', '--diverged', '--job', 'RQ-OK']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
  });

  it('filters by --provider, --status and --tier over the cited job feed state', async () => {
    // RQ-CLAUDE announces for claude at frontier tier then moves to
    // running; RQ-DEVIN stays a queued devin mid-tier job with no
    // dispatch spec on RQ-NODISP — the plain claim names no job and
    // stays out of every filter.
    const claimed = async (id: string, body: unknown): Promise<void> => {
      const posted = appendBusInbox({ id, from: 'planner', to: 'worker', priority: 'P1',
        ttl: 3_600_000, body }, { root, now: () => NOW - 5_000 });
      expect(posted.status).toBe('posted');
      now = NOW;
      expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'worker-cli',
        leaseMs: 60_000, root }).status).toBe('acquired');
      now = NOW;
    };
    await claimed('msg-post-claude', { kind: 'work.post', jobId: 'RQ-CLAUDE', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-CLAUDE'], provider: 'claude',
      dispatch: { tier: 'frontier', scope: 's', acceptance: 'a' } });
    await claimed('msg-status-claude', { kind: 'work.status', jobId: 'RQ-CLAUDE', status: 'running' });
    await claimed('msg-post-devin', { kind: 'work.post', jobId: 'RQ-DEVIN', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-DEVIN'], provider: 'devin',
      dispatch: { tier: 'mid', scope: 's', acceptance: 'a' } });
    await claimed('msg-post-nodisp', { kind: 'work.post', jobId: 'RQ-NODISP', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-NODISP'], provider: 'devin' });
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    const ids = (page: { json: { claims: { id: string }[] } }) => page.json.claims.map(row => row.id).sort();
    const byProvider = await cli(['work', 'claims', '--provider', 'claude']);
    expect(byProvider.code).toBe(0);
    expect(ids(byProvider)).toEqual(['msg-post-claude', 'msg-status-claude']);
    const byStatus = await cli(['work', 'claims', '--status', 'running']);
    expect(byStatus.code).toBe(0);
    expect(ids(byStatus)).toEqual(['msg-post-claude', 'msg-status-claude']);
    const byQueued = await cli(['work', 'claims', '--status', 'queued']);
    expect(byQueued.code).toBe(0);
    expect(ids(byQueued)).toEqual(['msg-post-devin', 'msg-post-nodisp']);
    const byTier = await cli(['work', 'claims', '--tier', 'frontier']);
    expect(byTier.code).toBe(0);
    expect(ids(byTier)).toEqual(['msg-post-claude', 'msg-status-claude']);
    // A job announcing no dispatch spec declares no tier — 'work' is an
    // honest empty, and the filters compose conjunctively.
    const noTier = await cli(['work', 'claims', '--tier', 'work']);
    expect(noTier.code).toBe(0);
    expect(noTier.json.claims).toEqual([]);
    const composed = await cli(['work', 'claims', '--provider', 'claude', '--status', 'running', '--tier', 'frontier']);
    expect(composed.code).toBe(0);
    expect(ids(composed)).toEqual(['msg-post-claude', 'msg-status-claude']);
    const scoped = await cli(['work', 'claims', '--provider', 'devin', '--job', 'RQ-DEVIN']);
    expect(scoped.code).toBe(0);
    expect(ids(scoped)).toEqual(['msg-post-devin']);
    // Malformed values are usage errors — the same closed enums the
    // sibling work reads validate under.
    expect(await cli(['work', 'claims', '--provider', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--status', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--tier', 'bogus'])).toMatchObject({ code: 2 });
  });

  it('filters by --announcer/--exclude-announcer over the cited job feed state', async () => {
    // planner announces RQ-ALPHA; architect announces RQ-BETA under its
    // handle and RQ-GAMMA under the lane-arch alias — the same registered
    // identity, so either ref names the same announcer. The RQ-BETA
    // result receipt arrives from worker — peer outcome evidence carries
    // no owner check where a work.status would refuse the whole feed —
    // proving the filter decides on the cited job's owner, never the
    // leased envelope's sender.
    registerAgentIdentity({ handle: 'architect', aliases: ['lane-arch'] }, { root });
    const claimed = async (id: string, from: string, body: unknown): Promise<void> => {
      const posted = appendBusInbox({ id, from, to: 'worker', priority: 'P1',
        ttl: 3_600_000, body }, { root, now: () => NOW - 5_000 });
      expect(posted.status).toBe('posted');
      now = NOW;
      expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'worker-cli',
        leaseMs: 60_000, root }).status).toBe('acquired');
      now = NOW;
    };
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    await claimed('msg-post-planner', 'planner', post('RQ-ALPHA'));
    await claimed('msg-post-arch', 'architect', post('RQ-BETA'));
    await claimed('msg-post-alias', 'lane-arch', post('RQ-GAMMA'));
    await claimed('msg-result-arch', 'worker', { kind: 'work.result', jobId: 'RQ-BETA',
      claimKey: 'queue:RQ-BETA', queueId: 'peer-work-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      receiptId: 'pw-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', outcome: 'complete' });
    seedClaim(root, 'msg-plain-cli', 'worker-cli', { receivedAt: NOW - 3_000 });
    const ids = (page: { json: { claims: { id: string }[] } }) => page.json.claims.map(row => row.id).sort();
    const byAnnouncer = await cli(['work', 'claims', '--announcer', 'architect']);
    expect(byAnnouncer.code).toBe(0);
    expect(ids(byAnnouncer)).toEqual(['msg-post-alias', 'msg-post-arch', 'msg-result-arch']);
    const byAlias = await cli(['work', 'claims', '--announcer', 'lane-arch']);
    expect(byAlias.code).toBe(0);
    expect(ids(byAlias)).toEqual(['msg-post-alias', 'msg-post-arch', 'msg-result-arch']);
    const byPlanner = await cli(['work', 'claims', '--announcer', 'planner']);
    expect(byPlanner.code).toBe(0);
    expect(ids(byPlanner)).toEqual(['msg-post-planner']);
    const absent = await cli(['work', 'claims', '--announcer', 'agent-9']);
    expect(absent.code).toBe(0);
    expect(absent.json.claims).toEqual([]);
    const excluded = await cli(['work', 'claims', '--exclude-announcer', 'architect']);
    expect(excluded.code).toBe(0);
    expect(ids(excluded)).toEqual(['msg-post-planner']);
    const composed = await cli(['work', 'claims', '--announcer', 'architect', '--job', 'RQ-BETA']);
    expect(composed.code).toBe(0);
    expect(ids(composed)).toEqual(['msg-post-arch', 'msg-result-arch']);
    // Malformed values are usage errors — the same printable routing-label
    // bound --job/--id validate under (a core 'invalid', still exit 2).
    expect(await cli(['work', 'claims', '--announcer', 'bad label'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--exclude-announcer', 'bad label'])).toMatchObject({ code: 2 });
  });

  it('frames the list as untrusted data and reports usage errors', async () => {
    seedClaim(root, 'msg-frame', 'worker-frame', { receivedAt: NOW - 5_000 });
    const framed = await cli(['work', 'claims', '--frame', 'claude'], false);
    expect(framed.code).toBe(0);
    expect(framed.text).toContain('BEGIN UNTRUSTED AGENT BUS WORK CLAIMS');
    expect(framed.text).toContain('END UNTRUSTED AGENT BUS WORK CLAIMS');
    expect(framed.text).toContain('msg-frame owner=worker-frame state=live');
    const framedJson = await cli(['work', 'claims', '--frame', 'codex']);
    expect(framedJson.json.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK CLAIMS');
    expect(await cli(['work', 'claims', '--state', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--limit', '0'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--limit', '1025'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', '--frame', 'bogus-cli'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'claims', 'extra-positional'])).toMatchObject({ code: 2 });
    // A malformed --id is a core 'invalid', still exit 2.
    expect(await cli(['work', 'claims', '--id', 'bad id'])).toMatchObject({ code: 2 });
  });
});
