import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listBusWorkStatuses } from '../src/core/agents/bus-statuses.js';
import { acquireCoordination, setWorkStatus } from '../src/core/agents/claim-store.js';
import { registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import type { WorkResultOutcome } from '../src/core/agents/bus-v2-schema.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const status = (root: string, jobId: string, over: Partial<Parameters<typeof setWorkStatus>[0]> = {}) =>
  setWorkStatus({ root, jobId, owner: 'dot-main', provider: 'devin', repo: 'ashlrai/phantom',
    claimKeys: [`queue:${jobId}`], status: 'running', updatedAt: NOW, ...over });

let resultSeq = 0;
/** Append one retained `work.result` receipt at a controlled receivedAt — the citation the feed's result join and this read's citation join share. */
function workResult(root: string, jobId: string, outcome: WorkResultOutcome, receivedAt: number,
    over: Record<string, unknown> = {}): void {
  const envelope: BusEnvelope = {
    id: `result-${++resultSeq}`, from: 'agent:worker', to: 'leaders', priority: 'P2', ttl: 600_000,
    body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
      queueId: 'peer-work-0123456789abcdef0123456789abcdef',
      receiptId: 'pw-0123456789abcdef0123456789abcdef',
      outcome, ...over },
  };
  expect(appendBusInbox(envelope, { root, now: () => receivedAt }).status).toBe('posted');
}

let postSeq = 0;
/** Append one retained `work.post` announcement — the feed job the announcement-scoped filters (`to`/`with`/`priority`/`tier`/`channel`/`topic`/`id`) match the status row's job id against; returns the wire id the job cites as `postId`. */
function workPost(root: string, jobId: string, body: Record<string, unknown> = {},
    envelope: Record<string, unknown> = {}): string {
  const id = `post-${++postSeq}`;
  const appended: BusEnvelope = {
    id, from: 'agent:announcer', to: 'agent:worker', priority: 'P2', ttl: 600_000,
    body: { kind: 'work.post', jobId, title: `Job ${jobId}`, repo: 'ashlrai/phantom',
      claimKeys: [`queue:${jobId}`], provider: 'devin', ...body },
    ...envelope,
  } as BusEnvelope;
  expect(appendBusInbox(appended, { root, now: () => NOW }).status).toBe('posted');
  return id;
}

describe('listBusWorkStatuses', () => {
  it('reports a verified-empty store as missing, then lists recorded statuses newest-first', () => {
    const root = tempDir('bus-statuses-');
    expect(listBusWorkStatuses({ root, now: NOW }))
      .toEqual({ status: 'ok', source: 'missing', statuses: [], asOf: new Date(NOW).toISOString() });
    status(root, 'RQ-OLD', { updatedAt: NOW - 60_000, status: 'done' });
    status(root, 'RQ-NEW', { updatedAt: NOW, status: 'running' });
    status(root, 'RQ-MID', { updatedAt: NOW - 30_000, status: 'blocked' });
    const listed = listBusWorkStatuses({ root, now: NOW });
    expect(listed).toMatchObject({ status: 'ok', source: 'available' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses.map(row => row.jobId)).toEqual(['RQ-NEW', 'RQ-MID', 'RQ-OLD']);
    expect(listed.statuses[0]).toMatchObject({ jobId: 'RQ-NEW', owner: 'dot-main', provider: 'devin',
      repo: 'ashlrai/phantom', status: 'running', updatedAt: NOW, claimKeys: ['queue:RQ-NEW'] });
  });

  it('keeps one row per job id — the newest recorded status wins the upsert', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1', { status: 'queued', updatedAt: NOW - 10_000 });
    status(root, 'RQ-1', { status: 'running', updatedAt: NOW, owner: 'other-seat' });
    status(root, 'RQ-2', { status: 'done', updatedAt: NOW - 5_000 });
    const listed = listBusWorkStatuses({ root, now: NOW });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses).toHaveLength(2);
    const row = listed.statuses.find(item => item.jobId === 'RQ-1');
    expect(row).toMatchObject({ status: 'running', owner: 'other-seat', updatedAt: NOW });
  });

  it('filters by job, status, repo and the updatedAt window', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-A', { status: 'running', repo: 'ashlrai/phantom', updatedAt: NOW - 50_000 });
    status(root, 'RQ-B', { status: 'done', repo: 'ashlrai/other', updatedAt: NOW - 20_000 });
    status(root, 'RQ-C', { status: 'blocked', repo: 'AshlrAI/Phantom', updatedAt: NOW });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'RQ-A' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-A' }] });
    expect(listBusWorkStatuses({ root, now: NOW, status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-B' }] });
    expect(listBusWorkStatuses({ root, now: NOW, repo: 'AshlrAI/Phantom' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-C' }, { jobId: 'RQ-A' }] });
    // [since, before) on updatedAt: RQ-A and RQ-B sit inside, RQ-C at NOW is not before NOW.
    const windowed = listBusWorkStatuses({ root, now: NOW, since: NOW - 60_000, before: NOW - 10_000 });
    expect(windowed).toMatchObject({ status: 'ok' });
    if (windowed.status !== 'ok') throw new Error('expected ok');
    expect(windowed.statuses.map(row => row.jobId)).toEqual(['RQ-B', 'RQ-A']);
    expect(listBusWorkStatuses({ root, now: NOW, repo: 'not a slug' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, status: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'bad job' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, since: -1 })).toMatchObject({ status: 'invalid' });
  });

  it('filters by provider under the same PROVIDERS enum work feed --provider validates', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-A', { provider: 'devin', updatedAt: NOW - 30_000 });
    status(root, 'RQ-B', { provider: 'claude', updatedAt: NOW - 20_000 });
    status(root, 'RQ-C', { provider: 'devin', status: 'done', updatedAt: NOW });
    const devin = listBusWorkStatuses({ root, now: NOW, provider: 'devin' });
    expect(devin).toMatchObject({ status: 'ok' });
    if (devin.status !== 'ok') throw new Error('expected ok');
    expect(devin.statuses.map(row => row.jobId)).toEqual(['RQ-C', 'RQ-A']);
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'claude' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-B', provider: 'claude' }] });
    // Provider composes with the other filters like every bus read's flags do.
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'devin', status: 'running' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-A' }] });
    // A provider outside the closed PROVIDERS enum is invalid, never an empty page.
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'bogus' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, provider: 'Devin' })).toMatchObject({ status: 'invalid' });
  });

  it('filters by claim-key overlap under the claimKeysOverlap verdict claim list --key shares', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-REPO', { claimKeys: ['repo:AshlrAI/Phantom'], updatedAt: NOW - 50_000 });
    status(root, 'RQ-PATH', { claimKeys: ['path:ashlrai/phantom:src/**'], updatedAt: NOW - 40_000 });
    status(root, 'RQ-QUEUE', { claimKeys: ['queue:RQ-QUEUE'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-PR', { claimKeys: ['pr:ashlrai/phantom#42'], updatedAt: NOW - 20_000 });
    status(root, 'RQ-OTHER', { claimKeys: ['repo:ashlrai/other'], updatedAt: NOW - 10_000 });
    status(root, 'RQ-NONE', { claimKeys: [], updatedAt: NOW });
    // repo: matches repo:/path: declarations in that repo — the stored
    // repo:AshlrAI/Phantom casing still overlaps the lowercase query.
    const byRepo = listBusWorkStatuses({ root, now: NOW, claimKey: 'repo:ashlrai/phantom' });
    if (byRepo.status !== 'ok') throw new Error('expected ok');
    expect(byRepo.statuses.map(row => row.jobId)).toEqual(['RQ-PATH', 'RQ-REPO']);
    // path: matches overlapping path globs plus the covering whole-repo claim.
    const byPath = listBusWorkStatuses({ root, now: NOW, claimKey: 'path:ashlrai/phantom:src/core/**' });
    if (byPath.status !== 'ok') throw new Error('expected ok');
    expect(byPath.statuses.map(row => row.jobId)).toEqual(['RQ-PATH', 'RQ-REPO']);
    // queue:/pr: match same-kind keys only — other kinds never cross.
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'queue:RQ-QUEUE' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-QUEUE' }] });
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'pr:ashlrai/phantom#42' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-PR' }] });
    // A well-formed key nothing overlaps — and a row declaring no keys —
    // is an honest empty match, never a widened one.
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'queue:absent' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'repo:ashlrai/phantom', job: 'RQ-NONE' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    // Malformed keys are invalid, never a silent empty page; the filter
    // composes with the other registry filters.
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'not a key' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'repo:bad' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, claimKey: 'repo:ashlrai/phantom', status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [] });
  });

  it('filters by owner through the identity registry and excludes one holder', () => {
    const root = tempDir('bus-statuses-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    status(root, 'RQ-1', { owner: 'atlas' });
    status(root, 'RQ-2', { owner: 'agent:atlas' });
    status(root, 'RQ-3', { owner: 'lane-atlas' });
    status(root, 'RQ-4', { owner: 'unregistered' });
    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusWorkStatuses({ root, now: NOW, owner: ref });
      expect(listed).toMatchObject({ status: 'ok',
        owner: { ref, identity: atlasId, registry: 'available' } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.statuses.map(row => row.jobId).sort()).toEqual(['RQ-1', 'RQ-2', 'RQ-3']);
    }
    const excluded = listBusWorkStatuses({ root, now: NOW, excludeOwner: 'atlas' });
    if (excluded.status !== 'ok') throw new Error('expected ok');
    expect(excluded.statuses.map(row => row.jobId)).toEqual(['RQ-4']);
    // Owner and job filters compose.
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'atlas', job: 'RQ-2' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-2' }] });
    // An unresolvable owner falls back to the exact label and says so.
    const labelOnly = listBusWorkStatuses({ root, now: NOW, owner: 'unregistered' });
    expect(labelOnly).toMatchObject({ status: 'ok',
      owner: { ref: 'unregistered', identity: null, registry: 'available' } });
    // A missing store stays an honest empty list; malformed labels are invalid.
    expect(listBusWorkStatuses({ root: tempDir('bus-statuses-'), now: NOW, owner: 'atlas' }))
      .toMatchObject({ status: 'ok', source: 'missing', statuses: [],
        owner: { ref: 'atlas', identity: null, registry: 'missing' } });
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'bad owner' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact owner label when the registry is unreadable', () => {
    const root = tempDir('bus-statuses-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    status(root, 'RQ-1', { owner: 'atlas' });
    status(root, 'RQ-2', { owner: 'agent:atlas' });
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    const listed = listBusWorkStatuses({ root, now: NOW, owner: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      owner: { ref: 'atlas', identity: null, registry: 'unavailable' } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.statuses.map(row => row.jobId)).toEqual(['RQ-1']);
  });

  it('searches the rendered row fields with --contains and pages with --limit', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-ALPHA', { status: 'running', claimKeys: ['queue:RQ-ALPHA', 'path:ashlrai/phantom:src/**'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-BETA', { status: 'done', owner: 'beta-seat', repo: 'ashlrai/other', updatedAt: NOW - 10_000 });
    status(root, 'RQ-GAMMA', { status: 'idle', provider: 'claude', updatedAt: NOW });
    // A claim-key needle matches the row that declares it.
    const byKey = listBusWorkStatuses({ root, now: NOW, contains: 'src/**' });
    if (byKey.status !== 'ok') throw new Error('expected ok');
    expect(byKey.statuses.map(row => row.jobId)).toEqual(['RQ-ALPHA']);
    // A provider needle matches across rows.
    expect(listBusWorkStatuses({ root, now: NOW, contains: 'claude' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-GAMMA' }] });
    // --limit pages newest-first and reports the honest truncation pair.
    const paged = listBusWorkStatuses({ root, now: NOW, limit: 2 });
    expect(paged).toMatchObject({ status: 'ok', matched: 3, omitted: 1 });
    if (paged.status !== 'ok') throw new Error('expected ok');
    expect(paged.statuses.map(row => row.jobId)).toEqual(['RQ-GAMMA', 'RQ-BETA']);
    expect(listBusWorkStatuses({ root, now: NOW, contains: '   ' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, limit: 0 })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, limit: 513 })).toMatchObject({ status: 'invalid' });
  });

  it('joins live coordination holds under claims and annotates open rows only', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-HELD', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-FREE', { status: 'rescheduled', claimKeys: ['repo:fake/repo', 'queue:RQ-FREE'], updatedAt: NOW - 20_000 });
    status(root, 'RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    status(root, 'RQ-RUN', { status: 'running', claimKeys: ['queue:RQ-RUN'], updatedAt: NOW });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    const listed = listBusWorkStatuses({ root, now: NOW, claims: true });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      claims: { source: 'available', truncated: false } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // Every row declaring the held key lists the same live lease once per
    // job id, in the rows' newest-first order — the hold names the registry
    // row whose scope it blocks.
    expect(listed.claims?.holds).toEqual([
      { jobId: 'RQ-DONE', claimKey: 'repo:fake/repo', owner: 'fake-holder', leaseUntil: NOW + 60_000,
        origin: 'resource', sourceId: 'work:fake-claim' },
      { jobId: 'RQ-FREE', claimKey: 'repo:fake/repo', owner: 'fake-holder', leaseUntil: NOW + 60_000,
        origin: 'resource', sourceId: 'work:fake-claim' },
      { jobId: 'RQ-HELD', claimKey: 'repo:fake/repo', owner: 'fake-holder', leaseUntil: NOW + 60_000,
        origin: 'resource', sourceId: 'work:fake-claim' },
    ]);
    const byId = new Map(listed.statuses.map(row => [row.jobId, row]));
    // Every declared key held: provably not claimable.
    expect(byId.get('RQ-HELD')).toMatchObject({ claimable: false, heldKeys: ['repo:fake/repo'], freeKeys: [] });
    // One key held, one provably free under complete coverage.
    expect(byId.get('RQ-FREE')).toMatchObject({ claimable: true, heldKeys: ['repo:fake/repo'],
      freeKeys: ['queue:RQ-FREE'] });
    // Non-open rows keep no claim annotation — claimable has no meaning off the open set.
    for (const jobId of ['RQ-DONE', 'RQ-RUN']) {
      expect(byId.get(jobId)).not.toHaveProperty('claimable');
      expect(byId.get(jobId)).not.toHaveProperty('freeKeys');
      expect(byId.get(jobId)).not.toHaveProperty('heldKeys');
    }
    // Without the claims join the fields stay absent entirely.
    const plain = listBusWorkStatuses({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.claims).toBeUndefined();
    expect(plain.statuses.every(row => !('claimable' in row))).toBe(true);
    // Fencing tokens never leave the store.
    expect(JSON.stringify(listed)).not.toContain('token');
  });

  it('filters open candidates and provably-claimable rows under the feed rules', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-HELD', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 40_000 });
    status(root, 'RQ-FREE', { status: 'rescheduled', claimKeys: ['repo:fake/repo', 'queue:RQ-FREE'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-DONE', { status: 'done', claimKeys: ['queue:RQ-DONE'], updatedAt: NOW - 20_000 });
    status(root, 'RQ-NOKEY', { status: 'queued', claimKeys: [], updatedAt: NOW - 10_000 });
    status(root, 'RQ-RUN', { status: 'running', claimKeys: ['queue:RQ-RUN'], updatedAt: NOW });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    // --open keeps queued/rescheduled rows still declaring claim scope whose
    // every declared key is not provably held — RQ-HELD drops (its only key is
    // held), RQ-FREE stays (queue:RQ-FREE is free), non-open and keyless rows drop.
    const open = listBusWorkStatuses({ root, now: NOW, open: true });
    expect(open).toMatchObject({ status: 'ok', claims: { source: 'available', truncated: false } });
    if (open.status !== 'ok') throw new Error('expected ok');
    expect(open.statuses.map(row => row.jobId)).toEqual(['RQ-FREE']);
    // --claimable keeps only rows whose claimable verdict is provably true.
    const claimable = listBusWorkStatuses({ root, now: NOW, claimable: true });
    if (claimable.status !== 'ok') throw new Error('expected ok');
    expect(claimable.statuses.map(row => row.jobId)).toEqual(['RQ-FREE']);
    // Both imply the claims join — the result carries claims and the
    // per-key annotations exactly like --claims.
    expect(claimable.claims).toBeDefined();
    expect(claimable.statuses[0]).toMatchObject({ claimable: true, heldKeys: ['repo:fake/repo'],
      freeKeys: ['queue:RQ-FREE'] });
    // The filters compose with the other registry filters and page honestly.
    expect(listBusWorkStatuses({ root, now: NOW, open: true, claimable: true, limit: 1 }))
      .toMatchObject({ status: 'ok', matched: 1, omitted: 0 });
    expect(listBusWorkStatuses({ root, now: NOW, open: true, status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [] });
  });

  it('filters by claim holder through the identity registry over the claims join', () => {
    const root = tempDir('bus-statuses-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    status(root, 'RQ-HELD', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 40_000 });
    status(root, 'RQ-FREE', { status: 'rescheduled', claimKeys: ['repo:fake/repo', 'queue:RQ-FREE'], updatedAt: NOW - 30_000 });
    status(root, 'RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 20_000 });
    status(root, 'RQ-OTHER', { status: 'queued', claimKeys: ['queue:RQ-OTHER'], updatedAt: NOW - 10_000 });
    status(root, 'RQ-NOKEY', { status: 'queued', claimKeys: [], updatedAt: NOW });
    // Two live leases on the shared repo key — one per holder identity.
    const atlasClaim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'agent:atlas',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:atlas-claim', now: NOW };
    expect(acquireCoordination(atlasClaim).status).toBe('acquired');
    const seatClaim = { root, origin: 'resource' as const, key: 'queue:RQ-OTHER', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:seat-claim', now: NOW };
    expect(acquireCoordination(seatClaim).status).toBe('acquired');

    // Every ref spelling of the atlas identity keeps the rows its hold blocks —
    // the durable-registry answer to "which feed-forgotten jobs is this seat holding".
    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusWorkStatuses({ root, now: NOW, holder: ref });
      expect(listed).toMatchObject({ status: 'ok',
        holder: { ref, identity: atlasId, registry: 'available' },
        claims: { source: 'available', truncated: false } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.statuses.map(row => row.jobId)).toEqual(['RQ-DONE', 'RQ-FREE', 'RQ-HELD']);
      // The join is implied — holds and per-key annotations ride along exactly like --claims.
      expect(listed.claims?.holds.length).toBeGreaterThan(0);
    }
    // A different holder sees only the rows its own lease blocks.
    const seat = listBusWorkStatuses({ root, now: NOW, holder: 'fake-holder' });
    if (seat.status !== 'ok') throw new Error('expected ok');
    expect(seat.holder).toMatchObject({ ref: 'fake-holder', identity: null, registry: 'available' });
    expect(seat.statuses.map(row => row.jobId)).toEqual(['RQ-OTHER']);
    // An unresolvable ref and a holder nothing leases are honest empty matches.
    expect(listBusWorkStatuses({ root, now: NOW, holder: 'nobody' }))
      .toMatchObject({ status: 'ok', holder: { ref: 'nobody', identity: null }, statuses: [] });
    // The filter composes with the scalar filters and pages honestly.
    expect(listBusWorkStatuses({ root, now: NOW, holder: 'atlas', status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DONE' }] });
    expect(listBusWorkStatuses({ root, now: NOW, holder: 'atlas', limit: 1 }))
      .toMatchObject({ status: 'ok', matched: 3, omitted: 2 });
    // --holder decides over hold owner labels, never the row's announcer:
    // RQ-DONE's announcer is dot-main yet atlas's lease still lists it.
    const done = listBusWorkStatuses({ root, now: NOW, holder: 'atlas', job: 'RQ-DONE' });
    expect(done).toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DONE', owner: 'dot-main' }] });
    // No live leases means an honest empty match — the implied join still
    // reports its verified hold coverage rather than inventing a holder.
    const empty = tempDir('bus-statuses-');
    status(empty, 'RQ-LONE', { claimKeys: ['queue:RQ-LONE'], updatedAt: NOW });
    const lone = listBusWorkStatuses({ root: empty, now: NOW, holder: 'atlas' });
    expect(lone).toMatchObject({ status: 'ok', source: 'available', statuses: [],
      claims: { source: 'available', truncated: false, holds: [] } });
    // Malformed holder labels are invalid like --owner/--exclude-owner.
    expect(listBusWorkStatuses({ root, now: NOW, holder: 'bad holder' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact hold-owner label when the registry is unreadable', () => {
    const root = tempDir('bus-statuses-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    status(root, 'RQ-1', { claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'agent:atlas',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:atlas-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    // Unknown identity state never widens: 'atlas' matches only the literal
    // hold owner label, so the agent:-prefixed lease owner stays unmatched.
    const listed = listBusWorkStatuses({ root, now: NOW, holder: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      holder: { ref: 'atlas', identity: null, registry: 'unavailable' }, statuses: [] });
    const exact = listBusWorkStatuses({ root, now: NOW, holder: 'agent:atlas' });
    if (exact.status !== 'ok') throw new Error('expected ok');
    expect(exact.statuses.map(row => row.jobId)).toEqual(['RQ-1']);
  });

  it('reports provably-free keys on an empty claims table and regroups holds under the page', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-NEW', { status: 'queued', claimKeys: ['queue:RQ-NEW'], updatedAt: NOW });
    status(root, 'RQ-OLD', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    // A page showing only the newest row drops the older row's hold — a hold
    // never names a row --limit hid — while matched/omitted stay honest.
    const paged = listBusWorkStatuses({ root, now: NOW, claims: true, limit: 1 });
    expect(paged).toMatchObject({ status: 'ok', matched: 2, omitted: 1,
      claims: { source: 'available', truncated: false, holds: [] } });
    if (paged.status !== 'ok') throw new Error('expected ok');
    expect(paged.statuses.map(row => row.jobId)).toEqual(['RQ-NEW']);
    // RQ-NEW's own queue key is free, so its open row reads claimable.
    expect(paged.statuses[0]).toMatchObject({ claimable: true, heldKeys: [], freeKeys: ['queue:RQ-NEW'] });
    // The unpaged read keeps the older row's hold.
    const full = listBusWorkStatuses({ root, now: NOW, claims: true });
    if (full.status !== 'ok') throw new Error('expected ok');
    expect(full.claims?.holds).toEqual([
      { jobId: 'RQ-OLD', claimKey: 'repo:fake/repo', owner: 'fake-holder', leaseUntil: NOW + 60_000,
        origin: 'resource', sourceId: 'work:fake-claim' },
    ]);
  });

  it('keeps an unreadable table unavailable rather than zero', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1');
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(listBusWorkStatuses({ root, now: NOW })).toEqual({ status: 'unavailable', asOf: new Date(NOW).toISOString() });
    expect(listBusWorkStatuses({ root, now: NOW, job: 'RQ-1' })).toMatchObject({ status: 'unavailable' });
    expect(listBusWorkStatuses({ root, now: NOW, owner: 'dot-main' })).toMatchObject({ status: 'unavailable' });
  });

  it('joins retained work.result citations under result and reports coverage', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-A', { status: 'running', updatedAt: NOW - 50_000 });
    status(root, 'RQ-B', { status: 'done', updatedAt: NOW - 40_000 });
    status(root, 'RQ-C', { status: 'running', updatedAt: NOW - 30_000 });
    workResult(root, 'RQ-A', 'complete', NOW - 20_000, { reason: 'tests-pass' });
    workResult(root, 'RQ-B', 'failed', NOW - 10_000);

    const completed = listBusWorkStatuses({ root, now: NOW, result: 'complete' });
    expect(completed).toMatchObject({ status: 'ok', results: { source: 'available', skipped: 0 } });
    if (completed.status !== 'ok') throw new Error('expected ok');
    expect(completed.statuses.map(row => row.jobId)).toEqual(['RQ-A']);
    expect(completed.statuses[0]!.result).toMatchObject({ outcome: 'complete', reason: 'tests-pass',
      from: 'agent:worker', receivedAt: NOW - 20_000 });
    // --result failed keeps the done row whose dispatch reported failure —
    // the outcome filter reads the citation, never the recorded status.
    const failed = listBusWorkStatuses({ root, now: NOW, result: 'failed' });
    expect(failed).toMatchObject({ status: 'ok', results: { source: 'available', skipped: 0 } });
    if (failed.status !== 'ok') throw new Error('expected ok');
    expect(failed.statuses.map(row => row.jobId)).toEqual(['RQ-B']);
    // A row with no retained result citation never matches a positive
    // outcome filter — unknown stays out, never counted as any outcome.
    expect(listBusWorkStatuses({ root, now: NOW, result: 'admitted' }))
      .toMatchObject({ status: 'ok', statuses: [], results: { source: 'available', skipped: 0 } });
    expect(listBusWorkStatuses({ root, now: NOW, result: 'bogus' })).toMatchObject({ status: 'invalid' });
    // Without result/diverged the join never runs — no citation fields, no results coverage.
    const plain = listBusWorkStatuses({ root, now: NOW });
    expect(plain).toMatchObject({ status: 'ok' });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain).not.toHaveProperty('results');
    expect(plain.statuses.every(row => !('result' in row) && !('diverged' in row))).toBe(true);
  });

  it('marks and filters diverged rows under diverged with the shared feed verdict', () => {
    const root = tempDir('bus-statuses-');
    // A terminal result newer than the last status move on a non-terminal row.
    status(root, 'RQ-DIVERGED', { status: 'running', updatedAt: NOW - 50_000 });
    workResult(root, 'RQ-DIVERGED', 'complete', NOW - 10_000);
    // The same evidence on a terminal row — already reconciled, never diverged.
    status(root, 'RQ-DONE', { status: 'done', updatedAt: NOW - 50_000 });
    workResult(root, 'RQ-DONE', 'failed', NOW - 10_000);
    // A result older than the last status move — the status already answered it.
    status(root, 'RQ-OLDER', { status: 'running', updatedAt: NOW - 10_000 });
    workResult(root, 'RQ-OLDER', 'complete', NOW - 50_000);
    // A non-terminal outcome never diverges; no result never diverges.
    status(root, 'RQ-ADMITTED', { status: 'running', updatedAt: NOW - 50_000 });
    workResult(root, 'RQ-ADMITTED', 'admitted', NOW - 10_000);
    status(root, 'RQ-SILENT', { status: 'running', updatedAt: NOW - 50_000 });

    const diverged = listBusWorkStatuses({ root, now: NOW, diverged: true });
    expect(diverged).toMatchObject({ status: 'ok', results: { source: 'available', skipped: 0 } });
    if (diverged.status !== 'ok') throw new Error('expected ok');
    expect(diverged.statuses.map(row => row.jobId)).toEqual(['RQ-DIVERGED']);
    expect(diverged.statuses[0]).toMatchObject({ diverged: true,
      result: { outcome: 'complete', receivedAt: NOW - 10_000 } });
    // --result implies the same join: surviving rows carry their citation
    // and the divergence verdict rides along under an outcome filter.
    const byOutcome = listBusWorkStatuses({ root, now: NOW, result: 'complete' });
    if (byOutcome.status !== 'ok') throw new Error('expected ok');
    const rows = new Map(byOutcome.statuses.map(row => [row.jobId, row]));
    expect([...rows.keys()].sort()).toEqual(['RQ-DIVERGED', 'RQ-OLDER']);
    expect(rows.get('RQ-DIVERGED')).toMatchObject({ diverged: true });
    expect(rows.get('RQ-OLDER')).not.toHaveProperty('diverged');
    expect(rows.get('RQ-OLDER')!.result).toMatchObject({ outcome: 'complete', receivedAt: NOW - 50_000 });
    // The verdict composes with the other filters like every bus read's flags do.
    expect(listBusWorkStatuses({ root, now: NOW, diverged: true, status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [] });
  });

  it('reads the newest retained result citation per job in cursor order, never receipt clock', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-MULTI', { status: 'running', updatedAt: NOW - 60_000 });
    // Cursor order wins even when the receipt clock moves backwards — the
    // same rule the feed's citation join keeps.
    workResult(root, 'RQ-MULTI', 'failed', NOW - 10_000);
    workResult(root, 'RQ-MULTI', 'complete', NOW - 50_000);
    const completed = listBusWorkStatuses({ root, now: NOW, result: 'complete' });
    if (completed.status !== 'ok') throw new Error('expected ok');
    expect(completed.statuses.map(row => row.jobId)).toEqual(['RQ-MULTI']);
    expect(completed.statuses[0]!.result).toMatchObject({ outcome: 'complete', receivedAt: NOW - 50_000 });
    expect(listBusWorkStatuses({ root, now: NOW, result: 'failed' }))
      .toMatchObject({ status: 'ok', statuses: [] });
  });

  it('reports missing retained coverage honestly and unavailable when the citation scan fails', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1', { status: 'running', updatedAt: NOW });
    // No bus-inbox store at all: a verified-empty citation join, so the
    // outcome filters honestly match nothing — never an unavailable read.
    expect(listBusWorkStatuses({ root, now: NOW, result: 'complete' }))
      .toMatchObject({ status: 'ok', statuses: [], results: { source: 'missing', skipped: 0 } });
    expect(listBusWorkStatuses({ root, now: NOW, diverged: true }))
      .toMatchObject({ status: 'ok', statuses: [], results: { source: 'missing', skipped: 0 } });
    // A damaged retained store makes the filtered question unprovable —
    // the whole read reports unavailable rather than a silently
    // unfiltered page, the same honesty claim list --diverged keeps.
    mkdirSync(join(root, 'bus-inbox'), { recursive: true });
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'invalid JSON');
    expect(listBusWorkStatuses({ root, now: NOW, result: 'complete' }))
      .toMatchObject({ status: 'unavailable' });
    expect(listBusWorkStatuses({ root, now: NOW, diverged: true }))
      .toMatchObject({ status: 'unavailable' });
    // Without the citation filters the same damaged store never matters —
    // the statuses registry itself stays readable.
    expect(listBusWorkStatuses({ root, now: NOW })).toMatchObject({ status: 'ok' });
  });

  it('filters by announcement evidence through the retained feed join', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-DM', { status: 'running', updatedAt: NOW - 40_000 });
    status(root, 'RQ-ROOM', { status: 'queued', updatedAt: NOW - 30_000 });
    status(root, 'RQ-PEER', { status: 'running', updatedAt: NOW - 20_000 });
    status(root, 'RQ-ELSE', { status: 'done', updatedAt: NOW - 10_000 });
    status(root, 'RQ-FORGOTTEN', { status: 'running', updatedAt: NOW });
    const dmPost = workPost(root, 'RQ-DM', {}, { to: 'agent:worker', priority: 'P0' });
    workPost(root, 'RQ-ROOM',
      { dispatch: { tier: 'work', scope: 'the scope', acceptance: 'the check' } },
      { to: 'group:release:general' });
    workPost(root, 'RQ-PEER', {}, { from: 'agent:peer', to: 'agent:worker', priority: 'P1' });
    workPost(root, 'RQ-ELSE', {}, { to: 'agent:someone-else' });
    // RQ-FORGOTTEN keeps a registry row but its announcement already rolled
    // off the retained store — it can never prove an announcement match.

    // --to keeps rows whose announcement was addressed to the ref under the
    // feed's pending-to rule; the feed-forgotten row never matches.
    const addressed = listBusWorkStatuses({ root, now: NOW, to: 'agent:worker' });
    expect(addressed).toMatchObject({ status: 'ok', feed: { skipped: 0 } });
    if (addressed.status !== 'ok') throw new Error('expected ok');
    expect(addressed.statuses.map(row => row.jobId)).toEqual(['RQ-PEER', 'RQ-DM']);
    // --with requires --to and keeps only the named two-way exchange — the
    // same rule every bus --with read shares, replacing the plain to match.
    const exchange = listBusWorkStatuses({ root, now: NOW, to: 'agent:worker', with: 'agent:peer' });
    if (exchange.status !== 'ok') throw new Error('expected ok');
    expect(exchange.statuses.map(row => row.jobId)).toEqual(['RQ-PEER']);
    expect(listBusWorkStatuses({ root, now: NOW, with: 'agent:peer' })).toMatchObject({ status: 'invalid' });
    // --priority/--tier read the announcement envelope's own band and
    // declared dispatch spec; a job with no dispatch never matches a tier.
    expect(listBusWorkStatuses({ root, now: NOW, priority: 'P0' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, priority: 'P2' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-ELSE' }, { jobId: 'RQ-ROOM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, tier: 'work' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-ROOM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, tier: 'fast' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    // --channel/--topic match the group:<room>:<topic> announcement address
    // under the feed's prefix/topic rules.
    expect(listBusWorkStatuses({ root, now: NOW, channel: 'release' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-ROOM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, topic: 'general' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-ROOM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, topic: 'deploy' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    // --id matches the wire id the job's retained citations carry — here the
    // work.post announcement itself.
    expect(listBusWorkStatuses({ root, now: NOW, id: dmPost }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, id: 'post-999' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    // The filters compose with each other and the scalar filters like every
    // bus read's flags do, and page honestly under --limit.
    expect(listBusWorkStatuses({ root, now: NOW, to: 'agent:worker', priority: 'P0' }))
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DM' }] });
    expect(listBusWorkStatuses({ root, now: NOW, to: 'agent:worker', status: 'done' }))
      .toMatchObject({ status: 'ok', statuses: [] });
    expect(listBusWorkStatuses({ root, now: NOW, to: 'agent:worker', limit: 1 }))
      .toMatchObject({ status: 'ok', matched: 2, omitted: 1 });
    // Malformed values are invalid before any store read — the same
    // grammars the feed's own flags validate.
    expect(listBusWorkStatuses({ root, now: NOW, to: 'bad to' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, id: 'bad id' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, priority: 'P9' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, tier: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, channel: 'Bad Room' })).toMatchObject({ status: 'invalid' });
    expect(listBusWorkStatuses({ root, now: NOW, topic: 'Bad Topic' })).toMatchObject({ status: 'invalid' });
    // Without an announcement filter the feed join never runs — no feed field.
    const plain = listBusWorkStatuses({ root, now: NOW });
    expect(plain).toMatchObject({ status: 'ok' });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain).not.toHaveProperty('feed');
    expect(plain.statuses).toHaveLength(5);
  });

  it('answers announcement filters honestly on a missing feed and an unavailable one', () => {
    const root = tempDir('bus-statuses-');
    status(root, 'RQ-1', { status: 'running', updatedAt: NOW });
    // No bus-inbox store at all: a verified-empty feed join, so the
    // announcement filters honestly match nothing — never an unavailable read.
    expect(listBusWorkStatuses({ root, now: NOW, to: 'agent:worker' }))
      .toMatchObject({ status: 'ok', statuses: [], feed: { skipped: 0 } });
    expect(listBusWorkStatuses({ root, now: NOW, priority: 'P0' }))
      .toMatchObject({ status: 'ok', statuses: [], feed: { skipped: 0 } });
    // A damaged retained store makes the filtered question unprovable —
    // the whole read reports unavailable rather than a silently
    // unfiltered page, the same honesty the citation join keeps.
    mkdirSync(join(root, 'bus-inbox'), { recursive: true });
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'invalid JSON');
    expect(listBusWorkStatuses({ root, now: NOW, to: 'agent:worker' }))
      .toMatchObject({ status: 'unavailable' });
    expect(listBusWorkStatuses({ root, now: NOW, id: 'post-1' }))
      .toMatchObject({ status: 'unavailable' });
    // Without the announcement filters the same damaged store never matters.
    expect(listBusWorkStatuses({ root, now: NOW })).toMatchObject({ status: 'ok' });
  });
});

describe('agents bus work statuses', () => {
  let root: string;
  const previousRuns = process.env['ASHLR_RUNS_DIR'];
  beforeEach(() => {
    root = tempDir('bus-statuses-cli-');
    process.env['ASHLR_RUNS_DIR'] = join(root, 'runs');
  });
  afterEach(() => {
    if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  });

  async function cli(args: string[], env: NodeJS.ProcessEnv = {}, json = true) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, ...(json ? ['--json'] : []), '--root', root], t => out.push(t), t => err.push(t), env);
    const text = out.length ? out.join('\n') : err.join('\n');
    return { code, json: json && out.length ? JSON.parse(text) : undefined, text };
  }

  it('lists recorded statuses as JSON and as a human summary', async () => {
    status(root, 'RQ-CLI', { status: 'running', updatedAt: NOW });
    const listed = await cli(['work', 'statuses']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok', source: 'available',
      statuses: [{ jobId: 'RQ-CLI', status: 'running', owner: 'dot-main' }] });
    const human = await cli(['work', 'statuses', '--job', 'RQ-CLI'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('RQ-CLI status=running owner=dot-main provider=devin repo=ashlrai/phantom');
    expect(human.text).toContain('statuses=1 source=available');
  });

  it('filters by --provider and refuses values outside the PROVIDERS enum', async () => {
    status(root, 'RQ-DEVIN', { provider: 'devin', updatedAt: NOW - 10_000 });
    status(root, 'RQ-CLAUDE', { provider: 'claude', updatedAt: NOW });
    const listed = await cli(['work', 'statuses', '--provider', 'claude']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok',
      statuses: [{ jobId: 'RQ-CLAUDE', provider: 'claude' }] });
    expect(listed.json.statuses).toHaveLength(1);
    expect((await cli(['work', 'statuses', '--provider', 'bogus']))).toMatchObject({ code: 2 });
    expect((await cli(['work', 'statuses', '--provider', 'Devin']))).toMatchObject({ code: 2 });
  });

  it('filters by --key claim-key overlap and refuses malformed keys', async () => {
    status(root, 'RQ-SCOPE', { claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**'],
      updatedAt: NOW - 10_000 });
    status(root, 'RQ-QUEUE', { claimKeys: ['queue:RQ-QUEUE'], updatedAt: NOW });
    const listed = await cli(['work', 'statuses', '--key', 'repo:ashlrai/phantom']);
    expect(listed.code).toBe(0);
    expect(listed.json).toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-SCOPE' }] });
    expect(listed.json.statuses).toHaveLength(1);
    // queue: matches same-kind keys only.
    const queued = await cli(['work', 'statuses', '--key', 'queue:RQ-QUEUE']);
    expect(queued.json).toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-QUEUE' }] });
    // A well-formed key nothing overlaps is an honest empty page.
    const empty = await cli(['work', 'statuses', '--key', 'pr:ashlrai/phantom#7']);
    expect(empty.code).toBe(0);
    expect(empty.json).toMatchObject({ status: 'ok', statuses: [] });
    // Malformed keys are usage errors, never a silent empty page.
    expect(await cli(['work', 'statuses', '--key', 'not a key'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--key', 'repo:bad'])).toMatchObject({ code: 2 });
  });

  it('joins live holds under --claims and prints claimable verdicts and held lines', async () => {
    status(root, 'RQ-OPEN', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    status(root, 'RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    const joined = await cli(['work', 'statuses', '--claims']);
    expect(joined.code).toBe(0);
    expect(joined.json).toMatchObject({ status: 'ok',
      claims: { source: 'available', truncated: false },
      statuses: [{ jobId: 'RQ-OPEN', claimable: false, heldKeys: ['repo:fake/repo'], freeKeys: [] },
        { jobId: 'RQ-DONE' }] });
    expect(joined.json.claims.holds).toHaveLength(2);

    const human = await cli(['work', 'statuses', '--claims'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('RQ-OPEN status=queued');
    expect(human.text).toContain('claimable=no');
    // The done row lists but carries no claimable verdict — the open set only.
    const doneLine = human.text.split('\n').find(line => line.startsWith('RQ-DONE'));
    expect(doneLine).toBeDefined();
    expect(doneLine).not.toContain('claimable=');
    expect(human.text).toContain('held RQ-OPEN repo:fake/repo owner=fake-holder');
    expect(human.text).toContain('origin=resource');
    expect(human.text).toContain('claims=available');
    // Without --claims the summary and rows carry no join at all.
    const plain = await cli(['work', 'statuses'], {}, false);
    expect(plain.text).not.toContain('claims=');
    expect(plain.text).not.toContain('claimable=');
    expect(plain.text).not.toContain('held ');
  });

  it('filters by --holder over the implied claims join and reports the resolution', async () => {
    status(root, 'RQ-OPEN', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    status(root, 'RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    status(root, 'RQ-FREE', { status: 'queued', claimKeys: ['queue:RQ-FREE'], updatedAt: NOW - 20_000 });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');

    // --holder implies the claims join and keeps only rows the holder's
    // live lease blocks — the feed --holder answer on the durable registry.
    const held = await cli(['work', 'statuses', '--holder', 'fake-holder']);
    expect(held.code).toBe(0);
    expect(held.json).toMatchObject({ status: 'ok',
      holder: { ref: 'fake-holder', identity: null, registry: 'missing' },
      claims: { source: 'available', truncated: false },
      statuses: [{ jobId: 'RQ-OPEN' }, { jobId: 'RQ-DONE' }] });
    expect(held.json.claims.holds).toHaveLength(2);
    // The human summary reports the holder resolution like owner/excludeOwner.
    const human = await cli(['work', 'statuses', '--holder', 'fake-holder'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('statuses=2 source=available claims=available');
    expect(human.text).toContain('holder=fake-holder identity=label registry=missing');
    expect(human.text).toContain('held RQ-OPEN repo:fake/repo owner=fake-holder');
    // A holder nothing leases is an honest empty page, and the flag composes.
    const none = await cli(['work', 'statuses', '--holder', 'nobody']);
    expect(none.json).toMatchObject({ status: 'ok', statuses: [] });
    const scoped = await cli(['work', 'statuses', '--holder', 'fake-holder', '--status', 'done']);
    expect(scoped.json).toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DONE' }] });
    // Malformed holder labels are usage errors like --owner/--exclude-owner.
    expect(await cli(['work', 'statuses', '--holder', 'bad holder'])).toMatchObject({ code: 2 });
  });

  it('frames the list as untrusted data and reports usage errors', async () => {
    status(root, 'RQ-FRAME', { status: 'done', updatedAt: NOW });
    const framed = await cli(['work', 'statuses', '--frame', 'claude'], {}, false);
    expect(framed.code).toBe(0);
    expect(framed.text).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed.text).toContain('END UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed.text).toContain('RQ-FRAME status=done');
    const framedJson = await cli(['work', 'statuses', '--frame', 'codex']);
    expect(framedJson.json.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(await cli(['work', 'statuses', '--status', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--repo', 'not a slug'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--limit', '0'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--limit', '513'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--frame', 'bogus-cli'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', 'extra-positional'])).toMatchObject({ code: 2 });
  });

  it('filters by --result and --diverged over the retained citation join', async () => {
    status(root, 'RQ-DIVERGED', { status: 'running', updatedAt: NOW - 50_000 });
    workResult(root, 'RQ-DIVERGED', 'complete', NOW - 10_000);
    status(root, 'RQ-DONE', { status: 'done', updatedAt: NOW - 50_000 });
    workResult(root, 'RQ-DONE', 'failed', NOW - 10_000);
    status(root, 'RQ-SILENT', { status: 'running', updatedAt: NOW - 50_000 });

    const diverged = await cli(['work', 'statuses', '--diverged']);
    expect(diverged.code).toBe(0);
    expect(diverged.json).toMatchObject({ status: 'ok',
      results: { source: 'available', skipped: 0 },
      statuses: [{ jobId: 'RQ-DIVERGED', diverged: true, result: { outcome: 'complete' } }] });
    expect(diverged.json.statuses).toHaveLength(1);

    const human = await cli(['work', 'statuses', '--diverged'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('RQ-DIVERGED status=running');
    expect(human.text).toContain('result=complete');
    expect(human.text).toContain(' diverged');
    expect(human.text).toContain('results=available');

    const failed = await cli(['work', 'statuses', '--result', 'failed']);
    expect(failed.code).toBe(0);
    expect(failed.json).toMatchObject({ status: 'ok',
      results: { source: 'available', skipped: 0 },
      statuses: [{ jobId: 'RQ-DONE', result: { outcome: 'failed' } }] });
    expect(failed.json.statuses).toHaveLength(1);
    expect(failed.json.statuses[0]).not.toHaveProperty('diverged');
    // --result bogus is a usage error; a well-formed miss is an honest empty page.
    expect(await cli(['work', 'statuses', '--result', 'bogus'])).toMatchObject({ code: 2 });
    const none = await cli(['work', 'statuses', '--result', 'admitted']);
    expect(none.json).toMatchObject({ status: 'ok', statuses: [] });
    // The flags compose with the rest of the filter grammar.
    const scoped = await cli(['work', 'statuses', '--diverged', '--status', 'done']);
    expect(scoped.json).toMatchObject({ status: 'ok', statuses: [] });
  });

  it('filters by the announcement flags and reports feed coverage', async () => {
    status(root, 'RQ-DM', { status: 'running', updatedAt: NOW - 40_000 });
    status(root, 'RQ-ELSE', { status: 'done', updatedAt: NOW });
    status(root, 'RQ-FORGOTTEN', { status: 'running', updatedAt: NOW - 10_000 });
    const dmPost = workPost(root, 'RQ-DM', {}, { to: 'agent:worker', priority: 'P0' });
    workPost(root, 'RQ-ELSE', {}, { to: 'agent:someone-else' });
    // RQ-FORGOTTEN has no retained announcement — it can never match.

    const addressed = await cli(['work', 'statuses', '--to', 'agent:worker']);
    expect(addressed.code).toBe(0);
    expect(addressed.json).toMatchObject({ status: 'ok', feed: { skipped: 0 },
      statuses: [{ jobId: 'RQ-DM' }] });
    expect(addressed.json.statuses).toHaveLength(1);
    const human = await cli(['work', 'statuses', '--to', 'agent:worker'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('RQ-DM status=running');
    expect(human.text).toContain('feed=ok');
    // --with requires --to like every bus --with read; the exchange narrows
    // the addressed set to the named peer.
    expect(await cli(['work', 'statuses', '--with', 'agent:peer'])).toMatchObject({ code: 2 });
    const exchange = await cli(['work', 'statuses', '--to', 'agent:worker', '--with', 'agent:announcer']);
    expect(exchange.json).toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DM' }] });
    // --priority/--tier/--channel/--topic/--id take the feed's own grammars.
    expect((await cli(['work', 'statuses', '--priority', 'P0'])).json)
      .toMatchObject({ status: 'ok', statuses: [{ jobId: 'RQ-DM' }] });
    expect((await cli(['work', 'statuses', '--tier', 'work'])).json)
      .toMatchObject({ status: 'ok', statuses: [] });
    expect((await cli(['work', 'statuses', '--channel', 'release'])).json)
      .toMatchObject({ status: 'ok', statuses: [] });
    const posted = await cli(['work', 'statuses', '--id', dmPost]);
    expect(posted.json).toMatchObject({ status: 'ok', feed: { skipped: 0 },
      statuses: [{ jobId: 'RQ-DM' }] });
    // Malformed values are usage errors, never a silent empty page.
    expect(await cli(['work', 'statuses', '--to', 'bad to'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--id', 'bad id'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--priority', 'P9'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--tier', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--channel', 'Bad Room'])).toMatchObject({ code: 2 });
    expect(await cli(['work', 'statuses', '--topic', 'Bad Topic'])).toMatchObject({ code: 2 });
    // The announcement flags compose with the rest of the filter grammar.
    const scoped = await cli(['work', 'statuses', '--to', 'agent:worker', '--status', 'done']);
    expect(scoped.json).toMatchObject({ status: 'ok', statuses: [] });
  });
});
