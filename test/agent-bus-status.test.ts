import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { realHome } from '../src/core/real-home.js';
import { readUnifiedBusStatus, type UnifiedBusStatusOptions } from '../src/core/agents/bus-status.js';
// `phm agents bus status` loads this on first use; load it outside any test's timer.
import '../src/core/agents/bus-status-channels.js';
import { busDeadLetterReason, busDeadLetterReport } from '../src/core/agents/bus-dead-letter.js';
import { readBusDeadLetters } from '../src/core/agents/bus-dead-letters.js';
import { announceWork, sendDirectMessage, sendHandoff, sendWakeRequest, type UnifiedBusOptions } from '../src/core/agents/bus-unified.js';
import { writeOwnerChatReceipts, type OwnerChatReceipt } from '../src/core/agents/chat-owner-receipts.js';
import { acquireCoordination, releaseLiveClaimByOwner } from '../src/core/agents/claim-store.js';
import { claimTrail } from '../src/core/stigmergy.js';
import { appendBusInbox, inspectBusInbox, listBusInboxAfter, BUS_INBOX_MAX_MESSAGES } from '../src/core/fleet/bus-inbox.js';
import { BusBoard } from '../src/core/fleet/bus-board.js';
import { createBusMailbox } from '../src/core/fleet/bus-mailbox.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { registerChannelAdapter, resetChannelRegistryForTests } from '../src/core/agents/channel-registry.js';
import { appendBusHop } from '../src/core/fleet/bus-hoplog.js';
import { claimFleetWork, concludeFleetClaim, postFleetMessage, proposeFleetAssignment } from '../src/core/fleet/coordination.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import type { AshlrConfig } from '../src/core/types.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(at = 1_000): UnifiedBusStatusOptions & { clock: { now: number }; now: () => number } {
  const base = mkdtempSync(join(tmpdir(), 'agent-bus-status-'));
  dirs.push(base);
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock,
    seats: { home: join(base, 'seat-home') },
    forum: { root: join(base, 'forum') },
    subagents: { dir: join(base, 'subagents') },
    trail: { dir: join(base, 'stigmergy') },
    // The fleet coordination ledger never derives from `root` — its own
    // locator or this override — so every test gets a per-test ledger path
    // instead of sharing the worker home's default one.
    coordination: { path: join(base, 'coordination.jsonl') } };
}

describe('readUnifiedBusStatus', () => {
  it('reports every dependency missing or empty on a fresh root, never zeroing unknowns', () => {
    const status = readUnifiedBusStatus(setup());
    expect(status.store).toMatchObject({ source: 'missing', retainedCount: null, retainedBytes: null,
      liveCount: null, expiredCount: null, maxMessages: BUS_INBOX_MAX_MESSAGES, maxBytes: 1024 * 1024 });
    // A verifiably absent registry holds no identities: 0 is the real count.
    expect(status.registry).toEqual({ source: 'missing', identities: 0, channels: 0 });
    // A verifiably absent queue holds no hints: 0 is the real count, and
    // nothing can be truncated out of a queue that does not exist.
    expect(status.wakes).toEqual({ state: 'missing', hints: 0, truncated: false, skipped: 0 });
    // A verifiably absent hop log holds no hops: 0 is the real count.
    expect(status.hoplog).toEqual({ state: 'missing', bytes: 0, hops: 0,
      skippedRows: 0, truncated: false });
    expect(status.coordination).toEqual({ source: 'missing', liveClaims: null, statuses: null });
    expect(status.workClaims).toEqual({ source: 'missing', claims: null,
      live: null, completed: null, expired: null });
    // Two verified-empty stores agree trivially: VERIFIED with real zeros.
    expect(status.claimDrift).toEqual({ state: 'VERIFIED', matched: 0, busOnly: 0,
      coordOnly: 0, ownerMismatch: 0 });
    // A missing store is an empty feed, matching `work feed` semantics —
    // and a verified-missing store proves 0 skipped rows, never unknown.
    expect(status.feed).toEqual({ status: 'ok', jobs: 0, skipped: 0 });
    // A verified-empty bus store groups no agent threads: real zeros.
    expect(status.conversations).toEqual({ source: 'missing', threads: 0,
      waiting: 0, blocked: 0, skipped: 0 });
    // A verifiably absent mailbox holds no pending mail: 0 is proven.
    expect(status.mailbox).toEqual({ source: 'missing', pending: 0 });
    // A verifiably absent receipts ledger holds no rows: 0 is proven.
    expect(status.ownerChat).toEqual({ source: 'missing', receipts: 0 });
    // A verifiably absent board holds no rows: 0 is the real count, and the
    // queue claim index reads as an empty-but-readable store.
    expect(status.board).toEqual({ source: 'missing', threads: 0, tasks: 0,
      pendingDeliveries: 0, claims: 'readable' });
    // A verifiably absent seat store holds no roster, states or records.
    expect(status.seats).toEqual({ source: 'missing', seats: 0, states: 0, handoffs: 0, notices: 0 });
    // A verifiably absent forum store holds no posts, threads, channels or
    // wake rows: 0 is the real count.
    expect(status.forum).toEqual({ source: 'missing', posts: 0, threads: 0, channels: 0, wakes: 0 });
    // A verifiably absent subagent store holds no records: 0 is proven.
    expect(status.subagents).toEqual({ source: 'missing', records: 0, unsettled: 0,
      unreadable: 0, truncated: false });
    // A verifiably absent trail store holds no markers: 0 is proven.
    expect(status.trail).toEqual({ source: 'missing', claims: 0, live: 0, expired: 0,
      unreadable: 0, truncated: false });
    // A verifiably absent dispatch-events feed proves nothing to mirror:
    // real zeros, and the cursor was never evaluated.
    expect(status.busMirror).toEqual({ state: 'missing', pending: 0, stale: 0,
      cursor: null, pendingSince: null, omitted: null, windowed: null });
    // A verified-absent owner thread is an empty mirror debt (real zeros)
    // and a verified-absent channel-receipts store proves none owed.
    expect(status.inboundMirror).toEqual({ ownerThread: { source: 'ok', pending: 0, live: 0 },
      channelReceipts: { source: 'missing', pending: 0, retryable: 0 } });
    // A verifiably absent dispatch journal holds no receipts: 0 is proven.
    expect(status.peerDispatch).toEqual({ source: 'missing', receipts: 0, unpublished: 0 });
    // A verifiably absent coordination ledger holds no live rows: 0 is proven.
    expect(status.peerLedger).toEqual({ source: 'missing', liveRows: 0 });
    // A verifiably absent bindings file enrolls no peers: 0 is the real
    // count, and no session can authenticate — active is a real 0 too.
    expect(status.peerBindings).toEqual({ source: 'missing', peers: 0, active: 0 });
    // A verifiably absent dispatch policy allows no peers or repos: real zeros.
    expect(status.peerDispatchPolicy).toEqual({ source: 'missing', peers: 0, repositories: 0 });
    // No enrolled callsign can hold admitted peer mail: 0 is proven.
    expect(status.peerInbox).toEqual({ source: 'missing', pending: 0, skipped: 0, truncated: false });
    // A verifiably absent bus store retains no dead letters: real zeros.
    expect(status.deadLetters).toEqual({ source: 'missing', pending: 0,
      reasons: { exhausted: 0, expired: 0, noRoute: 0, other: 0 }, skipped: 0, truncated: false });
    // A verifiably absent bus store holds no worker-handoff assignments.
    expect(status.workerHandoffs).toEqual({ source: 'missing', pending: 0, answered: 0,
      skipped: 0, truncated: false });
    // A verifiably absent context-reply spool holds no pending replies.
    expect(status.contextReplies).toEqual({ source: 'missing', pending: 0,
      expired: 0, corrupt: 0, truncated: false });
    // A verifiably absent handoff store holds no journals: 0 is the real count.
    expect(status.sessionHandoffs).toEqual({ source: 'missing', journals: 0, open: 0,
      awaitingFailover: 0, unreadable: 0, truncated: false });
    // A verifiably absent fleet coordination ledger holds no pending
    // surface: real zeros across all three classes.
    expect(status.fleetCoordination).toEqual({ source: 'missing', messages: 0, proposals: 0, returns: 0 });
    // A verifiably absent org store owes the bus no membership events: 0 is proven.
    expect(status.orgOutbox).toEqual({ source: 'missing', pending: 0 });
    // The process-local adapter table always reads: the two default
    // adapters are registered and probe the verified-missing store;
    // every other channel id honestly reports no adapter and unknown
    // health — never a guessed delivery path.
    expect(status.channels).toEqual({ source: 'available', adapters: [
      { id: 'bus', adapterRegistered: true, healthy: true },
      { id: 'slack', adapterRegistered: false, healthy: 'unknown' },
      { id: 'imessage', adapterRegistered: false, healthy: 'unknown' },
      { id: 'email', adapterRegistered: false, healthy: 'unknown' },
      { id: 'telegram', adapterRegistered: false, healthy: 'unknown' },
      { id: 'handoff', adapterRegistered: true, healthy: true },
    ] });
    expect(Number.isNaN(Date.parse(status.asOf))).toBe(false);
  });

  it('counts real rows across all sections after bus activity', async () => {
    const options = setup();
    const bus: UnifiedBusOptions = options;
    for (const handle of ['atlas', 'nova']) {
      expect(registerAgentIdentity({ handle,
        runtime: { cli: 'claude', provider: 'claude', model: null } }, options).status).toBe('created');
    }
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'ping', id: 'dm-1' }, bus))
      .toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'atlas', to: 'nova', reason: 'check inbox', id: 'wk-1' }, bus))
      .toMatchObject({ status: 'posted' });
    expect(await announceWork({ from: 'atlas', jobId: 'RQ-S-1', title: 'Status probe', repo: 'a/b',
      claimKeys: ['repo:a/b'], provider: 'claude', id: 'w-1' }, bus)).toMatchObject({ status: 'posted' });
    const at = options.now();
    expect(acquireCoordination({ root: options.root, origin: 'resource', key: 'queue:RQ-S-1',
      owner: 'agent:nova', leaseMs: 60_000, leaseUntil: at + 60_000, sourceId: 'test:1', now: at }).status)
      .toBe('acquired');

    const status = readUnifiedBusStatus(options);
    expect(status.store.source).toBe('available');
    expect(status.store.retainedCount).toBeGreaterThanOrEqual(3);
    expect(status.store.liveCount).toBe(status.store.retainedCount);
    expect(status.registry).toEqual({ source: 'available', identities: 2, channels: 0 });
    expect(status.wakes.state).toBe('ok');
    expect(status.wakes.hints).toBeGreaterThanOrEqual(1);
    // The wake request above appended one hop to the send path's own log.
    expect(status.hoplog).toMatchObject({ state: 'ok', hops: 1, skippedRows: 0, truncated: false });
    expect(status.hoplog.bytes).toBeGreaterThan(0);
    expect(status.coordination.source).toBe('available');
    expect(status.coordination.liveClaims).toBe(1);
    expect(status.feed).toEqual({ status: 'ok', jobs: 1, skipped: 0 });
    expect(status.conversations.source).toBe('available');
    expect(status.mailbox).toEqual({ source: 'missing', pending: 0 });
    expect(status.ownerChat).toEqual({ source: 'missing', receipts: 0 });
  });

  it('counts the agent conversation backlog the shared projection computes', () => {
    const options = setup();
    const post = (id: string, from: string, to: string, body: Record<string, unknown>) =>
      expect(appendBusInbox({ id, from, to, priority: 'P2', ttl: 86_400_000, body },
        { root: options.root, now: options.now }).status).toBe('posted');
    // A work.post classifies as an ask: unanswered, its job thread waits.
    post('cv-1', 'atlas', 'nova', { kind: 'work.post', jobId: 'RQ-CV-1', title: 'Waiting work',
      repo: 'a/b', claimKeys: ['repo:a/b'] });
    // A failed work.result leaves its job thread blocked.
    post('cv-2', 'atlas', 'nova', { kind: 'work.post', jobId: 'RQ-CV-2', title: 'Blocked work',
      repo: 'a/b', claimKeys: ['repo:a/b'] });
    post('cv-3', 'nova', 'atlas', { kind: 'work.result', jobId: 'RQ-CV-2', claimKey: 'repo:a/b',
      queueId: 'peer-work-cccccccccccccccccccccccccccccccc',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd',
      outcome: 'failed', reason: 'tier-ceiling' });
    // An answered exchange groups a thread that is neither waiting nor blocked.
    post('cv-4', 'atlas', 'nova', { text: 'status?' });
    post('cv-5', 'nova', 'atlas', { text: 'all good', replyTo: 'cv-4' });
    const status = readUnifiedBusStatus(options);
    expect(status.conversations).toEqual({ source: 'available', threads: 3,
      waiting: 1, blocked: 1, skipped: 0 });
  });

  it('keeps the store section readable with skipped coverage on one damaged row, matching its siblings', () => {
    const options = setup();
    const envelope = (id: string): BusEnvelope => ({ id, from: 'agent:nova', to: 'agent:atlas',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: `fake ${id}` } });
    for (const id of ['s-1', 's-2', 's-3']) {
      expect(appendBusInbox(envelope(id), { root: options.root, now: options.now }).status).toBe('posted');
    }
    // Damage one retained row the way bus-inbox-oct31c does: the strict
    // inspection every writer runs still fails closed on this store.
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    expect(inspectBusInbox({ root: options.root, now: options.now }))
      .toMatchObject({ source: 'unavailable', skipped: null });

    const status = readUnifiedBusStatus(options);
    // The probe's tolerant read verifies the two surviving rows, keeps the
    // real retained total and counts the skip — the same coverage the
    // deadLetters sibling reports over the same store, never a contradictory
    // unavailable-with-null-counts beside ok-with-skipped sections.
    expect(status.store).toMatchObject({ source: 'available', retainedCount: 3,
      liveCount: 2, expiredCount: 0, skipped: 1 });
    expect(status.store.retainedBytes).toBeGreaterThan(0);
    expect(status.deadLetters).toMatchObject({ source: 'available', skipped: 1 });
    // Channel health still tracks the strict write-path verdict: appends
    // genuinely fail closed on the damaged store, so bus/handoff stay down.
    expect(status.channels.adapters!.find(row => row.id === 'bus'))
      .toEqual({ id: 'bus', adapterRegistered: true, healthy: false });
    // A damaged file header — not a damaged row — still blanks the section.
    writeFileSync(file, '{not json', { mode: 0o600 });
    expect(readUnifiedBusStatus(options).store)
      .toMatchObject({ source: 'unavailable', retainedCount: null, skipped: null });
  });

  it('keeps an unreadable registry unknown while the rest of the bus stays readable', () => {
    const options = setup();
    // Register first so the private directory chain exists with correct modes,
    // then corrupt only the registry payload.
    expect(registerAgentIdentity({ handle: 'atlas' }, options).status).toBe('created');
    const file = join(options.root!, 'agent-identities', 'registry.json');
    writeFileSync(file, '{not json');
    chmodSync(file, 0o600);
    const status = readUnifiedBusStatus(options);
    expect(status.registry).toEqual({ source: 'unavailable', identities: null, channels: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');
  });

  it('surfaces a refused work feed with its reason instead of an empty job list', () => {
    const options = setup();
    const bus: UnifiedBusOptions = options;
    expect(registerAgentIdentity({ handle: 'atlas' }, options).status).toBe('created');
    // A retained post with no resolvable provider poisons the whole projection.
    expect(appendBusInbox({ id: 'poison-1', from: 'agent:ghost', to: 'leaders', priority: 'P2', ttl: 60_000,
      body: { kind: 'work.post', jobId: 'RQ-POISON', title: 'x', repo: 'a/b', claimKeys: [] } }, bus).status)
      .toBe('posted');
    const status = readUnifiedBusStatus(options);
    expect(status.feed.status).toBe('refused');
    expect(status.feed.jobs).toBeNull();
    expect(status.feed.reason).toContain('missing-provider');
    // The scan ran before the projection refused, so the damaged-row count
    // is proven — 0 on this clean store, never unknown.
    expect(status.feed.skipped).toBe(0);
    // The probe names the retained receipt the projection blamed.
    expect(status.feed.receipt).toBe('poison-1');
    // The store itself is still readable and counted.
    expect(status.store.source).toBe('available');
    expect(status.store.retainedCount).toBe(1);
  });

  it('reports the tolerant scan\'s damaged-row count on the feed job total', async () => {
    const options = setup();
    const bus: UnifiedBusOptions = options;
    expect(registerAgentIdentity({ handle: 'atlas',
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options).status).toBe('created');
    // One announced job plus ordinary mail, then one damaged retained row:
    // the tolerant scan skips and counts it, so `jobs` stays a verified
    // floor — the same coverage `work feed` itself reports as `skipped`.
    expect(await announceWork({ from: 'atlas', jobId: 'RQ-F-1', title: 'Feed coverage',
      repo: 'a/b', claimKeys: ['repo:a/b'], provider: 'claude', id: 'w-1' }, bus))
      .toMatchObject({ status: 'posted' });
    expect(appendBusInbox({ id: 'note-1', from: 'agent:atlas', to: 'agent:atlas', priority: 'P2',
      ttl: 60_000, body: { kind: 'note', text: 'unrelated mail' } }, bus).status).toBe('posted');
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[snapshot.rows.length - 1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    const status = readUnifiedBusStatus(options);
    expect(status.feed).toEqual({ status: 'ok', jobs: 1, skipped: 1 });
    // The status store section is tolerant (#11705): it stays available and
    // reports the verified counts plus the one skipped damaged row, agreeing
    // with the feed and dead-letter siblings.
    expect(status.store).toMatchObject({ source: 'available', retainedCount: 2, liveCount: 1,
      expiredCount: 0, skipped: 1 });
    expect(status.deadLetters.skipped).toBe(1);
    // The strict inspection used by writers and channels still fails closed
    // on the same damaged row — the tolerant view hides no strict fault.
    expect(inspectBusInbox({ root: options.root, now: options.now })).toMatchObject({ source: 'unavailable' });
  });

  it('counts retained message-id claim records and degrades only that section when the journal is unreadable', () => {
    // mutateBusWorkClaim reads the wall clock, so this probe needs real time.
    const options = setup(Date.now());
    const envelope: BusEnvelope = { id: 'w-claim-1', from: 'agent:nova', to: 'agent:atlas',
      priority: 'P2', ttl: 120_000, body: { kind: 'work', text: 'fake work' } };
    expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'w-claim-1', owner: 'agent:atlas',
      leaseMs: 60_000, root: options.root }).status).toBe('acquired');

    const status = readUnifiedBusStatus(options);
    expect(status.workClaims).toEqual({ source: 'available', claims: 1,
      live: 1, completed: 0, expired: 0 });
    // The same acquire also took a coordination lease under queue:w-claim-1.
    expect(status.coordination.liveClaims).toBe(1);

    // Corrupt only the journal payload; every other section still reads.
    const file = join(options.root!, 'bus-work-claims', 'claims.json');
    writeFileSync(file, '{not json');
    chmodSync(file, 0o600);
    const degraded = readUnifiedBusStatus(options);
    expect(degraded.workClaims).toEqual({ source: 'unavailable', claims: null,
      live: null, completed: null, expired: null });
    expect(degraded.store.source).toBe('available');
    expect(degraded.coordination.source).toBe('available');
    expect(degraded.feed.status).toBe('ok');
    // The journal the verdict joins is unreadable, so the comparison cannot
    // run: UNKNOWN with every count null — never a fabricated zero.
    expect(degraded.claimDrift).toEqual({ state: 'UNKNOWN', matched: null,
      busOnly: null, coordOnly: null, ownerMismatch: null });
  });

  it('splits retained claim records into live, completed and expired at the probe clock', () => {
    // mutateBusWorkClaim reads the wall clock; the probe classifies the same
    // rows against the injected `now`, so advancing the clock lapses leases.
    const options = setup(Date.now());
    const claimEnvelope = (id: string): BusEnvelope => ({ id, from: 'agent:nova', to: 'agent:atlas',
      priority: 'P2', ttl: 900_000, body: { kind: 'work', text: 'fake work' } });
    const acquire = (id: string, leaseMs: number): string => {
      expect(appendBusInbox(claimEnvelope(id), { root: options.root, now: options.now }).status).toBe('posted');
      const res = mutateBusWorkClaim({ action: 'acquire', id, owner: 'agent:atlas',
        leaseMs, root: options.root });
      expect(res.status).toBe('acquired');
      return res.token!;
    };
    acquire('w-split-live', 600_000);
    const doneToken = acquire('w-split-done', 60_000);
    acquire('w-split-lapsed', 60_000);
    expect(mutateBusWorkClaim({ action: 'complete', id: 'w-split-done',
      token: doneToken, root: options.root }).status).toBe('completed');

    // Two minutes on: the 10-minute lease still holds, the completed
    // tombstone stays completed past its lease, and the unsettled minute
    // lease reads expired — the same classifier `work claims --state` applies.
    options.clock.now += 120_000;
    expect(readUnifiedBusStatus(options).workClaims).toEqual({ source: 'available',
      claims: 3, live: 1, completed: 1, expired: 1 });
  });

  it('counts pending legacy mailbox mail and degrades only that section when unreadable', () => {
    const options = setup();
    // The mailbox home is the fleet root's parent — the same derivation
    // `work mine` and the status probe both apply.
    const mailbox = createBusMailbox(dirname(options.root!), options.now);
    const send = (id: string, to: string, ttl = 60_000) => mailbox.send({ id, from: 'agent:atlas', to,
      priority: 'P2', ttl, body: { text: 'fake legacy mail' } });
    send('m-pending-1', 'atlas');
    send('m-pending-2', 'agent:nova');
    send('m-acked', 'atlas');
    expect(mailbox.ack('m-acked', 'atlas').acknowledged).toBe(true);
    send('m-expired', 'atlas', 1_000);
    // Advance the shared clock past the short TTL: the row stays retained but
    // is no longer pending, so the count proves real pending, not raw records.
    options.clock.now += 2_000;

    const status = readUnifiedBusStatus(options);
    expect(status.mailbox).toEqual({ source: 'available', pending: 2 });
    expect(status.store.source).toBe('missing');
    expect(status.coordination.source).toBe('missing');

    // A mailbox path that is not a directory reads unavailable, never zero.
    const broken = setup();
    writeFileSync(join(dirname(broken.root!), 'bus-mailbox'), 'not a directory', { mode: 0o600 });
    const degraded = readUnifiedBusStatus(broken);
    expect(degraded.mailbox).toEqual({ source: 'unavailable', pending: null });
    expect(degraded.store.source).toBe('missing');
  });

  it('counts owner-chat share receipts and degrades only that section when the ledger is unreadable', () => {
    const options = setup();
    // The ledger lives under the fleet root; writeOwnerChatReceipts needs the
    // private directory chain to exist first, the same way the ingress does.
    mkdirSync(options.root!, { recursive: true, mode: 0o700 });
    mkdirSync(join(options.root!, 'owner-chat-receipts'), { mode: 0o700 });
    const receipt: OwnerChatReceipt = { id: `owner-chat-${'a'.repeat(32)}`,
      recipients: [`agt_${'b'.repeat(20)}`], contentDigest: 'c'.repeat(64),
      envelopeDigest: 'd'.repeat(64), state: 'accepted', cursor: 1, receivedAt: 1_000 };
    writeOwnerChatReceipts(options.root!, [receipt]);

    const status = readUnifiedBusStatus(options);
    expect(status.ownerChat).toEqual({ source: 'available', receipts: 1 });
    expect(status.store.source).toBe('missing');

    // A corrupt ledger is the exact failure `inbox` reports as unavailable;
    // the probe must name it rather than leaving status all-green.
    const file = join(options.root!, 'owner-chat-receipts', 'receipts.json');
    writeFileSync(file, '{not json');
    chmodSync(file, 0o600);
    const degraded = readUnifiedBusStatus(options);
    expect(degraded.ownerChat).toEqual({ source: 'unavailable', receipts: null });
    expect(degraded.store.source).toBe('missing');
    expect(degraded.feed.status).toBe('ok');
  });
});

describe('claimDrift section', () => {
  const claimEnvelope = (id: string): BusEnvelope => ({ id, from: 'agent:nova', to: 'agent:atlas',
    priority: 'P2', ttl: 120_000, body: { kind: 'work', text: 'fake work' } });

  it('verifies a matched claim pair, then reports bus-only drift when the coordination row is gone', () => {
    // mutateBusWorkClaim reads the wall clock, so this probe needs real time.
    const options = setup(Date.now());
    expect(appendBusInbox(claimEnvelope('w-drift-1'), { root: options.root, now: options.now }).status).toBe('posted');
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'w-drift-1', owner: 'agent:atlas',
      leaseMs: 60_000, root: options.root }).status).toBe('acquired');

    // The acquire dual-wrote both stores: one joined pair, owners agree.
    const verified = readUnifiedBusStatus(options);
    expect(verified.claimDrift).toEqual({ state: 'VERIFIED', matched: 1, busOnly: 0,
      coordOnly: 0, ownerMismatch: 0 });

    // Settle only the coordination side. The bus journal still shows a live
    // lease the coordination table no longer holds — DRIFT, never verified.
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message', key: 'queue:w-drift-1',
      owner: 'agent:atlas' }).status).toBe('released');
    expect(readUnifiedBusStatus(options).claimDrift)
      .toEqual({ state: 'DRIFT', matched: 0, busOnly: 1, coordOnly: 0, ownerMismatch: 0 });
  });

  it('reports coordination-only and owner-mismatch drift kinds', () => {
    // mutateBusWorkClaim reads the wall clock, so this probe needs real time.
    const options = setup(Date.now());
    const at = options.now();
    // A live message claim with no bus partner is coordination-only drift.
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:ghost-1',
      owner: 'agent:nova', leaseMs: 60_000, leaseUntil: at + 60_000,
      sourceId: 'ghost-1:9:9', now: at }).status).toBe('acquired');
    expect(readUnifiedBusStatus(options).claimDrift)
      .toEqual({ state: 'DRIFT', matched: 0, busOnly: 0, coordOnly: 1, ownerMismatch: 0 });

    // A joined pair whose owners disagree is owner-mismatch drift: the bus
    // journal names atlas while the coordination row names nova. The bus
    // row's sourceId triple is <id>:<cursor>:<receivedAt> — cursor 1 for the
    // first retained message, receivedAt the frozen probe clock.
    expect(appendBusInbox(claimEnvelope('w-drift-2'), { root: options.root, now: options.now }).status).toBe('posted');
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'w-drift-2', owner: 'agent:atlas',
      leaseMs: 60_000, root: options.root }).status).toBe('acquired');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message', key: 'queue:w-drift-2',
      owner: 'agent:atlas' }).status).toBe('released');
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:w-drift-2',
      owner: 'agent:nova', leaseMs: 60_000, leaseUntil: at + 60_000,
      sourceId: `w-drift-2:1:${at}`, now: at }).status).toBe('acquired');
    expect(readUnifiedBusStatus(options).claimDrift)
      .toEqual({ state: 'DRIFT', matched: 0, busOnly: 0, coordOnly: 1, ownerMismatch: 1 });
  });

  it('nulls every count when the coordination side cannot be read', () => {
    const options = setup(Date.now());
    expect(appendBusInbox(claimEnvelope('w-drift-3'), { root: options.root, now: options.now }).status).toBe('posted');
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'w-drift-3', owner: 'agent:atlas',
      leaseMs: 60_000, root: options.root }).status).toBe('acquired');

    const file = join(options.root!, 'coordination', 'claims.json');
    writeFileSync(file, '{not json');
    chmodSync(file, 0o600);
    const degraded = readUnifiedBusStatus(options);
    expect(degraded.coordination.source).toBe('unavailable');
    expect(degraded.claimDrift).toEqual({ state: 'UNKNOWN', matched: null,
      busOnly: null, coordOnly: null, ownerMismatch: null });
    // The bus journal itself still reads and counts.
    expect(degraded.workClaims).toEqual({ source: 'available', claims: 1,
      live: 1, completed: 0, expired: 0 });
  });
});

describe('board section', () => {
  /** The shared task board at the paths the probe derives from the fleet root. */
  function board(options: UnifiedBusStatusOptions) {
    return new BusBoard({ root: join(dirname(options.root!), 'bus'),
      fleet: new SharedStore(join(options.root!, 'bus-queue'), 60_000),
      cfg: { foundry: {} } as AshlrConfig });
  }

  it('reports a never-written board as verified missing without creating its store', () => {
    const options = setup();
    options.board = { config: { foundry: {} } as AshlrConfig };
    const status = readUnifiedBusStatus(options);
    expect(status.board).toEqual({ source: 'missing', threads: 0, tasks: 0,
      pendingDeliveries: 0, claims: 'readable' });
    // Read-only: the probe never creates the board or queue directories.
    expect(existsSync(join(dirname(options.root!), 'bus'))).toBe(false);
    expect(existsSync(join(options.root!, 'bus-queue'))).toBe(false);
    expect(status.store.source).toBe('missing');
  });

  it('counts stored board rows and deliveries still awaiting receipt', async () => {
    const options = setup();
    options.board = { config: { foundry: {} } as AshlrConfig };
    const store = board(options);
    const threadId = store.createThread('nova', 'Coordination').id;
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'probe mail');
    store.createTask('nova', threadId, 'item-1', 'Board task');
    // Two members each got one delivery; atlas's receipt leaves one pending.
    const delivery = store.readThread('atlas', threadId)[0]!;
    store.acknowledge('atlas', threadId, delivery.id);

    const status = readUnifiedBusStatus(options);
    expect(status.board).toEqual({ source: 'available', threads: 1, tasks: 1,
      pendingDeliveries: 1, claims: 'readable' });
    expect(status.store.source).toBe('missing');
  });

  it('reports an unreadable board as unavailable while the queue stays probed', async () => {
    const options = setup();
    options.board = { config: { foundry: {} } as AshlrConfig };
    const store = board(options);
    const threadId = store.createThread('nova', 'Faults').id;
    store.createTask('nova', threadId, 'item-x', 'Task');

    // Corrupt board state: unavailable with null counts, never an empty board.
    writeFileSync(join(dirname(options.root!), 'bus', 'state.json'), '{broken', { mode: 0o600 });
    const status = readUnifiedBusStatus(options);
    expect(status.board).toEqual({ source: 'unavailable', threads: null, tasks: null,
      pendingDeliveries: null, claims: 'readable' });
    expect(status.store.source).toBe('missing');
  });

  it('keeps the board readable while reporting an unreadable queue claim index', async () => {
    const options = setup();
    options.board = { config: { foundry: {} } as AshlrConfig };
    const store = board(options);
    const threadId = store.createThread('nova', 'Queue fault').id;
    store.createTask('nova', threadId, 'item-x', 'Task');

    mkdirSync(join(options.root!, 'bus-queue'), { recursive: true });
    writeFileSync(join(options.root!, 'bus-queue', 'ashlr-fleet-queue.json'), '{broken', { mode: 0o600 });
    const status = readUnifiedBusStatus(options);
    expect(status.board).toEqual({ source: 'available', threads: 1, tasks: 1,
      pendingDeliveries: 0, claims: 'unreadable' });
  });

  it('derives board paths from a configured shared queue and fails closed without attestation', async () => {
    const options = setup();
    const sharedDir = join(dirname(options.root!), 'shared-queue');
    const cfg = { foundry: {}, fleet: { sharedQueue: { mode: 'filesystem' as const,
      path: sharedDir, trustedCoherentStorage: true } } } as AshlrConfig;
    options.board = { config: cfg };
    const store = new BusBoard({ root: join(sharedDir, 'bus'),
      fleet: new SharedStore(sharedDir, 60_000), cfg });
    const threadId = store.createThread('nova', 'Shared').id;
    store.createTask('nova', threadId, 'item-s', 'Shared task');

    const status = readUnifiedBusStatus(options);
    expect(status.board).toEqual({ source: 'available', threads: 1, tasks: 1,
      pendingDeliveries: 0, claims: 'readable' });

    // A shared-queue config without the coherent-storage attestation is
    // unavailable — the probe never guesses an untrusted queue path.
    options.board = { config: { foundry: {}, fleet: { sharedQueue: { mode: 'filesystem' as const,
      path: sharedDir } } } as AshlrConfig };
    expect(readUnifiedBusStatus(options).board).toEqual({ source: 'unavailable', threads: null,
      tasks: null, pendingDeliveries: null, claims: null });
  });
});

describe('seats section', () => {
  const botsDir = (options: UnifiedBusStatusOptions) => join(options.seats!.home!, '.phantom', 'bots');
  const seatRecord = { id: 'helper', kind: 'devin-bot', displayName: 'helper',
    participantId: 'atlas', capabilities: ['code'], quota: { source: 'none' } };
  const handoffRecord = { schema: 'phantom-bot-handoff.v1', handoffId: 'h-1', seatId: 'helper',
    work: { kind: 'bus-claim', ref: 'repo:a/b' }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: '2026-01-01T00:00:00.000Z' };

  it('counts roster, state and journal rows and never creates the store', () => {
    const options = setup();
    const dir = botsDir(options);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seatRecord] }));
    writeFileSync(join(dir, 'seat-state.json'), JSON.stringify({ helper: { state: 'draining', since: '2026-01-01T00:00:00.000Z', exhaustedReset: null } }));
    writeFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify(handoffRecord) + '\n');

    const status = readUnifiedBusStatus(options);
    expect(status.seats).toEqual({ source: 'available', seats: 1, states: 1, handoffs: 1, notices: 0 });
    expect(status.store.source).toBe('missing');

    // Read-only: a fresh probe over a never-written home reports missing and
    // leaves no bots directory behind.
    const fresh = setup();
    expect(readUnifiedBusStatus(fresh).seats).toEqual({ source: 'missing', seats: 0, states: 0, handoffs: 0, notices: 0 });
    expect(existsSync(join(fresh.seats!.home!, '.phantom'))).toBe(false);
  });

  it('keeps readable files counted while a corrupt roster degrades the section', () => {
    const options = setup();
    const dir = botsDir(options);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), '{not json', { mode: 0o600 });
    writeFileSync(join(dir, 'seat-state.json'), JSON.stringify({ helper: {} }));
    writeFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify(handoffRecord) + '\n');

    const status = readUnifiedBusStatus(options);
    // The same corrupt roster that makes planSeatHandoffs throw is named
    // here; the two healthy files still report their real counts.
    expect(status.seats).toEqual({ source: 'unavailable', seats: null, states: 1, handoffs: 1, notices: 0 });
    expect(status.feed.status).toBe('ok');
  });

  it('reports an unsafe bots path as unavailable with every count null', () => {
    const options = setup();
    mkdirSync(join(options.seats!.home!, '.phantom'), { recursive: true });
    writeFileSync(join(options.seats!.home!, '.phantom', 'bots'), 'not a directory', { mode: 0o600 });

    const status = readUnifiedBusStatus(options);
    expect(status.seats).toEqual({ source: 'unavailable', seats: null, states: null, handoffs: null, notices: null });
    expect(status.store.source).toBe('missing');
  });

  it('nulls only the file whose contents the snapshot cannot use', () => {
    const options = setup();
    const dir = botsDir(options);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seatRecord] }));
    // `null` parses as JSON but snapshot() cannot index it by seat id — the
    // same failure that makes the plan read throw.
    writeFileSync(join(dir, 'seat-state.json'), 'null', { mode: 0o600 });
    writeFileSync(join(dir, 'handoffs.jsonl'), 'null\n' + JSON.stringify(handoffRecord) + '\n');

    const status = readUnifiedBusStatus(options);
    expect(status.seats).toEqual({ source: 'unavailable', seats: 1, states: null, handoffs: null, notices: 0 });
  });

  it('counts handoff-notices receipt rows and nulls only a receipts file apply could not use', () => {
    const options = setup();
    const dir = botsDir(options);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [seatRecord] }));
    writeFileSync(join(dir, 'handoff-notices.json'),
      JSON.stringify({ 'h-1': { bus: { id: 'm-1' }, owner: { id: 'o-1' } }, 'h-2': { bus: null, owner: null } }), { mode: 0o600 });

    expect(readUnifiedBusStatus(options).seats)
      .toEqual({ source: 'available', seats: 1, states: 0, handoffs: 0, notices: 2 });

    // A receipts file applySeatHandoff cannot round-trip: `null` throws on
    // the receipt lookup and an array silently drops string-keyed receipts
    // on saveReceipts — either way applies fail or resend while a
    // seats/states/handoffs-only probe would have stayed green.
    for (const bad of ['null', '[]', '"x"']) {
      writeFileSync(join(dir, 'handoff-notices.json'), bad, { mode: 0o600 });
      expect(readUnifiedBusStatus(options).seats)
        .toEqual({ source: 'unavailable', seats: 1, states: 0, handoffs: 0, notices: null });
    }
    writeFileSync(join(dir, 'handoff-notices.json'), '{not json', { mode: 0o600 });
    expect(readUnifiedBusStatus(options).seats)
      .toEqual({ source: 'unavailable', seats: 1, states: 0, handoffs: 0, notices: null });
  });
});

describe('forum section', () => {
  const forumFile = (options: UnifiedBusStatusOptions) => join(options.forum!.root!, 'forum.json');
  const forumState = (over: Record<string, unknown> = {}) => ({
    v: 1,
    channels: [{ id: 'goals', title: '#goals', purpose: 'p', createdAt: '2026-01-01T00:00:00.000Z' }],
    threads: [{ id: 't-1', channelId: 'goals', title: 's', createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'agt_a' }],
    posts: [{ id: 'p-1', threadId: 't-1', channelId: 'goals', parentId: null, authorId: 'agt_a',
      authorKind: 'agent', kind: 'note', body: 'b', payload: { kind: 'note' },
      createdAt: '2026-01-01T00:00:00.000Z', clientId: null, mentions: [], wakes: [] }],
    invites: [], principals: [], bridges: [],
    wakes: [{ from: 'agt_a', to: 'agt_b', at: 1, status: 'sent' }],
    postTimes: [], lastStandupAt: null, ...over,
  });

  it('reports a verified-missing store with real zeros and never creates it', () => {
    const options = setup();
    expect(readUnifiedBusStatus(options).forum)
      .toEqual({ source: 'missing', posts: 0, threads: 0, channels: 0, wakes: 0 });
    expect(existsSync(forumFile(options))).toBe(false);
    expect(existsSync(options.forum!.root!)).toBe(false);
  });

  it('counts the retained collections on a valid store', () => {
    const options = setup();
    mkdirSync(options.forum!.root!, { recursive: true });
    writeFileSync(forumFile(options), JSON.stringify(forumState()), { mode: 0o600 });
    expect(readUnifiedBusStatus(options).forum)
      .toEqual({ source: 'available', posts: 1, threads: 1, channels: 1, wakes: 1 });
  });

  it('nulls only the fields readState does not validate', () => {
    const options = setup();
    mkdirSync(options.forum!.root!, { recursive: true });
    // posts/channels pass readState's check; threads and wakes are not
    // arrays, so their counts are unknown — never a guessed number.
    writeFileSync(forumFile(options), JSON.stringify(forumState({ threads: 'x', wakes: 7 })), { mode: 0o600 });
    expect(readUnifiedBusStatus(options).forum)
      .toEqual({ source: 'available', posts: 1, threads: null, channels: 1, wakes: null });
  });

  it('reports unavailable with null counts on every readState failure', () => {
    const options = setup();
    mkdirSync(options.forum!.root!, { recursive: true });
    for (const bad of ['{not json', 'null', '42',
      JSON.stringify(forumState({ v: 2 })),
      JSON.stringify(forumState({ posts: {} })),
      JSON.stringify(forumState({ channels: 'x' }))]) {
      writeFileSync(forumFile(options), bad, { mode: 0o600 });
      expect(readUnifiedBusStatus(options).forum)
        .toEqual({ source: 'unavailable', posts: null, threads: null, channels: null, wakes: null });
    }
  });

  it('refuses a relative root override rather than guessing a cwd-relative store', () => {
    const options = setup();
    options.forum = { root: 'relative/forum' };
    expect(readUnifiedBusStatus(options).forum)
      .toEqual({ source: 'unavailable', posts: null, threads: null, channels: null, wakes: null });
  });
});

describe('subagents section', () => {
  const storeDir = (options: UnifiedBusStatusOptions) => options.subagents!.dir!;
  const recordId = (c: string) => `sa-${c.repeat(16)}`;
  const subagentRecord = (id: string, state: string, over: Record<string, unknown> = {}) => ({
    schema: 'subagent.v1', id, parent_id: 'sess-parent-1', depth: 1, tier: 'work',
    lane: null, model: null, tools_allowed: ['read'], write_scope: ['src/**'],
    max_tokens: 1000, max_cost_class: 'included', state, result_ref: null,
    created_at: '2026-01-01T00:00:00.000Z', reason_codes: [], task_digest: 'a'.repeat(64),
    ...over,
  });
  const writeRecord = (dir: string, name: string, body: unknown) =>
    writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });

  it('reports a verified-missing store with real zeros and never creates it', () => {
    const options = setup();
    expect(readUnifiedBusStatus(options).subagents)
      .toEqual({ source: 'missing', records: 0, unsettled: 0, unreadable: 0, truncated: false });
    expect(existsSync(storeDir(options))).toBe(false);
  });

  it('counts retained records and the unsettled subset across every state', () => {
    const options = setup();
    const dir = storeDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Non-record names are definitionally not records — the same rule the
    // inbox scan applies — so they never count toward records or unreadable.
    writeRecord(dir, 'notes.txt', 'not a record');
    writeRecord(dir, 'sa-nothex.json', '{}');
    writeRecord(dir, '.sa-hidden.json', '{}');
    const states = ['planned', 'held', 'running', 'completed', 'failed', 'refused'];
    states.forEach((state, i) => writeRecord(dir, `${recordId(String(i))}.json`, subagentRecord(recordId(String(i)), state)));

    const status = readUnifiedBusStatus(options);
    expect(status.subagents).toEqual({ source: 'available', records: 6, unsettled: 3,
      unreadable: 0, truncated: false });
    // The probe stays read-only and isolated: the bus store still reports missing.
    expect(status.store.source).toBe('missing');
  });

  it('counts a record-pattern file that fails validation as unreadable, never a record', () => {
    const options = setup();
    const dir = storeDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeRecord(dir, `${recordId('a')}.json`, subagentRecord(recordId('a'), 'held'));
    // Torn JSON, a schema violation and an id that does not match the
    // filename are all unreadable evidence — the same failures the inbox
    // scan counts — never silently dropped or counted as records.
    writeRecord(dir, `${recordId('b')}.json`, '{not json');
    writeRecord(dir, `${recordId('c')}.json`, subagentRecord(recordId('c'), 'planned', { depth: 0 }));
    writeRecord(dir, `${recordId('d')}.json`, subagentRecord(recordId('e'), 'running'));

    expect(readUnifiedBusStatus(options).subagents)
      .toEqual({ source: 'available', records: 1, unsettled: 1, unreadable: 3, truncated: false });
  });

  it('reports an unsafe store path as unavailable with every count null', () => {
    const options = setup();
    // A regular file where the store directory belongs fails the
    // private-storage gate — the record set is unknown, never an empty list.
    writeFileSync(storeDir(options), 'not a directory', { mode: 0o600 });
    expect(readUnifiedBusStatus(options).subagents)
      .toEqual({ source: 'unavailable', records: null, unsettled: null, unreadable: null, truncated: null });
    expect(readUnifiedBusStatus(options).store.source).toBe('missing');
  });

  it('marks the counts a floor when the bounded scan stops early', () => {
    const options = setup();
    const dir = storeDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // One record past the 500-file bound: the scan covers the first 500 in
    // name order and reports truncated rather than a complete count.
    for (let i = 0; i < 501; i += 1) {
      const id = `sa-${i.toString(16).padStart(16, '0')}`;
      writeRecord(dir, `${id}.json`, subagentRecord(id, 'planned'));
    }
    const status = readUnifiedBusStatus(options);
    expect(status.subagents.source).toBe('available');
    expect(status.subagents.records).toBe(500);
    expect(status.subagents.unsettled).toBe(500);
    expect(status.subagents.truncated).toBe(true);
  });
});

describe('trail section', () => {
  const trailDir = (options: UnifiedBusStatusOptions) => options.trail!.dir!;
  const claim = (options: UnifiedBusStatusOptions, claimKey: string, over: Record<string, unknown> = {}) =>
    claimTrail({ claimKey, owner: 'job-1', dir: trailDir(options), now: 1_000, ...over });

  it('reports a verified-missing store with real zeros and never creates it', () => {
    const options = setup();
    expect(readUnifiedBusStatus(options).trail)
      .toEqual({ source: 'missing', claims: 0, live: 0, expired: 0, unreadable: 0, truncated: false });
    expect(existsSync(trailDir(options))).toBe(false);
  });

  it('splits retained markers into live and expired at the probe clock', () => {
    const options = setup();
    // Both markers are stamped at now=1_000; at the probe's frozen 2_000
    // the 60s lease still holds and the 1ms lease has lapsed into the
    // stalled-work pickup set.
    expect(claim(options, 'repo:example/live', { leaseMs: 60_000 }).status).toBe('claimed');
    expect(claim(options, 'repo:example/dead', { owner: 'job-2', leaseMs: 1 }).status).toBe('claimed');
    options.clock.now = 2_000;

    const status = readUnifiedBusStatus(options);
    expect(status.trail).toEqual({ source: 'available', claims: 2, live: 1, expired: 1,
      unreadable: 0, truncated: false });
    // Counts only — the probe never carries claim keys, owners or notes.
    expect(JSON.stringify(status.trail)).not.toContain('repo:example');
    // The probe stays read-only and isolated: the bus store still reports missing.
    expect(status.store.source).toBe('missing');
  });

  it('counts a damaged marker file as unreadable, never a claim', () => {
    const options = setup();
    expect(claim(options, 'repo:example/live', { leaseMs: 60_000 }).status).toBe('claimed');
    // A record-pattern file that fails the strict marker parse is degraded
    // evidence — the same failure `readTrailClaims` counts for `phm trail
    // list` and the unified inbox trail source — never a retained claim.
    writeFileSync(join(trailDir(options), 'claims', `${'b'.repeat(64)}.json`), '{broken', { mode: 0o600 });
    options.clock.now = 2_000;

    expect(readUnifiedBusStatus(options).trail)
      .toEqual({ source: 'available', claims: 1, live: 1, expired: 0, unreadable: 1, truncated: false });
  });

  it('reports an unsafe claims path as unavailable with every count null', () => {
    const options = setup();
    // A regular file where the claims directory belongs fails the
    // private-directory gate — the marker set is unknown, never an empty list.
    mkdirSync(trailDir(options), { recursive: true });
    writeFileSync(join(trailDir(options), 'claims'), 'not a directory', { mode: 0o600 });
    expect(readUnifiedBusStatus(options).trail)
      .toEqual({ source: 'unavailable', claims: null, live: null, expired: null, unreadable: null, truncated: null });
    expect(readUnifiedBusStatus(options).store.source).toBe('missing');
  });

  it('reports unavailable when the probe clock cannot classify leases', () => {
    const options = setup();
    expect(claim(options, 'repo:example/live', { leaseMs: 60_000 }).status).toBe('claimed');
    // A negative instant still yields a valid asOf but cannot prove which
    // side of a lease boundary a marker sits on — unknown stays unknown.
    options.clock.now = -1;
    expect(readUnifiedBusStatus(options).trail.source).toBe('unavailable');
  });
});

describe('busMirror section', () => {
  const runsRoot = (options: UnifiedBusStatusOptions) => options.runsRoot!;
  const stamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const writeEvents = (options: UnifiedBusStatusOptions, lines: string[]) => {
    mkdirSync(runsRoot(options), { recursive: true });
    writeFileSync(join(runsRoot(options), 'dispatch-events.log'), `${lines.join('\n')}\n`, { mode: 0o600 });
  };
  const writeCursor = (options: UnifiedBusStatusOptions, text: string) => {
    mkdirSync(join(runsRoot(options), 'queue'), { recursive: true });
    writeFileSync(join(runsRoot(options), 'queue', 'bus-mirror.cursor'), text, { mode: 0o600 });
  };

  it('counts uncovered dispatch events pending with the cursor state, never event text or job ids', () => {
    const options = setup();
    const now = Date.parse('2026-11-07T12:00:00Z');
    options.clock.now = now;
    writeEvents(options, [
      `${stamp(now - 10 * 60_000)} LAUNCH RQ-PHX-A1 phantom claude frontier`,
      `${stamp(now - 60_000)} PUBLISHED RQ-PHX-A1 pr opened`,
      `${stamp(now - 30_000)} INBOX new entry from mason`,
    ]);
    const status = readUnifiedBusStatus(options);
    // No cursor recorded: every feed event pends; only the 10-minute-old
    // one proves older than the 5-minute stale bound.
    expect(status.busMirror).toEqual({ state: 'ok', pending: 3, stale: 1,
      cursor: 'missing', pendingSince: new Date(now - 10 * 60_000).toISOString(),
      omitted: 0, windowed: false });
    // Counts and cursor state only — the probe never carries event text,
    // job tokens or envelope ids.
    expect(JSON.stringify(status.busMirror)).not.toContain('RQ-PHX');
    expect(status.store.source).toBe('missing');
  });

  it('keeps the pending count exact under an unreadable cursor and reports the state', () => {
    const options = setup();
    const now = Date.parse('2026-11-07T12:00:00Z');
    options.clock.now = now;
    writeEvents(options, [`${stamp(now - 60_000)} LAUNCH RQ-PHX-A1 x`]);
    writeCursor(options, '{"at":"2026-11-07 10:00:00","key":');
    expect(readUnifiedBusStatus(options).busMirror)
      .toMatchObject({ state: 'ok', pending: 1, stale: 0, cursor: 'unreadable' });
  });

  it('reports unavailable when the events file cannot be proven, never a guessed count', () => {
    const options = setup();
    // A directory where dispatch-events.log belongs fails the regular-file
    // check — the tail is unobserved, so pending is unknown, never 0.
    mkdirSync(join(runsRoot(options), 'dispatch-events.log'), { recursive: true });
    expect(readUnifiedBusStatus(options).busMirror)
      .toEqual({ state: 'unavailable', pending: null, stale: null, cursor: null,
        pendingSince: null, omitted: null, windowed: null });
    expect(readUnifiedBusStatus(options).store.source).toBe('missing');
  });
});

describe('inboundMirror section', () => {
  const runsRoot = (options: UnifiedBusStatusOptions) => options.runsRoot!;
  const hex = (ch: string): string => ch.repeat(64);
  const writeOwnerThread = (options: UnifiedBusStatusOptions, state: unknown) => {
    const dir = join(runsRoot(options), 'leader');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner-thread.json'), typeof state === 'string' ? state : JSON.stringify(state), { mode: 0o600 });
  };
  const writeReceipts = (options: UnifiedBusStatusOptions, rows: unknown) => {
    const dir = join(runsRoot(options), 'channel-receipts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'receipts.json'), JSON.stringify(rows), { mode: 0o600 });
  };

  it('counts owed owner-thread and channel-receiver bus mirrors, never their contents', () => {
    const options = setup();
    // Two pendingMirror keys: one still backed by a live message (the next
    // write retries it), one rotated to the archives (dropped unposted).
    writeOwnerThread(options, {
      v: 1, threadId: 'owner',
      messages: [{
        seq: 1, id: 'm1', idempotencyKey: 'live-msg-0001', channel: 'desktop',
        senderId: 'local-owner', direction: 'inbound', at: '2026-11-07T00:00:00.000Z', text: 'still live',
      }],
      deliveries: {}, pendingMirror: ['ghost-msg-0001', 'live-msg-0001'],
    });
    // Three receipts: one retryable pending mirror (digest inside the
    // window), one pending mirror with no digest (can never repost), one
    // mirror already posted and one receipt carrying no mirror at all.
    writeReceipts(options, [
      [hex('a'), 500, hex('1'), { channel: 'slack', pending: true, envelopeDigest: hex('d') }],
      [hex('b'), 400, hex('2'), { channel: 'imessage', pending: true }],
      [hex('c'), 300, hex('3'), { channel: 'email', pending: false }],
      [hex('e'), 200, hex('4')],
    ]);
    const status = readUnifiedBusStatus(options);
    expect(status.inboundMirror).toEqual({
      ownerThread: { source: 'ok', pending: 2, live: 1 },
      channelReceipts: { source: 'ok', pending: 2, retryable: 1 },
    });
    // Counts only — never message text, keys, channels or handles.
    const serialized = JSON.stringify(status.inboundMirror);
    for (const secret of ['live-msg-0001', 'ghost-msg-0001', 'still live', 'key-1', 'slack', 'imessage']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('degrades each ledger independently — one unreadable store hides only its own half', () => {
    const options = setup();
    writeOwnerThread(options, 'not json');
    writeReceipts(options, [[hex('a'), 500, hex('1'), { channel: 'slack', pending: true, envelopeDigest: hex('d') }]]);
    expect(readUnifiedBusStatus(options).inboundMirror).toEqual({
      ownerThread: { source: 'unavailable', pending: null, live: null },
      channelReceipts: { source: 'ok', pending: 1, retryable: 1 },
    });
    const broken = setup();
    writeOwnerThread(broken, {
      v: 1, threadId: 'owner', messages: [], deliveries: {}, pendingMirror: ['live-msg-0001'],
    });
    writeReceipts(broken, 'not json');
    expect(readUnifiedBusStatus(broken).inboundMirror).toEqual({
      ownerThread: { source: 'ok', pending: 1, live: 0 },
      channelReceipts: { source: 'unavailable', pending: null, retryable: null },
    });
  });
});

describe('peerDispatch section', () => {
  const queueId = (c: string) => `peer-work-${c.repeat(32)}`;
  const receiptId = (c: string) => `pw-${c.repeat(32)}`;
  const receipt = (over: Record<string, unknown> = {}) => ({
    kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: `queue:${queueId('a')}`,
    queueId: queueId('a'), receiptId: receiptId('b'), outcome: 'admitted',
    peer: 'peer-a', consumer: 'dispatch', digest: 'c'.repeat(64),
    at: 1_000, ...over,
  });
  /** The journal `consumePeerWork` writes under `<busRoot>/agentnet/` — the same path the probe resolves from `root`. */
  const writeJournal = (options: UnifiedBusStatusOptions, receipts: unknown[]) => {
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
  };

  it('counts retained receipts and the unpublished backlog without creating the store', () => {
    const options = setup();
    writeJournal(options, [
      // sent trails outcome — still owed to the peer.
      receipt({ sent: 'reserved' }),
      // sent absent entirely — never published.
      receipt({ outcome: 'complete', queueId: queueId('d'), receiptId: receiptId('e'), claimKey: `queue:${queueId('d')}` }),
      // Latest outcome already published — history, not pending.
      receipt({ outcome: 'failed', reason: 'repo-denied', sent: 'failed', queueId: queueId('f'), receiptId: receiptId('0'), claimKey: `queue:${queueId('f')}` }),
      // Outcome and sent agree — nothing owed.
      receipt({ outcome: 'reserved', sent: 'reserved', queueId: queueId('1'), receiptId: receiptId('2'), claimKey: `queue:${queueId('1')}` }),
    ]);

    const status = readUnifiedBusStatus(options);
    expect(status.peerDispatch).toEqual({ source: 'available', receipts: 4, unpublished: 2 });
    expect(status.store.source).toBe('missing');

    // Read-only: a fresh probe over a never-written root reports missing and
    // leaves no agentnet directory behind.
    const fresh = setup();
    expect(readUnifiedBusStatus(fresh).peerDispatch).toEqual({ source: 'missing', receipts: 0, unpublished: 0 });
    expect(existsSync(join(fresh.root!, 'agentnet'))).toBe(false);
  });

  it('keeps a corrupt journal unavailable with null counts while the rest of the bus stays readable', () => {
    const options = setup();
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), '{not json', { mode: 0o600 });

    const status = readUnifiedBusStatus(options);
    // The same corrupt journal that makes consumePeerWork throw and the
    // unified inbox report unavailable is named here; nulls, never zeros.
    expect(status.peerDispatch).toEqual({ source: 'unavailable', receipts: null, unpublished: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');
  });
});

describe('peerLedger section', () => {
  const NOW = 1_800_000_000_000, HOUR = 3_600_000;
  const UUID = '123e4567-e89b-12d3-a456-426614174000';
  let n = 0;
  const ledgerRow = (from: string, target: string, at: number, over: Record<string, unknown> = {}) => ({
    id: `peer-${UUID.slice(0, 35)}${n++ % 10}`, fromAgent: from, target,
    origin: `peer-${UUID}`, digest: 'a'.repeat(64), hopCount: 1,
    threadId: 'thread', at, ...over });
  /** The ledger `sendPeerMessage`/`readPeerInbox` parse under
   * `<busRoot>/agentnet/` — the same path the probe resolves from `root`. */
  const writeLedger = (options: UnifiedBusStatusOptions, rows: unknown[]) => {
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'coordination.json'), JSON.stringify(rows), { mode: 0o600 });
  };

  it('counts live ledger rows without creating the store', () => {
    const options = setup(NOW);
    writeLedger(options, [
      ledgerRow('agent0', 'agent1', NOW - 1_000),
      ledgerRow('agent0', 'agent2', NOW - 2_000),
      // Older than the 24h live window — retained but no longer budgeted.
      ledgerRow('agent0', 'agent1', NOW - 25 * HOUR),
    ]);

    const status = readUnifiedBusStatus(options);
    expect(status.peerLedger).toEqual({ source: 'available', liveRows: 2 });
    expect(status.store.source).toBe('missing');

    // Read-only: a fresh probe over a never-written root reports missing and
    // leaves no agentnet directory behind.
    const fresh = setup(NOW);
    expect(readUnifiedBusStatus(fresh).peerLedger).toEqual({ source: 'missing', liveRows: 0 });
    expect(existsSync(join(fresh.root!, 'agentnet'))).toBe(false);
  });

  it('keeps a present-but-fully-expired ledger available with a real zero', () => {
    const options = setup(NOW);
    writeLedger(options, [ledgerRow('agent0', 'agent1', NOW - 25 * HOUR)]);

    const status = readUnifiedBusStatus(options);
    // The file exists and parses — available — but no row sits inside the
    // live window, so 0 is the proven count, not a missing-store placeholder.
    expect(status.peerLedger).toEqual({ source: 'available', liveRows: 0 });
  });

  it('keeps a corrupt ledger unavailable with a null count while the rest of the bus stays readable', () => {
    const options = setup(NOW);
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'coordination.json'), '{not json', { mode: 0o600 });

    const status = readUnifiedBusStatus(options);
    // The same corrupt ledger that makes sendPeerMessage refuse and
    // readPeerInbox answer unavailable is named here; null, never zero.
    expect(status.peerLedger).toEqual({ source: 'unavailable', liveRows: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');
  });
});

describe('peerBindings section', () => {
  const agentnetDir = (options: UnifiedBusStatusOptions) => join(dirname(options.root!), 'agentnet');
  const bindingsFile = (options: UnifiedBusStatusOptions) => join(agentnetDir(options), 'bindings.json');
  const binding = (n: number, expiresAt: number) => ({ callsign: `agent${n}`, lane: `lane-${n}`,
    sessionId: `session-${n}`, sessionHash: n.toString(16).padStart(64, 'a'),
    expiresAt, teamId: 'TTEAM', userId: `UAGENT${n}`, botId: `BAGENT${n}`, topic: 'mesh' });
  /** The bindings file `readPeerBindings` validates for every peers verb —
   * mode 0600 under a private dir, the same custody `agentnetPaths()` files get. */
  const writeBindings = (options: UnifiedBusStatusOptions, peers: unknown[]) => {
    options.agentnetBindings = bindingsFile(options);
    mkdirSync(agentnetDir(options), { recursive: true, mode: 0o700 });
    writeFileSync(bindingsFile(options), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
  };

  it('counts retained bindings and the sessions still inside their expiry', () => {
    const options = setup();
    const at = options.now();
    writeBindings(options, [binding(0, at + 60_000), binding(1, at - 1)]);

    const status = readUnifiedBusStatus(options);
    expect(status.peerBindings).toEqual({ source: 'available', peers: 2, active: 1 });
    expect(status.store.source).toBe('missing');

    // Read-only: a fresh probe over a never-written path reports missing.
    const fresh = setup();
    fresh.agentnetBindings = join(dirname(fresh.root!), 'agentnet', 'bindings.json');
    expect(readUnifiedBusStatus(fresh).peerBindings).toEqual({ source: 'missing', peers: 0, active: 0 });
    expect(existsSync(dirname(fresh.agentnetBindings!))).toBe(false);
  });

  it('keeps a corrupt bindings file unavailable with null counts while the rest of the bus stays readable', () => {
    const options = setup();
    mkdirSync(agentnetDir(options), { recursive: true, mode: 0o700 });
    writeFileSync(bindingsFile(options), '{not json', { mode: 0o600 });
    options.agentnetBindings = bindingsFile(options);

    const status = readUnifiedBusStatus(options);
    // The same corrupt file that makes readPeerBindings throw — and every
    // peers verb refuse — is named here; nulls, never zeros.
    expect(status.peerBindings).toEqual({ source: 'unavailable', peers: null, active: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');
    // The sibling dispatch policy is probed independently: still unprovisioned.
    expect(status.peerDispatchPolicy).toEqual({ source: 'missing', peers: 0, repositories: 0 });
  });
});

describe('peerDispatchPolicy section', () => {
  const agentnetDir = (options: UnifiedBusStatusOptions) => join(dirname(options.root!), 'agentnet');
  const bindingsFile = (options: UnifiedBusStatusOptions) => join(agentnetDir(options), 'bindings.json');
  const policyFile = (options: UnifiedBusStatusOptions) => join(agentnetDir(options), 'dispatch.json');
  const policy = (over: Record<string, unknown> = {}) => ({ version: 1, enabled: true,
    peers: ['agent0', 'agent1'],
    repositories: [{ repo: 'ashlrai/phantom', tierCeiling: 'mid', paths: ['docs/AGENT-BUS.md'] }],
    ...over });
  const provision = (options: UnifiedBusStatusOptions, value: unknown) => {
    options.agentnetBindings = bindingsFile(options);
    mkdirSync(agentnetDir(options), { recursive: true, mode: 0o700 });
    writeFileSync(policyFile(options), JSON.stringify(value), { mode: 0o600 });
  };

  it('counts the peers and repositories a valid policy allows', () => {
    const options = setup();
    provision(options, policy());

    const status = readUnifiedBusStatus(options);
    expect(status.peerDispatchPolicy).toEqual({ source: 'available', peers: 2, repositories: 1 });
    expect(status.store.source).toBe('missing');
    // No bindings file beside it: the auth probe stays honestly missing.
    expect(status.peerBindings).toEqual({ source: 'missing', peers: 0, active: 0 });
  });

  it('reports a schema-invalid policy unavailable with null counts — the same refusal consumePeerWork hits', () => {
    const options = setup();
    // enabled must be literal true; a disabled or shapeless policy is not provisioned.
    provision(options, policy({ enabled: false }));

    const status = readUnifiedBusStatus(options);
    expect(status.peerDispatchPolicy).toEqual({ source: 'unavailable', peers: null, repositories: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');
  });

  it('keeps a corrupt policy file unavailable with null counts', () => {
    const options = setup();
    options.agentnetBindings = bindingsFile(options);
    mkdirSync(agentnetDir(options), { recursive: true, mode: 0o700 });
    writeFileSync(policyFile(options), '{not json', { mode: 0o600 });

    expect(readUnifiedBusStatus(options).peerDispatchPolicy)
      .toEqual({ source: 'unavailable', peers: null, repositories: null });
  });
});

describe('peerInbox section', () => {
  const NOW = 1_800_000_000_000, HOUR = 3_600_000;
  const agentnetDir = (options: UnifiedBusStatusOptions) => join(dirname(options.root!), 'agentnet');
  const bindingsFile = (options: UnifiedBusStatusOptions) => join(agentnetDir(options), 'bindings.json');
  const binding = (n: number, expiresAt: number) => ({ callsign: `agent${n}`, lane: `lane-${n}`,
    sessionId: `session-${n}`, sessionHash: n.toString(16).padStart(64, 'a'),
    expiresAt, teamId: 'TTEAM', userId: `UAGENT${n}`, botId: `BAGENT${n}`, topic: 'mesh' });
  const writeBindings = (options: UnifiedBusStatusOptions, peers: unknown[]) => {
    options.agentnetBindings = bindingsFile(options);
    mkdirSync(agentnetDir(options), { recursive: true, mode: 0o700 });
    writeFileSync(bindingsFile(options), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
  };
  const peerId = (n: number) => `peer-123e4567-e89b-42d3-a456-4266141740${String(n).padStart(2, '0')}`;
  const peerEnvelope = (id: string, to: string) => ({ id, from: 'agent0', to, priority: 'P2', ttl: 86_400_000,
    body: { kind: 'peer.message', peer: { fromAgent: 'agent0', toAgent: to, kind: 'query',
      text: 'ping', refs: [], threadId: id, origin: id, hopCount: 1 } } });
  /** Post a peer-shaped envelope and return the stored original plus the
   * digest `sendPeerMessage` would have written into the coordination
   * ledger for it — the two halves of the ledger admission proof. */
  const postPeerMail = (options: UnifiedBusStatusOptions, id: string, to: string, at = NOW) => {
    expect(appendBusInbox(peerEnvelope(id, to), { root: options.root, now: () => at }).status).toBe('posted');
    const page = listBusInboxAfter(0, 100, { root: options.root, now: () => at, includeOriginalEnvelope: true });
    const original = page.status === 'ok' ? page.messages.find(m => m.envelope.id === id)?.originalEnvelope : undefined;
    if (original === undefined) throw new Error('fixture envelope missing');
    return { original, digest: createHash('sha256').update(JSON.stringify(original)).digest('hex') };
  };
  const writeLedger = (options: UnifiedBusStatusOptions, rows: unknown[]) => {
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'coordination.json'), JSON.stringify(rows), { mode: 0o600 });
  };
  const ledgerRow = (id: string, target: string, at: number, digest: string) => ({
    id, fromAgent: 'agent0', target, origin: id, digest, hopCount: 1, threadId: 'thread', at });

  it('counts only mail the admission proofs accept for live-enrolled callsigns', () => {
    const options = setup(NOW);
    // agent0's binding expired: nothing it was sent can be read back now.
    writeBindings(options, [binding(0, NOW - 1), binding(1, NOW + 60_000)]);
    const admitted = postPeerMail(options, peerId(1), 'agent1');
    const dead = postPeerMail(options, peerId(2), 'agent0');
    const stranger = postPeerMail(options, peerId(3), 'agent9');
    // Same peer shape but no ledger row: unproven mail never counts.
    appendBusInbox(peerEnvelope(peerId(4), 'agent1'), { root: options.root, now: () => NOW });
    const stale = postPeerMail(options, peerId(5), 'agent1', NOW - 25 * HOUR);
    const forged = postPeerMail(options, peerId(6), 'agent1');
    writeLedger(options, [
      ledgerRow(admitted.original.id, 'agent1', NOW, admitted.digest),
      ledgerRow(dead.original.id, 'agent0', NOW, dead.digest),
      ledgerRow(stranger.original.id, 'agent9', NOW, stranger.digest),
      ledgerRow(stale.original.id, 'agent1', NOW - 25 * HOUR, stale.digest),
      // Right id, target and instant but a digest the stored body cannot match.
      ledgerRow(forged.original.id, 'agent1', NOW, 'a'.repeat(64)),
    ]);

    const status = readUnifiedBusStatus(options);
    expect(status.peerInbox).toEqual({ source: 'available', pending: 1, skipped: 0, truncated: false });
    // The rest of the probe is untouched: the ledger itself still reports live rows.
    expect(status.peerLedger).toEqual({ source: 'available', liveRows: 4 });
  });

  it('counts journal-proven work.result replies addressed to live callsigns', () => {
    const options = setup(NOW);
    writeBindings(options, [binding(1, NOW + 60_000)]);
    const receiptId = `pw-${'a'.repeat(32)}`;
    const body = { kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: 'repo:ashlrai/phantom',
      queueId: `peer-work-${'b'.repeat(32)}`, receiptId, outcome: 'complete' };
    expect(appendBusInbox({ id: `${receiptId}-complete`, from: 'agent0', to: 'agent1', priority: 'P2',
      ttl: 86_400_000, body }, { root: options.root, now: () => NOW }).status).toBe('posted');
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), JSON.stringify({ version: 1, receipts: [{
      ...body, peer: 'agent1', consumer: 'agent0', digest: 'c'.repeat(64), at: NOW,
      sent: 'complete', outcome: 'complete' }] }), { mode: 0o600 });

    expect(readUnifiedBusStatus(options).peerInbox).toEqual({ source: 'available', pending: 1, skipped: 0, truncated: false });
  });

  it('reports verified-empty peer planes without touching the bus store', () => {
    // Enrolled but every session expired: no callsign can authenticate, so 0 is proven.
    const expired = setup(NOW);
    writeBindings(expired, [binding(1, NOW - 1)]);
    expect(readUnifiedBusStatus(expired).peerInbox).toEqual({ source: 'available', pending: 0, skipped: 0, truncated: false });
    // Enrolled with a live session but no bus store: no retained mail exists.
    const empty = setup(NOW);
    writeBindings(empty, [binding(1, NOW + 60_000)]);
    expect(readUnifiedBusStatus(empty).peerInbox).toEqual({ source: 'missing', pending: 0, skipped: 0, truncated: false });
  });

  it('degrades only the peerInbox section when an admission input cannot be read', () => {
    const corruptBindings = setup(NOW);
    writeBindings(corruptBindings, [binding(1, NOW + 60_000)]);
    writeFileSync(bindingsFile(corruptBindings), '{not json', { mode: 0o600 });
    expect(readUnifiedBusStatus(corruptBindings).peerInbox)
      .toEqual({ source: 'unavailable', pending: null, skipped: null, truncated: null });

    const corruptLedger = setup(NOW);
    writeBindings(corruptLedger, [binding(1, NOW + 60_000)]);
    postPeerMail(corruptLedger, peerId(1), 'agent1');
    mkdirSync(join(corruptLedger.root!, 'agentnet'), { recursive: true, mode: 0o700 });
    writeFileSync(join(corruptLedger.root!, 'agentnet', 'coordination.json'), '{not json', { mode: 0o600 });
    expect(readUnifiedBusStatus(corruptLedger).peerInbox)
      .toEqual({ source: 'unavailable', pending: null, skipped: null, truncated: null });

    const corruptJournal = setup(NOW);
    writeBindings(corruptJournal, [binding(1, NOW + 60_000)]);
    postPeerMail(corruptJournal, peerId(1), 'agent1');
    mkdirSync(join(corruptJournal.root!, 'agentnet'), { recursive: true, mode: 0o700 });
    writeFileSync(join(corruptJournal.root!, 'agentnet', 'work-dispatch.json'), '{not json', { mode: 0o600 });
    expect(readUnifiedBusStatus(corruptJournal).peerInbox)
      .toEqual({ source: 'unavailable', pending: null, skipped: null, truncated: null });

    const corruptStore = setup(NOW);
    writeBindings(corruptStore, [binding(1, NOW + 60_000)]);
    postPeerMail(corruptStore, peerId(1), 'agent1');
    writeFileSync(join(corruptStore.root!, 'bus-inbox', 'messages.json'), '{not json', { mode: 0o600 });
    const status = readUnifiedBusStatus(corruptStore);
    expect(status.peerInbox).toEqual({ source: 'unavailable', pending: null, skipped: null, truncated: null });
    expect(status.store.source).toBe('unavailable');
  });

  it('skips a damaged retained row and counts it instead of failing the section', () => {
    const options = setup(NOW);
    writeBindings(options, [binding(1, NOW + 60_000)]);
    const admitted = postPeerMail(options, peerId(1), 'agent1');
    writeLedger(options, [ledgerRow(admitted.original.id, 'agent1', NOW, admitted.digest)]);
    // Unadmitted peer-shaped mail plus one damaged retained row: the
    // tolerant scan skips and counts the bad row, so the admitted count
    // stays a verified floor — never the whole section going unavailable.
    appendBusInbox(peerEnvelope(peerId(9), 'agent1'), { root: options.root, now: () => NOW });
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[snapshot.rows.length - 1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    expect(readUnifiedBusStatus(options).peerInbox)
      .toEqual({ source: 'available', pending: 1, skipped: 1, truncated: true });
    // A damaged file header still fails the whole section — never an invented count.
    writeFileSync(file, 'not json');
    expect(readUnifiedBusStatus(options).peerInbox)
      .toEqual({ source: 'unavailable', pending: null, skipped: null, truncated: null });
  });
});

describe('deadLetters section', () => {
  const NOW = 1_800_000_000_000;
  // The sink's own TTL (bus-transport-file): a letter stays pending attention
  // for seven days, then the inbox read stops listing it.
  const LETTER_TTL = 7 * 24 * 60 * 60 * 1000;
  /** The wire shape `createFileDeadLetterSink` stores: a `status` envelope
   * addressed to `bus.dead-letter` whose `body.payload` carries the
   * delivery-failure summary plus the dropped or retained original. */
  const letter = (id: string, reason: unknown, ttl = LETTER_TTL) => ({
    id, from: 'bus-router', to: 'bus.dead-letter', priority: 'P2', ttl,
    body: { protocol: { version: 1, kind: 'status' }, correlation_id: `corr-${id}`,
      payload: { deadLetter: { id: `orig-${id}`, from: 'agent0', to: 'agent1',
        kind: 'dm', priority: 'P2', correlationId: `corr-${id}`, reason,
        deadLetteredAt: NOW, attempts: [] }, payloadDropped: true, envelope: null } },
  });
  const post = (options: UnifiedBusStatusOptions, envelope: unknown, at = NOW) =>
    expect(appendBusInbox(envelope, { root: options.root, now: () => at }).status).toBe('posted');

  it('counts live letters by recorded reason and skips expired or unrelated mail', () => {
    const options = setup(NOW);
    post(options, letter('dl-1', 'exhausted'));
    post(options, letter('dl-2', 'expired'));
    post(options, letter('dl-3', 'no-route'));
    // A reason outside the closed DeadLetterReason set still counts as a
    // pending letter — it just cannot name its bucket, so it reads 'other'.
    post(options, letter('dl-4', 'mystery'));
    // A body without the deadLetter summary is unparseable: 'other', still pending.
    post(options, { id: 'dl-5', from: 'bus-router', to: 'bus.dead-letter', priority: 'P2',
      ttl: LETTER_TTL, body: { note: 'not a letter' } });
    // Ordinary mail to a real recipient never counts, and a letter whose TTL
    // lapsed before the read is expired retention, not pending attention.
    post(options, { id: 'dm-1', from: 'agent0', to: 'agent1', priority: 'P2', ttl: 60_000,
      body: { kind: 'dm', text: 'hi' } });
    post(options, letter('dl-old', 'exhausted'), NOW - LETTER_TTL - 1);

    expect(readUnifiedBusStatus(options).deadLetters).toEqual({
      source: 'available', pending: 5,
      reasons: { exhausted: 1, expired: 1, noRoute: 1, other: 2 }, skipped: 0, truncated: false });
  });

  it('classifies a whitespace-padded reason like the dedicated dead-letter read', () => {
    const options = setup(NOW);
    // Stored envelopes are untrusted data: a letter whose recorded reason
    // carries surrounding whitespace still names its bucket. `agents bus
    // status` must tally it exactly as `agents bus dead-letters --reason`
    // and the unified inbox classify the same body — one letter, one verdict.
    const paddedExhausted = letter('dl-pad', '  exhausted  ');
    const paddedNoRoute = letter('dl-pad2', '\nno-route\t');
    post(options, paddedExhausted);
    post(options, paddedNoRoute);
    expect(readUnifiedBusStatus(options).deadLetters).toEqual({
      source: 'available', pending: 2,
      reasons: { exhausted: 1, expired: 0, noRoute: 1, other: 0 }, skipped: 0, truncated: false });
    // The canonical `busDeadLetterReason` the dedicated reads apply agrees
    // letter-for-letter on the same stored bodies.
    expect(busDeadLetterReason(busDeadLetterReport(paddedExhausted.body))).toBe('exhausted');
    expect(busDeadLetterReason(busDeadLetterReport(paddedNoRoute.body))).toBe('no-route');
  });

  it('tallies the same reason buckets the dedicated dead-letters read reports', () => {
    const options = setup(NOW);
    post(options, letter('dl-1', 'exhausted'));
    post(options, letter('dl-2', ' expired '));
    post(options, letter('dl-3', 'no-route'));
    post(options, letter('dl-4', 'mystery'));
    post(options, { id: 'dl-5', from: 'bus-router', to: 'bus.dead-letter', priority: 'P2',
      ttl: LETTER_TTL, body: { note: 'not a letter' } });

    const status = readUnifiedBusStatus(options).deadLetters;
    const read = readBusDeadLetters({ root: options.root, now: options.now });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    // One letter, one verdict: the status tally's buckets are exactly the
    // per-letter `reasonKind` the dedicated read classifies through the same
    // shared classifier, and `pending` is the same total `matched` reports.
    const readReasons = { exhausted: 0, expired: 0, noRoute: 0, other: 0 };
    for (const item of read.letters) {
      readReasons[item.reasonKind === 'no-route' ? 'noRoute' : item.reasonKind]++;
    }
    expect(status).toEqual({ source: 'available', pending: read.matched,
      reasons: readReasons, skipped: 0, truncated: false });
  });

  it('reports a verified-empty sink on a live store with no letters', () => {
    const options = setup(NOW);
    post(options, { id: 'dm-1', from: 'agent0', to: 'agent1', priority: 'P2', ttl: 60_000,
      body: { kind: 'dm', text: 'hi' } });
    expect(readUnifiedBusStatus(options).deadLetters).toEqual({
      source: 'available', pending: 0,
      reasons: { exhausted: 0, expired: 0, noRoute: 0, other: 0 }, skipped: 0, truncated: false });
  });

  it('degrades only the deadLetters section when the bus store cannot be read', () => {
    const options = setup(NOW);
    post(options, letter('dl-1', 'exhausted'));
    writeFileSync(join(options.root!, 'bus-inbox', 'messages.json'), '{not json', { mode: 0o600 });
    const status = readUnifiedBusStatus(options);
    expect(status.deadLetters)
      .toEqual({ source: 'unavailable', pending: null, reasons: null, skipped: null, truncated: null });
    expect(status.store.source).toBe('unavailable');
    // peerInbox never reached the store — with no enrolled callsign its
    // verified-empty verdict stands on its own inputs.
    expect(status.peerInbox).toEqual({ source: 'missing', pending: 0, skipped: 0, truncated: false });
  });

  it('skips a damaged retained row and counts it instead of failing the tally', () => {
    const options = setup(NOW);
    post(options, letter('dl-1', 'exhausted'));
    post(options, letter('dl-2', 'expired'));
    post(options, { id: 'dm-1', from: 'agent0', to: 'agent1', priority: 'P2', ttl: 60_000,
      body: { kind: 'dm', text: 'hi' } });
    // One damaged retained row must not hide the two live letters: the
    // tolerant scan skips and counts it, so pending and reasons stay a
    // verified floor — the same coverage `agents bus dead-letters` reports.
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[snapshot.rows.length - 1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    expect(readUnifiedBusStatus(options).deadLetters).toEqual({
      source: 'available', pending: 2,
      reasons: { exhausted: 1, expired: 1, noRoute: 0, other: 0 }, skipped: 1, truncated: true });
    // A damaged file header still fails the whole section — never an invented tally.
    writeFileSync(file, 'not json');
    expect(readUnifiedBusStatus(options).deadLetters)
      .toEqual({ source: 'unavailable', pending: null, reasons: null, skipped: null, truncated: null });
  });
});

describe('workerHandoffs section', () => {
  const NOW = 1_800_000_000_000;
  const register = (options: UnifiedBusStatusOptions, ...handles: string[]) => {
    for (const handle of handles) {
      expect(registerAgentIdentity({ handle }, options).status).toBe('created');
    }
  };
  const bus = (options: UnifiedBusStatusOptions): UnifiedBusOptions => options;

  it('counts pending and answered worker-handoff envelopes fleet-wide', async () => {
    const options = setup(NOW);
    register(options, 'atlas', 'nova', 'bystander');
    // Two live assignments to different addressees, plus one already answered
    // by the routed recipient -> assigner reply the handoff verbs publish.
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-WH-1',
      prompt: 'take the first task', id: 'wh-1' }, bus(options))).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'atlas', to: 'nova', taskId: 'RQ-WH-2',
      prompt: 'take the second task', id: 'wh-2' }, bus(options))).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-WH-3',
      prompt: 'take the answered task', id: 'wh-3' }, bus(options))).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'done, see the PR',
      replyTo: 'wh-3', id: 'wh-3-reply' }, bus(options))).toMatchObject({ status: 'posted' });
    // A bystander's citation is not the assignee's answer, and a handoff-
    // shaped body the verbs would refuse never counts as an assignment.
    expect(appendBusInbox({ id: 'wh-bye', from: 'agent:bystander', to: 'leaders', priority: 'P2',
      ttl: 120_000, body: { kind: 'note', inReplyTo: 'wh-1', text: 'fyi' } },
      { root: options.root, now: options.now }).status).toBe('posted');
    expect(appendBusInbox({ id: 'wh-bad', from: 'agent:nova', to: 'agent:atlas', priority: 'P2',
      ttl: 120_000, body: { kind: 'worker-handoff', taskId: 'not a job id!', prompt: 'x' } },
      { root: options.root, now: options.now }).status).toBe('posted');

    expect(readUnifiedBusStatus(options).workerHandoffs).toEqual({
      source: 'available', pending: 2, answered: 1, skipped: 0, truncated: false });
  });

  it('counts a channel-addressed worker-handoff until a room member answers', async () => {
    const options = setup(NOW);
    register(options, 'atlas', 'nova');
    // The raw envelope shape `fleet handoff-send` posts on a legacy bus
    // envelope: a worker-handoff body addressed to a room, receivable by any
    // member — the fleet-wide read counts it like every other assignment.
    expect(appendBusInbox({ id: 'wh-room', from: 'agent:nova', to: 'group:ops:general',
      priority: 'P1', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-WH-9', prompt: 'room task' } },
      { root: options.root, now: options.now }).status).toBe('posted');
    expect(readUnifiedBusStatus(options).workerHandoffs)
      .toEqual({ source: 'available', pending: 1, answered: 0, skipped: 0, truncated: false });
  });

  it('reports a verified-empty live store and degrades only its own section', () => {
    const options = setup(NOW);
    expect(appendBusInbox({ id: 'dm-1', from: 'agent:nova', to: 'agent:atlas', priority: 'P2',
      ttl: 60_000, body: { kind: 'note', text: 'hi' } },
      { root: options.root, now: options.now }).status).toBe('posted');
    expect(readUnifiedBusStatus(options).workerHandoffs)
      .toEqual({ source: 'available', pending: 0, answered: 0, skipped: 0, truncated: false });

    writeFileSync(join(options.root!, 'bus-inbox', 'messages.json'), '{not json', { mode: 0o600 });
    const status = readUnifiedBusStatus(options);
    expect(status.workerHandoffs)
      .toEqual({ source: 'unavailable', pending: null, answered: null, skipped: null, truncated: null });
    expect(status.store.source).toBe('unavailable');
  });

  it('skips a damaged retained row and counts it instead of failing the tally', async () => {
    const options = setup(NOW);
    register(options, 'nova', 'atlas');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-WH-4',
      prompt: 'take the task', id: 'wh-4' }, bus(options))).toMatchObject({ status: 'posted' });
    expect(appendBusInbox({ id: 'wh-note', from: 'agent:nova', to: 'agent:atlas', priority: 'P2',
      ttl: 60_000, body: { kind: 'note', text: 'fyi' } },
      { root: options.root, now: options.now }).status).toBe('posted');
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[snapshot.rows.length - 1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    // The damaged row could have been an assignment or its answer, so both
    // counts stay a verified floor — the same coverage deadLetters reports.
    expect(readUnifiedBusStatus(options).workerHandoffs)
      .toEqual({ source: 'available', pending: 1, answered: 0, skipped: 1, truncated: true });
  });
});

describe('channels section', () => {
  it('reports every channel id on a fresh root — bus and handoff registered and healthy, the rest honestly adapter-less', () => {
    const status = readUnifiedBusStatus(setup());
    // The same rows `agents bus channels list` serves: the two default
    // adapters probe the (verified-missing) store and stay usable; a
    // channel with no registered adapter is never guessed healthy.
    expect(status.channels).toEqual({ source: 'available', adapters: [
      { id: 'bus', adapterRegistered: true, healthy: true },
      { id: 'slack', adapterRegistered: false, healthy: 'unknown' },
      { id: 'imessage', adapterRegistered: false, healthy: 'unknown' },
      { id: 'email', adapterRegistered: false, healthy: 'unknown' },
      { id: 'telegram', adapterRegistered: false, healthy: 'unknown' },
      { id: 'handoff', adapterRegistered: true, healthy: true },
    ] });
    expect(status.store.source).toBe('missing');
  });

  it('reflects a registered non-default adapter without guessing its health', () => {
    registerChannelAdapter({ id: 'slack',
      ingest: async function* () { yield* [] as BusEnvelope[]; },
      deliver: async () => ({ status: 'refused' as const, reason: 'test adapter' }) });
    try {
      const status = readUnifiedBusStatus(setup());
      const slack = status.channels.adapters!.find(row => row.id === 'slack')!;
      // Registered is a fact; health stays 'unknown' — no local probe exists
      // for a non-bus/handoff adapter, so the section never invents one.
      expect(slack).toEqual({ id: 'slack', adapterRegistered: true, healthy: 'unknown' });
      expect(status.channels.adapters!.find(row => row.id === 'bus'))
        .toEqual({ id: 'bus', adapterRegistered: true, healthy: true });
    } finally { resetChannelRegistryForTests(); }
  });

  it('marks the bus and handoff adapters down when the store they probe is unreadable', () => {
    const options = setup();
    const envelope: BusEnvelope = { id: 'ch-1', from: 'agent:nova', to: 'agent:atlas',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'fake note' } };
    expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    // Corrupt only the store payload; channel health tracks the same
    // inspectBusInbox verdict `store` reports — down, never unknown-as-up.
    const file = join(options.root!, 'bus-inbox', 'messages.json');
    writeFileSync(file, '{not json');
    chmodSync(file, 0o600);

    const status = readUnifiedBusStatus(options);
    expect(status.store.source).toBe('unavailable');
    expect(status.channels.source).toBe('available');
    expect(status.channels.adapters).toEqual([
      { id: 'bus', adapterRegistered: true, healthy: false },
      { id: 'slack', adapterRegistered: false, healthy: 'unknown' },
      { id: 'imessage', adapterRegistered: false, healthy: 'unknown' },
      { id: 'email', adapterRegistered: false, healthy: 'unknown' },
      { id: 'telegram', adapterRegistered: false, healthy: 'unknown' },
      { id: 'handoff', adapterRegistered: true, healthy: false },
    ]);
    // The feed projects the same sick store, so it degrades with it — never
    // an empty job list, and skipped stays null because no scan proved a count.
    expect(status.feed).toEqual({ status: 'unavailable', jobs: null, skipped: null });
    expect(status.sendGate.state).toBe('open');
  });
});

describe('sendGate section', () => {
  // The gate reads realHome() — the worker's isolated HOME under the test
  // harness — never the probe's `root`, exactly like the send path.
  const killPath = () => join(realHome()!, '.ashlr', 'KILL');
  const pausePath = () => join(realHome()!, '.ashlr', 'comms', 'pause.json');
  afterEach(() => {
    // unlinkSync, not rmSync: rmSync leaves a dangling symlink in place
    // (existsSync follows the dead target and reports it absent), and a
    // later writeFileSync would write through the leftover link.
    for (const path of [killPath(), pausePath()]) {
      try { unlinkSync(path); } catch { /* absent or not a link/file */ }
    }
    rmSync(dirname(pausePath()), { recursive: true, force: true });
  });

  it('reports open when neither gate source is engaged', () => {
    const status = readUnifiedBusStatus(setup());
    expect(status.sendGate).toEqual({ state: 'open',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'clear', since: null, reason: null } });
  });

  it('reports blocked with the kill verdict when the sentinel is present', () => {
    mkdirSync(dirname(killPath()), { recursive: true });
    writeFileSync(killPath(), 'kill switch active\n', { mode: 0o600 });
    const status = readUnifiedBusStatus(setup());
    expect(status.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'active', reason: 'present' },
      pause: { state: 'clear', since: null, reason: null } });
    // The same read the send path makes agrees: localWriteGate refuses.
    expect(status.store.source).toBe('missing');
  });

  it('reports blocked with the pause verdict and its recorded start', () => {
    mkdirSync(dirname(pausePath()), { recursive: true });
    writeFileSync(pausePath(), JSON.stringify({ paused: true, since: 1_700_000_000_000 }));
    const status = readUnifiedBusStatus(setup());
    expect(status.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'paused', since: 1_700_000_000_000, reason: null } });
  });

  it('keeps an uninspectable pause file unknown — never clear — while sends still fail closed', () => {
    mkdirSync(dirname(pausePath()), { recursive: true });
    writeFileSync(pausePath(), '{not json', { mode: 0o600 });
    const status = readUnifiedBusStatus(setup());
    // isPaused() fails closed on the same file, so the gate refuses; the
    // probe says unknown with the reason rather than calling it a pause.
    expect(status.sendGate).toEqual({ state: 'unknown',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'unknown', since: null, reason: 'is not valid JSON' } });
  });

  it('keeps an unsafe kill sentinel unknown rather than folding it into inactive', () => {
    mkdirSync(dirname(killPath()), { recursive: true });
    // A symlink fails safeAuthorityFile — the same 'unsafe' verdict
    // readKillSwitch reports, which killSwitchOn treats as engaged.
    symlinkSync(join(realHome()!, '.ashlr', 'missing-target'), killPath());
    const status = readUnifiedBusStatus(setup());
    expect(status.sendGate).toEqual({ state: 'unknown',
      kill: { state: 'unknown', reason: 'unsafe' },
      pause: { state: 'clear', since: null, reason: null } });
  });

  it('stays blocked when one gate is provably engaged and the other is unknown', () => {
    mkdirSync(dirname(killPath()), { recursive: true });
    writeFileSync(killPath(), 'kill switch active\n', { mode: 0o600 });
    mkdirSync(dirname(pausePath()), { recursive: true });
    writeFileSync(pausePath(), '{not json', { mode: 0o600 });
    const status = readUnifiedBusStatus(setup());
    // The armed kill switch is a positive block; the degraded pause file
    // keeps its own unknown verdict instead of being hidden by it.
    expect(status.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'active', reason: 'present' },
      pause: { state: 'unknown', since: null, reason: 'is not valid JSON' } });
  });
});

describe('sessionHandoffs section', () => {
  const handoffsDir = (options: UnifiedBusStatusOptions) => join(options.runsRoot!, 'handffs');

  function journalRecord(job: string, signal: unknown = { kind: 'checkpoint' }, planState = 'pending') {
    return {
      schema: 'session-handoff.v1', revision: 1, at: '2026-11-20T10:00:00.000Z',
      signal, job, attempt: 'att-1', repo: 'test/fixture', lane: 'codex-personal', model: 'model-a',
      minTier: 'work', needs: ['typescript'], goal: 'Do the fake thing',
      plan: [{ action: 'step 1', state: planState }],
      filesTouched: ['result'], decisions: ['keep it'], evidence: ['e1'],
      nextAction: 'do step 1', contextDigest: 'ctx',
      repoState: { root: '/fake/host/root', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
    };
  }

  function writeJournal(options: UnifiedBusStatusOptions, job: string, records: object[]) {
    const dir = handoffsDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${job}.jsonl`), records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
  }

  it('counts open and failover-yielded journals while isolating unreadable ones', () => {
    const options = setup();
    writeJournal(options, 'parked', [journalRecord('parked')]);
    writeJournal(options, 'yielded', [journalRecord('yielded', { kind: 'rate-limit', status: 429 })]);
    writeJournal(options, 'budget-ok', [journalRecord('budget-ok',
      { kind: 'budget', remainingFraction: 0.5, threshold: 0.2 })]);
    writeJournal(options, 'done', [journalRecord('done', { kind: 'completed' }, 'done')]);
    writeFileSync(join(handoffsDir(options), 'corrupt.jsonl'), 'not json\n', { mode: 0o600 });
    // open: parked, yielded, budget-ok (3); awaitingFailover: yielded only —
    // budget-ok stays above its threshold; done is retained history.
    expect(readUnifiedBusStatus(options).sessionHandoffs).toEqual({
      source: 'available', journals: 5, open: 3, awaitingFailover: 1, unreadable: 1, truncated: false });
  });

  it('reports unavailable with null counts when the store cannot be read', () => {
    const options = setup();
    writeJournal(options, 'job', [journalRecord('job')]);
    chmodSync(options.runsRoot!, 0);
    try {
      expect(readUnifiedBusStatus(options).sessionHandoffs).toEqual({ source: 'unavailable',
        journals: null, open: null, awaitingFailover: null, unreadable: null, truncated: null });
    } finally { chmodSync(options.runsRoot!, 0o700); }
  });
});

describe('fleetCoordination section', () => {
  const ledgerPath = (options: UnifiedBusStatusOptions) => options.coordination!.path!;
  const ledger = (options: UnifiedBusStatusOptions, now?: number) =>
    ({ path: ledgerPath(options), now: now ?? options.now!() });
  /** A claim concluded `intended` whose receipt publish never ran — the
   * unpublished RESULT intent class only this projection names. */
  function pendingReturn(options: UnifiedBusStatusOptions, agent: string, now?: number): void {
    const at = ledger(options, now);
    const claim = claimFleetWork({ repo: 'ashlrai/phantom', task: 'claimed work', agent }, at);
    if (!claim.ok) throw new Error('fixture claim failed');
    const concluded = concludeFleetClaim({
      id: claim.value.claim.id, agent, lease: claim.value.lease,
      message: { id: `return-${claim.value.claim.id}`, from: agent, to: 'all',
        body: `RESULT VERIFIED ashlrai/phantom claim ${claim.value.claim.id} task "claimed work": tests passed`,
        ttlMs: 86_400_000 },
    }, at);
    if (!concluded.ok || concluded.value.outcome !== 'intended') throw new Error('fixture return failed');
  }

  it('reports a verified-absent ledger as missing with real zeros and never creates it', () => {
    const options = setup();
    const status = readUnifiedBusStatus(options);
    expect(status.fleetCoordination).toEqual({ source: 'missing', messages: 0, proposals: 0, returns: 0 });
    // Read-only: the pure replay takes no lock and writes nothing — neither
    // the ledger nor its lock file may appear.
    expect(existsSync(ledgerPath(options))).toBe(false);
    expect(existsSync(`${ledgerPath(options)}.lock`)).toBe(false);
    expect(status.store.source).toBe('missing');
  });

  it('counts the live pending surface — messages, proposals and unposted returns', () => {
    const options = setup();
    const at = options.now!();
    expect(postFleetMessage({ id: 'cm-1', from: 'agent:nova', to: 'atlas', body: 'coordination ping' },
      ledger(options, at)).ok).toBe(true);
    expect(postFleetMessage({ id: 'cm-2', from: 'agent:nova', to: 'agent:nova', body: 'expired note', ttlMs: 500 },
      ledger(options, at)).ok).toBe(true);
    expect(proposeFleetAssignment({ repo: 'ashlrai/phantom', task: 'advisory review', to: 'atlas' },
      ledger(options, at)).ok).toBe(true);
    pendingReturn(options, 'atlas', at);
    // One message already past its TTL: the count is the pending surface,
    // never raw retained records.
    options.clock.now += 1_000;

    const status = readUnifiedBusStatus(options);
    expect(status.fleetCoordination).toEqual({ source: 'available', messages: 1, proposals: 1, returns: 1 });
    expect(status.store.source).toBe('missing');
  });

  it('keeps a parsed ledger available with real zeros once every record expires', () => {
    const options = setup();
    expect(postFleetMessage({ id: 'cm-short', from: 'agent:nova', to: 'atlas', body: 'short lived', ttlMs: 500 },
      ledger(options)).ok).toBe(true);
    expect(readUnifiedBusStatus(options).fleetCoordination)
      .toEqual({ source: 'available', messages: 1, proposals: 0, returns: 0 });
    options.clock.now += 1_000;
    // The file exists and parses — available — but nothing sits inside its
    // TTL, so 0 is the proven pending count, not a missing-store placeholder.
    expect(readUnifiedBusStatus(options).fleetCoordination)
      .toEqual({ source: 'available', messages: 0, proposals: 0, returns: 0 });
  });

  it('keeps an unreadable ledger unavailable with null counts while the rest of the bus stays readable', () => {
    const options = setup();
    const path = ledgerPath(options);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, '{not json\n', { mode: 0o600 });

    const status = readUnifiedBusStatus(options);
    // The same corrupt ledger that makes `phm fleet coordination` and the
    // unified inbox report unavailable is named here; nulls, never zeros.
    expect(status.fleetCoordination).toEqual({ source: 'unavailable', messages: null, proposals: null, returns: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');

    // Custody failure is the same verdict: a group/other-readable ledger
    // fails the reader's privateFile check exactly like the write-side
    // open does.
    unlinkSync(path);
    expect(postFleetMessage({ id: 'cm-custody', from: 'agent:nova', to: 'atlas', body: 'custody' },
      ledger(options)).ok).toBe(true);
    chmodSync(path, 0o644);
    try {
      expect(readUnifiedBusStatus(options).fleetCoordination)
        .toEqual({ source: 'unavailable', messages: null, proposals: null, returns: null });
    } finally { chmodSync(path, 0o600); }
  });
});

describe('orgOutbox section', () => {
  const STORE_ID = '3f1c6a8e-2b7d-4e9a-8c51-0d2f7a9b6e10';
  const leader = {
    id: 'leader', title: 'Leader', charter: 'Board-facing strategy.', tier: 'LEADER', reportsTo: null, status: 'active',
    scope: 'research', needs: [], laneAffinities: [], budget: { tokens: 100, sessions: 4, maxCostClass: 'included' },
    sizing: { batchDepth: 100, fanOut: 0 }, sessionId: null,
  };
  const engineering = { ...leader, id: 'engineering', title: 'Engineering', tier: 'ORCHESTRATOR', reportsTo: 'leader', scope: 'engineering', needs: ['git'] };
  const janitor = { ...engineering, id: 'janitor', title: 'Janitor', scope: 'janitor' };
  const row = (revision: number, delivered: boolean, edits: unknown[]) => ({
    revision, at: `2026-11-0${revision}T00:00:00.000Z`, applied: true, busDelivered: delivered, edits,
    proposal: { actor: 'leader', reason: `Change ${revision}.`, expectedRevision: revision - 1, change: { kind: 'retire', id: 'engineering' } },
  });
  const store = () => ({
    schema: 'org.agents.v1', storeId: STORE_ID, revision: 3, agents: [leader, engineering],
    ledger: [row(1, true, [{ before: null, after: engineering }]), row(2, false, [{ before: null, after: janitor }]),
      row(3, false, [{ before: engineering, after: { ...engineering, status: 'retired' } }])],
  });
  const orgFile = (options: UnifiedBusStatusOptions) => join(options.runsRoot!, 'org', 'agents.json');
  const writePlane = (options: UnifiedBusStatusOptions, value: unknown) => {
    const dir = dirname(orgFile(options));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(orgFile(options), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    chmodSync(orgFile(options), 0o600);
  };

  it('reports a verified-absent store as missing with a real zero and never creates it', () => {
    const options = setup();
    const status = readUnifiedBusStatus(options);
    expect(status.orgOutbox).toEqual({ source: 'missing', pending: 0 });
    // Read-only: neither the store nor its directory may appear.
    expect(existsSync(orgFile(options))).toBe(false);
    expect(existsSync(dirname(orgFile(options)))).toBe(false);
    expect(status.store.source).toBe('missing');
  });

  it('counts the distinct org.membership events the apply pass would post', () => {
    const options = setup();
    writePlane(options, store());
    const status = readUnifiedBusStatus(options);
    // Revisions 2 and 3 each owe one event — the same pending count the
    // unified inbox org-outbox source reports for this store.
    expect(status.orgOutbox).toEqual({ source: 'available', pending: 2 });
    // A bus `root` override never relocates the org store — the same
    // resolution org-sync and org-board apply.
    expect(readUnifiedBusStatus({ ...options, root: join(options.runsRoot!, 'other-fleet') }).orgOutbox)
      .toEqual({ source: 'available', pending: 2 });
  });

  it('dedupes repeated edits of one revision to the single event id they share', () => {
    const options = setup();
    writePlane(options, {
      schema: 'org.agents.v1', storeId: STORE_ID, revision: 2, agents: [leader, engineering],
      ledger: [
        { revision: 1, at: '2026-11-01T00:00:00.000Z', applied: true, busDelivered: false,
          proposal: { actor: 'leader', reason: 'r1', expectedRevision: 0, change: { kind: 'upsert', role: janitor } },
          edits: [{ before: null, after: janitor }, { before: janitor, after: { ...janitor, status: 'retired' } }] },
        { revision: 2, at: '2026-11-02T00:00:00.000Z', applied: true, busDelivered: false,
          proposal: { actor: 'leader', reason: 'r2', expectedRevision: 1, change: { kind: 'retire', id: 'janitor' } },
          edits: [{ before: { ...janitor, status: 'retired' }, after: null }] },
      ],
    });
    // previewOrgOutbox replays three rows but two share the revision-1 event
    // id — the bus sees two distinct org.membership events, matching the
    // unified inbox's one-item-per-event-id count.
    expect(readUnifiedBusStatus(options).orgOutbox).toEqual({ source: 'available', pending: 2 });
  });

  it('keeps a fully delivered ledger available with a real zero', () => {
    const options = setup();
    const delivered = store();
    for (const entry of delivered.ledger) entry.busDelivered = true;
    writePlane(options, delivered);
    expect(readUnifiedBusStatus(options).orgOutbox).toEqual({ source: 'available', pending: 0 });
  });

  it('keeps an unreadable or invalid store unavailable with a null count while the rest of the bus stays readable', () => {
    const options = setup();
    writePlane(options, '{not json');
    const status = readUnifiedBusStatus(options);
    expect(status.orgOutbox).toEqual({ source: 'unavailable', pending: null });
    expect(status.store.source).toBe('missing');
    expect(status.feed.status).toBe('ok');

    // A chart validateChart refuses — a second leader — is the same verdict
    // org-sync and the unified inbox report, never a partial backlog.
    const badChart = store();
    badChart.agents.push({ ...leader, id: 'leader2' });
    writePlane(options, badChart);
    expect(readUnifiedBusStatus(options).orgOutbox).toEqual({ source: 'unavailable', pending: null });

    // Custody failure is the same verdict: a store other users can write
    // fails readStableRegularFile's protectedFromOtherUsers check (0o022).
    writePlane(options, store());
    chmodSync(orgFile(options), 0o666);
    try {
      expect(readUnifiedBusStatus(options).orgOutbox).toEqual({ source: 'unavailable', pending: null });
    } finally { chmodSync(orgFile(options), 0o600); }
  });
});

describe('hoplog section', () => {
  const hoplogFile = (options: UnifiedBusStatusOptions) => join(options.root!, 'bus', 'hops.jsonl');

  it('counts valid hops and reports malformed rows as skipped evidence', () => {
    const options = setup();
    const file = hoplogFile(options);
    expect(appendBusHop({ id: 'hop-1', from: 'agent:atlas', to: 'agent:nova' }, file)).toBe(true);
    expect(appendBusHop({ id: 'hop-2', from: 'agent:atlas', to: 'agent:nova' }, file)).toBe(true);
    appendFileSync(file, 'not json\n');
    const status = readUnifiedBusStatus(options);
    expect(status.hoplog).toMatchObject({ state: 'ok', hops: 2, skippedRows: 1, truncated: false });
    expect(status.hoplog.bytes).toBeGreaterThan(0);
    // A sick log degrades only its own section; the rest of the bus stays readable.
    expect(status.wakes.state).toBe('missing');
    expect(status.store.source).toBe('missing');
  });

  it('reports unreadable with null counts when the log fails custody', () => {
    const options = setup();
    const file = hoplogFile(options);
    expect(appendBusHop({ id: 'hop-1', from: 'agent:a', to: 'agent:b' }, file)).toBe(true);
    chmodSync(file, 0o644);
    try {
      expect(readUnifiedBusStatus(options).hoplog).toEqual({ state: 'unreadable',
        bytes: null, hops: null, skippedRows: null, truncated: null });
    } finally { chmodSync(file, 0o600); }
  });
});

describe('phm agents bus status', () => {
  it('prints one honest line per section in human mode and the object as JSON', async () => {
    const options = setup();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['status', '--root', options.root!, '--json'],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const json = JSON.parse(out.join('\n'));
    expect(json.store.source).toBe('missing');
    expect(json.registry.identities).toBe(0);
    expect(json.wakes.state).toBe('missing');
    expect(json.hoplog).toEqual({ state: 'missing', bytes: 0, hops: 0,
      skippedRows: 0, truncated: false });
    expect(json.workClaims).toEqual({ source: 'missing', claims: null,
      live: null, completed: null, expired: null });
    expect(json.claimDrift).toEqual({ state: 'VERIFIED', matched: 0, busOnly: 0,
      coordOnly: 0, ownerMismatch: 0 });
    expect(json.feed.status).toBe('ok');
    expect(json.mailbox).toEqual({ source: 'missing', pending: 0 });
    expect(json.ownerChat).toEqual({ source: 'missing', receipts: 0 });
    expect(json.board).toEqual({ source: 'missing', threads: 0, tasks: 0,
      pendingDeliveries: 0, claims: 'readable' });
    expect(json.seats).toEqual({ source: 'missing', seats: 0, states: 0, handoffs: 0, notices: 0 });
    expect(json.peerDispatch).toEqual({ source: 'missing', receipts: 0, unpublished: 0 });
    expect(json.peerLedger).toEqual({ source: 'missing', liveRows: 0 });
    expect(json.peerBindings).toEqual({ source: 'missing', peers: 0, active: 0 });
    expect(json.peerDispatchPolicy).toEqual({ source: 'missing', peers: 0, repositories: 0 });
    expect(json.peerInbox).toEqual({ source: 'missing', pending: 0, skipped: 0, truncated: false });
    expect(json.deadLetters).toEqual({ source: 'missing', pending: 0,
      reasons: { exhausted: 0, expired: 0, noRoute: 0, other: 0 }, skipped: 0, truncated: false });
    expect(json.workerHandoffs).toEqual({ source: 'missing', pending: 0, answered: 0,
      skipped: 0, truncated: false });
    expect(json.contextReplies).toEqual({ source: 'missing', pending: 0,
      expired: 0, corrupt: 0, truncated: false });
    expect(json.sessionHandoffs).toEqual({ source: 'missing', journals: 0, open: 0,
      awaitingFailover: 0, unreadable: 0, truncated: false });
    // The CLI forwards only --root, so the ledger resolves its own locator
    // under the isolated worker home — verified absent there too.
    expect(json.fleetCoordination).toEqual({ source: 'missing', messages: 0, proposals: 0, returns: 0 });
    // The org store resolves under the same isolated runs home — absent too.
    expect(json.orgOutbox).toEqual({ source: 'missing', pending: 0 });
    // The subagent store resolves under the worker home the same way —
    // the CLI forwards no override, so only the section's honest shape is
    // asserted here; the describe block above pins every state.
    expect(json.subagents.source).toMatch(/^(missing|available|unavailable)$/);
    // The trail store resolves under the worker home's stigmergy dir the
    // same way — the CLI forwards no override, so only the honest shape.
    expect(json.trail.source).toMatch(/^(missing|available|unavailable)$/);
    expect(json.channels).toEqual({ source: 'available', adapters: [
      { id: 'bus', adapterRegistered: true, healthy: true },
      { id: 'slack', adapterRegistered: false, healthy: 'unknown' },
      { id: 'imessage', adapterRegistered: false, healthy: 'unknown' },
      { id: 'email', adapterRegistered: false, healthy: 'unknown' },
      { id: 'telegram', adapterRegistered: false, healthy: 'unknown' },
      { id: 'handoff', adapterRegistered: true, healthy: true },
    ] });
    expect(json.sendGate).toEqual({ state: 'open',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'clear', since: null, reason: null } });

    const text: string[] = [];
    expect(await runAgentsBusUnified(['status', '--root', options.root!], t => text.push(t), () => {}, {})).toBe(0);
    const lines = text.join('\n').split('\n');
    expect(lines[0]).toMatch(/^store missing /);
    expect(lines.join('\n')).toContain('workClaims missing claims=unknown');
    expect(lines.join('\n')).toContain('claimDrift VERIFIED matched=0 busOnly=0 coordOnly=0 ownerMismatch=0');
    expect(lines.join('\n')).toContain('feed ok jobs=0 skipped=0');
    expect(lines.join('\n')).toContain('conversations missing threads=0 waiting=0 blocked=0 skipped=0');
    expect(lines.join('\n')).toContain('mailbox missing pending=0');
    expect(lines.join('\n')).toContain('ownerChat missing receipts=0');
    expect(lines.join('\n')).toContain('board missing threads=0 tasks=0 pending=0 claims=readable');
    expect(lines.join('\n')).toContain('seats missing seats=0 states=0 handoffs=0');
    expect(lines.join('\n')).toContain('peerDispatch missing receipts=0 unpublished=0');
    expect(lines.join('\n')).toContain('peerLedger missing liveRows=0');
    expect(lines.join('\n')).toContain('peerBindings missing peers=0 active=0');
    expect(lines.join('\n')).toContain('peerDispatchPolicy missing peers=0 repositories=0');
    expect(lines.join('\n')).toContain('peerInbox missing pending=0 skipped=0 truncated=false');
    expect(lines.join('\n')).toContain('deadLetters missing pending=0 exhausted=0 expired=0 noRoute=0 other=0 skipped=0 truncated=false');
    expect(lines.join('\n')).toContain('workerHandoffs missing pending=0 answered=0 skipped=0 truncated=false');
    expect(lines.join('\n')).toContain('contextReplies missing pending=0 expired=0 corrupt=0 truncated=false');
    expect(lines.join('\n')).toContain('sessionHandoffs missing journals=0 open=0 awaitingFailover=0 unreadable=0 truncated=false');
    expect(lines.join('\n')).toContain('fleetCoordination missing messages=0 proposals=0 returns=0');
    expect(lines.join('\n')).toContain('orgOutbox missing pending=0');
    expect(lines.join('\n')).toMatch(/subagents (missing|available|unavailable) records=/);
    expect(lines.join('\n')).toMatch(/trail (missing|available|unavailable) claims=/);
    expect(lines.join('\n')).toMatch(/inboundMirror ownerThread=(ok|unavailable) pending=\S+ live=\S+ channelReceipts=(ok|missing|unavailable) pending=\S+ retryable=\S+/);
    expect(lines.join('\n')).toContain('channels bus=ok slack=no-adapter imessage=no-adapter email=no-adapter telegram=no-adapter handoff=ok');
    expect(lines.join('\n')).toContain('sendGate open kill=inactive:missing pause=clear');
    expect(lines.join('\n')).toContain('wakes missing hints=0 skipped=0 truncated=false');
    expect(lines.join('\n')).toContain('hoplog missing bytes=0 hops=0 skipped=0 truncated=false');
  });

  it('names the blamed receipt on the human feed line when the projection refuses', async () => {
    // The CLI probe reads the wall clock, so the poison post needs a real
    // receipt time or its TTL is already spent when status runs.
    const options = setup(Date.now());
    // A retained post with no resolvable provider poisons the whole feed;
    // the probe blames that envelope — the same receipt `work feed` prints.
    expect(appendBusInbox({ id: 'poison-1', from: 'agent:ghost', to: 'leaders', priority: 'P2', ttl: 60_000,
      body: { kind: 'work.post', jobId: 'RQ-POISON', title: 'x', repo: 'a/b', claimKeys: [] } }, options).status)
      .toBe('posted');
    const text: string[] = [];
    expect(await runAgentsBusUnified(['status', '--root', options.root!], t => text.push(t), () => {}, {})).toBe(0);
    const feedLine = text.join('\n').split('\n').find(line => line.startsWith('feed '));
    expect(feedLine).toContain('refused');
    expect(feedLine).toContain('jobs=unknown');
    expect(feedLine).toContain('receipt=poison-1');
  });

  it('frames the status probe as untrusted data on --frame', async () => {
    const options = setup();
    // --json carries the same block as framed beside the full probe.
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['status', '--root', options.root!, '--json', '--frame', 'claude'],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const json = JSON.parse(out.join('\n'));
    expect(json.framed).toContain('BEGIN UNTRUSTED AGENT BUS STATUS');
    expect(json.framed).toContain('END UNTRUSTED AGENT BUS STATUS');
    expect(json.framed).toContain('store missing retained=unknown/');
    expect(json.framed).toContain('workClaims missing claims=unknown');
    expect(json.framed).toContain('sendGate open kill=inactive:missing pause=clear');
    expect(json.framed).toContain('as-of=');
    // Human mode prints the bare frame, not a JSON envelope.
    const text: string[] = [];
    expect(await runAgentsBusUnified(['status', '--root', options.root!, '--frame', 'grok'],
      t => text.push(t), () => {}, {})).toBe(0);
    expect(text.join('\n')).toContain('BEGIN UNTRUSTED AGENT BUS STATUS');
    expect(text.join('\n')).not.toContain('"store"');
    // An unknown CLI is a usage error; the unframed reads are unchanged.
    expect(await runAgentsBusUnified(['status', '--root', options.root!, '--frame', 'gemini', '--json'],
      () => {}, () => {}, {})).toBe(2);
    const plain = await runAgentsBusUnified(['status', '--root', options.root!, '--json'],
      t => out.push(t), () => {}, {});
    expect(plain).toBe(0);
  });
});
