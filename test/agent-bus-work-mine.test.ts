import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { realHome } from '../src/core/real-home.js';
import { acquireCoordination, releaseLiveClaimByOwner } from '../src/core/agents/claim-store.js';
import { announceWork, readAgentInbox, sendDirectMessage, sendHandoff, sendWakeRequest,
  updateWorkStatus } from '../src/core/agents/bus-unified.js';
import { busWorkMineAnnouncedAnnotation, busWorkMineJobAnnotation, formatBusWorkMine, readBusWorkMine,
  type BusWorkMineOptions, type BusWorkMineSeats } from '../src/core/agents/bus-work-mine.js';
import { busWorkMineSeatsFromPlan, readBusWorkMineSeats, readBusWorkMineWithSeats } from '../src/core/agents/bus-work-mine-seats.js';
import { readBusWorkMinePeers } from '../src/core/agents/bus-work-mine-peers.js';
import { readBusWorkMinePeerDispatch } from '../src/core/agents/bus-work-mine-peer-dispatch.js';
import { planSeatHandoffs, type SeatHandoffsPlan, type SeatOptions } from '../src/core/bots/seats.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { DriveNodes, type NodesStore } from '../src/core/drive/nodes/index.js';
import type { BusWorkFeedHold, BusWorkFeedJob } from '../src/core/agents/bus-work-feed-read.js';
import { appendBusInbox, findBusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import { claimFleetWork, concludeFleetClaim, postFleetMessage, proposeFleetAssignment } from '../src/core/fleet/coordination.js';
import { BusBoard } from '../src/core/fleet/bus-board.js';
import { enqueueBusWake, readBusWakes } from '../src/core/fleet/bus-wake-queue.js';
import { createBusMailbox } from '../src/core/fleet/bus-mailbox.js';
import { savePendingContextReply } from '../src/core/fleet/context-reply-spool.js';
import { defaultContextReplySpoolDir } from '../src/core/fleet/context-reply-spool-read.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';
import type { AshlrConfig } from '../src/core/types.js';
import type { BusEnvelope, BusPriority } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// The sendGate section reads realHome() — the worker's isolated HOME under
// the test harness — never the digest's `root`, exactly like the send
// path. Gate fixtures live outside `dirs`, so each test that engages one
// cleans it up here.
const gateKillPath = () => join(realHome()!, '.ashlr', 'KILL');
const gatePausePath = () => join(realHome()!, '.ashlr', 'comms', 'pause.json');
afterEach(() => {
  // unlinkSync, not rmSync: rmSync leaves a dangling symlink in place
  // (existsSync follows the dead target and reports it absent), and a
  // later writeFileSync would write through the leftover link.
  for (const path of [gateKillPath(), gatePausePath()]) {
    try { unlinkSync(path); } catch { /* absent or not a link/file */ }
  }
  rmSync(dirname(gatePausePath()), { recursive: true, force: true });
});

function setup(at = 1_000): BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string } {
  const base = mkdtempSync(join(tmpdir(), 'bus-work-mine-'));
  dirs.push(base);
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock };
}

function register(options: BusWorkMineOptions, ...handles: string[]): void {
  for (const handle of handles) expect(registerAgentIdentity({ handle }, options).status).toBe('created');
}

function claim(options: BusWorkMineOptions, key: string, owner: string, sourceId: string, now: number): void {
  const leaseMs = 60_000;
  expect(acquireCoordination({ root: options.root, origin: 'resource', key, owner, leaseMs,
    leaseUntil: now + leaseMs, sourceId, now, started: new Date(now).toISOString() }).status).toBe('acquired');
}

/** Post a raw claimable (`kind:'work'`) envelope addressed to atlas by default. */
function postClaimable(options: BusWorkMineOptions, id: string, changes: Partial<BusEnvelope> = {}): void {
  const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'agent:atlas',
    priority: 'P2', ttl: 120_000, body: { kind: 'work', text: `fake work ${id}` }, ...changes };
  expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
}

/** The bus-next claim path: message journal row plus its coordination lease. */
function takeWork(options: BusWorkMineOptions, id: string, owner: string, leaseMs = 60_000) {
  const result = mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root: options.root });
  expect(result.status).toBe('acquired');
  return result;
}

async function announce(options: BusWorkMineOptions, from: string, jobId: string,
  claimKeys: string[], to?: string): Promise<void> {
  const result = await announceWork({ from, jobId, title: `Job ${jobId}`, repo: 'a/b', claimKeys,
    ...(to === undefined ? {} : { to }), id: `post-${jobId}` }, options);
  expect(result.status).toBe('posted');
}

const job = (over: Partial<BusWorkFeedJob>): BusWorkFeedJob => ({ id: 'J', owner: 'agent:atlas', to: 'leaders',
  provider: 'claude', repo: 'a/b', title: 'T', claimKeys: ['queue:J'], status: 'queued',
  updatedAt: 1, postId: 'm-post', statusId: null, ...over });

const hold = (over: Partial<BusWorkFeedHold>): BusWorkFeedHold => ({ jobId: 'J', claimKey: 'queue:J',
  owner: 'agent:nova', leaseUntil: 5_000, origin: 'resource', sourceId: 'test:nova-1', ...over });

describe('busWorkMineJobAnnotation', () => {
  it('marks provably free, provably held and unknown coverage honestly', () => {
    const held = new Set(['queue:J', 'repo:a/b']);
    // Complete coverage: unheld declared keys are free, held ones are not.
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'path:x'] }), held, 'complete', false))
      .toMatchObject({ freeKeys: ['path:x'], heldKeys: ['queue:J'], claimable: true });
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'repo:a/b'] }), held, 'complete', false))
      .toMatchObject({ freeKeys: [], heldKeys: ['queue:J', 'repo:a/b'], claimable: false });
    // Truncated coverage: shown holds are real, but an unshown key might still be held.
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'path:x'] }), held, 'truncated', false))
      .toMatchObject({ freeKeys: null, heldKeys: ['queue:J'], claimable: null });
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'repo:a/b'] }), held, 'truncated', false))
      .toMatchObject({ freeKeys: null, heldKeys: ['queue:J', 'repo:a/b'], claimable: false });
    // Unknown coverage: nothing is provable, so nothing is claimed free or held.
    expect(busWorkMineJobAnnotation(job({}), undefined, 'unknown', true))
      .toMatchObject({ freeKeys: null, heldKeys: null, claimable: null, addressed: true });
  });

  it('marks the diverged work-result verdict on both job annotations', () => {
    const diverged = job({ updatedAt: 1_000,
      result: { id: 'res-1', from: 'agent:nova', outcome: 'complete', receivedAt: 2_000 } });
    expect(busWorkMineJobAnnotation(diverged, undefined, 'complete', false).diverged).toBe(true);
    expect(busWorkMineAnnouncedAnnotation(diverged, undefined, 'complete').diverged).toBe(true);
    // A terminal status has reconciled whatever the result reported.
    expect(busWorkMineJobAnnotation(job({ ...diverged, status: 'done' }), undefined, 'complete', false).diverged)
      .toBeUndefined();
    // In-flight outcomes and results the last status already postdates
    // never diverge — the marker is absent, never a false verdict.
    expect(busWorkMineJobAnnotation(job({ ...diverged,
      result: { id: 'res-2', from: 'agent:nova', outcome: 'admitted', receivedAt: 2_000 } }),
      undefined, 'complete', false).diverged).toBeUndefined();
    expect(busWorkMineJobAnnotation(job({ ...diverged,
      result: { id: 'res-3', from: 'agent:nova', outcome: 'complete', receivedAt: 1_000 } }),
      undefined, 'complete', false).diverged).toBeUndefined();
    expect(busWorkMineJobAnnotation(job({}), undefined, 'complete', false).diverged).toBeUndefined();
  });

  it('projects the shown holds as holder entries under the same coverage honesty', () => {
    const holds = [hold({ claimKey: 'queue:J' }),
      hold({ claimKey: 'repo:a/b', owner: 'agent:atlas', origin: 'message', leaseUntil: 9_000 })];
    // Complete coverage: the shown rows list verbatim minus store internals —
    // claim key, owner label, lease expiry and claim class; never the
    // fencing token or lease source id the feed row also carries.
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'repo:a/b'] }),
      new Set(['queue:J', 'repo:a/b']), 'complete', false, false, holds).holders).toEqual([
      { claimKey: 'queue:J', owner: 'agent:nova', leaseUntil: 5_000, origin: 'resource' },
      { claimKey: 'repo:a/b', owner: 'agent:atlas', leaseUntil: 9_000, origin: 'message' }]);
    // Complete coverage with no shown holds is an honest empty list.
    expect(busWorkMineJobAnnotation(job({}), undefined, 'complete', false).holders).toEqual([]);
    // Truncated coverage keeps every shown row as the same lower bound
    // heldKeys is — the hold list is per job, not per provably-held key.
    expect(busWorkMineJobAnnotation(job({ claimKeys: ['queue:J', 'repo:a/b'] }),
      new Set(['queue:J', 'repo:a/b']), 'truncated', false, false, holds).holders).toEqual([
      { claimKey: 'queue:J', owner: 'agent:nova', leaseUntil: 5_000, origin: 'resource' },
      { claimKey: 'repo:a/b', owner: 'agent:atlas', leaseUntil: 9_000, origin: 'message' }]);
    // Unknown coverage is null — the table could not be read, never an empty
    // list passed off as fact even when rows were handed in.
    expect(busWorkMineJobAnnotation(job({}), undefined, 'unknown', true, false, holds).holders).toBeNull();
  });
});

describe('busWorkMineAnnouncedAnnotation', () => {
  it('summarizes per-key hold coverage as an honest held tri-state', () => {
    const held = new Set(['queue:J', 'repo:a/b']);
    // Complete coverage: a shown hold is held; unheld keys are provably free.
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: ['queue:J', 'path:x'] }), held, 'complete'))
      .toMatchObject({ held: true, heldKeys: ['queue:J'], freeKeys: ['path:x'] });
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: ['path:x'] }), held, 'complete'))
      .toMatchObject({ held: false, heldKeys: [], freeKeys: ['path:x'] });
    // Truncated coverage: shown holds are real, but an unshown key might still
    // be held, so free stays unknown and held stays unknown without a show.
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: ['queue:J', 'path:x'] }), held, 'truncated'))
      .toMatchObject({ held: true, heldKeys: ['queue:J'], freeKeys: null });
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: ['path:x'] }), new Set(), 'truncated'))
      .toMatchObject({ held: null, heldKeys: [], freeKeys: null });
    // Unknown coverage: nothing is provable.
    expect(busWorkMineAnnouncedAnnotation(job({}), undefined, 'unknown'))
      .toMatchObject({ held: null, heldKeys: null, freeKeys: null });
    // No declared keys: nothing a hold could cover, provable without the table.
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: [] }), undefined, 'unknown'))
      .toMatchObject({ held: false, heldKeys: null, freeKeys: null });
    expect(busWorkMineAnnouncedAnnotation(job({ claimKeys: [] }), undefined, 'truncated'))
      .toMatchObject({ held: false, heldKeys: [], freeKeys: null });
  });

  it('carries the same holder projection the jobs section reports', () => {
    const holds = [hold({ claimKey: 'queue:J' })];
    expect(busWorkMineAnnouncedAnnotation(job({}), new Set(['queue:J']), 'complete', holds).holders)
      .toEqual([{ claimKey: 'queue:J', owner: 'agent:nova', leaseUntil: 5_000, origin: 'resource' }]);
    expect(busWorkMineAnnouncedAnnotation(job({}), undefined, 'complete').holders).toEqual([]);
    expect(busWorkMineAnnouncedAnnotation(job({}), undefined, 'unknown', holds).holders).toBeNull();
  });
});

describe('readBusWorkMine', () => {
  it('composes claims, open jobs and wakes for one agent in one snapshot', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    await announce(options, 'atlas', 'RQ-M-1', ['queue:RQ-M-1']);
    await announce(options, 'atlas', 'RQ-M-2', ['queue:RQ-M-2', 'repo:a/b']);
    await announce(options, 'nova', 'RQ-M-3', ['queue:RQ-M-3'], 'agent:atlas');
    // A terminal job is not open work and must not appear.
    await announce(options, 'nova', 'RQ-M-4', ['queue:RQ-M-4']);
    expect(await updateWorkStatus({ from: 'nova', jobId: 'RQ-M-4', status: 'done' }, options))
      .toMatchObject({ status: 'posted' });

    const now = options.clock.now;
    // atlas holds claims of its own; nova holds the other half of RQ-M-2.
    claim(options, 'path:c/d:src/**', 'atlas', 'test:atlas-1', now);
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-2', now);
    claim(options, 'queue:RQ-M-2', 'nova', 'test:nova-1', now);
    // A claim under another label of atlas's identity still counts as atlas's.
    claim(options, 'pr:ashlrai/phantom#9', 'agent:atlas', 'test:atlas-3', now);

    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'feed moved', id: 'wk-mine-1' }, options))
      .toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.agent).toEqual({ ref: 'atlas', handle: 'atlas', identity: stableAgentId('atlas'),
      registry: 'available' });
    expect(result.asOf).toBe(new Date(now).toISOString());

    // Claims: atlas's own three leases under any of its labels, never nova's.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.source).toBe('available');
    expect(result.claims.owner).toMatchObject({ ref: 'atlas', identity: stableAgentId('atlas'), registry: 'available' });
    const keys = result.claims.claims.map(row => row.key).sort();
    expect(keys).toEqual(['path:c/d:src/**', 'pr:ashlrai/phantom#9', 'repo:a/b']);
    // The claim->job join names the feed job each lease's keys block, with
    // the retained post/status receipt citations behind it.
    const repoClaim = result.claims.claims.find(row => row.key === 'repo:a/b');
    expect(repoClaim?.jobs).toEqual([{ id: 'RQ-M-2', owner: 'agent:atlas', status: 'queued', title: 'Job RQ-M-2',
      postId: 'post-RQ-M-2', statusId: null }]);
    const pathClaim = result.claims.claims.find(row => row.key === 'path:c/d:src/**');
    expect(pathClaim?.jobs).toEqual([]);

    // Jobs: only open jobs declaring claim keys, hold-annotated.
    expect(result.jobs.status).toBe('ok');
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.holds).toBe('complete');
    expect(result.jobs.open).toBe(3);
    expect(result.jobs.truncated).toBe(false);
    const byId = new Map(result.jobs.jobs.map(entry => [entry.id, entry]));
    expect(byId.get('RQ-M-1')).toMatchObject({ claimable: true, act: 'claim-work',
      addressed: false, announced: true,
      freeKeys: ['queue:RQ-M-1'], heldKeys: [], status: 'queued' });
    // Both declared keys are held (one by nova, one by atlas): not claimable,
    // so no claim verb is named.
    expect(byId.get('RQ-M-2')).toMatchObject({ claimable: false, addressed: false, announced: true,
      freeKeys: [], heldKeys: ['queue:RQ-M-2', 'repo:a/b'] });
    expect(byId.get('RQ-M-2')).not.toHaveProperty('act');
    // Announced to agent:atlas, so the address resolves to this identity; nova announced it.
    expect(byId.get('RQ-M-3')).toMatchObject({ claimable: true, act: 'claim-work', addressed: true,
      announced: false, freeKeys: ['queue:RQ-M-3'], heldKeys: [] });
    expect(byId.has('RQ-M-4')).toBe(false);

    // Wakes: the hint addressed to atlas under any of its labels.
    expect(result.wakes).toMatchObject({ status: 'ok', agent: 'atlas', matched: 1, truncated: false });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes).toEqual([expect.objectContaining({ id: 'wk-mine-1', from: 'agent:nova', to: 'agent:atlas' })]);

    // Inbox: the RQ-M-3 announcement addressed to agent:atlas and the wake
    // request are the only mail; leaders-sink traffic stays out.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.truncated).toBe(false);
    expect(result.inbox.matched).toBe(2);
    expect(result.inbox.messages.map(m => m.id)).toEqual(['post-RQ-M-3', 'wk-mine-1']);
    expect(result.inbox.messages[0]).toMatchObject({ kind: 'dm', from: 'agent:nova', fromAgent: 'nova' });
    expect(result.inbox.messages[0]!.summary).toContain('RQ-M-3');
    // The work.post citation resolves the same live feed job `bus show` reports.
    expect(result.inbox.messages[0]).toMatchObject({ job: { jobId: 'RQ-M-3', feed: 'ok',
      job: { id: 'RQ-M-3', status: 'queued', claimable: true } } });
    expect(result.inbox.messages[1]).toMatchObject({ id: 'wk-mine-1', kind: 'dm',
      from: 'agent:nova', fromAgent: 'nova', channel: null });
    expect(result.inbox.messages[1]!.summary).toContain('feed moved');
    expect(result.inbox.messages[1]).not.toHaveProperty('job');
    expect(result.inbox.nextCursor).toBeGreaterThan(0);
  });

  it('orders held claims by soonest lease expiry so renewal urgency reads first', () => {
    const options = setup();
    register(options, 'atlas');
    // Acquire in an order that is not expiry order — the longer-lived claim
    // first — so store order alone would list the soonest lapse last. The
    // digest must still surface the claim nearest its lease boundary first.
    claim(options, 'queue:RQ-LATE', 'atlas', 'test:late', 8_000);
    claim(options, 'queue:RQ-MID', 'atlas', 'test:mid', 5_000);
    claim(options, 'queue:RQ-SOON', 'atlas', 'test:soon', 2_000);
    options.clock.now = 9_000;
    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key))
      .toEqual(['queue:RQ-SOON', 'queue:RQ-MID', 'queue:RQ-LATE']);
    // The ordering is display-only: every claim still reports its own lease.
    expect(result.claims.claims.map(row => row.leaseUntil))
      .toEqual([62_000, 65_000, 68_000]);
  });

  it('carries the newest status detail into the jobs section and the claim join', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-M-D', ['repo:a/b']);
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-d', options.clock.now);
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-M-D',
      status: 'rescheduled', detail: 'waiting on fake upstream', id: 'ws-RQ-M-D' }, options))
      .toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    // rescheduled stays open, so the job lists with the reason it was rescheduled.
    expect(result.jobs.jobs.find(entry => entry.id === 'RQ-M-D'))
      .toMatchObject({ status: 'rescheduled', detail: 'waiting on fake upstream' });
    // The claim->job join names the same detail and receipt citations.
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    const repoClaim = result.claims.claims.find(row => row.key === 'repo:a/b');
    expect(repoClaim?.jobs).toEqual([{ id: 'RQ-M-D', owner: 'agent:atlas',
      status: 'rescheduled', title: 'Job RQ-M-D', detail: 'waiting on fake upstream',
      postId: 'post-RQ-M-D', statusId: 'ws-RQ-M-D' }]);
    // The human line names the detail too (the claims line prints `RQ-M-D(rescheduled)`).
    const line = formatBusWorkMine(result).find(text => text.includes('RQ-M-D rescheduled'));
    expect(line).toContain('detail="waiting on fake upstream"');
  });

  it('cites the post and newest status envelopes on each open job', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-C-1', ['queue:RQ-C-1']);
    await announce(options, 'atlas', 'RQ-C-2', ['queue:RQ-C-2']);
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-C-2',
      status: 'rescheduled', id: 'ws-RQ-C-2' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.jobs.status !== 'ok') throw new Error('unreachable');
    const byId = new Map(result.jobs.jobs.map(entry => [entry.id, entry]));
    // postId is the announcement envelope; statusId is the newest accepted
    // status envelope, null while none has moved the job.
    expect(byId.get('RQ-C-1')).toMatchObject({ postId: 'post-RQ-C-1', statusId: null });
    expect(byId.get('RQ-C-2')).toMatchObject({ postId: 'post-RQ-C-2', statusId: 'ws-RQ-C-2',
      status: 'rescheduled' });
    const moved = formatBusWorkMine(result).find(text => text.includes('RQ-C-2 rescheduled'))!;
    expect(moved).toContain('post=post-RQ-C-2 status=ws-RQ-C-2');
    const fresh = formatBusWorkMine(result).find(text => text.includes('RQ-C-1 queued'))!;
    expect(fresh).toContain('post=post-RQ-C-1');
    expect(fresh).not.toContain('status=');
  });

  it('lists the agent\'s live announced jobs across every non-terminal status', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // atlas's announcements across the lifecycle; nova's own stay out.
    await announce(options, 'atlas', 'RQ-A-1', ['queue:RQ-A-1']);
    await announce(options, 'atlas', 'RQ-A-2', ['queue:RQ-A-2']);
    // A claim-key-less announcement is never claimable work but still the
    // announcer's to move.
    await announce(options, 'atlas', 'RQ-A-3', []);
    await announce(options, 'atlas', 'RQ-A-4', ['queue:RQ-A-4']);
    await announce(options, 'atlas', 'RQ-A-5', ['queue:RQ-A-5']);
    await announce(options, 'atlas', 'RQ-A-6', ['queue:RQ-A-6']);
    await announce(options, 'nova', 'RQ-N-1', ['queue:RQ-N-1']);

    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-A-2', status: 'running', id: 'ws-a2' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-A-3', status: 'blocked',
      detail: 'waiting on fake review', id: 'ws-a3' }, options)).toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-A-4', status: 'failed',
      detail: 'fake crash', id: 'ws-a4' }, options)).toMatchObject({ status: 'posted' });
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-A-5', status: 'done', id: 'ws-a5' }, options))
      .toMatchObject({ status: 'posted' });
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-A-6', status: 'terminated', id: 'ws-a6' }, options))
      .toMatchObject({ status: 'posted' });
    expect(await updateWorkStatus({ from: 'nova', jobId: 'RQ-N-1', status: 'running', id: 'ws-n1' }, options))
      .toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // done and terminated drop off; failed stays — only the announcer may move it.
    expect(result.announced).toMatchObject({ status: 'ok', matched: 4, truncated: false });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    // Newest update first; the two t=1000 jobs keep feed order.
    expect(result.announced.items.map(item => item.id)).toEqual(['RQ-A-4', 'RQ-A-3', 'RQ-A-1', 'RQ-A-2']);
    const byId = new Map(result.announced.items.map(item => [item.id, item]));
    expect(byId.get('RQ-A-2')).toMatchObject({ status: 'running', postId: 'post-RQ-A-2', statusId: 'ws-a2' });
    expect(byId.get('RQ-A-3')).toMatchObject({ status: 'blocked', detail: 'waiting on fake review',
      postId: 'post-RQ-A-3', statusId: 'ws-a3', claimKeys: [] });
    expect(byId.get('RQ-A-4')).toMatchObject({ status: 'failed', detail: 'fake crash',
      postId: 'post-RQ-A-4', statusId: 'ws-a4' });
    expect(byId.get('RQ-A-1')).toMatchObject({ status: 'queued', statusId: null });

    // The still-open announcement appears in both views: jobs is the
    // claimable view, announced the ownership view.
    expect(result.jobs.status).toBe('ok');
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(job => job.id)).toEqual(['RQ-A-1']);

    // nova's running job is not atlas's announcement; atlas's are not nova's.
    const other = readBusWorkMine('nova', options);
    expect(other.status).toBe('ok');
    if (other.status !== 'ok') throw new Error('unreachable');
    expect(other.announced).toMatchObject({ status: 'ok', matched: 1, truncated: false });
    if (other.announced.status !== 'ok') throw new Error('unreachable');
    expect(other.announced.items[0]).toMatchObject({ id: 'RQ-N-1', status: 'running' });
  });

  it('annotates announced jobs with live claim coverage of their declared keys', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // RQ-H-1 reports running while nova holds one of its declared keys;
    // RQ-H-2 stays queued and unheld; RQ-H-3 declares no keys at all.
    await announce(options, 'atlas', 'RQ-H-1', ['queue:RQ-H-1', 'repo:a/b']);
    await announce(options, 'atlas', 'RQ-H-2', ['queue:RQ-H-2']);
    await announce(options, 'atlas', 'RQ-H-3', []);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-H-1', status: 'running', id: 'ws-h1' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-H-3', status: 'blocked', id: 'ws-h3' }, options))
      .toMatchObject({ status: 'posted' });
    claim(options, 'queue:RQ-H-1', 'nova', 'test:nova-h1', options.clock.now);

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.matched).toBe(3);
    const byId = new Map(result.announced.items.map(item => [item.id, item]));
    // A shown hold is real under complete coverage: the claimed key reads held,
    // the unclaimed repo key reads provably free.
    expect(byId.get('RQ-H-1')).toMatchObject({ status: 'running', held: true,
      heldKeys: ['queue:RQ-H-1'], freeKeys: ['repo:a/b'] });
    // Complete coverage with no holds: every declared key is provably free.
    // RQ-H-2 is open, so the feed annotates it claimable — announced items
    // report the held tri-state instead and must not carry that field.
    expect(byId.get('RQ-H-2')).toMatchObject({ status: 'queued', held: false,
      heldKeys: [], freeKeys: ['queue:RQ-H-2'] });
    expect(byId.get('RQ-H-2')).not.toHaveProperty('claimable');
    // No declared keys: nothing a hold could cover.
    expect(byId.get('RQ-H-3')).toMatchObject({ status: 'blocked', held: false,
      heldKeys: [], freeKeys: [], claimKeys: [] });
    // The human lines carry the same tri-state the JSON does; announced
    // lines are the ones carrying heldkeys= (open jobs list in jobs too).
    const text = formatBusWorkMine(result);
    const announcedLine = (id: string): string =>
      text.find(line => line.includes(id) && line.includes('heldkeys='))!;
    expect(announcedLine('RQ-H-1 running')).toContain('held=yes');
    expect(announcedLine('RQ-H-1 running')).toContain('heldkeys=queue:RQ-H-1');
    expect(announcedLine('RQ-H-2 queued')).toContain('held=no');
    expect(announcedLine('RQ-H-3 blocked')).toContain('held=no');
  });

  it('names the shown hold owners and lease expiries on job and announced lines', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Both declared keys are held — by two different labels of nova's identity —
    // so the digest must name each holder instead of sending the reader to
    // `claim list --jobs`.
    await announce(options, 'atlas', 'RQ-HOLD-1', ['queue:RQ-HOLD-1', 'repo:a/b']);
    const now = options.clock.now;
    claim(options, 'queue:RQ-HOLD-1', 'nova', 'test:nova-hold-1', now);
    claim(options, 'repo:a/b', 'agent:nova', 'test:nova-hold-2', now);
    const leaseUntil = now + 60_000;

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.jobs.status !== 'ok' || result.announced.status !== 'ok') {
      throw new Error('unreachable');
    }
    const expected = [
      { claimKey: 'queue:RQ-HOLD-1', owner: 'nova', leaseUntil, origin: 'resource' },
      { claimKey: 'repo:a/b', owner: 'agent:nova', leaseUntil, origin: 'resource' }];
    const jobItem = result.jobs.jobs.find(item => item.id === 'RQ-HOLD-1');
    expect(jobItem).toMatchObject({ claimable: false, heldKeys: ['queue:RQ-HOLD-1', 'repo:a/b'],
      freeKeys: [] });
    expect(jobItem?.holders).toEqual(expected);
    const announcedItem = result.announced.items.find(item => item.id === 'RQ-HOLD-1');
    expect(announcedItem).toMatchObject({ held: true });
    expect(announcedItem?.holders).toEqual(expected);
    // Holder entries never carry the lease source id or fencing internals.
    expect(JSON.stringify(jobItem?.holders)).not.toContain('test:nova-hold');

    const text = formatBusWorkMine(result);
    const jobLine = text.find(line => line.includes('RQ-HOLD-1 queued') && line.includes('claimable='))!;
    expect(jobLine).toContain('holders=queue:RQ-HOLD-1>nova@');
    expect(jobLine).toContain('repo:a/b>agent:nova@');
    expect(jobLine).toContain('/resource');
    const announcedLine = text.find(line => line.includes('RQ-HOLD-1 queued') && line.includes('heldkeys='))!;
    expect(announcedLine).toContain('holders=queue:RQ-HOLD-1>nova@');
  });

  it('reports holders unknown — never an empty list — when the hold table is unreadable', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-HU-1', ['queue:RQ-HU-1']);
    claim(options, 'queue:RQ-HU-1', 'nova', 'test:nova-hu1', options.clock.now);
    // Poison the coordination table after the lease lands: coverage is
    // unknown, so holders is null on both sections.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.jobs.status !== 'ok' || result.announced.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(result.jobs.jobs[0]).toMatchObject({ id: 'RQ-HU-1', holders: null });
    expect(result.announced.items[0]).toMatchObject({ id: 'RQ-HU-1', holders: null });
    const text = formatBusWorkMine(result);
    expect(text.find(line => line.includes('RQ-HU-1 queued') && line.includes('claimable=')))
      .toContain('holders=-');
    expect(text.find(line => line.includes('RQ-HU-1 queued') && line.includes('heldkeys=')))
      .toContain('holders=-');
  });

  it('carries the newest work.result report on announced and open job lines', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    await announce(options, 'atlas', 'RQ-R-1', ['queue:RQ-R-1']);
    await announce(options, 'atlas', 'RQ-R-2', ['queue:RQ-R-2']);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-R-1', status: 'running', id: 'ws-r1' }, options))
      .toMatchObject({ status: 'posted' });
    // A peer's reported outcome is evidence on the feed job — it never moved
    // the status, which stays the announcer's 'running'.
    const postResult = (id: string, jobId: string, outcome: string, reason?: string) => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'leaders', priority: 'P2', ttl: 120_000,
        body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
          queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          outcome, ...(reason === undefined ? {} : { reason }) } };
      expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    };
    postResult('res-r1', 'RQ-R-1', 'complete', 'paths-not-allowed');
    postResult('res-r2', 'RQ-R-2', 'admitted');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.announced.status !== 'ok' || result.jobs.status !== 'ok') {
      throw new Error('unreachable');
    }
    const announced = new Map(result.announced.items.map(item => [item.id, item]));
    expect(announced.get('RQ-R-1')).toMatchObject({ status: 'running',
      result: { id: 'res-r1', from: 'agent:nova', outcome: 'complete', reason: 'paths-not-allowed' } });
    expect(announced.get('RQ-R-2')).toMatchObject({ status: 'queued',
      result: { id: 'res-r2', outcome: 'admitted' } });
    // The still-open RQ-R-2 also lists in the claimable jobs view with its report.
    expect(result.jobs.jobs.find(job => job.id === 'RQ-R-2')?.result)
      .toMatchObject({ id: 'res-r2', outcome: 'admitted' });
    const text = formatBusWorkMine(result);
    expect(text.find(line => line.includes('RQ-R-1 running'))).toContain('result=complete');
    // RQ-R-2 lists twice — the jobs view and the announced view — and both
    // human lines carry the same result suffix.
    expect(text.find(line => line.includes('RQ-R-2 queued') && !line.includes('heldkeys=')))
      .toContain('result=admitted');
    expect(text.find(line => line.includes('RQ-R-2 queued') && line.includes('heldkeys=')))
      .toContain('result=admitted');
  });

  it('marks diverged work-result citations and --diverged filters the digest to them', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // RQ-D-1 moves to running, then a peer's complete report lands newer
    // than that status move — reported-done work only the announcer can
    // reconcile, so it diverges. RQ-D-2 stays queued under the same newer
    // report — diverged and still claimable. RQ-D-3's admitted report is
    // in-flight evidence, never terminal. RQ-D-4's complete report is
    // older than the status move that follows it — already reflected.
    await announce(options, 'atlas', 'RQ-D-1', ['queue:RQ-D-1']);
    await announce(options, 'atlas', 'RQ-D-2', ['queue:RQ-D-2']);
    await announce(options, 'atlas', 'RQ-D-3', ['queue:RQ-D-3']);
    await announce(options, 'atlas', 'RQ-D-4', ['queue:RQ-D-4']);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-D-1', status: 'running', id: 'ws-d1' }, options))
      .toMatchObject({ status: 'posted' });
    const postResult = (id: string, jobId: string, outcome: string) => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'leaders', priority: 'P2', ttl: 120_000,
        body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
          queueId: 'peer-work-cccccccccccccccccccccccccccccccc',
          receiptId: 'pw-dddddddddddddddddddddddddddddddd',
          outcome } };
      expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    };
    postResult('res-d3', 'RQ-D-3', 'admitted');
    postResult('res-d4', 'RQ-D-4', 'complete');
    options.clock.now += 1_000;
    postResult('res-d1', 'RQ-D-1', 'complete');
    postResult('res-d2', 'RQ-D-2', 'complete');
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-D-4', status: 'running', id: 'ws-d4' }, options))
      .toMatchObject({ status: 'posted' });

    const unfiltered = readBusWorkMine('atlas', options);
    expect(unfiltered.status).toBe('ok');
    if (unfiltered.status !== 'ok' || unfiltered.announced.status !== 'ok' || unfiltered.jobs.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(unfiltered.diverged).toBeUndefined();
    const announced = new Map(unfiltered.announced.items.map(item => [item.id, item]));
    expect(announced.get('RQ-D-1')).toMatchObject({ diverged: true });
    expect(announced.get('RQ-D-2')).toMatchObject({ diverged: true });
    expect(announced.get('RQ-D-3')?.diverged).toBeUndefined();
    expect(announced.get('RQ-D-4')?.diverged).toBeUndefined();
    const jobsById = new Map(unfiltered.jobs.jobs.map(item => [item.id, item]));
    // RQ-D-2 is the only diverged job still reading open — RQ-D-1 runs and
    // RQ-D-4 reconciled, so neither reaches the claimable jobs view.
    expect(jobsById.get('RQ-D-2')).toMatchObject({ diverged: true });
    expect(jobsById.get('RQ-D-3')?.diverged).toBeUndefined();
    expect(jobsById.has('RQ-D-1')).toBe(false);
    expect(jobsById.has('RQ-D-4')).toBe(false);
    const text = formatBusWorkMine(unfiltered);
    expect(text.find(line => line.includes('RQ-D-1 running') && line.includes('heldkeys='))).toContain(' diverged');
    expect(text.find(line => line.includes('RQ-D-2 queued') && line.includes('heldkeys='))).toContain(' diverged');
    expect(text.find(line => line.includes('RQ-D-2 queued') && !line.includes('heldkeys='))).toContain(' diverged');
    expect(text.find(line => line.includes('RQ-D-3 queued') && line.includes('heldkeys='))).not.toContain(' diverged');
    expect(text.find(line => line.includes('RQ-D-4 running') && line.includes('heldkeys='))).not.toContain(' diverged');

    const filtered = readBusWorkMine('atlas', { ...options, diverged: true });
    expect(filtered.status).toBe('ok');
    if (filtered.status !== 'ok') throw new Error('unreachable');
    expect(filtered.diverged).toBe(true);
    if (filtered.announced.status !== 'ok' || filtered.jobs.status !== 'ok') throw new Error('unreachable');
    expect(filtered.announced.matched).toBe(2);
    expect(filtered.announced.items.map(item => item.id).sort()).toEqual(['RQ-D-1', 'RQ-D-2']);
    expect(filtered.jobs.open).toBe(1);
    expect(filtered.jobs.jobs.map(item => item.id)).toEqual(['RQ-D-2']);
    expect(filtered.announced.items.every(item => item.diverged === true)).toBe(true);
    expect(filtered.jobs.jobs.every(item => item.diverged === true)).toBe(true);
    // Divergence evidence lives only on feed-job items: the claims section
    // — like every other non-feed section — stays whole under the filter.
    expect(filtered.claims).toEqual(unfiltered.claims);
    const filteredText = formatBusWorkMine(filtered);
    expect(filteredText[0]).toContain(' diverged');
    expect(filteredText.find(line => line.includes('RQ-D-1 running'))).toContain(' diverged');
  });

  it('keeps announced hold coverage unknown when the coordination table is unreadable', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-U-1', ['queue:RQ-U-1']);
    claim(options, 'queue:RQ-U-1', 'nova', 'test:nova-u1', options.clock.now);
    // Poison the coordination table after the lease lands: coverage is
    // unknown, never proven free or held.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items[0]).toMatchObject({ id: 'RQ-U-1', held: null,
      heldKeys: null, freeKeys: null, holders: null });
    expect(formatBusWorkMine(result)
      .find(line => line.includes('RQ-U-1 queued') && line.includes('heldkeys='))).toContain('held=unknown');
  });

  it('matches announced jobs under every identity label and narrows when the registry is unreadable', async () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options).status).toBe('created');
    await announce(options, 'atlas', 'RQ-ID-1', ['queue:RQ-ID-1']);

    for (const ref of ['atlas', 'agent:atlas', 'atlas-alias', stableAgentId('atlas')]) {
      const result = readBusWorkMine(ref, options);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('unreachable');
      expect(result.announced).toMatchObject({ status: 'ok', matched: 1, truncated: false });
      if (result.announced.status !== 'ok') throw new Error('unreachable');
      expect(result.announced.items[0]).toMatchObject({ id: 'RQ-ID-1', owner: 'agent:atlas' });
    }

    // An unreadable registry narrows to the literal label, never widens: the
    // job's owner is agent:atlas, so only that exact ref still matches.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.announced).toMatchObject({ status: 'ok', matched: 1 });
    const alias = readBusWorkMine('atlas-alias', options);
    expect(alias.status).toBe('ok');
    if (alias.status !== 'ok') throw new Error('unreachable');
    expect(alias.announced).toMatchObject({ status: 'ok', matched: 0, items: [] });
  });

  it('caps shown announced jobs at fifty with the true total', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    for (let i = 1; i <= 51; i += 1) {
      await announce(options, 'atlas', `RQ-CAP-${String(i).padStart(2, '0')}`, [`queue:RQ-CAP-${String(i).padStart(2, '0')}`]);
    }

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.announced).toMatchObject({ status: 'ok', matched: 51, truncated: true });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items).toHaveLength(50);
    // All jobs share one timestamp, so feed order holds: the first fifty show.
    expect(result.announced.items[0]).toMatchObject({ id: 'RQ-CAP-01' });
    expect(result.announced.items[49]).toMatchObject({ id: 'RQ-CAP-50' });
    expect(result.announced.items.some(item => item.id === 'RQ-CAP-51')).toBe(false);
  }, 30_000); // fifty-plus jobs; exceeds the 5 s unit bound on a loaded host

  it('reports the feed state on announced rather than an empty list', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-DUP', ['queue:RQ-DUP']);
    // A second announcement of the same job id poisons the whole feed projection.
    const dup = appendBusInbox({ id: 'post-dup-2', from: 'agent:atlas', to: 'leaders',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'work.post', jobId: 'RQ-DUP', title: 'dup', repo: 'a/b',
        claimKeys: ['queue:RQ-DUP'], provider: 'claude' } },
      { root: options.root, now: options.now });
    expect(dup.status).toBe('posted');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // The refused feed names the retained receipt that poisoned it.
    expect(result.announced).toEqual({ status: 'refused', reason: 'duplicate-job', receipts: 2,
      skipped: 0, receipt: { id: 'post-dup-2', receivedAt: 1_000, ttl: 120_000 } });
    // The jobs section reports the same feed state.
    expect(result.jobs).toMatchObject({ status: 'refused', reason: 'duplicate-job',
      receipt: { id: 'post-dup-2' } });
  });

  it('keeps the agent\'s announced jobs visible in statuses after the feed forgets them', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    await announce(options, 'atlas', 'RQ-S-1', ['queue:RQ-S-1', 'repo:a/b']);
    await announce(options, 'atlas', 'RQ-S-2', ['queue:RQ-S-2']);
    await announce(options, 'nova', 'RQ-S-N', ['queue:RQ-S-N']);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-S-1', status: 'running', id: 'ws-s1' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-S-2', status: 'blocked', id: 'ws-s2' }, options))
      .toMatchObject({ status: 'posted' });
    expect(await updateWorkStatus({ from: 'nova', jobId: 'RQ-S-N', status: 'failed', id: 'ws-sn' }, options))
      .toMatchObject({ status: 'posted' });

    // While the retained receipts live the feed is authoritative: announced
    // owns the jobs and the registry slice stays empty.
    const live = readBusWorkMine('atlas', options);
    expect(live.status).toBe('ok');
    if (live.status !== 'ok') throw new Error('unreachable');
    expect(live.announced).toMatchObject({ status: 'ok', matched: 2 });
    expect(live.statuses).toMatchObject({ status: 'ok', source: 'available', matched: 0, items: [] });

    // Roll the clock past the work TTL: every retained receipt expires, the
    // feed forgets the jobs, and the durable registry rows are the only
    // trace of what the agent announced and where each stands.
    options.clock.now += 8 * 24 * 60 * 60 * 1000;

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0, items: [] });
    expect(result.statuses).toMatchObject({ status: 'ok', source: 'available', matched: 2, truncated: false });
    if (result.statuses.status !== 'ok') throw new Error('unreachable');
    // Newest recorded status first; nova's failed job is not atlas's slice.
    expect(result.statuses.items.map(item => item.jobId)).toEqual(['RQ-S-2', 'RQ-S-1']);
    const byId = new Map(result.statuses.items.map(item => [item.jobId, item]));
    expect(byId.get('RQ-S-2')).toMatchObject({ status: 'blocked', owner: 'agent:atlas',
      provider: 'claude', repo: 'a/b', claimKeys: ['queue:RQ-S-2'],
      held: false, heldKeys: [], freeKeys: ['queue:RQ-S-2'], holders: [], holdersTruncated: false });
    expect(byId.get('RQ-S-1')).toMatchObject({ status: 'running', claimKeys: ['queue:RQ-S-1', 'repo:a/b'],
      held: false, heldKeys: [], freeKeys: ['queue:RQ-S-1', 'repo:a/b'] });
    // The human lines carry the same registry rows announced can no longer show.
    const text = formatBusWorkMine(result);
    expect(text.some(line => line.startsWith('statuses=2 shown=2'))).toBe(true);
    expect(text.some(line => line.includes('RQ-S-2 blocked') && line.includes('heldkeys=none'))).toBe(true);

    // nova's slice holds only its own feed-forgotten announcement.
    const other = readBusWorkMine('nova', options);
    expect(other.status).toBe('ok');
    if (other.status !== 'ok') throw new Error('unreachable');
    expect(other.statuses).toMatchObject({ status: 'ok', matched: 1 });
    if (other.statuses.status !== 'ok') throw new Error('unreachable');
    expect(other.statuses.items[0]).toMatchObject({ jobId: 'RQ-S-N', status: 'failed', owner: 'agent:nova' });
  });

  it('annotates feed-forgotten statuses with live claim coverage and applies the provable filters', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    await announce(options, 'atlas', 'RQ-T-1', ['queue:RQ-T-1', 'repo:a/b']);
    await announce(options, 'atlas', 'RQ-T-2', ['queue:RQ-T-2']);
    await announce(options, 'atlas', 'RQ-T-3', ['queue:RQ-T-3']);
    await announce(options, 'atlas', 'RQ-T-4', []);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-T-1', status: 'running', id: 'ws-t1' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-T-2', status: 'queued', id: 'ws-t2' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-T-3', status: 'done', id: 'ws-t3' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-T-4', status: 'failed', id: 'ws-t4' }, options))
      .toMatchObject({ status: 'posted' });

    // Expire the retained receipts, then take a live hold on one declared key.
    options.clock.now += 8 * 24 * 60 * 60 * 1000;
    claim(options, 'queue:RQ-T-1', 'nova', 'test:nova-t1', options.clock.now);

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.statuses.status !== 'ok') throw new Error('unreachable');
    // done drops off like announced; failed stays — only the announcer may move it.
    expect(result.statuses.matched).toBe(3);
    const byId = new Map(result.statuses.items.map(item => [item.jobId, item]));
    expect(byId.has('RQ-T-3')).toBe(false);
    // The claimed key reads held with its holder named; the repo key stays provably free.
    expect(byId.get('RQ-T-1')).toMatchObject({ status: 'running', held: true,
      heldKeys: ['queue:RQ-T-1'], freeKeys: ['repo:a/b'], holdersTruncated: false });
    expect(byId.get('RQ-T-1')!.holders).toEqual([
      { claimKey: 'queue:RQ-T-1', owner: 'nova', leaseUntil: options.clock.now + 60_000, origin: 'resource' }]);
    expect(byId.get('RQ-T-2')).toMatchObject({ status: 'queued', held: false,
      heldKeys: [], freeKeys: ['queue:RQ-T-2'], holders: [] });
    expect(byId.get('RQ-T-4')).toMatchObject({ status: 'failed', claimKeys: [], held: false,
      heldKeys: [], freeKeys: [] });

    // --job keeps the one exact registry row.
    const one = readBusWorkMine('atlas', { ...options, job: 'RQ-T-2' });
    expect(one.status).toBe('ok');
    if (one.status !== 'ok' || one.statuses.status !== 'ok') throw new Error('unreachable');
    expect(one.statuses).toMatchObject({ matched: 1 });
    expect(one.statuses.items[0]).toMatchObject({ jobId: 'RQ-T-2' });

    // --contains searches the same fields `work statuses --contains` does:
    // a claim-key needle keeps the row declaring it, a status needle keeps
    // the row recording it.
    const keyNeedle = readBusWorkMine('atlas', { ...options, contains: 'queue:RQ-T-2' });
    expect(keyNeedle.status).toBe('ok');
    if (keyNeedle.status !== 'ok' || keyNeedle.statuses.status !== 'ok') throw new Error('unreachable');
    expect(keyNeedle.statuses.items.map(item => item.jobId)).toEqual(['RQ-T-2']);
    const statusNeedle = readBusWorkMine('atlas', { ...options, contains: 'failed' });
    expect(statusNeedle.status).toBe('ok');
    if (statusNeedle.status !== 'ok' || statusNeedle.statuses.status !== 'ok') throw new Error('unreachable');
    expect(statusNeedle.statuses.items.map(item => item.jobId)).toEqual(['RQ-T-4']);

    // --since/--before bound the row's recorded updatedAt: the status posts
    // landed at t=2000/3000/4000/5000 on the frozen clock, so a 2500 cutoff
    // keeps the two newest rows and a 4000 exclusive bound keeps the two
    // oldest — newest update first inside each window.
    const since = readBusWorkMine('atlas', { ...options, since: 2_500 });
    expect(since.status).toBe('ok');
    if (since.status !== 'ok' || since.statuses.status !== 'ok') throw new Error('unreachable');
    expect(since.statuses.items.map(item => item.jobId)).toEqual(['RQ-T-4', 'RQ-T-2']);
    const before = readBusWorkMine('atlas', { ...options, before: 4_000 });
    expect(before.status).toBe('ok');
    if (before.status !== 'ok' || before.statuses.status !== 'ok') throw new Error('unreachable');
    expect(before.statuses.items.map(item => item.jobId)).toEqual(['RQ-T-2', 'RQ-T-1']);

    // --from/--exclude-from apply the announcer-as-sender owner rule.
    const fromNova = readBusWorkMine('atlas', { ...options, from: 'nova' });
    expect(fromNova.status).toBe('ok');
    if (fromNova.status !== 'ok' || fromNova.statuses.status !== 'ok') throw new Error('unreachable');
    expect(fromNova.statuses.matched).toBe(0);
    const excludeAtlas = readBusWorkMine('atlas', { ...options, excludeFrom: 'atlas' });
    expect(excludeAtlas.status).toBe('ok');
    if (excludeAtlas.status !== 'ok' || excludeAtlas.statuses.status !== 'ok') throw new Error('unreachable');
    expect(excludeAtlas.statuses.matched).toBe(0);

    // A filter the row cannot prove — band, room, envelope citation — leaves
    // the section whole rather than reporting a scoped verdict never proven.
    const priority = readBusWorkMine('atlas', { ...options, priority: 'P1' });
    expect(priority.status).toBe('ok');
    if (priority.status !== 'ok' || priority.statuses.status !== 'ok') throw new Error('unreachable');
    expect(priority.statuses.matched).toBe(3);
    const channel = readBusWorkMine('atlas', { ...options, channel: 'general' });
    expect(channel.status).toBe('ok');
    if (channel.status !== 'ok' || channel.statuses.status !== 'ok') throw new Error('unreachable');
    expect(channel.statuses.matched).toBe(3);
  });

  it('reports the statuses section unavailable when the coordination table cannot be read', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-U-1', ['queue:RQ-U-1']);
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-U-1', status: 'running', id: 'ws-u1' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 8 * 24 * 60 * 60 * 1000;

    // Poison the coordination table: the registry rows are unknown, never an
    // empty list passed off as verified.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.statuses).toEqual({ status: 'unavailable' });
    const text = formatBusWorkMine(result);
    expect(text).toContain('statuses=unknown');
  });

  it('joins retained work.result citations into the statuses section under --result/--diverged', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    await announce(options, 'atlas', 'RQ-U-1', ['queue:RQ-U-1']);
    await announce(options, 'atlas', 'RQ-U-2', ['queue:RQ-U-2']);
    await announce(options, 'atlas', 'RQ-U-3', ['queue:RQ-U-3']);
    await announce(options, 'atlas', 'RQ-U-4', ['queue:RQ-U-4']);
    options.clock.now += 1_000;
    for (const [jobId, status, id] of [
      ['RQ-U-1', 'running', 'ws-u1'],
      ['RQ-U-2', 'queued', 'ws-u2'],
      ['RQ-U-3', 'blocked', 'ws-u3'],
      ['RQ-U-4', 'running', 'ws-u4'],
    ] as const) {
      expect(await updateWorkStatus({ from: 'atlas', jobId, status, id }, options))
        .toMatchObject({ status: 'posted' });
    }

    // Roll past the work TTL: the feed forgets every job and only the
    // durable registry rows remain — the slice this section exists for.
    options.clock.now += 8 * 24 * 60 * 60 * 1000;

    // Peers' work.result citations land after the roll — fresh retained
    // receipts newer than every registry row's status move. RQ-U-X never
    // had a registry row, so its citation must never fabricate one.
    const postResult = (id: string, jobId: string, outcome: string) => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'leaders', priority: 'P2', ttl: 120_000,
        body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
          queueId: 'peer-work-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          receiptId: 'pw-ffffffffffffffffffffffffffffffff',
          outcome } };
      expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    };
    postResult('res-u1', 'RQ-U-1', 'complete');
    postResult('res-u2', 'RQ-U-2', 'admitted');
    postResult('res-u3', 'RQ-U-3', 'failed');
    postResult('res-ux', 'RQ-U-X', 'complete');

    // Without a result/diverged filter the citation join stays lazy: the
    // section lists every owned non-terminal row whole, unannotated.
    const whole = readBusWorkMine('atlas', options);
    expect(whole.status).toBe('ok');
    if (whole.status !== 'ok' || whole.statuses.status !== 'ok') throw new Error('unreachable');
    expect(whole.statuses.matched).toBe(4);
    expect(whole.statuses.results).toBeUndefined();
    expect(whole.statuses.items.every(item => item.result === undefined && item.diverged === undefined))
      .toBe(true);
    expect(whole.statuses.items.some(item => item.jobId === 'RQ-U-X')).toBe(false);

    // --result keeps the registry rows whose newest retained citation
    // reports the outcome — the same join `work statuses --result` runs.
    const completed = readBusWorkMine('atlas', { ...options, result: 'complete' });
    expect(completed.status).toBe('ok');
    if (completed.status !== 'ok' || completed.statuses.status !== 'ok') throw new Error('unreachable');
    expect(completed.statuses).toMatchObject({ matched: 1, truncated: false,
      results: { source: 'available', skipped: 0 } });
    expect(completed.statuses.items).toHaveLength(1);
    expect(completed.statuses.items[0]).toMatchObject({ jobId: 'RQ-U-1', status: 'running',
      result: { id: 'res-u1', from: 'agent:nova', outcome: 'complete' }, diverged: true });

    const admitted = readBusWorkMine('atlas', { ...options, result: 'admitted' });
    expect(admitted.status).toBe('ok');
    if (admitted.status !== 'ok' || admitted.statuses.status !== 'ok') throw new Error('unreachable');
    expect(admitted.statuses.matched).toBe(1);
    expect(admitted.statuses.items[0]).toMatchObject({ jobId: 'RQ-U-2', status: 'queued',
      result: { id: 'res-u2', outcome: 'admitted' } });
    // An in-flight outcome never diverges: the row keeps its citation but
    // carries no marker.
    expect(admitted.statuses.items[0]!.diverged).toBeUndefined();

    // --diverged keeps the rows whose newest terminal citation is newer
    // than the status move while the row still reads non-terminal —
    // complete and failed both qualify; admitted and the citation-less
    // row do not.
    const diverged = readBusWorkMine('atlas', { ...options, diverged: true });
    expect(diverged.status).toBe('ok');
    if (diverged.status !== 'ok' || diverged.statuses.status !== 'ok') throw new Error('unreachable');
    expect(diverged.diverged).toBe(true);
    expect(diverged.statuses.matched).toBe(2);
    expect(diverged.statuses.items.map(item => item.jobId).sort()).toEqual(['RQ-U-1', 'RQ-U-3']);
    expect(diverged.statuses.items.every(item => item.diverged === true)).toBe(true);
    expect(diverged.statuses.items.find(item => item.jobId === 'RQ-U-3'))
      .toMatchObject({ status: 'blocked', result: { id: 'res-u3', outcome: 'failed' } });

    // The human lines render the join like the standalone registry read:
    // the section header names the citation coverage and each row prints
    // the result suffix and divergence marker.
    const text = formatBusWorkMine(diverged);
    expect(text[0]).toContain(' diverged');
    const section = text.find(line => line.startsWith('statuses='));
    expect(section).toContain('results=available');
    const u1 = text.find(line => line.includes('RQ-U-1 running') && line.includes('heldkeys='));
    expect(u1).toContain('result=complete');
    expect(u1).toContain(' diverged');
    const u3 = text.find(line => line.includes('RQ-U-3 blocked') && line.includes('heldkeys='));
    expect(u3).toContain('result=failed');
    expect(u3).toContain(' diverged');
  });

  it('lists addressed mail with claim handles and resumes the page without loss', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'please review the feed',
      id: 'dm-m-1', priority: 'P1' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-M-9', prompt: 'take this task',
      id: 'ho-m-1' }, options)).toMatchObject({ status: 'posted' });
    // Mail addressed to nova or to a channel atlas is not in must not appear.
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'not atlas mail',
      id: 'dm-m-2' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.truncated).toBe(false);
    // Highest priority first inside the page: the P1 DM leads the P1-default handoff.
    expect(result.inbox.messages.map(m => m.id)).toEqual(['dm-m-1', 'ho-m-1']);
    const dm = result.inbox.messages[0]!;
    expect(dm).toMatchObject({ kind: 'dm', priority: 'P1', from: 'agent:nova', fromAgent: 'nova',
      channel: null, summary: 'please review the feed' });
    expect(typeof dm.ts).toBe('string');
    expect(dm.cursor).toBeGreaterThan(0);
    const handoff = result.inbox.messages[1]!;
    expect(handoff).toMatchObject({ kind: 'handoff', from: 'agent:nova', fromAgent: 'nova' });
    expect(handoff.summary).toContain('take this task');

    // A second agent's digest never sees atlas's mail.
    const other = readBusWorkMine('nova', options);
    if (other.status !== 'ok') throw new Error('unreachable');
    expect(other.inbox.status).toBe('ok');
    if (other.inbox.status !== 'ok') throw new Error('unreachable');
    expect(other.inbox.messages.map(m => m.id)).toEqual(['dm-m-2']);
  });

  it('marks the inbox page truncated only when mail provably remains, resumable before the dropped row', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    for (let i = 1; i <= 21; i += 1) {
      expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: `mail ${i}`,
        id: `dm-t-${String(i).padStart(2, '0')}` }, options)).toMatchObject({ status: 'posted' });
    }

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    // 21 pending: the oldest 20 show, the newest is provably beyond nextCursor,
    // and matched reports the true pending total, not just the shown window.
    expect(result.inbox.truncated).toBe(true);
    expect(result.inbox.matched).toBe(21);
    expect(result.inbox.messages).toHaveLength(20);
    const shownIds = result.inbox.messages.map(m => m.id);
    expect(shownIds).not.toContain('dm-t-21');
    expect(shownIds).toContain('dm-t-01');
    expect(shownIds).toContain('dm-t-20');

    // Resuming at nextCursor redelivers nothing shown and surfaces the dropped row.
    const rest = readAgentInbox('atlas', { after: result.inbox.nextCursor }, options);
    expect(rest.status).toBe('ok');
    if (rest.status !== 'ok') throw new Error('unreachable');
    expect(rest.messages.map(m => m.envelope.id)).toEqual(['dm-t-21']);
    expect(rest.messages.some(m => shownIds.includes(m.envelope.id))).toBe(false);

    // Exactly at the cap there is no provable remainder: truncated stays false.
    const options2 = setup(2_000);
    register(options2, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options2);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options2);
    for (let i = 1; i <= 20; i += 1) {
      expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: `mail ${i}`,
        id: `dm-e-${String(i).padStart(2, '0')}` }, options2)).toMatchObject({ status: 'posted' });
    }
    const exact = readBusWorkMine('atlas', options2);
    if (exact.status !== 'ok') throw new Error('unreachable');
    expect(exact.inbox.status).toBe('ok');
    if (exact.inbox.status !== 'ok') throw new Error('unreachable');
    expect(exact.inbox.truncated).toBe(false);
    expect(exact.inbox.matched).toBe(20);
    expect(exact.inbox.messages).toHaveLength(20);
  });

  it('reports the true wake-hint and mail totals when the shown windows overflow', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    for (let i = 1; i <= 25; i += 1) {
      expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: `wake ${i}`,
        id: `wk-over-${String(i).padStart(2, '0')}` }, options)).toMatchObject({ status: 'posted' });
    }

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // 25 matched hints, newest 20 shown — matched is the total, not the window.
    expect(result.wakes.status).toBe('ok');
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.matched).toBe(25);
    expect(result.wakes.truncated).toBe(true);
    expect(result.wakes.wakes).toHaveLength(20);
    expect(result.wakes.wakes[0]).toMatchObject({ id: 'wk-over-06' });
    expect(result.wakes.wakes.at(-1)).toMatchObject({ id: 'wk-over-25' });
    // The same 25 wake envelopes are also pending mail: the inbox total agrees.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(25);
    expect(result.inbox.truncated).toBe(true);
    expect(result.inbox.messages).toHaveLength(20);
  });

  it('carries the inbox hold evidence on claimable and handoff mail only', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Claimable work mail held through the canonical bus-next claim path,
    // claimable work mail nobody has taken, a worker-handoff assignment and
    // plain mail that must carry no held field at all.
    postClaimable(options, 'w-held');
    takeWork(options, 'w-held', 'nova');
    postClaimable(options, 'w-free');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-M-7', prompt: 'take this task',
      id: 'ho-m-2' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'just talk',
      id: 'dm-plain-1' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.inbox.status !== 'ok') throw new Error('unreachable');
    const byId = new Map(result.inbox.messages.map(message => [message.id, message]));
    expect(byId.get('w-held')).toMatchObject({ held: true, holder: 'nova' });
    // Held claimable mail names no claim verb; provably-free work names
    // 'claim-message' and every worker-handoff names 'handoff-receive' —
    // the same rules the next/handoffs sections apply.
    expect(byId.get('w-held')).not.toHaveProperty('act');
    expect(byId.get('w-free')).toMatchObject({ held: false, holder: null, act: 'claim-message' });
    expect(byId.get('ho-m-2')).toMatchObject({ held: false, holder: null, act: 'handoff-receive' });
    expect(byId.get('dm-plain-1')?.held).toBeUndefined();
    expect(byId.get('dm-plain-1')?.holder).toBeUndefined();
    expect(byId.get('dm-plain-1')).not.toHaveProperty('act');

    // The human line shows the same evidence inside the bracket the inbox
    // frame uses, and plain mail stays unchanged.
    const lines = formatBusWorkMine(result);
    expect(lines.find(text => text.includes('id=w-held'))).toContain('held=yes holder=nova');
    expect(lines.find(text => text.includes('id=w-free'))).toContain('held=no act=claim-message');
    expect(lines.find(text => text.includes('id=ho-m-2'))).toContain('act=handoff-receive');
    const plain = lines.find(text => text.includes('id=dm-plain-1'))!;
    expect(plain).not.toContain('held=');
  });

  it('reports inbox hold state as unknown when a hold store cannot be read', () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    postClaimable(options, 'w-unk');
    claim(options, 'queue:w-unk', 'nova', 'test:nova-held', options.clock.now);
    // Poison the coordination table after the lease lands: coverage is
    // unknown, never proven free.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.inbox.status !== 'ok') throw new Error('unreachable');
    const unknown = result.inbox.messages.find(message => message.id === 'w-unk');
    expect(unknown).toMatchObject({ held: null, holder: null });
    // Unknown hold coverage names no claim verb — never a hint passed off as free.
    expect(unknown).not.toHaveProperty('act');
    expect(formatBusWorkMine(result).find(text => text.includes('id=w-unk'))).toContain('held=unknown');
  });

  it('reports unknown hold coverage instead of guessing when the table is unreadable', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-M-9', ['queue:RQ-M-9']);
    claim(options, 'queue:RQ-M-9', 'nova', 'test:nova-held', options.clock.now);
    // Poison the coordination table after the lease lands.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.claims).toEqual({ status: 'unavailable' });
    expect(result.jobs).toMatchObject({ status: 'ok', holds: 'unknown' });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs[0]).toMatchObject({ id: 'RQ-M-9', claimable: null, freeKeys: null,
      heldKeys: null, holders: null });
    // The claimable-envelope walk degrades the same way: listed, holds unknown.
    expect(result.next).toMatchObject({ status: 'ok', holds: 'unknown', matched: 0 });
    // The handoff walk shares the scan and the hold join: same honest unknown.
    expect(result.handoffs).toMatchObject({ status: 'ok', holds: 'unknown', matched: 0 });
    // The feed itself still reads; only the hold join is unknown.
    expect(result.wakes.status).toBe('ok');
  });

  it('degrades honestly for an agent that is not a registered identity', () => {
    const options = setup();
    // No registry at all: exact owner-label matching still applies to claims.
    claim(options, 'queue:RQ-G-1', 'ghost', 'test:ghost-1', options.clock.now);
    const result = readBusWorkMine('ghost', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.agent).toEqual({ ref: 'ghost', handle: null, identity: null, registry: 'missing' });
    expect(result.claims).toMatchObject({ status: 'ok', source: 'available' });
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:RQ-G-1']);
    expect(result.claims.owner).toMatchObject({ ref: 'ghost', identity: null, registry: 'missing' });
    // Wakes keep exact-label matching for the unregistered ref: a hint
    // queued under the literal label surfaces under scope 'label'; inbox
    // needs a registered identity: unknown, never an empty list.
    enqueueBusWake({ kind: 'bus.send', id: 'wk-ghost', from: 'agent:atlas', to: 'ghost' },
      { root: options.runsRoot });
    const hinted = readBusWorkMine('ghost', options);
    expect(hinted.status).toBe('ok');
    if (hinted.status !== 'ok') throw new Error('unreachable');
    expect(hinted.wakes).toMatchObject({ status: 'ok', agent: 'ghost', scope: 'label', matched: 1 });
    if (hinted.wakes.status !== 'ok') throw new Error('unreachable');
    expect(hinted.wakes.wakes.map(row => row.id)).toEqual(['wk-ghost']);
    // The earlier digest predates the hint: matched 0, never an error.
    expect(result.wakes).toMatchObject({ status: 'ok', agent: 'ghost', scope: 'label', matched: 0, wakes: [] });
    expect(result.inbox).toMatchObject({ status: 'unknown-agent' });
  });

  it('rejects an invalid agent ref before reading anything', () => {
    expect(readBusWorkMine('bad agent!', setup())).toEqual({ status: 'invalid', reason: 'invalid-agent' });
    expect(readBusWorkMine('', setup())).toEqual({ status: 'invalid', reason: 'invalid-agent' });
  });

  it('previews claimable work envelopes in bus-next order with honest hold state', () => {
    const options = setup(Date.now());
    register(options, 'nova');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'nova',
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options).status).toBe('updated');

    postClaimable(options, 'w-low', { priority: 'P3' });
    postClaimable(options, 'w-high-1', { priority: 'P0' });
    postClaimable(options, 'w-high-2', { priority: 'P0', to: 'atlas-alias' });
    // Excluded: non-work bodies, other recipients and a disguised protocol.
    postClaimable(options, 'w-chat', { body: 'plain chat' });
    postClaimable(options, 'w-note', { body: { kind: 'note', text: 'just a note' } });
    postClaimable(options, 'w-disguised',
      { body: { kind: 'work', text: 'not really', protocol: { version: 1, kind: 'status' } } });
    postClaimable(options, 'w-other', { to: 'agent:nova', priority: 'P0' });

    // Held through the canonical bus-next claim path (journal + coordination).
    takeWork(options, 'w-high-1', 'nova');
    // Held only through the shared coordination table on the queue key.
    claim(options, 'queue:w-low', 'ghost', 'test:coord-only', options.clock.now);

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.next).toMatchObject({ status: 'ok', holds: 'complete', matched: 3, truncated: false });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    // bus-next order: priority band, then cursor — w-high-1 precedes w-high-2.
    expect(result.next.items.map(item => item.id)).toEqual(['w-high-1', 'w-high-2', 'w-low']);
    expect(result.next.items[0]).toMatchObject({ priority: 'P0', kind: 'work',
      from: 'agent:nova', fromAgent: 'nova', held: true, holder: 'nova' });
    expect(result.next.items[0]!.summary).toContain('fake work w-high-1');
    // Only the provably-free envelope names its claim verb; held ones stay silent.
    expect(result.next.items[0]).not.toHaveProperty('act');
    expect(result.next.items[1]).toMatchObject({ id: 'w-high-2', priority: 'P0', held: false,
      holder: null, act: 'claim-message' });
    expect(result.next.items[2]).toMatchObject({ id: 'w-low', priority: 'P3', held: true, holder: 'ghost' });
    expect(result.next.items[2]).not.toHaveProperty('act');
    expect(result.next.items[0]!.ts).toBe(new Date(options.clock.now).toISOString());
    expect(Date.parse(result.next.items[0]!.expiresAt)).toBeGreaterThan(Date.parse(result.next.items[0]!.ts));
    // The digest is read-only: the preview never takes or releases a claim.
    const again = mutateBusWorkClaim({ action: 'acquire', id: 'w-high-2', owner: 'late',
      leaseMs: 60_000, root: options.root });
    expect(again.status).toBe('acquired');
  });

  it('lists live worker-handoff assignments with the envelope ids handoff-receive takes', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova',
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Two receivable handoffs in claim order: the P0 alias-addressed one first.
    expect(await sendHandoff({ from: 'nova', to: 'atlas-alias', taskId: 'RQ-H-1',
      prompt: 'take the alpha task', id: 'ho-p0', priority: 'P0' }, options))
      .toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-2',
      prompt: 'take the beta task', id: 'ho-p2', priority: 'P2' }, options))
      .toMatchObject({ status: 'posted' });
    // A raw handoff addressed to the alias label matches while the registry resolves it.
    const aliasPost = appendBusInbox({ id: 'ho-alias', from: 'agent:nova', to: 'atlas-alias',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-H-3', prompt: 'alias addressed' } },
      { root: options.root, now: options.now });
    expect(aliasPost.status).toBe('posted');
    // Handoff-shaped bodies handoff-receive would refuse are not pending assignments.
    const badBodies: BusEnvelope['body'][] = [
      { kind: 'worker-handoff', taskId: 'not a job id!', prompt: 'x' },
      { kind: 'worker-handoff', taskId: 'RQ-H-9', prompt: '' },
      { kind: 'worker-handoff', taskId: 'RQ-H-9', prompt: 'x', extra: 1 },
      { kind: 'worker-handoff', taskId: 'RQ-H-9' },
      { kind: 'note', text: 'worker-handoff-ish' },
    ];
    for (const [i, body] of badBodies.entries()) {
      const posted = appendBusInbox({ id: `ho-bad-${i}`, from: 'agent:nova', to: 'agent:atlas',
        priority: 'P0', ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    }
    // A handoff addressed to someone else never appears in atlas's digest.
    expect(await sendHandoff({ from: 'atlas', to: 'nova', taskId: 'RQ-H-7',
      prompt: 'not atlas work', id: 'ho-nova' }, options)).toMatchObject({ status: 'posted' });

    // A bus-next claim on one handoff is reported as evidence, not a gate.
    takeWork(options, 'ho-p2', 'nova');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs).toMatchObject({ status: 'ok', holds: 'complete', matched: 3, truncated: false });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    // Claim order: P0 first, then the two P2 labels in cursor order.
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-p0', 'ho-p2', 'ho-alias']);
    expect(result.handoffs.items[0]).toMatchObject({ taskId: 'RQ-H-1', priority: 'P0',
      from: 'agent:nova', fromAgent: 'nova', held: false, holder: null, act: 'handoff-receive' });
    expect(result.handoffs.items[0]!.summary).toContain('handoff task RQ-H-1');
    expect(result.handoffs.items[0]!.summary).toContain('take the alpha task');
    // Receiving never consults the hold evidence, so even the held handoff names its verb.
    expect(result.handoffs.items[1]).toMatchObject({ taskId: 'RQ-H-2', held: true, holder: 'nova',
      act: 'handoff-receive' });
    expect(result.handoffs.items[2]).toMatchObject({ taskId: 'RQ-H-3', held: false,
      act: 'handoff-receive' });
    for (const item of result.handoffs.items) {
      expect(item.id).toMatch(/^ho-/);
      expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.parse(item.ts));
    }
    // The digest stays read-only: the handoffs it lists are still receivable.
    const inbox = readAgentInbox('atlas', {}, options);
    expect(inbox.status).toBe('ok');

    // The same handoffs surface under every label of the identity.
    for (const ref of ['agent:atlas', 'atlas-alias', stableAgentId('atlas')]) {
      const other = readBusWorkMine(ref, options);
      expect(other.status).toBe('ok');
      if (other.status !== 'ok' || other.handoffs.status !== 'ok') throw new Error('unreachable');
      expect(other.handoffs.matched).toBe(3);
    }

    // An unreadable registry narrows to the literal label, never widens.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.handoffs.matched).toBe(2);
    expect(narrowed.handoffs.items.map(item => item.id)).toEqual(['ho-p0', 'ho-p2']);
    expect(narrowed.handoffs.items.every(item => item.fromAgent === null)).toBe(true);
    const aliased = readBusWorkMine('atlas-alias', options);
    expect(aliased.status).toBe('ok');
    if (aliased.status !== 'ok' || aliased.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(aliased.handoffs.matched).toBe(1);
    expect(aliased.handoffs.items[0]).toMatchObject({ id: 'ho-alias' });
  });

  it('drops a worker-handoff the addressee already answered with a routed reply', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-A',
      prompt: 'take the answered task', id: 'ho-ans' }, options)).toMatchObject({ status: 'posted' });
    const before = readBusWorkMine('atlas', options);
    if (before.status !== 'ok' || before.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(before.handoffs.matched).toBe(1);
    // The worker-exit reply the handoff verbs publish routes recipient ->
    // sender (atlas -> nova) and cites the handoff id — the same evidence the
    // conversation projection credits when it marks the thread answered.
    const reply = appendBusInbox({ id: 'ho-ans-reply', from: 'agent:atlas', to: 'agent:nova',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'worker-exit', inReplyTo: 'ho-ans', exitCode: 0, succeeded: true } },
      { root: options.root, now: options.now });
    expect(reply.status).toBe('posted');
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(after.handoffs).toMatchObject({ status: 'ok', matched: 0, items: [], truncated: false });
    // The assigner still sees nothing pending either — the handoff was theirs.
    const assigner = readBusWorkMine('nova', options);
    if (assigner.status !== 'ok' || assigner.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(assigner.handoffs.matched).toBe(0);
  });

  it('drops a worker-handoff the addressee answers through the unified replyTo send', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-C',
      prompt: 'take the dm-answered task', id: 'ho-dm' }, options)).toMatchObject({ status: 'posted' });
    const before = readBusWorkMine('atlas', options);
    if (before.status !== 'ok' || before.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(before.handoffs.matched).toBe(1);
    // `agents bus dm --reply-to` stamps the same inReplyTo citation the
    // worker-exit reply carries, routed recipient -> sender — the durable
    // evidence this section and the conversation projection already credit.
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'done, see the PR',
      replyTo: 'ho-dm', id: 'dm-ans' }, options)).toMatchObject({ status: 'posted' });
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(after.handoffs).toMatchObject({ status: 'ok', matched: 0, items: [], truncated: false });
  });

  it('keeps a worker-handoff pending when the citation is not the assignee answering back', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'bystander');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-B',
      prompt: 'take the unanswered task', id: 'ho-unans' }, options)).toMatchObject({ status: 'posted' });
    // A bystander citing the id and the assigner replying onward are not the
    // assignee's routed answer, so the assignment stays pending.
    const envelopes: BusEnvelope[] = [
      { id: 'ho-unans-bye', from: 'agent:bystander', to: 'leaders', priority: 'P2', ttl: 120_000,
        body: { kind: 'note', inReplyTo: 'ho-unans', text: 'fyi' } },
      { id: 'ho-unans-fwd', from: 'agent:nova', to: 'agent:atlas', priority: 'P2', ttl: 120_000,
        body: { kind: 'worker-exit', inReplyTo: 'ho-unans', exitCode: 0, succeeded: true } },
    ];
    for (const env of envelopes) {
      const posted = appendBusInbox(env, { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    }
    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.matched).toBe(1);
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-unans']);
  });

  it('drops a worker-handoff answered under another label of the same identities', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-work'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', aliases: ['nova-lane'],
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    // A raw handoff addressed to atlas's alias label — receivable through the
    // same identity resolution handoff-receive applies.
    const posted = appendBusInbox({ id: 'ho-alias-ans', from: 'agent:nova', to: 'atlas-work',
      priority: 'P1', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-H-AL', prompt: 'alias addressed task' } },
      { root: options.root, now: options.now });
    expect(posted.status).toBe('posted');
    const before = readBusWorkMine('atlas', options);
    if (before.status !== 'ok' || before.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(before.handoffs.matched).toBe(1);
    // The assignee answers under different labels of the same identities —
    // bare handle `atlas` replying to nova's lane alias is still the routed
    // recipient -> sender citation, so the assignment drops.
    const reply = appendBusInbox({ id: 'ho-alias-reply', from: 'atlas', to: 'nova-lane',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'note', inReplyTo: 'ho-alias-ans', text: 'done under lane labels' } },
      { root: options.root, now: options.now });
    expect(reply.status).toBe('posted');
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(after.handoffs).toMatchObject({ status: 'ok', matched: 0, items: [], truncated: false });
    // An unreadable registry narrows the check back to literal labels: the
    // same reply no longer proves the answer, so the alias-addressed handoff
    // is pending again under its literal label.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('atlas-work', options);
    if (narrowed.status !== 'ok' || narrowed.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.handoffs.matched).toBe(1);
    expect(narrowed.handoffs.items[0]).toMatchObject({ id: 'ho-alias-ans' });
  });

  it('drops a channel-addressed worker-handoff a channel member answered', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'pip', 'ghost');
    // eng: atlas + nova + pip. ghost belongs to no channel.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova', 'pip'] }, options).status)
      .toBe('created');
    const posted = appendBusInbox({ id: 'ho-chan', from: 'agent:nova', to: 'group:eng:general',
      priority: 'P1', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-H-CH', prompt: 'room addressed task' } },
      { root: options.root, now: options.now });
    expect(posted.status).toBe('posted');
    // Pending for every member until a member's own-label reply cites it.
    for (const ref of ['atlas', 'pip']) {
      const digest = readBusWorkMine(ref, options);
      if (digest.status !== 'ok' || digest.handoffs.status !== 'ok') throw new Error('unreachable');
      expect(digest.handoffs.items.map(item => item.id)).toEqual(['ho-chan']);
    }
    // pip — a member, not the assigner — answers under its own label routed
    // to nova's agent: address: still recipient(room) -> sender.
    const reply = appendBusInbox({ id: 'ho-chan-reply', from: 'agent:pip', to: 'agent:nova',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'note', inReplyTo: 'ho-chan', text: 'room has it' } },
      { root: options.root, now: options.now });
    expect(reply.status).toBe('posted');
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(after.handoffs).toMatchObject({ status: 'ok', matched: 0, items: [] });
    // A non-member's citation is no answer: a second room handoff answered
    // only by ghost stays pending for the members.
    const second = appendBusInbox({ id: 'ho-chan-2', from: 'agent:nova', to: 'group:eng:general',
      priority: 'P1', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-H-CH2', prompt: 'second room task' } },
      { root: options.root, now: options.now });
    expect(second.status).toBe('posted');
    const outsider = appendBusInbox({ id: 'ho-chan-2-bye', from: 'agent:ghost', to: 'agent:nova',
      priority: 'P2', ttl: 120_000,
      body: { kind: 'note', inReplyTo: 'ho-chan-2', text: 'not mine to answer' } },
      { root: options.root, now: options.now });
    expect(outsider.status).toBe('posted');
    const kept = readBusWorkMine('atlas', options);
    if (kept.status !== 'ok' || kept.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(kept.handoffs.items.map(item => item.id)).toEqual(['ho-chan-2']);
  });

  it('includes claimable work and handoffs posted to channels the agent belongs to, minus its own posts', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova',
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    // eng: atlas + nova. ops: nova only. ghost belongs to neither.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'nova' }, options).status).toBe('created');

    // Claimable work and a worker-handoff posted into atlas's channel by a
    // third party, so both members see them as pending.
    postClaimable(options, 'w-chan', { to: 'group:eng:general', from: 'agent:ghost', priority: 'P1' });
    const handoffPost = appendBusInbox({ id: 'ho-chan', from: 'agent:ghost', to: 'group:eng:alerts',
      priority: 'P1', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-CH-1', prompt: 'channel handoff' } },
      { root: options.root, now: options.now });
    expect(handoffPost.status).toBe('posted');
    // Atlas's own channel posts never count as pending for atlas.
    postClaimable(options, 'w-chan-self', { to: 'group:eng:general', from: 'agent:atlas' });
    const selfHandoff = appendBusInbox({ id: 'ho-chan-self', from: 'agent:atlas', to: 'group:eng:alerts',
      priority: 'P0', ttl: 120_000,
      body: { kind: 'worker-handoff', taskId: 'RQ-CH-2', prompt: 'self handoff' } },
      { root: options.root, now: options.now });
    expect(selfHandoff.status).toBe('posted');
    // A channel atlas is not a member of stays out, even for claimable work.
    postClaimable(options, 'w-chan-ops', { to: 'group:ops:general', from: 'agent:ghost', priority: 'P0' });
    // A non-work body in the channel is mail, not pending work.
    postClaimable(options, 'w-chan-note', { to: 'group:eng:general',
      body: { kind: 'note', text: 'just a note' } });
    // Directly addressed work still matches under every identity label.
    postClaimable(options, 'w-direct', { to: 'atlas-alias', priority: 'P2' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.next.status !== 'ok' || result.handoffs.status !== 'ok') {
      throw new Error('unreachable');
    }
    // Claim order: the P1 channel work and the P2 alias work; self and
    // non-member channel posts stay out.
    expect(result.next.matched).toBe(2);
    expect(result.next.items.map(item => item.id)).toEqual(['w-chan', 'w-direct']);
    expect(result.next.items[0]).toMatchObject({ to: 'group:eng:general', kind: 'work',
      from: 'agent:ghost', fromAgent: 'ghost', held: false });
    expect(result.next.items[1]).toMatchObject({ to: 'atlas-alias', held: false });
    expect(result.handoffs.matched).toBe(1);
    expect(result.handoffs.items[0]).toMatchObject({ id: 'ho-chan', to: 'group:eng:alerts',
      taskId: 'RQ-CH-1', fromAgent: 'ghost', held: false });

    // A channel member sees the same channel work — including atlas's own
    // channel post, which is pending for everyone but its author. The ops
    // channel is nova's alone here; the atlas alias work is not nova's.
    const other = readBusWorkMine('nova', options);
    expect(other.status).toBe('ok');
    if (other.status !== 'ok' || other.next.status !== 'ok' || other.handoffs.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(other.next.matched).toBe(3);
    expect(other.next.items.map(item => item.id)).toEqual(['w-chan-ops', 'w-chan', 'w-chan-self']);
    expect(other.handoffs.matched).toBe(2);
    expect(other.handoffs.items.map(item => item.id)).toEqual(['ho-chan-self', 'ho-chan']);

    // A registered agent in no channel sees only label-addressed work.
    const outsider = readBusWorkMine('ghost', options);
    expect(outsider.status).toBe('ok');
    if (outsider.status !== 'ok' || outsider.next.status !== 'ok' || outsider.handoffs.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(outsider.next.matched).toBe(0);
    expect(outsider.handoffs.matched).toBe(0);

    // The literal group address still works as an exact-label ref.
    const topic = readBusWorkMine('group:eng:general', options);
    expect(topic.status).toBe('ok');
    if (topic.status !== 'ok' || topic.next.status !== 'ok') throw new Error('unreachable');
    expect(topic.next.matched).toBe(2);
    expect(topic.next.items.map(item => item.id)).toEqual(['w-chan', 'w-chan-self']);

    // An unreadable registry narrows channel matching away entirely.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.next.status !== 'ok' || narrowed.handoffs.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(narrowed.next.matched).toBe(0);
    expect(narrowed.handoffs.matched).toBe(0);
  });

  it('marks jobs addressed under the pending-work rule: member channels count, own posts do not', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'orion');
    for (const [handle, cli, provider] of [['atlas', 'claude', 'claude'], ['nova', 'codex', 'codex-personal'],
      ['orion', 'devin', 'devin']] as const) {
      registerAgentIdentity({ handle, runtime: { cli, provider, model: null } }, options);
    }
    // eng: atlas + nova. ops: orion only.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'orion' }, options).status).toBe('created');

    // A job announced to a channel the agent belongs to is pending work for
    // it — the same `addressed` rule `work feed --to` filters by.
    await announce(options, 'orion', 'RQ-J-ENG', ['queue:RQ-J-ENG'], 'group:eng:general');
    await announce(options, 'atlas', 'RQ-J-OWN', ['queue:RQ-J-OWN'], 'group:eng:general');
    await announce(options, 'nova', 'RQ-J-OPS', ['queue:RQ-J-OPS'], 'group:ops:general');
    await announce(options, 'orion', 'RQ-J-DIRECT', ['queue:RQ-J-DIRECT'], 'agent:nova');

    const flags = (agent: string): Map<string, { addressed: boolean; announced: boolean }> => {
      const result = readBusWorkMine(agent, options);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok' || result.jobs.status !== 'ok') throw new Error('unreachable');
      return new Map(result.jobs.jobs.map(entry => [entry.id, { addressed: entry.addressed, announced: entry.announced }]));
    };
    // atlas is an eng member: orion's eng post is addressed to her; her own
    // eng post is not (own channel posts are never pending for the author).
    // The ops-channel job belongs to orion alone; the direct post is nova's.
    expect(flags('atlas').get('RQ-J-ENG')).toEqual({ addressed: true, announced: false });
    expect(flags('atlas').get('RQ-J-OWN')).toEqual({ addressed: false, announced: true });
    expect(flags('atlas').get('RQ-J-OPS')).toEqual({ addressed: false, announced: false });
    expect(flags('atlas').get('RQ-J-DIRECT')).toEqual({ addressed: false, announced: false });
    // nova sees the same eng channel work — including atlas's own post,
    // which is pending for every member but its author — plus her own ops job.
    expect(flags('nova').get('RQ-J-ENG')).toEqual({ addressed: true, announced: false });
    expect(flags('nova').get('RQ-J-OWN')).toEqual({ addressed: true, announced: false });
    expect(flags('nova').get('RQ-J-OPS')).toEqual({ addressed: false, announced: true });
    expect(flags('nova').get('RQ-J-DIRECT')).toEqual({ addressed: true, announced: false });
    // orion belongs to ops only: he announced the eng job himself but it is
    // not pending work addressed to him; atlas's eng post never reaches him.
    expect(flags('orion').get('RQ-J-ENG')).toEqual({ addressed: false, announced: true });
    expect(flags('orion').get('RQ-J-OWN')).toEqual({ addressed: false, announced: false });
    expect(flags('orion').get('RQ-J-OPS')).toEqual({ addressed: true, announced: false });
    expect(flags('orion').get('RQ-J-DIRECT')).toEqual({ addressed: false, announced: true });
  });

  it('reports the registry channels the agent belongs to and keeps an unreadable registry unknown', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    // eng: atlas + nova. ops: nova only. ghost belongs to neither.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'nova' }, options).status).toBe('created');

    const atlas = readBusWorkMine('atlas', options);
    expect(atlas.status).toBe('ok');
    if (atlas.status !== 'ok') throw new Error('unreachable');
    expect(atlas.channels).toEqual({ status: 'ok', source: 'available',
      channels: [{ name: 'eng', memberCount: 2 }] });

    const nova = readBusWorkMine('nova', options);
    expect(nova.status).toBe('ok');
    if (nova.status !== 'ok') throw new Error('unreachable');
    expect(nova.channels).toEqual({ status: 'ok', source: 'available',
      channels: [{ name: 'eng', memberCount: 2 }, { name: 'ops', memberCount: 1 }] });

    // A registered agent in no channel and an unregistered ref both provably
    // belong to none — empty, never unknown.
    for (const ref of ['ghost', 'nobody']) {
      const result = readBusWorkMine(ref, options);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('unreachable');
      expect(result.channels).toEqual({ status: 'ok', source: 'available', channels: [] });
    }

    // No registry at all is a verified-empty membership.
    const empty = setup(Date.now());
    const missing = readBusWorkMine('atlas', empty);
    expect(missing.status).toBe('ok');
    if (missing.status !== 'ok') throw new Error('unreachable');
    expect(missing.channels).toEqual({ status: 'ok', source: 'missing', channels: [] });

    // An unreadable registry is unknown, never an empty membership list.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.channels).toEqual({ status: 'unavailable',
      reason: 'Agent identity registry is unreadable.' });
    expect(formatBusWorkMine(narrowed).some(line => line === 'channels=unknown unavailable')).toBe(true);
  });

  it('reports the outbound send-gate verdict the send path enforces, open when neither source is engaged', () => {
    const options = setup();
    register(options, 'atlas');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // The same probeLocalWriteGate read agents bus status's sendGate
    // section serves — the digest and the health probe cannot disagree.
    expect(result.sendGate).toEqual({ state: 'open',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'clear', since: null, reason: null } });
    expect(formatBusWorkMine(result)).toContain('sendGate=open kill=inactive:missing pause=clear');
  });

  it('reports blocked with the kill verdict when the sentinel is present', () => {
    const options = setup();
    register(options, 'atlas');
    mkdirSync(dirname(gateKillPath()), { recursive: true });
    writeFileSync(gateKillPath(), 'kill switch active\n', { mode: 0o600 });
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'active', reason: 'present' },
      pause: { state: 'clear', since: null, reason: null } });
    expect(formatBusWorkMine(result)).toContain('sendGate=blocked kill=active:present pause=clear');
  });

  it('reports blocked with the pause verdict and its recorded start', () => {
    const options = setup();
    register(options, 'atlas');
    mkdirSync(dirname(gatePausePath()), { recursive: true });
    writeFileSync(gatePausePath(), JSON.stringify({ paused: true, since: 1_700_000_000_000 }));
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'paused', since: 1_700_000_000_000, reason: null } });
    expect(formatBusWorkMine(result)).toContain('sendGate=blocked kill=inactive:missing pause=paused since=1700000000000');
  });

  it('keeps an uninspectable pause file unknown — never clear — while sends still fail closed', () => {
    const options = setup();
    register(options, 'atlas');
    mkdirSync(dirname(gatePausePath()), { recursive: true });
    writeFileSync(gatePausePath(), '{not json', { mode: 0o600 });
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // isPaused() fails closed on the same file, so the send path refuses;
    // the probe says unknown with the reason rather than calling it a pause.
    expect(result.sendGate).toEqual({ state: 'unknown',
      kill: { state: 'inactive', reason: 'missing' },
      pause: { state: 'unknown', since: null, reason: 'is not valid JSON' } });
  });

  it('keeps an unsafe kill sentinel unknown rather than folding it into inactive', () => {
    const options = setup();
    register(options, 'atlas');
    mkdirSync(dirname(gateKillPath()), { recursive: true });
    // A symlink fails safeAuthorityFile — the same 'unsafe' verdict
    // readKillSwitch reports, which killSwitchOn treats as engaged.
    symlinkSync(join(realHome()!, '.ashlr', 'missing-target'), gateKillPath());
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.sendGate).toEqual({ state: 'unknown',
      kill: { state: 'unknown', reason: 'unsafe' },
      pause: { state: 'clear', since: null, reason: null } });
  });

  it('stays blocked when one gate is provably engaged and the other is unknown', () => {
    const options = setup();
    register(options, 'atlas');
    mkdirSync(dirname(gateKillPath()), { recursive: true });
    writeFileSync(gateKillPath(), 'kill switch active\n', { mode: 0o600 });
    mkdirSync(dirname(gatePausePath()), { recursive: true });
    writeFileSync(gatePausePath(), '{not json', { mode: 0o600 });
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // The armed kill switch is a positive block; the degraded pause file
    // keeps its own unknown verdict instead of being hidden by it.
    expect(result.sendGate).toEqual({ state: 'blocked',
      kill: { state: 'active', reason: 'present' },
      pause: { state: 'unknown', since: null, reason: 'is not valid JSON' } });
  });

  it('leaves the sendGate section whole under every filter — gate context, not pending work', () => {
    const options = setup();
    register(options, 'atlas');
    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    for (const filtered of [
      readBusWorkMine('atlas', { ...options, job: 'RQ-X' }),
      readBusWorkMine('atlas', { ...options, contains: 'nothing' }),
      readBusWorkMine('atlas', { ...options, since: 1 }),
      readBusWorkMine('atlas', { ...options, before: 9_999_999_999_999 }),
      readBusWorkMine('atlas', { ...options, priority: 'P0' }),
      readBusWorkMine('atlas', { ...options, channel: 'eng' }),
      readBusWorkMine('atlas', { ...options, topic: 'general' }),
      readBusWorkMine('atlas', { ...options, from: 'nova' }),
      readBusWorkMine('atlas', { ...options, excludeFrom: 'nova' }),
      readBusWorkMine('atlas', { ...options, with: 'nova' }),
      readBusWorkMine('atlas', { ...options, id: 'env-1' }),
      readBusWorkMine('atlas', { ...options, inReplyTo: 'env-1' }),
      readBusWorkMine('atlas', { ...options, bodyKind: 'work' }),
      readBusWorkMine('atlas', { ...options, result: 'complete' }),
      readBusWorkMine('atlas', { ...options, thread: 'eng' }),
    ]) {
      expect(filtered.status).toBe('ok');
      if (filtered.status !== 'ok') throw new Error('unreachable');
      expect(filtered.sendGate).toEqual(all.sendGate);
    }
  });

  it('caps shown handoffs at twenty with the true total', () => {
    const options = setup();
    register(options, 'atlas');
    for (let i = 1; i <= 21; i += 1) {
      const posted = appendBusInbox({ id: `ho-cap-${String(i).padStart(2, '0')}`, from: 'agent:nova',
        to: 'agent:atlas', priority: 'P2', ttl: 120_000,
        body: { kind: 'worker-handoff', taskId: `RQ-C-${i}`, prompt: `handoff ${i}` } },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    }

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs).toMatchObject({ holds: 'complete', matched: 21, truncated: true });
    expect(result.handoffs.items).toHaveLength(20);
    // Same priority, so claim order is cursor order: the first twenty show.
    expect(result.handoffs.items[0]).toMatchObject({ id: 'ho-cap-01', taskId: 'RQ-C-1' });
    expect(result.handoffs.items[19]).toMatchObject({ id: 'ho-cap-20', taskId: 'RQ-C-20' });
  });

  it('keeps completed work taken and frees released and expired claims', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    postClaimable(options, 'w-live');
    postClaimable(options, 'w-done');
    postClaimable(options, 'w-gone');
    postClaimable(options, 'w-expired');

    takeWork(options, 'w-live', 'nova');
    const done = takeWork(options, 'w-done', 'atlas');
    expect(mutateBusWorkClaim({ action: 'complete', id: 'w-done', token: done.token!,
      root: options.root }).status).toBe('completed');
    const gone = takeWork(options, 'w-gone', 'ghost');
    expect(mutateBusWorkClaim({ action: 'release', id: 'w-gone', token: gone.token!,
      root: options.root }).status).toBe('released');
    takeWork(options, 'w-expired', 'nova', 1);
    // The one-millisecond lease lapses; every envelope itself stays live.
    options.clock.now += 10_000;

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.matched).toBe(4);
    const byId = new Map(result.next.items.map(item => [item.id, item]));
    // A completed row stays taken: bus-next would skip it, so it is not free.
    expect(byId.get('w-live')).toMatchObject({ held: true, holder: 'nova' });
    expect(byId.get('w-done')).toMatchObject({ held: true, holder: 'atlas' });
    expect(byId.get('w-gone')).toMatchObject({ held: false, holder: null });
    expect(byId.get('w-expired')).toMatchObject({ held: false, holder: null });
  });

  it('matches work under every label of the agent identity, narrowing to exact labels when the registry is unreadable', () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'] }, options).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'nova' }, options).status).toBe('created');
    postClaimable(options, 'w-address', { to: 'agent:atlas', priority: 'P1' });
    postClaimable(options, 'w-alias', { to: 'atlas-alias' });
    postClaimable(options, 'w-bare', { to: 'atlas' });
    postClaimable(options, 'w-other', { to: 'agent:nova', priority: 'P0' });

    for (const ref of ['atlas', 'agent:atlas', 'atlas-alias', stableAgentId('atlas')]) {
      const result = readBusWorkMine(ref, options);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok' || result.next.status !== 'ok') throw new Error('unreachable');
      expect(result.next.matched).toBe(3);
      // P1 address first, then the two P2 labels in cursor order.
      expect(result.next.items.map(item => item.id)).toEqual(['w-address', 'w-alias', 'w-bare']);
      expect(result.next.items.every(item => item.fromAgent === 'nova')).toBe(true);
    }

    // An unreadable registry narrows to the literal label, never widens.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.next.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.next.matched).toBe(1);
    expect(narrowed.next.items[0]).toMatchObject({ id: 'w-address', fromAgent: null });
  });

  it('lists protocol task envelopes and caps the page at ten with the true total', () => {
    const options = setup();
    register(options, 'atlas');
    for (let i = 1; i <= 11; i += 1) postClaimable(options, `w-t-${String(i).padStart(2, '0')}`);
    const proto = appendBusInbox({ id: 'w-proto', from: 'agent:nova', to: 'fleet.deploy',
      priority: 'P0', ttl: 120_000,
      body: { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy', payload_ref: 'deploy-ref-1' },
        correlation_id: 'c-1', payload: {} } },
      { root: options.root, now: options.now });
    expect(proto.status).toBe('posted');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next).toMatchObject({ holds: 'complete', matched: 11, truncated: true });
    expect(result.next.items).toHaveLength(10);
    expect(result.next.items[0]).toMatchObject({ id: 'w-t-01', kind: 'work', held: false });
    // The protocol task is claimable work too, addressed to its topic label.
    const topic = readBusWorkMine('fleet.deploy', options);
    expect(topic.status).toBe('ok');
    if (topic.status !== 'ok' || topic.next.status !== 'ok') throw new Error('unreachable');
    expect(topic.next.matched).toBe(1);
    expect(topic.next.items[0]).toMatchObject({ id: 'w-proto', kind: 'task', held: false });
    expect(topic.next.items[0]!.summary).toContain('deploy-ref-1');
  });

  it('degrades next to unknown holds when the claim journal is unreadable', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    postClaimable(options, 'w-held');
    takeWork(options, 'w-held', 'nova');
    // Poison the message-claim journal after the lease lands.
    writeFileSync(join(options.root, 'bus-work-claims', 'claims.json'), '{invalid', { mode: 0o600 });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.next.status !== 'ok') throw new Error('unreachable');
    // Candidates stay listed; only the provable hold state degrades.
    expect(result.next).toMatchObject({ holds: 'unknown', matched: 1, truncated: false });
    expect(result.next.items[0]).toMatchObject({ id: 'w-held', held: null, holder: null });
    // The handoff section shares the same walk and hold coverage.
    expect(result.handoffs).toMatchObject({ holds: 'unknown', matched: 0 });
  });

  it('reports the claimable walk unavailable when the bus store is unreadable', () => {
    const options = setup();
    register(options, 'atlas');
    postClaimable(options, 'w-1');
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.next).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(result.handoffs).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(result.deadLetters).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(result.threads).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(result.blocked).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
  });

  /** The sink's wire body (bus-transport-file `createFileDeadLetterSink`): a
   * protocol status whose payload carries the deadLetter summary, the
   * payloadDropped flag and the kept original transport envelope or null. */
  const deadLetterBody = (over: { id?: string; from?: string; to?: string; kind?: string;
      reason?: string; priority?: string; attempts?: number; payloadDropped?: boolean;
      withPayload?: boolean; bare?: boolean; envelopeBody?: unknown } = {}) => ({
    protocol: { version: 1, kind: 'status' },
    correlation_id: 'corr-dead-1',
    payload: {
      ...(over.bare === true ? {} : {
        deadLetter: {
          id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
          kind: over.kind ?? 'task', priority: over.priority ?? 'P1', correlationId: 'corr-dead-1',
          reason: over.reason ?? 'exhausted', deadLetteredAt: 1_000,
          attempts: Array.from({ length: over.attempts ?? 2 }, (_, i) => ({
            attempt: i + 1, transport: 'fake-transport', outcome: 'retryable', at: 900 - i,
          })),
        },
      }),
      payloadDropped: over.payloadDropped ?? false,
      envelope: over.withPayload === false || over.bare === true ? null : {
        id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
        kind: over.kind ?? 'task', priority: over.priority ?? 'P1',
        body: over.envelopeBody ?? { kind: 'work', text: 'fake lost work' },
        correlationId: 'corr-dead-1', ttlMs: 3_600_000,
      },
    },
  });
  const postLetter = (options: BusWorkMineOptions, id: string, body: unknown,
    extra: Partial<BusEnvelope> = {}) => {
    const posted = appendBusInbox({ id, from: 'bus-router', to: 'bus.dead-letter',
      priority: 'P1', ttl: 120_000, body: body as BusEnvelope['body'], ...extra },
      { root: options.root, now: options.now });
    expect(posted.status).toBe('posted');
  };

  it('lists dead-letter reports whose original mail was addressed to the agent', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    // Two reports for atlas (one alias-addressed), one for someone else, one
    // unparseable, one the agent sent itself to its own channel — the last
    // lists too, as the agent's own provably undelivered send.
    postLetter(options, 'dl-p0', deadLetterBody({ to: 'agent:atlas', reason: 'no-route', priority: 'P0', attempts: 0 }), { priority: 'P0' });
    postLetter(options, 'dl-alias', deadLetterBody({ id: 'orig-2', to: 'atlas-alias', kind: 'review' }));
    postLetter(options, 'dl-other', deadLetterBody({ id: 'orig-3', to: 'agent:ghost' }));
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));
    postLetter(options, 'dl-self', deadLetterBody({ id: 'orig-5', from: 'agent:atlas', to: 'group:eng:general' }));
    createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['atlas'] }, options);

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(result.deadLetters).toMatchObject({ matched: 3, truncated: false });
    // Claim order: the P0 letter first, then cursor order.
    expect(result.deadLetters.items.map(item => item.id)).toEqual(['dl-p0', 'dl-alias', 'dl-self']);
    expect(result.deadLetters.items[0]).toMatchObject({
      direction: 'addressed',
      originalId: 'orig-env-1', to: 'agent:atlas', from: 'agent:nova', fromAgent: 'nova',
      kind: 'task', reason: 'no-route', attempts: 0, priority: 'P0', payloadDropped: false });
    expect(result.deadLetters.items[0]!.summary).toContain('dead letter no-route');
    expect(result.deadLetters.items[0]!.summary).toContain('agent:nova → agent:atlas');
    expect(result.deadLetters.items[0]!.summary).toContain('original orig-env-1');
    expect(result.deadLetters.items[1]).toMatchObject({ id: 'dl-alias', direction: 'addressed',
      originalId: 'orig-2', to: 'atlas-alias', kind: 'review', attempts: 2 });
    // The agent's own failed channel post: the addressed rule's self-post
    // exclusion keeps it out of inbound, but the sent side provably names
    // the agent as the original sender, so it lists as `sent`.
    expect(result.deadLetters.items[2]).toMatchObject({ id: 'dl-self', direction: 'sent',
      originalId: 'orig-5', to: 'group:eng:general', from: 'agent:atlas', fromAgent: 'atlas' });
    for (const item of result.deadLetters.items) {
      expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.parse(item.ts));
    }
    const rendered = formatBusWorkMine(result);
    expect(rendered.some(line => line.startsWith('dead-letters=3 shown=3'))).toBe(true);
    expect(rendered.some(line => line.includes('[P0 dead-letter id=dl-p0 dir=addressed from agent:nova to agent:atlas]')
      && line.includes('dead letter no-route') && line.includes('expires='))).toBe(true);
    expect(rendered.some(line => line.includes('id=dl-self dir=sent from agent:atlas to group:eng:general]'))).toBe(true);
    // The alias ref sees the same reports under its own labels.
    const aliased = readBusWorkMine('atlas-alias', options);
    expect(aliased.status).toBe('ok');
    if (aliased.status !== 'ok' || aliased.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(aliased.deadLetters.matched).toBe(3);
    // ghost's own digest never sees atlas's lost mail — inbound or outbound.
    const other = readBusWorkMine('ghost', options);
    expect(other.status).toBe('ok');
    if (other.status !== 'ok' || other.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(other.deadLetters.matched).toBe(1);
    expect(other.deadLetters.items[0]).toMatchObject({ id: 'dl-other', direction: 'addressed', to: 'agent:ghost' });
  });

  it('keeps a payload-dropped letter on its summary facts and filters honestly', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    postLetter(options, 'dl-drop', deadLetterBody({ payloadDropped: true, withPayload: false }));
    postLetter(options, 'dl-keep', deadLetterBody({ id: 'orig-keep' }));

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(result.deadLetters.matched).toBe(2);
    const dropped = result.deadLetters.items.find(item => item.id === 'dl-drop')!;
    expect(dropped).toMatchObject({ payloadDropped: true, originalId: 'orig-env-1',
      to: 'agent:atlas', kind: 'task', attempts: 2 });
    expect(dropped.summary).toContain('payload dropped');

    // --id matches the letter's own wire id or the original's.
    for (const [id, expected] of [['dl-keep', ['dl-keep']], ['orig-env-1', ['dl-drop']]] as const) {
      const filtered = readBusWorkMine('atlas', { ...options, id });
      expect(filtered.status).toBe('ok');
      if (filtered.status !== 'ok' || filtered.deadLetters.status !== 'ok') throw new Error('unreachable');
      expect(filtered.deadLetters.items.map(item => item.id)).toEqual(expected);
    }
    // --body-kind keeps the original transport kind; --priority the letter's band.
    const byKind = readBusWorkMine('atlas', { ...options, bodyKind: 'task' });
    expect(byKind.status).toBe('ok');
    if (byKind.status !== 'ok' || byKind.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byKind.deadLetters.matched).toBe(2);
    const byPriority = readBusWorkMine('atlas', { ...options, priority: 'P0' });
    expect(byPriority.status).toBe('ok');
    if (byPriority.status !== 'ok' || byPriority.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byPriority.deadLetters.matched).toBe(0);
    // --from/--exclude-from match the ORIGINAL sender; --contains the report text.
    const byFrom = readBusWorkMine('atlas', { ...options, from: 'nova' });
    expect(byFrom.status).toBe('ok');
    if (byFrom.status !== 'ok' || byFrom.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byFrom.deadLetters.matched).toBe(2);
    const byExclude = readBusWorkMine('atlas', { ...options, excludeFrom: 'nova' });
    expect(byExclude.status).toBe('ok');
    if (byExclude.status !== 'ok' || byExclude.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byExclude.deadLetters.matched).toBe(0);
    // --with pairs the ORIGINAL routing labels the same way the sender
    // filters read them: both letters' originals run nova→atlas, so the
    // peer keeps them and any other peer drops them — a letter naming no
    // provable original sender never lists.
    const byWith = readBusWorkMine('atlas', { ...options, with: 'nova' });
    expect(byWith.status).toBe('ok');
    if (byWith.status !== 'ok' || byWith.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byWith.deadLetters.matched).toBe(2);
    const byWithOther = readBusWorkMine('atlas', { ...options, with: 'ghost' });
    expect(byWithOther.status).toBe('ok');
    if (byWithOther.status !== 'ok' || byWithOther.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byWithOther.deadLetters.matched).toBe(0);
    // --contains matches the report facts — never the parties or original
    // id, which keep their own filters.
    const byContains = readBusWorkMine('atlas', { ...options, contains: 'payload dropped' });
    expect(byContains.status).toBe('ok');
    if (byContains.status !== 'ok' || byContains.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byContains.deadLetters.items.map(item => item.id)).toEqual(['dl-drop']);
    const byLabel = readBusWorkMine('atlas', { ...options, contains: 'nova' });
    expect(byLabel.status).toBe('ok');
    if (byLabel.status !== 'ok' || byLabel.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byLabel.deadLetters.matched).toBe(0);
    // The citation filters read the retained ORIGINAL body the same joins
    // `dead-letters` applies — these letters' retained bodies are the
    // default `{kind:'work'}` record carrying no job, thread, reply or
    // outcome field, so every one of them stays out, like `next` under
    // --job.
    for (const extra of [{ job: 'RQ-X' }, { thread: 't-1' }, { result: 'failed' as const },
        { inReplyTo: 'env-1' }] as const) {
      const filtered = readBusWorkMine('atlas', { ...options, ...extra });
      expect(filtered.status).toBe('ok');
      if (filtered.status !== 'ok' || filtered.deadLetters.status !== 'ok') throw new Error('unreachable');
      expect(filtered.deadLetters).toMatchObject({ matched: 0, items: [] });
    }
  });

  it('filters dead-letter reports by the retained ORIGINAL body\'s job, thread, reply and result citations', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    // Letters whose ORIGINAL mail named atlas, retained bodies carrying
    // each citation kind the deadLetters section now joins on.
    postLetter(options, 'dl-job', deadLetterBody({ id: 'orig-job',
      envelopeBody: { kind: 'work.post', jobId: 'RQ-DL-1', text: 'lost announcement' } }));
    postLetter(options, 'dl-thread', deadLetterBody({ id: 'orig-thread',
      envelopeBody: { kind: 'note', thread: 'ops-alerts', text: 'lost note' } }));
    postLetter(options, 'dl-reply', deadLetterBody({ id: 'orig-reply',
      envelopeBody: { kind: 'note', inReplyTo: 'env-parent-1', thread: 'ops-alerts', text: 'lost reply' } }));
    postLetter(options, 'dl-failed', deadLetterBody({ id: 'orig-failed',
      envelopeBody: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-DL-2' } }));
    // No provable citation — a keyless retained body, a dropped payload
    // and a body the report cannot parse all stay out of every match.
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter(options, 'dl-dropped', deadLetterBody({ id: 'orig-dropped',
      payloadDropped: true, withPayload: false }));
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const deadIds = (extra: { job?: string; thread?: string; inReplyTo?: string;
        result?: 'reserved' | 'admitted' | 'complete' | 'failed'; from?: string }) => {
      const result = readBusWorkMine('atlas', { ...options, ...extra });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok' || result.deadLetters.status !== 'ok') throw new Error('unreachable');
      return result.deadLetters.items.map(item => item.id);
    };
    // Each filter keeps only the letters whose retained ORIGINAL body
    // carries that citation — the same joins `dead-letters` applies.
    expect(deadIds({ job: 'RQ-DL-1' })).toEqual(['dl-job']);
    expect(deadIds({ job: 'RQ-DL-2' })).toEqual(['dl-failed']);
    expect(deadIds({ thread: 'ops-alerts' })).toEqual(['dl-thread', 'dl-reply']);
    expect(deadIds({ inReplyTo: 'env-parent-1' })).toEqual(['dl-reply']);
    expect(deadIds({ result: 'failed' })).toEqual(['dl-failed']);
    expect(deadIds({ result: 'complete' })).toEqual([]);
    // The citation filters compose with each other and with the report
    // filters — dl-reply is the only letter carrying both labels.
    expect(deadIds({ thread: 'ops-alerts', inReplyTo: 'env-parent-1' })).toEqual(['dl-reply']);
    expect(deadIds({ result: 'failed', from: 'nova' })).toEqual(['dl-failed']);
    expect(deadIds({ result: 'failed', from: 'atlas' })).toEqual([]);
  });

  it('lists pending context-reply spool records addressed to the agent', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    const spoolDir = defaultContextReplySpoolDir(options.root);
    const reply = (id: string, to: string, changes: Partial<BusEnvelope> = {}): BusEnvelope =>
      ({ id, from: 'agent:nova', to, priority: 'P2', ttl: 60_000,
        body: { kind: 'note', text: `context reply ${id} landed` }, ...changes });
    const spool = (value: BusEnvelope, preparedAt = options.now!(), exitCode = 0) =>
      expect(savePendingContextReply(spoolDir,
        { reply: value, preparedAt, workerExit: { status: 'returned', exitCode } })).toBe('saved');
    // Two replies for atlas, one for someone else.
    spool(reply('cr-p0', 'agent:atlas', { priority: 'P0' }));
    spool(reply('cr-alias', 'agent:atlas', { priority: 'P1' }));
    spool(reply('cr-other', 'agent:ghost'));

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(result.contextReplies.source).toBe('available');
    expect(result.contextReplies).toMatchObject({ matched: 2, truncated: false, corrupt: 0 });
    // Claim order: the P0 reply first, then preparedAt order.
    expect(result.contextReplies.items.map(item => item.id)).toEqual(['cr-p0', 'cr-alias']);
    expect(result.contextReplies.items[0]).toMatchObject({
      to: 'agent:atlas', from: 'agent:nova', fromAgent: 'nova', priority: 'P0', workerExitCode: 0,
      act: 'context-drain' });
    expect(result.contextReplies.items[0]!.summary).toContain('cr-p0');
    for (const item of result.contextReplies.items) {
      expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.parse(item.ts));
    }
    const rendered = formatBusWorkMine(result);
    expect(rendered.some(line => line.startsWith('context-replies=2 shown=2'))).toBe(true);
    expect(rendered.some(line => line.includes('[P0 reply id=cr-p0 from agent:nova to agent:atlas]')
      && line.includes('cr-p0') && line.includes('exit=0') && line.includes('act=context-drain'))).toBe(true);
    // ghost's own digest sees only its own spooled reply, never atlas's.
    const other = readBusWorkMine('ghost', options);
    expect(other.status).toBe('ok');
    if (other.status !== 'ok' || other.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(other.contextReplies).toMatchObject({ matched: 1, corrupt: 0 });
    expect(other.contextReplies.items[0]).toMatchObject({ id: 'cr-other', to: 'agent:ghost' });
  });

  it('reports a verified-missing spool as ok zeros and an unsafe one as unavailable', () => {
    const options = setup(Date.now());
    register(options, 'atlas');
    // No context-replies directory under the fleet root: verified-missing.
    const missing = readBusWorkMine('atlas', options);
    expect(missing.status).toBe('ok');
    if (missing.status !== 'ok' || missing.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(missing.contextReplies).toEqual({ status: 'ok', source: 'missing', matched: 0,
      items: [], truncated: false, corrupt: 0 });
    // A spool path that is not a private directory is unsafe -> unavailable.
    mkdirSync(options.root!, { recursive: true, mode: 0o700 });
    writeFileSync(defaultContextReplySpoolDir(options.root), 'not a directory', { mode: 0o600 });
    const unsafe = readBusWorkMine('atlas', options);
    expect(unsafe.status).toBe('ok');
    if (unsafe.status !== 'ok') throw new Error('unreachable');
    expect(unsafe.contextReplies.status).toBe('unavailable');
  });

  it('filters context replies and counts corrupt records honestly', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    const spoolDir = defaultContextReplySpoolDir(options.root);
    const reply = (id: string, changes: Partial<BusEnvelope> = {}): BusEnvelope =>
      ({ id, from: 'agent:nova', to: 'agent:atlas', priority: 'P2', ttl: 60_000,
        body: { kind: 'note', text: `context reply ${id} landed` }, ...changes });
    const spool = (value: BusEnvelope, preparedAt = options.now!()) =>
      expect(savePendingContextReply(spoolDir,
        { reply: value, preparedAt, workerExit: { status: 'returned', exitCode: 0 } })).toBe('saved');
    spool(reply('cr-a'));
    spool(reply('cr-b', { priority: 'P0' }));
    // A record-pattern file that fails the strict parse counts as corrupt.
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(spoolDir, `reply-${'a'.repeat(32)}.json`), 'not json', { mode: 0o600 });

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok' || all.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(all.contextReplies).toMatchObject({ matched: 2, corrupt: 1 });

    // --priority keeps only that band; --id the exact wire id; --contains the reply text.
    const byPriority = readBusWorkMine('atlas', { ...options, priority: 'P0' });
    expect(byPriority.status).toBe('ok');
    if (byPriority.status !== 'ok' || byPriority.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(byPriority.contextReplies.items.map(item => item.id)).toEqual(['cr-b']);
    const byId = readBusWorkMine('atlas', { ...options, id: 'cr-a' });
    expect(byId.status).toBe('ok');
    if (byId.status !== 'ok' || byId.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(byId.contextReplies.items.map(item => item.id)).toEqual(['cr-a']);
    const byContains = readBusWorkMine('atlas', { ...options, contains: 'cr-b' });
    expect(byContains.status).toBe('ok');
    if (byContains.status !== 'ok' || byContains.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(byContains.contextReplies.items.map(item => item.id)).toEqual(['cr-b']);
    // --since/--before bound on preparedAt — the reply's only honest timestamp.
    const future = readBusWorkMine('atlas', { ...options, since: options.now!() + 1 });
    expect(future.status).toBe('ok');
    if (future.status !== 'ok' || future.contextReplies.status !== 'ok') throw new Error('unreachable');
    expect(future.contextReplies).toMatchObject({ matched: 0, items: [] });
  });

  it('lists the agent\'s own undelivered sends as sent dead letters', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['atlas', 'nova'] }, options);
    // One addressed letter, then the agent's own failed sends: a DM, a
    // self-mail (addressed wins), an alias-stamped send, a send whose
    // summary kept no recipient, a send to a peer --with does not name, a
    // failed channel post, and a letter between two other agents.
    postLetter(options, 'dl-in-nova', deadLetterBody({ id: 'orig-in', from: 'agent:nova', to: 'agent:atlas' }));
    postLetter(options, 'dl-sent-dm', deadLetterBody({ id: 'orig-sdm', from: 'agent:atlas', to: 'agent:nova', reason: 'expired' }));
    postLetter(options, 'dl-self-mail', deadLetterBody({ id: 'orig-self', from: 'agent:atlas', to: 'agent:atlas' }));
    postLetter(options, 'dl-sent-alias', deadLetterBody({ id: 'orig-sal', from: 'atlas-alias', to: 'agent:ghost' }));
    postLetter(options, 'dl-sent-noto', deadLetterBody({ id: 'orig-snt', from: 'agent:atlas', to: '' }));
    postLetter(options, 'dl-sent-ghost', deadLetterBody({ id: 'orig-sgh', from: 'agent:atlas', to: 'agent:ghost' }));
    postLetter(options, 'dl-sent-chan', deadLetterBody({ id: 'orig-scn', from: 'agent:atlas', to: 'group:eng:general' }));
    postLetter(options, 'dl-foreign', deadLetterBody({ id: 'orig-frn', from: 'agent:nova', to: 'agent:ghost' }));

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(result.deadLetters.items.map(item => item.id)).toEqual(
      ['dl-in-nova', 'dl-sent-dm', 'dl-self-mail', 'dl-sent-alias', 'dl-sent-noto', 'dl-sent-ghost', 'dl-sent-chan']);
    const byId = new Map(result.deadLetters.items.map(item => [item.id, item]));
    expect(byId.get('dl-in-nova')).toMatchObject({ direction: 'addressed', to: 'agent:atlas' });
    expect(byId.get('dl-sent-dm')).toMatchObject({ direction: 'sent', to: 'agent:nova',
      from: 'agent:atlas', fromAgent: 'atlas', reason: 'expired' });
    // Self-mail satisfies both rules; the addressed side wins so the item
    // keeps the meaning it had before sends listed.
    expect(byId.get('dl-self-mail')).toMatchObject({ direction: 'addressed', to: 'agent:atlas' });
    // An alias-stamped sender still resolves to the same identity.
    expect(byId.get('dl-sent-alias')).toMatchObject({ direction: 'sent',
      from: 'atlas-alias', fromAgent: 'atlas' });
    // A sent report whose summary kept no recipient still lists — the send
    // itself is the provable fact — with `to` honestly null.
    expect(byId.get('dl-sent-noto')).toMatchObject({ direction: 'sent', to: null });
    expect(byId.get('dl-sent-ghost')).toMatchObject({ direction: 'sent', to: 'agent:ghost' });
    expect(byId.get('dl-sent-chan')).toMatchObject({ direction: 'sent', to: 'group:eng:general' });
    const rendered = formatBusWorkMine(result);
    expect(rendered.some(line => line.includes('id=dl-sent-noto dir=sent') && line.includes('to unknown]'))).toBe(true);
    expect(rendered.some(line => line.includes('id=dl-sent-chan dir=sent from agent:atlas to group:eng:general]'))).toBe(true);

    // --with pairs the ORIGINAL endpoints either direction: the addressed
    // nova→atlas letter and the sent atlas→nova DM both pair with nova;
    // self-mail, other-peer sends, the recipient-less send and the channel
    // post name no agent↔peer exchange and stay out.
    const byWith = readBusWorkMine('atlas', { ...options, with: 'nova' });
    expect(byWith.status).toBe('ok');
    if (byWith.status !== 'ok' || byWith.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byWith.deadLetters.items.map(item => item.id)).toEqual(['dl-in-nova', 'dl-sent-dm']);

    // --channel keeps reports whose ORIGINAL recipient carries the room
    // prefix — the failed channel post — while sent DMs never match.
    const byChannel = readBusWorkMine('atlas', { ...options, channel: 'eng' });
    expect(byChannel.status).toBe('ok');
    if (byChannel.status !== 'ok' || byChannel.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byChannel.deadLetters.items.map(item => item.id)).toEqual(['dl-sent-chan']);
    const byOtherChannel = readBusWorkMine('atlas', { ...options, channel: 'ops' });
    expect(byOtherChannel.status).toBe('ok');
    if (byOtherChannel.status !== 'ok' || byOtherChannel.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byOtherChannel.deadLetters.matched).toBe(0);

    // --from/--exclude-from read the ORIGINAL sender: every letter the
    // agent sent matches --from atlas (alias-stamped included) and drops
    // under --exclude-from atlas, while the addressed letter follows its
    // own sender the same way.
    const byFrom = readBusWorkMine('atlas', { ...options, from: 'atlas' });
    expect(byFrom.status).toBe('ok');
    if (byFrom.status !== 'ok' || byFrom.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byFrom.deadLetters.items.map(item => item.id)).toEqual(
      ['dl-sent-dm', 'dl-self-mail', 'dl-sent-alias', 'dl-sent-noto', 'dl-sent-ghost', 'dl-sent-chan']);
    // An alias ref resolves to the same identity, so it keeps every label
    // the identity sent under — the alias-stamped letter included.
    const byAliasFrom = readBusWorkMine('atlas', { ...options, from: 'atlas-alias' });
    expect(byAliasFrom.status).toBe('ok');
    if (byAliasFrom.status !== 'ok' || byAliasFrom.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byAliasFrom.deadLetters.items.map(item => item.id)).toEqual(
      ['dl-sent-dm', 'dl-self-mail', 'dl-sent-alias', 'dl-sent-noto', 'dl-sent-ghost', 'dl-sent-chan']);
    const byExclude = readBusWorkMine('atlas', { ...options, excludeFrom: 'atlas' });
    expect(byExclude.status).toBe('ok');
    if (byExclude.status !== 'ok' || byExclude.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(byExclude.deadLetters.items.map(item => item.id)).toEqual(['dl-in-nova']);

    // An unregistered ref keeps exact-label matching on the sent side: the
    // letter 'wanderer' sent lists for 'wanderer' alone.
    postLetter(options, 'dl-wanderer', deadLetterBody({ id: 'orig-wan', from: 'wanderer', to: 'agent:ghost' }));
    const wanderer = readBusWorkMine('wanderer', options);
    expect(wanderer.status).toBe('ok');
    if (wanderer.status !== 'ok' || wanderer.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(wanderer.deadLetters.items.map(item => item.id)).toEqual(['dl-wanderer']);
    expect(wanderer.deadLetters.items[0]).toMatchObject({ direction: 'sent', from: 'wanderer',
      fromAgent: null, to: 'agent:ghost' });
    const atlasAfter = readBusWorkMine('atlas', options);
    expect(atlasAfter.status).toBe('ok');
    if (atlasAfter.status !== 'ok' || atlasAfter.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(atlasAfter.deadLetters.matched).toBe(7);
  });

  it('lists conversation threads waiting on the agent and clears them once answered', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // An ask waits on atlas; a plain note and an ask to someone else do not.
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'can you review the feed?',
      thread: 't-review', id: 'ask-1' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'fyi only',
      thread: 't-note', id: 'note-1' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'ghost', text: 'ghost question?',
      id: 'ask-ghost' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.threads).toMatchObject({ status: 'ok', source: 'available', matched: 1,
      truncated: false, skipped: 0 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items).toHaveLength(1);
    const item = result.threads.items[0]!;
    expect(item).toMatchObject({ id: 't-review', messageId: 'ask-1', kind: 'ask',
      waitingOn: 'atlas', from: 'nova', fromAgent: 'nova', messageCount: 1 });
    expect(item.subject).toContain('can you review the feed?');
    expect(item.waitingMs).toBe(0);
    expect(item.lastAt).toBe(new Date(options.clock.now).toISOString());
    // The human line cites the same wait.
    expect(formatBusWorkMine(result).join('\n')).toContain('waiting=');

    // The sender does not owe itself the answer.
    const sender = readBusWorkMine('nova', options);
    if (sender.status !== 'ok' || sender.threads.status !== 'ok') throw new Error('unreachable');
    expect(sender.threads.matched).toBe(0);

    // Answering in the same thread clears the wait. The clock advances so the
    // reply sorts after the ask (same-instant messages order by envelope id).
    options.clock.now += 60_000;
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'reviewed, looks good',
      thread: 't-review', id: 'ans-1' }, options)).toMatchObject({ status: 'posted' });
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.threads.status !== 'ok') throw new Error('unreachable');
    expect(after.threads).toMatchObject({ matched: 0, items: [] });
  });

  it('lists channel waits for members minus the author, and handoffs as waiting threads', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'grok', provider: 'local', model: null } }, options);
    // eng: atlas + nova. ops: nova only.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'nova' }, options).status).toBe('created');

    const post = (id: string, from: string, to: string, text: string) => {
      const posted = appendBusInbox({ id, from, to, priority: 'P2', ttl: 120_000,
        body: { kind: 'note', text } }, { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };
    post('ch-ask', 'agent:ghost', 'group:eng:general', 'can someone check the deploy?');
    post('ch-self', 'agent:atlas', 'group:eng:general', 'eng question for the room?');
    post('ops-ask', 'agent:ghost', 'group:ops:general', 'ops question?');
    // A handoff waits too — kind handoff in the same thread projection.
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-T-1',
      prompt: 'take this', id: 'ho-wait' }, options)).toMatchObject({ status: 'posted' });

    const atlas = readBusWorkMine('atlas', options);
    if (atlas.status !== 'ok' || atlas.threads.status !== 'ok') throw new Error('unreachable');
    // The eng ask and the handoff; atlas's own eng post and the ops channel stay out.
    expect(atlas.threads.matched).toBe(2);
    const byMessage = new Map(atlas.threads.items.map(item => [item.messageId, item]));
    expect(byMessage.get('ch-ask')).toMatchObject({ kind: 'ask', waitingOn: 'group:eng:general',
      from: 'ghost', fromAgent: 'ghost' });
    expect(byMessage.get('ho-wait')).toMatchObject({ kind: 'handoff', waitingOn: 'atlas',
      from: 'nova', fromAgent: 'nova' });
    expect(byMessage.has('ch-self')).toBe(false);
    expect(byMessage.has('ops-ask')).toBe(false);

    const nova = readBusWorkMine('nova', options);
    if (nova.status !== 'ok' || nova.threads.status !== 'ok') throw new Error('unreachable');
    // nova is in eng and ops: both eng asks (including atlas's own), the ops
    // ask — but not the handoff nova itself sent.
    expect(nova.threads.matched).toBe(3);
    const novaIds = nova.threads.items.map(item => item.messageId);
    expect(novaIds).toEqual(expect.arrayContaining(['ch-ask', 'ch-self', 'ops-ask']));
    expect(novaIds).not.toContain('ho-wait');
  });

  it('narrows threads to literal labels when the registry is unreadable', async () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'nova',
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options).status).toBe('created');

    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'direct question?', id: 'ask-direct' }, options);
    // Alias-addressed mail keeps the literal alias label only via a raw post —
    // sendDirectMessage normalizes every recipient to agent:<handle>.
    const aliasPost = appendBusInbox({ id: 'ask-alias', from: 'agent:nova', to: 'atlas-alias',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'alias question?' } },
      { root: options.root, now: options.now });
    expect(aliasPost.status).toBe('posted');

    // Both labels resolve to atlas's identity.
    const full = readBusWorkMine('atlas', options);
    if (full.status !== 'ok' || full.threads.status !== 'ok') throw new Error('unreachable');
    expect(full.threads.matched).toBe(2);

    // An unreadable registry narrows to the literal label, never widens.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.threads.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.threads.matched).toBe(1);
    expect(narrowed.threads.items[0]).toMatchObject({ messageId: 'ask-direct', fromAgent: null });
  });

  it('matches waiting threads by literal label for an unregistered agent', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    const posted = appendBusInbox({ id: 'ask-ghost', from: 'agent:nova', to: 'agent:ghost',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'ghost question?' } },
      { root: options.root, now: options.now });
    expect(posted.status).toBe('posted');

    const ghost = readBusWorkMine('ghost', options);
    expect(ghost.status).toBe('ok');
    if (ghost.status !== 'ok' || ghost.threads.status !== 'ok') throw new Error('unreachable');
    expect(ghost.threads.matched).toBe(1);
    expect(ghost.threads.items[0]).toMatchObject({ messageId: 'ask-ghost', kind: 'ask',
      waitingOn: 'ghost', from: 'nova', fromAgent: 'nova' });
    // A registered agent the wait is not on never sees it.
    const atlas = readBusWorkMine('atlas', options);
    if (atlas.status !== 'ok' || atlas.threads.status !== 'ok') throw new Error('unreachable');
    expect(atlas.threads.matched).toBe(0);
  });

  it('reports threads empty on a missing store and unavailable on an unreadable one', async () => {
    const options = setup();
    register(options, 'atlas');
    // No bus store at all: a verified-empty ok, never unknown.
    const empty = readBusWorkMine('atlas', options);
    expect(empty.status).toBe('ok');
    if (empty.status !== 'ok') throw new Error('unreachable');
    expect(empty.threads).toMatchObject({ status: 'ok', source: 'missing', matched: 0,
      items: [], truncated: false, skipped: 0 });
    expect(empty.blocked).toMatchObject({ status: 'ok', source: 'missing', matched: 0,
      items: [], truncated: false, skipped: 0 });

    // A poisoned store is unknown, never an empty list.
    postClaimable(options, 'w-1');
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });
    const down = readBusWorkMine('atlas', options);
    expect(down.status).toBe('ok');
    if (down.status !== 'ok') throw new Error('unreachable');
    expect(down.threads).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(down.awaiting).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
    expect(down.blocked).toEqual({ status: 'unavailable', reason: 'Bus store is not readable.' });
  });

  it('lists conversations the agent is waiting on and clears them once answered', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // atlas's ask waits on nova; a plain note and nova's own ask do not count.
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'can you check the feed?',
      thread: 't-out', id: 'out-ask' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'fyi only',
      thread: 't-note', id: 'out-note' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'ghost', text: 'ghost question?',
      id: 'ask-ghost' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting).toMatchObject({ status: 'ok', source: 'available', matched: 1,
      truncated: false, skipped: 0 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    const item = result.awaiting.items[0]!;
    expect(item).toMatchObject({ id: 't-out', messageId: 'out-ask', kind: 'ask',
      waitingOn: 'nova', waitingOnAgent: 'nova', from: 'atlas', fromAgent: 'atlas',
      messageCount: 1 });
    expect(item.subject).toContain('can you check the feed?');
    expect(item.waitingMs).toBe(0);
    expect(item.lastAt).toBe(new Date(options.clock.now).toISOString());
    expect(formatBusWorkMine(result).join('\n')).toContain('awaiting=1');

    // The recipient sees the mirror: the same thread waits on atlas for nova,
    // and atlas's own note and nova's ghost ask stay out of both directions.
    const recipient = readBusWorkMine('nova', options);
    if (recipient.status !== 'ok' || recipient.threads.status !== 'ok' ||
        recipient.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(recipient.threads.matched).toBe(1);
    expect(recipient.threads.items[0]).toMatchObject({ messageId: 'out-ask', waitingOn: 'nova' });
    expect(recipient.awaiting.matched).toBe(1);
    expect(recipient.awaiting.items[0]).toMatchObject({ messageId: 'ask-ghost',
      waitingOn: 'ghost', waitingOnAgent: 'ghost' });

    // Answering in the same thread clears the wait for both sides.
    options.clock.now += 60_000;
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'checked, looks good',
      thread: 't-out', id: 'out-ans' }, options)).toMatchObject({ status: 'posted' });
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(after.awaiting).toMatchObject({ matched: 0, items: [] });
    const recipientAfter = readBusWorkMine('nova', options);
    if (recipientAfter.status !== 'ok' || recipientAfter.threads.status !== 'ok') throw new Error('unreachable');
    expect(recipientAfter.threads.matched).toBe(0);
  });

  it('keeps an unanswered ask waiting when the asker posts a follow-up in the thread', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'can you check the feed?',
      thread: 't-out', id: 'out-ask' }, options)).toMatchObject({ status: 'posted' });
    options.clock.now += 60_000;
    // The asker's own status note is not an answer: the wait still names
    // nova and cites the ask's envelope and subject, not the follow-up's.
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'still waiting on this',
      thread: 't-out', id: 'out-nudge' }, options)).toMatchObject({ status: 'posted' });

    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting).toMatchObject({ matched: 1 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items[0]).toMatchObject({ id: 't-out', messageId: 'out-ask', kind: 'ask',
      waitingOn: 'nova', waitingOnAgent: 'nova', from: 'atlas', messageCount: 2 });
    expect(result.awaiting.items[0]!.subject).toContain('can you check the feed?');

    // The recipient's mirror names the same unanswered ask.
    const recipient = readBusWorkMine('nova', options);
    if (recipient.status !== 'ok' || recipient.threads.status !== 'ok') throw new Error('unreachable');
    expect(recipient.threads.matched).toBe(1);
    expect(recipient.threads.items[0]).toMatchObject({ messageId: 'out-ask', kind: 'ask',
      waitingOn: 'nova', from: 'atlas' });

    // nova's answer still clears the wait for both sides.
    options.clock.now += 60_000;
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'checked, looks good',
      thread: 't-out', id: 'out-ans' }, options)).toMatchObject({ status: 'posted' });
    const after = readBusWorkMine('atlas', options);
    if (after.status !== 'ok' || after.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(after.awaiting).toMatchObject({ matched: 0, items: [] });
  });

  it('lists sent handoffs and channel asks as awaiting, minus waits on itself', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'grok', provider: 'local', model: null } }, options);
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');

    // A sent handoff waits on its assignee; a channel ask waits on the room.
    expect(await sendHandoff({ from: 'atlas', to: 'nova', taskId: 'RQ-T-9',
      prompt: 'take this', id: 'ho-out' }, options)).toMatchObject({ status: 'posted' });
    const post = appendBusInbox({ id: 'ch-out', from: 'agent:atlas', to: 'group:eng:general',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'eng question for the room?' } },
      { root: options.root, now: options.now });
    expect(post.status).toBe('posted');
    // atlas cannot wait on itself: a self-addressed ask never counts.
    const selfPost = appendBusInbox({ id: 'self-out', from: 'agent:atlas', to: 'agent:atlas',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'note to self?' } },
      { root: options.root, now: options.now });
    expect(selfPost.status).toBe('posted');

    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.matched).toBe(2);
    const byMessage = new Map(result.awaiting.items.map(item => [item.messageId, item]));
    expect(byMessage.get('ho-out')).toMatchObject({ kind: 'handoff', waitingOn: 'nova',
      waitingOnAgent: 'nova', from: 'atlas' });
    expect(byMessage.get('ch-out')).toMatchObject({ kind: 'ask', waitingOn: 'group:eng:general',
      waitingOnAgent: null, from: 'atlas' });
    expect(byMessage.has('self-out')).toBe(false);
    // The sent handoff also shows in the receivable handoffs of its assignee,
    // while atlas's awaiting section never lists inbound waits.
    const nova = readBusWorkMine('nova', options);
    if (nova.status !== 'ok' || nova.awaiting.status !== 'ok' || nova.threads.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(nova.awaiting.matched).toBe(0);
    expect(nova.threads.matched).toBe(2);
  });

  it('narrows awaiting to literal labels when the registry is unreadable', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova',
      runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'alias-side question?',
      id: 'out-alias' }, options)).toMatchObject({ status: 'posted' });

    const full = readBusWorkMine('atlas', options);
    if (full.status !== 'ok' || full.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(full.awaiting.matched).toBe(1);
    expect(full.awaiting.items[0]).toMatchObject({ waitingOn: 'nova', waitingOnAgent: 'nova' });

    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.awaiting.matched).toBe(1);
    expect(narrowed.awaiting.items[0]).toMatchObject({ messageId: 'out-alias',
      waitingOnAgent: null, fromAgent: null });
  });

  it('lists blocked threads the agent is a party to, longest-standing first', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'grok', provider: 'local', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>) => {
      const posted = appendBusInbox({ id, from, to, priority: 'P2', ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };
    // Two blocked threads atlas is a party to — one it reported itself — plus
    // one between agents atlas never touched, an answered thread and a done one.
    post('blk-old', 'agent:atlas', 'agent:nova',
      { kind: 'blocker', text: 'deploy blocked on creds', thread: 't-old' });
    options.clock.now += 60_000;
    post('blk-new', 'agent:nova', 'agent:atlas',
      { kind: 'blocker', text: 'review blocked on access', thread: 't-new' });
    post('blk-other', 'agent:nova', 'agent:ghost',
      { kind: 'blocker', text: 'ghost-side block', thread: 't-other' });
    post('ask-1', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'still open?', thread: 't-ask' });
    post('ans-1', 'agent:atlas', 'agent:nova', { kind: 'note', text: 'yes', thread: 't-ask' });
    post('done-1', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'shipped it', status: 'done', thread: 't-done' });

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.blocked).toMatchObject({ status: 'ok', source: 'available', matched: 2,
      truncated: false, skipped: 0 });
    if (result.blocked.status !== 'ok') throw new Error('unreachable');
    // Longest-standing first: the block atlas reported an hour ago leads, and
    // the block it reported itself still lists — the thread stays pending.
    expect(result.blocked.items.map(item => item.id)).toEqual(['t-old', 't-new']);
    const old = result.blocked.items[0]!;
    expect(old).toMatchObject({ messageId: 'blk-old', kind: 'blocker', from: 'atlas',
      fromAgent: 'atlas', to: 'nova', messageCount: 1 });
    expect(old.subject).toContain('deploy blocked on creds');
    expect(old.blockedMs).toBe(60_000);
    expect(old.lastAt).toBe(new Date(1_000).toISOString());
    const fresh = result.blocked.items[1]!;
    expect(fresh).toMatchObject({ messageId: 'blk-new', kind: 'blocker', from: 'nova',
      fromAgent: 'nova', to: 'atlas', messageCount: 1 });
    expect(fresh.blockedMs).toBe(0);
    expect(formatBusWorkMine(result).join('\n')).toContain('blocked=2 shown=2');

    // A party to none of atlas's threads sees only its own block.
    const ghost = readBusWorkMine('ghost', options);
    if (ghost.status !== 'ok' || ghost.blocked.status !== 'ok') throw new Error('unreachable');
    expect(ghost.blocked.matched).toBe(1);
    expect(ghost.blocked.items[0]).toMatchObject({ id: 't-other', messageId: 'blk-other' });
    // nova is a party to both atlas threads plus its own other block.
    const nova = readBusWorkMine('nova', options);
    if (nova.status !== 'ok' || nova.blocked.status !== 'ok') throw new Error('unreachable');
    expect(nova.blocked.matched).toBe(3);
  });

  it('lists blocked threads touching channels the agent belongs to', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost', 'ops');
    for (const handle of ['atlas', 'nova', 'ghost', 'ops']) {
      registerAgentIdentity({ handle,
        runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    }
    // eng: atlas + nova. ops: ops only.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'ops' }, options).status).toBe('created');

    const post = (id: string, from: string, to: string, text: string) => {
      const posted = appendBusInbox({ id, from, to, priority: 'P2', ttl: 120_000,
        body: { kind: 'blocker', text, thread: id } }, { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };
    post('blk-eng', 'agent:ghost', 'group:eng:general', 'eng deploy blocked');
    post('blk-ops', 'agent:ghost', 'group:ops:general', 'ops deploy blocked');
    post('blk-self', 'agent:atlas', 'group:eng:general', 'atlas-reported eng block');

    const atlas = readBusWorkMine('atlas', options);
    if (atlas.status !== 'ok' || atlas.blocked.status !== 'ok') throw new Error('unreachable');
    // Both eng-addressed blocks — including atlas's own report — and never ops.
    expect(atlas.blocked.matched).toBe(2);
    expect(atlas.blocked.items.map(item => item.id).sort()).toEqual(['blk-eng', 'blk-self']);
    const nova = readBusWorkMine('nova', options);
    if (nova.status !== 'ok' || nova.blocked.status !== 'ok') throw new Error('unreachable');
    expect(nova.blocked.matched).toBe(2);
    const ops = readBusWorkMine('ops', options);
    if (ops.status !== 'ok' || ops.blocked.status !== 'ok') throw new Error('unreachable');
    expect(ops.blocked.matched).toBe(1);
    expect(ops.blocked.items[0]).toMatchObject({ id: 'blk-ops' });
  });

  it('caps shown blocked threads at twenty with the true total', async () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    for (let i = 0; i < 21; i++) {
      const posted = appendBusInbox({ id: `blk-cap-${i}`, from: 'agent:nova', to: 'agent:atlas',
        priority: 'P2', ttl: 120_000,
        body: { kind: 'blocker', text: `block ${i}`, thread: `t-cap-${i}` } },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    }
    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok' || result.blocked.status !== 'ok') throw new Error('unreachable');
    expect(result.blocked).toMatchObject({ matched: 21, truncated: true, skipped: 0 });
    expect(result.blocked.items).toHaveLength(20);
  });

  it('resolves message-id claims to the live envelope they lease', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    // A claimable work envelope and a plain note — the journal leases any
    // retained receipt, not only claimable work.
    postClaimable(options, 'w-lease', { priority: 'P1' });
    const note = appendBusInbox({ id: 'n-lease', from: 'agent:atlas', to: 'agent:nova',
      priority: 'P2', ttl: 120_000, body: { kind: 'note', text: 'lease me anyway' } },
      { root: options.root, now: options.now });
    expect(note.status).toBe('posted');
    takeWork(options, 'w-lease', 'nova');
    takeWork(options, 'n-lease', 'nova');
    // A scope claim covers a key, not mail, and stays bare.
    claim(options, 'repo:a/b', 'nova', 'test:nova-scope', options.clock.now);

    const result = readBusWorkMine('nova', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const byKey = new Map(result.claims.claims.map(row => [row.key, row]));
    const work = byKey.get('queue:w-lease');
    expect(work).toMatchObject({ origin: 'message', owner: 'nova' });
    const workMessage = work!.message!;
    expect(workMessage).toMatchObject({ status: 'resolved', id: 'w-lease', priority: 'P1',
      to: 'agent:atlas', from: 'agent:nova', fromAgent: 'nova', bodyKind: 'work',
      ts: new Date(options.clock.now).toISOString(),
      expiresAt: new Date(options.clock.now + 120_000).toISOString(),
      pinned: true });
    if (workMessage.status === 'resolved') expect(workMessage.summary).toContain('fake work w-lease');
    const noteClaim = byKey.get('queue:n-lease');
    expect(noteClaim!.message).toMatchObject({ status: 'resolved', id: 'n-lease',
      bodyKind: 'note', from: 'agent:atlas', to: 'agent:nova', pinned: true });
    // Every claim in the digest is nova's; the resource claim carries no message.
    expect(result.claims.claims.every(row => row.owner === 'nova')).toBe(true);
    expect(byKey.get('repo:a/b')!.message).toBeUndefined();

    // The human line names the leased message inline.
    const line = formatBusWorkMine(result).find(text => text.includes('queue:w-lease'))!;
    expect(line).toContain('msg=w-lease work "work: fake work w-lease"');
    expect(line).toContain('from=agent:nova to=agent:atlas');
    expect(line).not.toContain('pinned=');
  });

  it('annotates a claimed feed announcement with the job its body cites', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    await announce(options, 'atlas', 'RQ-L-1', ['queue:RQ-L-1']);
    // The work.post receipt itself is claimable mail: lease it like any message.
    takeWork(options, 'post-RQ-L-1', 'nova');

    const result = readBusWorkMine('nova', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:post-RQ-L-1');
    expect(claim).toMatchObject({ origin: 'message' });
    expect(claim!.message).toMatchObject({ status: 'resolved', id: 'post-RQ-L-1',
      bodyKind: 'work.post', pinned: true,
      job: { jobId: 'RQ-L-1', feed: 'ok', job: { id: 'RQ-L-1', status: 'queued' } } });
    expect(formatBusWorkMine(result).find(text => text.includes('queue:post-RQ-L-1')))
      .toContain('job=RQ-L-1:queued');
  });

  it('reports a claim whose pinned receipt is gone as not-found, never a same-id stand-in', () => {
    const options = setup(Date.now());
    register(options, 'nova');
    postClaimable(options, 'w-ghost-pin');
    // Drift: a live message claim plus a journal row pinning a receipt triple
    // the store never served — the live same-id receipt is a different
    // generation the claim does not cover.
    const fakeToken = 'a'.repeat(64);
    mkdirSync(join(options.root, 'bus-work-claims'), { mode: 0o700 });
    writeFileSync(join(options.root, 'bus-work-claims', 'claims.json'), JSON.stringify([{
      id: 'w-ghost-pin', cursor: 999_999, receivedAt: 1, ttl: 120_000, token: fakeToken,
      owner: 'nova', leaseMs: 60_000, leaseUntil: 60_001, completedAt: null,
    }]), { mode: 0o600 });
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:w-ghost-pin',
      owner: 'nova', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'w-ghost-pin:999999:1', now: options.clock.now }).status).toBe('acquired');

    const result = readBusWorkMine('nova', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:w-ghost-pin');
    expect(claim!.message).toEqual({ status: 'not-found', id: 'w-ghost-pin' });
    expect(formatBusWorkMine(result).find(text => text.includes('queue:w-ghost-pin')))
      .toContain('msg=w-ghost-pin not-found');
  });

  it('resolves by bare id with pinned unknown when the claim journal cannot be read', () => {
    const options = setup(Date.now());
    register(options, 'nova');
    postClaimable(options, 'w-unpinned');
    takeWork(options, 'w-unpinned', 'nova');
    writeFileSync(join(options.root, 'bus-work-claims', 'claims.json'), '{invalid', { mode: 0o600 });

    const result = readBusWorkMine('nova', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:w-unpinned');
    expect(claim!.message).toMatchObject({ status: 'resolved', id: 'w-unpinned', pinned: null });
    expect(formatBusWorkMine(result).find(text => text.includes('queue:w-unpinned')))
      .toContain('pinned=unknown');
  });

  it('marks a coordination claim with no journal row as unpinned drift', () => {
    const options = setup(Date.now());
    register(options, 'nova');
    postClaimable(options, 'w-drift');
    // A message-origin coordination claim whose journal row never landed:
    // resolution falls back to the bare id and says the pin is absent.
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:w-drift',
      owner: 'nova', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'w-drift:1:1', now: options.clock.now }).status).toBe('acquired');

    const result = readBusWorkMine('nova', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:w-drift');
    expect(claim!.message).toMatchObject({ status: 'resolved', id: 'w-drift', pinned: false });
    expect(formatBusWorkMine(result).find(text => text.includes('queue:w-drift')))
      .toContain('pinned=no');
  });

  it('degrades claim-message resolution when the bus store cannot be read', () => {
    const options = setup(Date.now());
    register(options, 'nova');
    postClaimable(options, 'w-blind');
    takeWork(options, 'w-blind', 'nova');
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });

    const result = readBusWorkMine('nova', options);
    if (result.status !== 'ok' || result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:w-blind');
    expect(claim!.message).toEqual({ status: 'unavailable', id: 'w-blind' });
    // An unreadable scan backs no resolution, so claims carries no skipped
    // count — coverage stays unknown rather than a verified zero.
    expect(result.claims).not.toHaveProperty('skipped');
  });

  it('skips a damaged retained row and counts it across the pending sections and claim resolution', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    // rows[0] — the first post — is the row corrupted below.
    postClaimable(options, 'w-damaged');
    postClaimable(options, 'w-keep', { priority: 'P1' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-D-1',
      prompt: 'damaged-row coverage', id: 'ho-damage' }, options)).toMatchObject({ status: 'posted' });
    postLetter(options, 'dl-damage', deadLetterBody({ to: 'agent:atlas' }));
    // atlas holds a live message claim so claims.skipped rides the same scan.
    takeWork(options, 'w-keep', 'atlas');

    // Clean store: every pending section reports the verified zero.
    const clean = readBusWorkMine('atlas', options);
    expect(clean.status).toBe('ok');
    if (clean.status !== 'ok') throw new Error('unreachable');
    expect(clean.next).toMatchObject({ status: 'ok', skipped: 0, matched: 2 });
    expect(clean.handoffs).toMatchObject({ status: 'ok', skipped: 0, matched: 1 });
    expect(clean.deadLetters).toMatchObject({ status: 'ok', skipped: 0, matched: 1 });
    expect(clean.claims.status === 'ok' && clean.claims.skipped).toBe(0);

    const file = join(options.root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[0].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // The damaged row is skipped and counted, never fatal: w-damaged drops
    // out of `next` while every surviving item still lists.
    expect(result.next).toMatchObject({ status: 'ok', skipped: 1, matched: 1 });
    if (result.next.status === 'ok') expect(result.next.items.map(item => item.id)).toEqual(['w-keep']);
    expect(result.handoffs).toMatchObject({ status: 'ok', skipped: 1, matched: 1 });
    expect(result.deadLetters).toMatchObject({ status: 'ok', skipped: 1, matched: 1 });
    // The same scan backs claim-message resolution, so the claims section
    // reports the same verified count and the claim still resolves.
    expect(result.claims.status === 'ok' && result.claims.skipped).toBe(1);
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    const claim = result.claims.claims.find(row => row.key === 'queue:w-keep');
    expect(claim!.message).toMatchObject({ status: 'resolved', id: 'w-keep', pinned: true });

    // The human digest renders the same verified coverage the JSON carries:
    // every section backed by the shared bus scan marks skipped=1, while the
    // clean store's verified zeros stay unmarked — never an invented count.
    const section = (lines: string[], name: string) =>
      lines.find(line => line.startsWith(`${name}=`));
    const rendered = formatBusWorkMine(result);
    for (const name of ['claims', 'next', 'handoffs', 'dead-letters', 'threads',
      'awaiting', 'blocked', 'inbox']) {
      expect(section(rendered, name)).toContain('skipped=1');
    }
    const cleanRendered = formatBusWorkMine(clean);
    for (const name of ['claims', 'next', 'handoffs', 'dead-letters', 'threads',
      'awaiting', 'blocked', 'inbox']) {
      expect(section(cleanRendered, name)).not.toContain('skipped=');
    }
  });

  it('counts feed-scan skipped rows on the jobs and announced sections', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    // nova announces work addressed to atlas (the jobs view) and atlas announces
    // its own (the announced view), so both feed sections keep a surviving item.
    await announce(options, 'nova', 'RQ-SK-1', ['queue:RQ-SK-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-SK-2', ['queue:RQ-SK-2']);
    // The claimable post is the row corrupted below — not a work.post, so every
    // feed job survives while the shared tolerant scan still counts the damage.
    postClaimable(options, 'w-skip-damage');

    const clean = readBusWorkMine('atlas', options);
    expect(clean.status).toBe('ok');
    if (clean.status !== 'ok') throw new Error('unreachable');
    expect(clean.jobs).toMatchObject({ status: 'ok', skipped: 0 });
    expect(clean.announced).toMatchObject({ status: 'ok', skipped: 0 });

    const file = join(options.root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[snapshot.rows.length - 1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // The feed's tolerant scan skips the damaged retained row and the digest's
    // feed-backed sections carry the same verified count, never a silent zero.
    expect(result.jobs).toMatchObject({ status: 'ok', skipped: 1 });
    expect(result.announced).toMatchObject({ status: 'ok', skipped: 1 });
    if (result.jobs.status === 'ok') {
      expect(result.jobs.jobs.map(entry => entry.id)).toContain('RQ-SK-1');
    }
    if (result.announced.status === 'ok') {
      expect(result.announced.items.map(entry => entry.id)).toContain('RQ-SK-2');
    }
  });

  it('filters the digest to one job id across every section', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Two open feed jobs: nova announced RQ-J-1 to atlas, atlas announced RQ-J-2.
    await announce(options, 'nova', 'RQ-J-1', ['queue:RQ-J-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-2', ['queue:RQ-J-2']);
    // A job-threaded ask and a plain ask: only the job thread names RQ-J-1.
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'question on job one?',
      thread: 'job:RQ-J-1', id: 'ask-job' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'unrelated question?',
      thread: 't-plain', id: 'ask-plain' }, options)).toMatchObject({ status: 'posted' });
    // Handoffs for two different jobs; only RQ-J-1's survives the filter.
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-J-1',
      prompt: 'do job one', id: 'ho-j1' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-J-9',
      prompt: 'do another job', id: 'ho-j9' }, options)).toMatchObject({ status: 'posted' });
    // Claimable work names no job citation, so `next` is empty under --job.
    postClaimable(options, 'w-free');
    // A wake that names no job never matches the filter.
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'ping', id: 'wk-plain' }, options))
      .toMatchObject({ status: 'posted' });
    // Claims: one overlapping RQ-J-1's declared key, one unrelated scope key,
    // and a message claim leasing the RQ-J-1 announcement itself.
    claim(options, 'queue:RQ-J-1', 'atlas', 'test:atlas-j1', options.clock.now);
    claim(options, 'repo:a/c', 'atlas', 'test:atlas-x', options.clock.now);
    takeWork(options, 'post-RQ-J-1', 'atlas');

    const result = readBusWorkMine('atlas', { ...options, job: 'RQ-J-1' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.job).toBe('RQ-J-1');
    expect(formatBusWorkMine(result)[0]).toContain('job=RQ-J-1');

    // Claims keep the declared-key overlap and the leased job-citing body;
    // the unrelated scope claim drops out.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:RQ-J-1', 'queue:post-RQ-J-1']);
    const leased = result.claims.claims.find(row => row.key === 'queue:post-RQ-J-1');
    expect(leased!.message).toMatchObject({ status: 'resolved', jobIds: ['RQ-J-1'] });

    // Feed sections match by job id: only RQ-J-1 is open, and atlas announced
    // only RQ-J-2 so its announced view is empty under this filter.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-1']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0, items: [] });

    // next is empty — claimable receipts name no job.
    expect(result.next).toMatchObject({ status: 'ok', matched: 0, items: [] });
    // Only the RQ-J-1 handoff survives.
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-j1']);

    // Two threads name RQ-J-1 and wait on atlas: the job:RQ-J-1 bucket (the
    // announcement and the job-threaded ask share it) and the RQ-J-1
    // handoff whose taskId is the job citation. The plain ask and the
    // RQ-J-9 handoff threads drop out.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 2 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    const byId = new Map(result.threads.items.map(item => [item.id, item]));
    expect([...byId.keys()].sort()).toEqual(['ho-j1', 'job:RQ-J-1']);
    expect(byId.get('job:RQ-J-1')).toMatchObject({ kind: 'ask', waitingOn: 'atlas' });
    expect(byId.get('ho-j1')).toMatchObject({ kind: 'handoff', waitingOn: 'atlas' });
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });

    // Only the wake hint whose referent names RQ-J-1 (the handoff) matches;
    // the job-less wake request stays out.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(wake => wake.id)).toEqual(['ho-j1']);

    // Inbox keeps only mail naming RQ-J-1: the work.post announcement, the
    // job-threaded note and the RQ-J-1 handoff.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(3);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['ask-job', 'ho-j1', 'post-RQ-J-1']);
  });

  it('rejects a job id outside the printable-label rule', () => {
    const options = setup();
    register(options, 'atlas');
    expect(readBusWorkMine('atlas', { ...options, job: 'bad job' }))
      .toEqual({ status: 'invalid', reason: 'invalid-job' });
    expect(readBusWorkMine('atlas', { ...options, job: '' }))
      .toEqual({ status: 'invalid', reason: 'invalid-job' });
  });

  it('rejects a contains value outside the bounded free-text rule', () => {
    const options = setup();
    register(options, 'atlas');
    for (const contains of ['', '   ', 'x'.repeat(513)]) {
      expect(readBusWorkMine('atlas', { ...options, contains }))
        .toEqual({ status: 'invalid', reason: 'invalid-contains' });
    }
  });

  it('filters the digest to rows whose displayed text carries the needle', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Feed: a frobnicate job announced to atlas, an unrelated chore and a
    // second frobnicate job atlas announced itself — the needle matches
    // title text in both the open and announced views.
    const posted = await announceWork({ from: 'nova', jobId: 'RQ-C-1', title: 'Frobnicate the widget',
      repo: 'a/b', claimKeys: ['queue:RQ-C-1'], to: 'agent:atlas', id: 'post-RQ-C-1' }, options);
    expect(posted.status).toBe('posted');
    await announceWork({ from: 'atlas', jobId: 'RQ-C-2', title: 'Water the plants',
      repo: 'a/b', claimKeys: ['queue:RQ-C-2'], id: 'post-RQ-C-2' }, options);
    await announceWork({ from: 'atlas', jobId: 'RQ-C-3', title: 'Frobnicate the dashboard',
      repo: 'a/b', claimKeys: ['queue:RQ-C-3'], id: 'post-RQ-C-3' }, options);
    // Claims: one overlapping RQ-C-1's declared key (its announced title
    // carries the needle), one unrelated scope key, and a message claim
    // leasing the RQ-C-1 announcement itself.
    claim(options, 'queue:RQ-C-1', 'atlas', 'test:atlas-c1', options.clock.now);
    claim(options, 'repo:a/c', 'atlas', 'test:atlas-x', options.clock.now);
    takeWork(options, 'post-RQ-C-1', 'atlas');
    // Claimable work and handoffs: only the frobnicate rows match.
    postClaimable(options, 'w-frob', { body: { kind: 'work', text: 'frobnicate the review' } });
    postClaimable(options, 'w-other', { body: { kind: 'work', text: 'tidy the shed' } });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-1',
      prompt: 'frobnicate the handoff', id: 'ho-frob' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-2',
      prompt: 'water the plants', id: 'ho-other' }, options)).toMatchObject({ status: 'posted' });
    // Threads: a frobnicate ask waits on atlas, an unrelated ask does not,
    // and atlas's own frobnicate ask waits on nova.
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'frobnicate question?',
      thread: 't-frob', id: 'ask-frob' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'unrelated question?',
      thread: 't-other', id: 'ask-other' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'frobnicate status?',
      thread: 't-await', id: 'ask-await' }, options)).toMatchObject({ status: 'posted' });
    // Wakes: a frobnicate reason and an other-topic reason.
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'frobnicate ping',
      id: 'wk-frob' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'tidy ping',
      id: 'wk-other' }, options)).toMatchObject({ status: 'posted' });

    // Padded and uppercased input normalizes to the same needle every
    // --contains read shares.
    const result = readBusWorkMine('atlas', { ...options, contains: '  FROBNICATE ' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.contains).toBe('  FROBNICATE ');
    expect(formatBusWorkMine(result)[0]).toContain('contains="  FROBNICATE "');

    // Claims keep the blocked job's title match and the leased message's
    // summary match; the unrelated scope claim names no provable text.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:RQ-C-1', 'queue:post-RQ-C-1']);

    // Feed sections match the job search text: the two frobnicate titles.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id).sort()).toEqual(['RQ-C-1', 'RQ-C-3']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-C-3']);

    // next and handoffs keep only the envelopes whose body summary matches.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-frob']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-frob']);

    // Waiting threads: the frobnicate ask, the frobnicate handoff and the
    // job:RQ-C-1 bucket the frobnicate announcement sits in — all still
    // owe atlas a reply; the unrelated ask drops out.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 3 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    const byId = new Map(result.threads.items.map(item => [item.id, item]));
    expect([...byId.keys()].sort()).toEqual(['ho-frob', 'job:RQ-C-1', 't-frob']);
    expect(byId.get('job:RQ-C-1')).toMatchObject({ kind: 'ask', waitingOn: 'atlas' });
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 1 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.id)).toEqual(['t-await']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });

    // Wakes resolve each hint's referent: the frobnicate handoff prompt
    // and wake reason match; the other-topic hint and unresolvable-free
    // page stay honest.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 2 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(wake => wake.id).sort()).toEqual(['ho-frob', 'wk-frob']);

    // Inbox applies the same body-summary rule: the announcement, ask,
    // handoff, wake and claimable post that name the needle.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(5);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['ask-frob', 'ho-frob', 'post-RQ-C-1', 'w-frob', 'wk-frob']);
  });

  it('filters the digest to items recorded since the cutoff across every section', async () => {
    const t0 = 1_800_000_000_000;
    const options = setup(t0);
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    const mailboxSend = (id: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };

    // Everything below the cutoff.
    await announce(options, 'nova', 'RQ-OLD-1', ['queue:RQ-OLD-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-MINE-OLD', ['queue:RQ-MINE-OLD']);
    postClaimable(options, 'w-old');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-OLD',
      prompt: 'old handoff', id: 'ho-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'old question?',
      thread: 't-old', id: 'ask-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'old outbound?',
      thread: 't-out-old', id: 'out-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'old ping',
      id: 'wk-old' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:old-claim', 'atlas', 'test:old', t0);
    mailboxSend('mb-old');

    // Exactly at the cutoff: the inclusive sections keep the row, the wakes
    // read's own strictly-after boundary does not.
    const since = t0 + 15_000;
    options.clock.now = since;
    postClaimable(options, 'w-edge');
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'edge ping',
      id: 'wk-edge' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:edge-claim', 'atlas', 'test:edge', since);
    mailboxSend('mb-edge');

    // Past the cutoff.
    options.clock.now = t0 + 30_000;
    await announce(options, 'nova', 'RQ-NEW-1', ['queue:RQ-NEW-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-MINE-NEW', ['queue:RQ-MINE-NEW']);
    postClaimable(options, 'w-new');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-NEW',
      prompt: 'new handoff', id: 'ho-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'new question?',
      thread: 't-new', id: 'ask-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'new outbound?',
      thread: 't-out-new', id: 'out-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'new ping',
      id: 'wk-new' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:new-claim', 'atlas', 'test:new', options.clock.now);
    mailboxSend('mb-new');

    const result = readBusWorkMine('atlas', { ...options, since });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.since).toBe(new Date(since).toISOString());
    expect(formatBusWorkMine(result)[0]).toContain(`since=${result.since}`);

    // Claims match the lease's recorded started: the old lease is still live
    // at the read clock but is not new.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:edge-claim', 'queue:new-claim']);

    // Feed jobs and announced jobs match updatedAt: the two fresh posts.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id).sort()).toEqual(['RQ-MINE-NEW', 'RQ-NEW-1']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-MINE-NEW']);

    // next and handoffs match the envelope receipt: the boundary claimable
    // post and the fresh one; the old handoff drops.
    expect(result.next).toMatchObject({ status: 'ok', matched: 2 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-edge', 'w-new']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-new']);

    // Threads waiting on atlas keep only those whose last activity reaches
    // the cutoff: the fresh ask, handoff and announcement bucket.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 3 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.id).sort())
      .toEqual(['ho-new', 'job:RQ-NEW-1', 't-new']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 1 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.id)).toEqual(['t-out-new']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });

    // Wake hints stamp wall-clock enqueue time, not the injected clock, so
    // every hint here predates the synthetic cutoff: the unfiltered read
    // sees all five (three requests plus the two handoff hints) and the
    // filtered read proves the cutoff excludes them. The dedicated wakes
    // case below covers old/new discrimination on controlled queue rows.
    const unfiltered = readBusWorkMine('atlas', options);
    expect(unfiltered.status).toBe('ok');
    if (unfiltered.status !== 'ok') throw new Error('unreachable');
    expect(unfiltered.wakes).toMatchObject({ status: 'ok', matched: 5 });
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 0, wakes: [] });

    // Inbox and the legacy mailbox match receipt/acceptance inclusively:
    // the edge-time rows stay.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(7);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['ask-new', 'ho-new', 'post-RQ-NEW-1', 'w-edge', 'w-new', 'wk-edge', 'wk-new']);
    expect(result.mailbox.status).toBe('ok');
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 2, truncated: false });
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-edge', 'mb-new']);
  });

  it('filters the digest to items recorded before the cutoff across every bounded section', async () => {
    const t0 = 1_800_000_000_000;
    const options = setup(t0);
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    const mailboxSend = (id: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };

    // Everything below the cutoff.
    await announce(options, 'nova', 'RQ-OLD-1', ['queue:RQ-OLD-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-MINE-OLD', ['queue:RQ-MINE-OLD']);
    postClaimable(options, 'w-old');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-OLD',
      prompt: 'old handoff', id: 'ho-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'old question?',
      thread: 't-old', id: 'ask-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'old outbound?',
      thread: 't-out-old', id: 'out-old' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'old ping',
      id: 'wk-old' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:old-claim', 'atlas', 'test:old', t0);
    mailboxSend('mb-old');

    // Exactly at the cutoff: the exclusive bound drops the row everywhere it
    // applies — the mirror of the since test's inclusive edge.
    const before = t0 + 15_000;
    options.clock.now = before;
    postClaimable(options, 'w-edge');
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'edge ping',
      id: 'wk-edge' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:edge-claim', 'atlas', 'test:edge', before);
    mailboxSend('mb-edge');

    // Past the cutoff.
    options.clock.now = t0 + 30_000;
    await announce(options, 'nova', 'RQ-NEW-1', ['queue:RQ-NEW-1'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-MINE-NEW', ['queue:RQ-MINE-NEW']);
    postClaimable(options, 'w-new');
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-NEW',
      prompt: 'new handoff', id: 'ho-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'new question?',
      thread: 't-new', id: 'ask-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'new outbound?',
      thread: 't-out-new', id: 'out-new' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'new ping',
      id: 'wk-new' }, options)).toMatchObject({ status: 'posted' });
    claim(options, 'queue:new-claim', 'atlas', 'test:new', options.clock.now);
    mailboxSend('mb-new');

    const result = readBusWorkMine('atlas', { ...options, before });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.before).toBe(new Date(before).toISOString());
    expect(result.since).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain(`before=${result.before}`);

    // Claims match the lease's recorded started strictly below the cutoff:
    // the edge lease started exactly at it and the fresh one after it —
    // both still live at the read clock but outside the window.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:old-claim']);

    // Feed jobs and announced jobs match updatedAt: the two old posts only.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id).sort()).toEqual(['RQ-MINE-OLD', 'RQ-OLD-1']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-MINE-OLD']);

    // next and handoffs match the envelope receipt: only the old claimable
    // post and the old handoff — the edge-time rows drop on the exclusive
    // bound even though they are still pending.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-old']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-old']);

    // Threads waiting on atlas keep only those whose last activity is
    // strictly before the cutoff: the old ask, handoff and announcement
    // bucket; awaiting keeps atlas's own old unanswered ask.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 3 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.id).sort())
      .toEqual(['ho-old', 'job:RQ-OLD-1', 't-old']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 1 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.id)).toEqual(['t-out-old']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });

    // Inbox and wakes delegate both bounds to their shared reads: inbox
    // matches receivedAt, so only the strictly-below rows survive — the
    // edge-time and fresh mail drop on the exclusive bound.
    const unfiltered = readBusWorkMine('atlas', options);
    expect(unfiltered.status).toBe('ok');
    if (unfiltered.status !== 'ok') throw new Error('unreachable');
    expect(unfiltered.wakes).toMatchObject({ status: 'ok', matched: 5 });
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(5);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['ask-old', 'ho-old', 'post-RQ-OLD-1', 'w-old', 'wk-old']);
    expect(unfiltered.inbox.status).toBe('ok');
    if (unfiltered.inbox.status !== 'ok') throw new Error('unreachable');
    expect(unfiltered.inbox.matched).toBe(12);

    // Wakes matches the hint's queue `at`, which the send path stamps
    // with wall-clock time rather than the injected clock — derive the
    // expected count from the stored rows scoped to this agent's hints.
    const tail = readBusWakes({ root: options.runsRoot });
    expect(tail.state).toBe('ok');
    if (tail.state !== 'ok' || unfiltered.wakes.status !== 'ok') throw new Error('unreachable');
    const scoped = new Set(unfiltered.wakes.wakes.map(row => row.to));
    expect(result.wakes).toMatchObject({ status: 'ok',
      matched: tail.wakes.filter(row => row.at < before && scoped.has(row.to)).length });

    // The legacy mailbox matches acceptance strictly below the cutoff:
    // the edge-time row drops on the exclusive bound.
    expect(result.mailbox.status).toBe('ok');
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 1, truncated: false });
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-old']);
  });

  it('reads one [since, before) window when both bounds are set', async () => {
    const t0 = 1_800_000_000_000;
    const options = setup(t0);
    register(options, 'atlas');
    // Claimable posts stamp receivedAt on the injected clock: below the
    // window, strictly inside it and above it.
    options.clock.now = t0;
    postClaimable(options, 'w-below');
    options.clock.now = t0 + 10_000;
    postClaimable(options, 'w-inside');
    options.clock.now = t0 + 20_000;
    postClaimable(options, 'w-above');

    const result = readBusWorkMine('atlas', { ...options, since: t0 + 5_000, before: t0 + 15_000 });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.since).toBe(new Date(t0 + 5_000).toISOString());
    expect(result.before).toBe(new Date(t0 + 15_000).toISOString());

    // next honors both bounds: only the in-window receipt survives — the
    // lower bound inclusive, the upper exclusive.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-inside']);

    // inbox honors the same [since, before) window on receivedAt: only
    // the in-window mail survives — the below-window and above-window
    // rows drop on the two exclusive bounds.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(1);
    expect(result.inbox.messages.map(message => message.id))
      .toEqual(['w-inside']);
  });

  it('rejects a since outside the epoch-ms bound', () => {
    const options = setup();
    register(options, 'atlas');
    for (const since of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(readBusWorkMine('atlas', { ...options, since }))
        .toEqual({ status: 'invalid', reason: 'invalid-since' });
    }
  });

  it('rejects a before outside the epoch-ms bound', () => {
    const options = setup();
    register(options, 'atlas');
    for (const before of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(readBusWorkMine('atlas', { ...options, before }))
        .toEqual({ status: 'invalid', reason: 'invalid-before' });
    }
  });

  it('rejects a priority outside the P0..P3 band', () => {
    const options = setup();
    register(options, 'atlas');
    for (const priority of ['P9', 'p0', 'urgent', '', 5, null]) {
      expect(readBusWorkMine('atlas', { ...options, priority: priority as never }))
        .toEqual({ status: 'invalid', reason: 'invalid-priority' });
    }
  });

  it('filters the digest to one priority band across the banded sections', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // Claimable work and handoffs at two bands; handoffs wake by default.
    postClaimable(options, 'w-p0', { priority: 'P0' });
    postClaimable(options, 'w-p3', { priority: 'P3' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-P0',
      prompt: 'urgent handoff', id: 'ho-p0', priority: 'P0' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendHandoff({ from: 'nova', to: 'atlas', taskId: 'RQ-H-P3',
      prompt: 'later handoff', id: 'ho-p3', priority: 'P3' }, options)).toMatchObject({ status: 'posted' });

    // Mail at two bands: a P0 DM wakes unconditionally, a P3 DM does not.
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'urgent question?',
      id: 'dm-p0', priority: 'P0' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'later question?',
      id: 'dm-p3', priority: 'P3' }, options)).toMatchObject({ status: 'posted' });

    // Wake requests always record their hint; the hint's band is the
    // resolved referent envelope's own priority.
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'urgent ping',
      id: 'wk-p0', priority: 'P0' }, options)).toMatchObject({ status: 'posted' });
    expect(await sendWakeRequest({ from: 'nova', to: 'atlas', reason: 'later ping',
      id: 'wk-p3', priority: 'P3' }, options)).toMatchObject({ status: 'posted' });

    // Legacy mailbox rows at two bands.
    const mailboxSend = (id: string, priority: 'P0' | 'P3'): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority, ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-p0', 'P0');
    mailboxSend('mb-p3', 'P3');

    // Message claims on both bands plus a scope claim with no band at all.
    takeWork(options, 'w-p0', 'atlas');
    takeWork(options, 'w-p3', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:scope', options.clock.now);

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    const result = readBusWorkMine('atlas', { ...options, priority: 'P0' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.priority).toBe('P0');
    expect(formatBusWorkMine(result)[0]).toContain('priority=P0');

    // next and handoffs keep only the P0 envelopes.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-p0']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-p0']);

    // Inbox keeps the four P0 envelopes; matched is the filtered total.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(4);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['dm-p0', 'ho-p0', 'w-p0', 'wk-p0']);

    // Mailbox keeps only the P0 row.
    expect(result.mailbox.status).toBe('ok');
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 1, truncated: false });
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-p0']);

    // Wakes decide on the resolved referent's band: the P0 DM, handoff and
    // wake-request hints stay; the P3 handoff and wake-request hints drop.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 3 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(wake => wake.id).sort()).toEqual(['dm-p0', 'ho-p0', 'wk-p0']);
    expect(all.wakes).toMatchObject({ status: 'ok', matched: 5 });

    // Claims keep only the message claim whose leased envelope is P0; the
    // P3-leased claim and the band-less scope claim name no provable band.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-p0']);
    if (all.claims.status !== 'ok') throw new Error('unreachable');
    expect(all.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:w-p0', 'queue:w-p3', 'repo:a/b']);

    // Sections whose projections carry no per-item band stay whole.
    expect(result.jobs).toEqual(all.jobs);
    expect(result.announced).toEqual(all.announced);
    expect(result.threads).toEqual(all.threads);
    expect(result.awaiting).toEqual(all.awaiting);
    expect(result.blocked).toEqual(all.blocked);
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);
  });

  it('rejects a channel outside the strict channel-name grammar', () => {
    const options = setup();
    register(options, 'atlas');
    for (const channel of ['Eng', 'has space', 'a'.repeat(33), '-lead', 'UPPER', '', 5, null]) {
      expect(readBusWorkMine('atlas', { ...options, channel: channel as never }))
        .toEqual({ status: 'invalid', reason: 'invalid-channel' });
    }
    // The grammar's own edges stay valid: 32 chars, underscore and hyphen inside.
    for (const channel of ['e'.repeat(32), 'eng_1', 'e-2']) {
      const result = readBusWorkMine('atlas', { ...options, channel });
      expect(result.status).toBe('ok');
      if (result.status === 'ok') expect(result.channel).toBe(channel);
    }
  });

  it('rejects a sender filter outside the printable-label rule', () => {
    const options = setup();
    register(options, 'atlas');
    for (const bad of ['has space', 'tab\there', 'café', '', 'x'.repeat(129), 5, null]) {
      expect(readBusWorkMine('atlas', { ...options, from: bad as never }))
        .toEqual({ status: 'invalid', reason: 'invalid-from' });
      expect(readBusWorkMine('atlas', { ...options, excludeFrom: bad as never }))
        .toEqual({ status: 'invalid', reason: 'invalid-exclude-from' });
    }
    // The bound's own edges stay valid: 128 visible ASCII chars.
    for (const good of ['ghost', 'agent:ghost', 'x'.repeat(128)]) {
      const result = readBusWorkMine('atlas', { ...options, from: good });
      expect(result.status).toBe('ok');
      if (result.status === 'ok') expect(result.from).toBe(good);
    }
  });

  it('filters the digest to one channel room across the address-bearing sections', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    for (const [handle, cli, provider] of [['atlas', 'claude', 'claude'], ['nova', 'codex', 'codex-personal'],
      ['ghost', 'grok', 'local']] as const) {
      registerAgentIdentity({ handle, runtime: { cli, provider, model: null } }, options);
    }
    // eng and ops both count atlas and nova; ghost belongs to neither.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'nova', members: ['atlas'] }, options).status)
      .toBe('created');

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Claimable work and a worker-handoff in each room plus direct mail.
    postClaimable(options, 'w-eng', { to: 'group:eng:general', from: 'agent:ghost', priority: 'P1' });
    postClaimable(options, 'w-ops', { to: 'group:ops:general', from: 'agent:ghost', priority: 'P0' });
    postClaimable(options, 'w-dm', { to: 'agent:atlas', priority: 'P2' });
    post('ho-eng', 'agent:ghost', 'group:eng:alerts',
      { kind: 'worker-handoff', taskId: 'RQ-CH-E', prompt: 'eng handoff' }, 'P1');
    post('ho-ops', 'agent:ghost', 'group:ops:alerts',
      { kind: 'worker-handoff', taskId: 'RQ-CH-O', prompt: 'ops handoff' }, 'P0');
    post('ho-dm', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-CH-D', prompt: 'dm handoff' }, 'P2');

    // Feed announcements to each room and direct; atlas announces two of them.
    await announce(options, 'ghost', 'RQ-J-ENG', ['queue:RQ-J-ENG'], 'group:eng:general');
    await announce(options, 'ghost', 'RQ-J-OPS', ['queue:RQ-J-OPS'], 'group:ops:general');
    await announce(options, 'ghost', 'RQ-J-DM', ['queue:RQ-J-DM'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-MINE-ENG', ['queue:RQ-J-MINE-ENG'], 'group:eng:general');
    await announce(options, 'atlas', 'RQ-J-MINE-DM', ['queue:RQ-J-MINE-DM'], 'agent:nova');

    // Threads: an eng-room wait, a DM wait, and one thread whose asker
    // followed up by DM — the requester's own later post never answers the
    // room ask, so the wait stays on the room.
    post('th-eng', 'agent:ghost', 'group:eng:general', { kind: 'note', text: 'eng question?', thread: 't-eng' });
    post('th-dm', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'dm question?', thread: 't-dm' });
    post('th-mix-1', 'agent:ghost', 'group:eng:general', { kind: 'note', text: 'room then dm?', thread: 't-mix' });
    options.clock.now += 1_000;
    post('th-mix-2', 'agent:ghost', 'agent:atlas', { kind: 'note', text: 'follow-up dm', thread: 't-mix' });

    // atlas's own unanswered asks: one to the room, one DM.
    post('aw-eng', 'agent:atlas', 'group:eng:general', { kind: 'note', text: 'eng ask?', thread: 't-aw-eng' });
    post('aw-dm', 'agent:atlas', 'agent:nova', { kind: 'note', text: 'dm ask?', thread: 't-aw-dm' });

    // Blocked threads atlas is a party to: one reported in the room, one by DM.
    post('blk-eng', 'agent:ghost', 'group:eng:general',
      { kind: 'blocker', text: 'eng deploy blocked', thread: 't-blk-eng' });
    post('blk-dm', 'agent:nova', 'agent:atlas',
      { kind: 'blocker', text: 'dm review blocked', thread: 't-blk-dm' });

    // Wake hints at each address; the queue stamps wall-clock enqueue time.
    const wake = (id: string, from: string, to: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from, to },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('wk-eng', 'agent:ghost', 'group:eng:general');
    wake('wk-ops', 'agent:ghost', 'group:ops:general');
    wake('wk-dm', 'agent:nova', 'agent:atlas');

    // Legacy mailbox mail: label-addressed rows drop under any room filter;
    // a row addressed to the room's own label proves the prefix keeps it.
    const mailboxSend = (id: string, to: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to, priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-atlas', 'atlas');
    mailboxSend('mb-eng', 'group:eng:general');

    // Message claims on envelopes in each room, a scope claim with no
    // message at all, and a message claim whose envelope does not resolve.
    takeWork(options, 'w-eng', 'atlas');
    takeWork(options, 'w-ops', 'atlas');
    takeWork(options, 'w-dm', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:scope', options.clock.now);
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:missing-1',
      owner: 'atlas', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'missing-1:0:0', now: options.clock.now,
      started: new Date(options.clock.now).toISOString() }).status).toBe('acquired');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    const result = readBusWorkMine('atlas', { ...options, channel: 'eng' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.channel).toBe('eng');
    expect(formatBusWorkMine(result)[0]).toContain('channel=eng');

    // next and handoffs keep only the envelopes addressed under group:eng:.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-eng']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-eng']);
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(all.next.matched).toBe(3);
    expect(all.handoffs.matched).toBe(3);

    // Open jobs keep only announcements addressed to the room; announced
    // keeps only atlas's own room announcement.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id).sort())
      .toEqual(['RQ-J-ENG', 'RQ-J-MINE-ENG']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-J-MINE-ENG']);
    if (all.jobs.status !== 'ok' || all.announced.status !== 'ok') throw new Error('unreachable');
    expect(all.jobs.open).toBe(5);
    expect(all.announced.matched).toBe(2);

    // Claims keep only the message claim whose leased envelope sits in the
    // room: the ops/dm leases name other rooms, the scope claim and the
    // unresolvable lease name no provable room.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-eng']);
    if (all.claims.status !== 'ok') throw new Error('unreachable');
    expect(all.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:missing-1', 'queue:w-dm', 'queue:w-eng', 'queue:w-ops', 'repo:a/b']);

    // Threads keep waits whose unanswered request is addressed to the room:
    // the eng ask, the eng handoff, ghost's eng job announcement (a
    // work.post classifies as an ask) and t-mix stay — its room ask is
    // still unanswered because ghost's own DM follow-up is the requester's
    // voice, not an answer; the DM ask, the other room's traffic and
    // atlas's own posts drop.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 4 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-eng', 'post-RQ-J-ENG', 'th-eng', 'th-mix-1']);
    // Awaiting keeps atlas's own unanswered asks addressed to the room:
    // her eng note and her eng announcement; the DM ask drops.
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 2 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.messageId).sort())
      .toEqual(['aw-eng', 'post-RQ-J-MINE-ENG']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 1 });
    if (result.blocked.status !== 'ok') throw new Error('unreachable');
    expect(result.blocked.items.map(item => item.messageId)).toEqual(['blk-eng']);
    if (all.threads.status !== 'ok' || all.awaiting.status !== 'ok' || all.blocked.status !== 'ok') {
      throw new Error('unreachable');
    }
    // Unfiltered: the four eng waits (th-eng, ho-eng, the eng announcement
    // and t-mix's still-open room ask) plus the ops pair (handoff and job
    // announcement), the DM pair (handoff and job announcement) and th-dm;
    // atlas's own posts wait in awaiting instead.
    expect(all.threads.matched).toBe(9);
    expect(all.awaiting.matched).toBe(4);
    expect(all.blocked.matched).toBe(2);

    // Wakes keep only hints whose own to sits under group:eng:.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['wk-eng']);
    if (all.wakes.status !== 'ok') throw new Error('unreachable');
    expect(all.wakes.matched).toBe(3);

    // Inbox keeps only mail the eng room's member-channel rule accepts:
    // every envelope addressed under group:eng:* from someone else — the
    // work post, handoff, notes, blocker and the ghost job announcement —
    // while DM mail and the other room's traffic drop. atlas's own eng
    // posts never reach her own inbox.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(6);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['blk-eng', 'ho-eng', 'post-RQ-J-ENG', 'th-eng', 'th-mix-1', 'w-eng']);
    if (all.inbox.status !== 'ok') throw new Error('unreachable');
    expect(all.inbox.matched).toBe(15);

    // Mailbox keeps only rows whose to carries the room prefix: atlas's
    // label-addressed legacy mail drops, and the room-addressed row only
    // lists for the ref that names it.
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 0, messages: [] });
    const roomRef = readBusWorkMine('group:eng:general', { ...options, channel: 'eng' });
    expect(roomRef.status).toBe('ok');
    if (roomRef.status !== 'ok') throw new Error('unreachable');
    expect(roomRef.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (roomRef.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(roomRef.mailbox.messages.map(message => message.id)).toEqual(['mb-eng']);
    const roomOps = readBusWorkMine('group:eng:general', { ...options, channel: 'ops' });
    if (roomOps.status !== 'ok') throw new Error('unreachable');
    expect(roomOps.mailbox).toMatchObject({ status: 'ok', matched: 0, messages: [] });

    // Board and channels carry no per-item room and stay whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // A second room proves the prefix discriminates, not just narrows:
    // the same read under ops keeps the ops envelopes and drops eng's.
    const ops = readBusWorkMine('atlas', { ...options, channel: 'ops' });
    expect(ops.status).toBe('ok');
    if (ops.status !== 'ok') throw new Error('unreachable');
    expect(ops.channel).toBe('ops');
    if (ops.next.status !== 'ok' || ops.handoffs.status !== 'ok' || ops.wakes.status !== 'ok' ||
        ops.claims.status !== 'ok') throw new Error('unreachable');
    expect(ops.next.items.map(item => item.id)).toEqual(['w-ops']);
    expect(ops.handoffs.items.map(item => item.id)).toEqual(['ho-ops']);
    expect(ops.wakes.wakes.map(row => row.id)).toEqual(['wk-ops']);
    expect(ops.claims.claims.map(row => row.key)).toEqual(['queue:w-ops']);
    if (ops.jobs.status !== 'ok' || ops.announced.status !== 'ok' || ops.inbox.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(ops.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-OPS']);
    expect(ops.announced.matched).toBe(0);
    expect(ops.inbox.matched).toBe(3);

    // A syntactically valid room nothing addresses is an honest empty
    // match — never an error and never a widened one.
    const none = readBusWorkMine('atlas', { ...options, channel: 'nosuchroom' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    expect(none.channel).toBe('nosuchroom');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.jobs.open).toBe(0);
    expect(none.announced.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);
  });

  it('filters the digest to one group topic across the address-bearing sections', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    for (const [handle, cli, provider] of [['atlas', 'claude', 'claude'], ['nova', 'codex', 'codex-personal'],
      ['ghost', 'grok', 'local']] as const) {
      registerAgentIdentity({ handle, runtime: { cli, provider, model: null } }, options);
    }
    // eng and ops both count atlas and nova; ghost belongs to neither.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options).status)
      .toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'nova', members: ['atlas'] }, options).status)
      .toBe('created');

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: 'P0' | 'P1' | 'P2' = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Claimable work and worker-handoffs on the eng room's two topics, one
    // ops-room alerts post (the topic match is room-agnostic), and a DM.
    postClaimable(options, 'w-eng-gen', { to: 'group:eng:general', from: 'agent:ghost', priority: 'P1' });
    postClaimable(options, 'w-eng-al', { to: 'group:eng:alerts', from: 'agent:ghost', priority: 'P0' });
    postClaimable(options, 'w-dm', { to: 'agent:atlas', priority: 'P2' });
    post('ho-eng-gen', 'agent:ghost', 'group:eng:general',
      { kind: 'worker-handoff', taskId: 'RQ-T-EG', prompt: 'eng general handoff' }, 'P1');
    post('ho-eng-al', 'agent:ghost', 'group:eng:alerts',
      { kind: 'worker-handoff', taskId: 'RQ-T-EA', prompt: 'eng alerts handoff' }, 'P1');
    post('ho-ops-al', 'agent:ghost', 'group:ops:alerts',
      { kind: 'worker-handoff', taskId: 'RQ-T-OA', prompt: 'ops alerts handoff' }, 'P2');
    post('ho-dm', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-T-D', prompt: 'dm handoff' }, 'P2');

    // Feed announcements on each topic; atlas announces one per eng topic.
    await announce(options, 'ghost', 'RQ-T-J-EG', ['queue:RQ-T-J-EG'], 'group:eng:general');
    await announce(options, 'ghost', 'RQ-T-J-EA', ['queue:RQ-T-J-EA'], 'group:eng:alerts');
    await announce(options, 'ghost', 'RQ-T-J-OA', ['queue:RQ-T-J-OA'], 'group:ops:alerts');
    await announce(options, 'atlas', 'RQ-T-J-MG', ['queue:RQ-T-J-MG'], 'group:eng:general');
    await announce(options, 'atlas', 'RQ-T-J-MA', ['queue:RQ-T-J-MA'], 'group:eng:alerts');

    // Threads, atlas's own asks and blocked reports on each topic plus a DM.
    post('th-gen', 'agent:ghost', 'group:eng:general', { kind: 'note', text: 'gen question?', thread: 't-gen' });
    post('th-al', 'agent:ghost', 'group:eng:alerts', { kind: 'note', text: 'alerts question?', thread: 't-al' });
    post('th-dm', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'dm question?', thread: 't-dm' });
    post('aw-gen', 'agent:atlas', 'group:eng:general', { kind: 'note', text: 'gen ask?', thread: 't-aw-gen' });
    post('aw-al', 'agent:atlas', 'group:eng:alerts', { kind: 'note', text: 'alerts ask?', thread: 't-aw-al' });
    post('blk-gen', 'agent:ghost', 'group:eng:general',
      { kind: 'blocker', text: 'gen deploy blocked', thread: 't-blk-gen' });
    post('blk-al', 'agent:ghost', 'group:eng:alerts',
      { kind: 'blocker', text: 'alerts deploy blocked', thread: 't-blk-al' });

    // Wake hints on each topic plus the DM.
    const wake = (id: string, from: string, to: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from, to },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('wk-gen', 'agent:ghost', 'group:eng:general');
    wake('wk-al', 'agent:ghost', 'group:eng:alerts');
    wake('wk-ops-al', 'agent:ghost', 'group:ops:alerts');
    wake('wk-dm', 'agent:nova', 'agent:atlas');

    // Legacy mailbox mail addressed to each topic label.
    const mailboxSend = (id: string, to: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to, priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-gen', 'group:eng:general');
    mailboxSend('mb-al', 'group:eng:alerts');

    // Dead letters whose ORIGINAL recipient sits on each topic.
    postLetter(options, 'dl-gen', deadLetterBody({ id: 'orig-dl-gen', from: 'agent:ghost',
      to: 'group:eng:general' }));
    postLetter(options, 'dl-al', deadLetterBody({ id: 'orig-dl-al', from: 'agent:ghost',
      to: 'group:eng:alerts' }));
    postLetter(options, 'dl-ops-al', deadLetterBody({ id: 'orig-dl-ops-al', from: 'agent:ghost',
      to: 'group:ops:alerts' }));
    postLetter(options, 'dl-dm', deadLetterBody({ id: 'orig-dl-dm', from: 'agent:nova',
      to: 'agent:atlas' }));

    // Message claims on the claimable envelopes, a scope claim with no
    // message at all, and a message claim whose envelope does not resolve.
    takeWork(options, 'w-eng-gen', 'atlas');
    takeWork(options, 'w-eng-al', 'atlas');
    takeWork(options, 'w-dm', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:scope', options.clock.now);
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:missing-1',
      owner: 'atlas', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'missing-1:0:0', now: options.clock.now,
      started: new Date(options.clock.now).toISOString() }).status).toBe('acquired');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    const result = readBusWorkMine('atlas', { ...options, topic: 'general' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.topic).toBe('general');
    expect(formatBusWorkMine(result)[0]).toContain('topic=general');

    // next and handoffs keep only envelopes whose to parses to the topic —
    // room-agnostic, so an ops room's `general` traffic would match too
    // (none exists here); the DM and alerts posts drop.
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-eng-gen']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-eng-gen']);
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(all.next.matched).toBe(3);
    expect(all.handoffs.matched).toBe(4);

    // Open jobs keep only announcements addressed to the topic; announced
    // keeps only atlas's own general announcement.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id).sort())
      .toEqual(['RQ-T-J-EG', 'RQ-T-J-MG']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-T-J-MG']);
    if (all.jobs.status !== 'ok' || all.announced.status !== 'ok') throw new Error('unreachable');
    expect(all.jobs.open).toBe(5);
    expect(all.announced.matched).toBe(2);

    // Claims keep only the message claim whose leased envelope sits on the
    // topic: the alerts/dm leases, the scope claim and the unresolvable
    // lease name no provable topic.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-eng-gen']);
    if (all.claims.status !== 'ok') throw new Error('unreachable');
    expect(all.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:missing-1', 'queue:w-dm', 'queue:w-eng-al', 'queue:w-eng-gen', 'repo:a/b']);

    // Threads keep waits whose latest message is addressed to the topic:
    // the gen note, gen handoff and ghost's gen job announcement stay;
    // the alerts pair, the ops alerts pair, the DM thread and atlas's own
    // posts drop (her gen posts wait in awaiting instead).
    expect(result.threads).toMatchObject({ status: 'ok', matched: 3 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-eng-gen', 'post-RQ-T-J-EG', 'th-gen']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 2 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.messageId).sort())
      .toEqual(['aw-gen', 'post-RQ-T-J-MG']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 1 });
    if (result.blocked.status !== 'ok') throw new Error('unreachable');
    expect(result.blocked.items.map(item => item.messageId)).toEqual(['blk-gen']);

    // Wakes keep only hints whose own to parses to the topic.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['wk-gen']);
    if (all.wakes.status !== 'ok') throw new Error('unreachable');
    expect(all.wakes.matched).toBe(4);

    // Inbox keeps only mail addressed under the topic — the section forwards
    // the shared filter to the delegated read, whose matched scan still
    // reports the true filtered total across the retained store.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(5);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['blk-gen', 'ho-eng-gen', 'post-RQ-T-J-EG', 'th-gen', 'w-eng-gen']);

    // Mailbox keeps only rows whose to parses to the topic: atlas's labels
    // never name a group address, so the section stays empty for her and
    // only the ref that IS the topic address lists its own row.
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 0, messages: [] });
    const topicRef = readBusWorkMine('group:eng:general', { ...options, topic: 'general' });
    expect(topicRef.status).toBe('ok');
    if (topicRef.status !== 'ok') throw new Error('unreachable');
    expect(topicRef.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (topicRef.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(topicRef.mailbox.messages.map(message => message.id)).toEqual(['mb-gen']);
    const alertsRef = readBusWorkMine('group:eng:alerts', { ...options, topic: 'alerts' });
    if (alertsRef.status !== 'ok') throw new Error('unreachable');
    if (alertsRef.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(alertsRef.mailbox.messages.map(message => message.id)).toEqual(['mb-al']);

    // Dead letters keep only reports whose ORIGINAL recipient parses to the
    // topic — the ops alerts letter matches 'alerts' but not 'general'.
    expect(result.deadLetters).toMatchObject({ status: 'ok', matched: 1 });
    if (result.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(result.deadLetters.items.map(item => item.id)).toEqual(['dl-gen']);

    // Board, channels, sessions, coordination and seats carry no per-item
    // topic and stay whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // The topic verdict is room-agnostic like every other bus --topic read:
    // 'alerts' keeps the eng AND ops alerts traffic, while channel+topic
    // composes into one room AND topic.
    const alerts = readBusWorkMine('atlas', { ...options, topic: 'alerts' });
    expect(alerts.status).toBe('ok');
    if (alerts.status !== 'ok') throw new Error('unreachable');
    expect(alerts.topic).toBe('alerts');
    if (alerts.next.status !== 'ok' || alerts.handoffs.status !== 'ok' ||
        alerts.wakes.status !== 'ok' || alerts.claims.status !== 'ok' ||
        alerts.inbox.status !== 'ok' || alerts.deadLetters.status !== 'ok') throw new Error('unreachable');
    expect(alerts.next.items.map(item => item.id)).toEqual(['w-eng-al']);
    expect(alerts.handoffs.items.map(item => item.id)).toEqual(['ho-eng-al', 'ho-ops-al']);
    expect(alerts.wakes.wakes.map(row => row.id).sort()).toEqual(['wk-al', 'wk-ops-al']);
    expect(alerts.claims.claims.map(row => row.key)).toEqual(['queue:w-eng-al']);
    expect(alerts.inbox.matched).toBe(7);
    expect(alerts.deadLetters.matched).toBe(2);
    if (alerts.jobs.status !== 'ok' || alerts.announced.status !== 'ok' ||
        alerts.threads.status !== 'ok' || alerts.awaiting.status !== 'ok' ||
        alerts.blocked.status !== 'ok') throw new Error('unreachable');
    expect(alerts.jobs.jobs.map(entry => entry.id).sort())
      .toEqual(['RQ-T-J-EA', 'RQ-T-J-MA', 'RQ-T-J-OA']);
    expect(alerts.announced.items.map(entry => entry.id)).toEqual(['RQ-T-J-MA']);
    expect(alerts.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-eng-al', 'ho-ops-al', 'post-RQ-T-J-EA', 'post-RQ-T-J-OA', 'th-al']);
    expect(alerts.awaiting.items.map(item => item.messageId).sort())
      .toEqual(['aw-al', 'post-RQ-T-J-MA']);
    expect(alerts.blocked.items.map(item => item.messageId)).toEqual(['blk-al']);

    const engAlerts = readBusWorkMine('atlas', { ...options, channel: 'eng', topic: 'alerts' });
    expect(engAlerts.status).toBe('ok');
    if (engAlerts.status !== 'ok') throw new Error('unreachable');
    expect(engAlerts.channel).toBe('eng');
    expect(engAlerts.topic).toBe('alerts');
    if (engAlerts.next.status !== 'ok' || engAlerts.handoffs.status !== 'ok' ||
        engAlerts.wakes.status !== 'ok' || engAlerts.claims.status !== 'ok' ||
        engAlerts.inbox.status !== 'ok' || engAlerts.deadLetters.status !== 'ok' ||
        engAlerts.jobs.status !== 'ok' || engAlerts.threads.status !== 'ok') throw new Error('unreachable');
    expect(engAlerts.next.items.map(item => item.id)).toEqual(['w-eng-al']);
    expect(engAlerts.handoffs.items.map(item => item.id)).toEqual(['ho-eng-al']);
    expect(engAlerts.wakes.wakes.map(row => row.id)).toEqual(['wk-al']);
    expect(engAlerts.claims.claims.map(row => row.key)).toEqual(['queue:w-eng-al']);
    expect(engAlerts.inbox.matched).toBe(5);
    expect(engAlerts.deadLetters.items.map(item => item.id)).toEqual(['dl-al']);
    expect(engAlerts.jobs.jobs.map(entry => entry.id).sort())
      .toEqual(['RQ-T-J-EA', 'RQ-T-J-MA']);
    expect(engAlerts.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-eng-al', 'post-RQ-T-J-EA', 'th-al']);

    // A syntactically valid topic nothing addresses is an honest empty
    // match — never an error and never a widened one.
    const none = readBusWorkMine('atlas', { ...options, topic: 'nosuchtopic' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    expect(none.topic).toBe('nosuchtopic');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.deadLetters.status !== 'ok' ||
        none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.jobs.open).toBe(0);
    expect(none.announced.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.deadLetters.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);
  });

  it('rejects a topic outside the channel-name grammar', () => {
    const options = setup();
    register(options, 'atlas');
    for (const bad of ['Has-Caps', 'has space', 'group:eng', 'a'.repeat(33), '', 'x/y', 5, null]) {
      expect(readBusWorkMine('atlas', { ...options, topic: bad as never }))
        .toEqual({ status: 'invalid', reason: 'invalid-topic' });
    }
    // The bound's own edges stay valid: the strict channel-name grammar.
    for (const good of ['general', 'alerts', 'a-b_c', 'x'.repeat(32)]) {
      const result = readBusWorkMine('atlas', { ...options, topic: good });
      expect(result.status).toBe('ok');
      if (result.status === 'ok') expect(result.topic).toBe(good);
    }
  });

  it('filters the digest to one sender across the sender-bearing sections', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    for (const [handle, cli, provider] of [['atlas', 'claude', 'claude'], ['nova', 'codex', 'codex-personal'],
      ['ghost', 'grok', 'local']] as const) {
      registerAgentIdentity({ handle, runtime: { cli, provider, model: null } }, options);
    }

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Claimable work and a worker-handoff from each sender.
    postClaimable(options, 'w-ghost', { from: 'agent:ghost' });
    postClaimable(options, 'w-nova', { from: 'agent:nova' });
    post('ho-ghost', 'agent:ghost', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-S-G', prompt: 'ghost handoff' }, 'P2');
    post('ho-nova', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-S-N', prompt: 'nova handoff' }, 'P2');

    // Feed jobs: ghost and nova announce claimable work to atlas; atlas
    // announces one of her own to nova for the announced section.
    await announce(options, 'ghost', 'RQ-J-G', ['queue:RQ-J-G'], 'agent:atlas');
    await announce(options, 'nova', 'RQ-J-N', ['queue:RQ-J-N'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-A', ['queue:RQ-J-A'], 'agent:nova');

    // Threads waiting on atlas: one ghost ask, one nova ask.
    post('th-ghost', 'agent:ghost', 'agent:atlas', { kind: 'note', text: 'ghost question?', thread: 't-s-gh' });
    post('th-nova', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'nova question?', thread: 't-s-nv' });
    // atlas's own unanswered ask to nova — awaiting, sent by atlas.
    post('aw-atlas', 'agent:atlas', 'agent:nova', { kind: 'note', text: 'atlas ask?', thread: 't-s-aw' });
    // Blocked threads atlas is a party to: one reported by each sender.
    post('blk-ghost', 'agent:ghost', 'agent:atlas',
      { kind: 'blocker', text: 'ghost deploy blocked', thread: 't-s-bg' });
    post('blk-nova', 'agent:nova', 'agent:atlas',
      { kind: 'blocker', text: 'nova review blocked', thread: 't-s-bn' });

    // Wake hints from each sender.
    const wake = (id: string, from: string, to: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from, to },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('wk-ghost', 'agent:ghost', 'agent:atlas');
    wake('wk-nova', 'agent:nova', 'agent:atlas');

    // Legacy mailbox mail from each sender.
    const mailboxSend = (id: string, from: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from,
        to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-ghost', 'agent:ghost');
    mailboxSend('mb-nova', 'agent:nova');

    // Message claims on envelopes from each sender, plus a scope claim
    // with no message at all.
    takeWork(options, 'w-ghost', 'atlas');
    takeWork(options, 'w-nova', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:scope-s', options.clock.now);

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.announced.status !== 'ok' ||
        all.inbox.status !== 'ok' || all.mailbox.status !== 'ok' || all.threads.status !== 'ok' ||
        all.awaiting.status !== 'ok' || all.blocked.status !== 'ok') throw new Error('unreachable');
    expect(all.next.matched).toBe(2);
    expect(all.handoffs.matched).toBe(2);
    // jobs.open counts every open claim-keyed announcement, addressed to
    // atlas or not — all three announcements are live feed jobs.
    expect(all.jobs.open).toBe(3);
    expect(all.announced.matched).toBe(1);
    expect(all.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:w-ghost', 'queue:w-nova', 'repo:a/b']);
    // Waiting threads: the two notes, both handoffs and both roomless
    // announcements addressed to atlas — six member conversations.
    expect(all.threads.matched).toBe(6);
    // Awaiting: atlas's own note ask plus her announcement to nova.
    expect(all.awaiting.matched).toBe(2);
    expect(all.blocked.matched).toBe(2);
    expect(all.wakes.matched).toBe(2);
    expect(all.inbox.matched).toBe(10);
    expect(all.mailbox.matched).toBe(2);

    // from=ghost keeps only what ghost's identity labels sent — the
    // 'agent:ghost' spelling resolves to the same identity as 'ghost'.
    const result = readBusWorkMine('atlas', { ...options, from: 'ghost' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.from).toBe('ghost');
    expect(result.excludeFrom).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain('from=ghost');
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-ghost']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (result.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-ghost']);
    // jobs keeps only ghost's announcement; announced keeps none — atlas's
    // own announcement was not sent by ghost.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-G']);
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose leased envelope ghost sent;
    // the scope claim names no provable sender and never lists.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-ghost']);
    // threads/awaiting/blocked pass the sender into the shared
    // conversations read: ghost's waiting note, handoff and announcement
    // threads survive; atlas's own nova-bound ask drops (sent by atlas,
    // not ghost).
    expect(result.threads).toMatchObject({ status: 'ok', matched: 3 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-ghost', 'post-RQ-J-G', 'th-ghost']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 1 });
    if (result.blocked.status !== 'ok') throw new Error('unreachable');
    expect(result.blocked.items.map(item => item.messageId)).toEqual(['blk-ghost']);
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['wk-ghost']);
    // inbox and mailbox keep only ghost's mail.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(5);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['blk-ghost', 'ho-ghost', 'post-RQ-J-G', 'th-ghost', 'w-ghost']);
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-ghost']);
    // Board and channels carry no sender-filtered projection change here —
    // the board is empty in this fixture and channels is registry context.
    expect(result.channels).toEqual(all.channels);

    // excludeFrom=ghost inverts the same match: everything ghost sent
    // drops, everything provably not-ghost stays — including atlas's own
    // announcement and ask, and the scope claim's siblings.
    const excluded = readBusWorkMine('atlas', { ...options, excludeFrom: 'ghost' });
    expect(excluded.status).toBe('ok');
    if (excluded.status !== 'ok') throw new Error('unreachable');
    expect(excluded.excludeFrom).toBe('ghost');
    expect(formatBusWorkMine(excluded)[0]).toContain('exclude-from=ghost');
    if (excluded.next.status !== 'ok' || excluded.handoffs.status !== 'ok' ||
        excluded.wakes.status !== 'ok' || excluded.claims.status !== 'ok' ||
        excluded.jobs.status !== 'ok' || excluded.announced.status !== 'ok' ||
        excluded.inbox.status !== 'ok' || excluded.mailbox.status !== 'ok' ||
        excluded.threads.status !== 'ok' || excluded.awaiting.status !== 'ok' ||
        excluded.blocked.status !== 'ok') throw new Error('unreachable');
    expect(excluded.next.items.map(item => item.id)).toEqual(['w-nova']);
    expect(excluded.handoffs.items.map(item => item.id)).toEqual(['ho-nova']);
    // jobs keeps nova's and atlas's announcements — everything not
    // provably sent by ghost.
    expect(excluded.jobs.open).toBe(2);
    expect(excluded.jobs.jobs.map(entry => entry.id).sort()).toEqual(['RQ-J-A', 'RQ-J-N']);
    expect(excluded.announced.items.map(entry => entry.id)).toEqual(['RQ-J-A']);
    expect(excluded.claims.claims.map(row => row.key)).toEqual(['queue:w-nova']);
    // excludeFrom drops any thread holding a ghost member message, so the
    // surviving waits are nova's note, handoff and announcement; atlas's
    // own ask and announcement carry no ghost message and stay.
    expect(excluded.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-nova', 'post-RQ-J-N', 'th-nova']);
    expect(excluded.awaiting.items.map(item => item.messageId).sort())
      .toEqual(['aw-atlas', 'post-RQ-J-A']);
    expect(excluded.blocked.items.map(item => item.messageId)).toEqual(['blk-nova']);
    expect(excluded.wakes.wakes.map(row => row.id)).toEqual(['wk-nova']);
    expect(excluded.inbox.messages.map(message => message.id).sort())
      .toEqual(['blk-nova', 'ho-nova', 'post-RQ-J-N', 'th-nova', 'w-nova']);
    expect(excluded.mailbox.messages.map(message => message.id)).toEqual(['mb-nova']);

    // The two compose in include-then-exclude order: from=ghost +
    // excludeFrom=ghost matches nothing — a sender both included and
    // excluded is provably out.
    const both = readBusWorkMine('atlas', { ...options, from: 'ghost', excludeFrom: 'ghost' });
    expect(both.status).toBe('ok');
    if (both.status !== 'ok') throw new Error('unreachable');
    if (both.next.status !== 'ok' || both.handoffs.status !== 'ok' || both.wakes.status !== 'ok' ||
        both.claims.status !== 'ok' || both.jobs.status !== 'ok' || both.announced.status !== 'ok' ||
        both.inbox.status !== 'ok' || both.mailbox.status !== 'ok' || both.threads.status !== 'ok' ||
        both.awaiting.status !== 'ok' || both.blocked.status !== 'ok') throw new Error('unreachable');
    expect(both.next.matched).toBe(0);
    expect(both.handoffs.matched).toBe(0);
    expect(both.wakes.matched).toBe(0);
    expect(both.claims.claims).toEqual([]);
    expect(both.jobs.open).toBe(0);
    expect(both.announced.matched).toBe(0);
    expect(both.inbox.matched).toBe(0);
    expect(both.mailbox.matched).toBe(0);
    expect(both.threads.matched).toBe(0);
    expect(both.awaiting.matched).toBe(0);
    expect(both.blocked.matched).toBe(0);

    // An unresolvable ref keeps exact-label matching: 'agent:ghost' as a
    // literal label still matches ghost's envelopes (every label of the
    // identity does), while a ref no identity or label carries matches
    // nothing — never a widened guess.
    const literal = readBusWorkMine('atlas', { ...options, from: 'agent:ghost' });
    expect(literal.status).toBe('ok');
    if (literal.status !== 'ok' || literal.next.status !== 'ok') throw new Error('unreachable');
    expect(literal.next.items.map(item => item.id)).toEqual(['w-ghost']);
    const nobody = readBusWorkMine('atlas', { ...options, from: 'agent:nobody' });
    expect(nobody.status).toBe('ok');
    if (nobody.status !== 'ok') throw new Error('unreachable');
    if (nobody.next.status !== 'ok' || nobody.jobs.status !== 'ok' || nobody.inbox.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(nobody.next.matched).toBe(0);
    expect(nobody.jobs.open).toBe(0);
    expect(nobody.inbox.matched).toBe(0);
  });

  it('filters the digest to the agent-peer exchange under with', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    for (const [handle, cli, provider] of [['atlas', 'claude', 'claude'], ['nova', 'codex', 'codex-personal'],
      ['ghost', 'grok', 'local']] as const) {
      registerAgentIdentity({ handle, runtime: { cli, provider, model: null } }, options);
    }
    // A member channel makes the group:eng:alerts address pending work
    // addressed to atlas — the room case the pairwise rule must drop.
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['atlas', 'ghost'] }, options).status)
      .toBe('created');

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // The ghost↔atlas exchange in both directions, plus the rows that must
    // drop: nova's mail, the room-addressed ghost post and nova's traffic.
    // w-ghost/w-nova get claimed below; w-pend-* stay pending so the next
    // section's pairwise verdict is exercised on live claimables.
    postClaimable(options, 'w-ghost', { from: 'agent:ghost' });
    postClaimable(options, 'w-nova');
    postClaimable(options, 'w-pend-ghost', { from: 'agent:ghost' });
    postClaimable(options, 'w-pend-nova');
    postClaimable(options, 'w-room', { from: 'agent:ghost', to: 'group:eng:alerts' });
    post('ho-ghost', 'agent:ghost', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-S-G', prompt: 'ghost handoff' }, 'P2');
    post('ho-nova', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-S-N', prompt: 'nova handoff' }, 'P2');
    // atlas→ghost is the same exchange in reverse — the pairwise rule keeps
    // either direction, so her own ask and announcement to ghost survive.
    post('aw-ghost', 'agent:atlas', 'agent:ghost', { kind: 'note', text: 'atlas ask ghost?', thread: 't-w-aw' });
    post('aw-nova', 'agent:atlas', 'agent:nova', { kind: 'note', text: 'atlas ask nova?', thread: 't-w-an' });
    post('th-ghost', 'agent:ghost', 'agent:atlas', { kind: 'note', text: 'ghost question?', thread: 't-w-gh' });
    post('th-nova', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'nova question?', thread: 't-w-nv' });
    post('blk-ghost', 'agent:ghost', 'agent:atlas',
      { kind: 'blocker', text: 'ghost deploy blocked', thread: 't-w-bg' });
    post('blk-nova', 'agent:nova', 'agent:atlas',
      { kind: 'blocker', text: 'nova review blocked', thread: 't-w-bn' });

    await announce(options, 'ghost', 'RQ-J-G', ['queue:RQ-J-G'], 'agent:atlas');
    await announce(options, 'nova', 'RQ-J-N', ['queue:RQ-J-N'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-A', ['queue:RQ-J-A'], 'agent:ghost');
    await announce(options, 'atlas', 'RQ-J-NV', ['queue:RQ-J-NV'], 'agent:nova');

    const wake = (id: string, from: string, to: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from, to },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('wk-ghost', 'agent:ghost', 'agent:atlas');
    wake('wk-nova', 'agent:nova', 'agent:atlas');
    wake('wk-room', 'agent:ghost', 'group:eng:alerts');

    const mailboxSend = (id: string, from: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from,
        to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-ghost', 'agent:ghost');
    mailboxSend('mb-nova', 'agent:nova');

    takeWork(options, 'w-ghost', 'atlas');
    takeWork(options, 'w-nova', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:scope-w', options.clock.now);

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');

    const result = readBusWorkMine('atlas', { ...options, with: 'ghost' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.with).toBe('ghost');
    expect(formatBusWorkMine(result)[0]).toContain('with=ghost');
    if (result.next.status !== 'ok' || result.handoffs.status !== 'ok' || result.wakes.status !== 'ok' ||
        result.claims.status !== 'ok' || result.jobs.status !== 'ok' || result.announced.status !== 'ok' ||
        result.inbox.status !== 'ok' || result.mailbox.status !== 'ok' || result.threads.status !== 'ok' ||
        result.awaiting.status !== 'ok' || result.blocked.status !== 'ok') throw new Error('unreachable');

    // next keeps only the ghost↔atlas claimables — nova's posts and the
    // room-addressed ghost post drop because neither provably pairs the
    // two agents (claim state is the claims section's own verdict).
    expect(result.next.items.map(item => item.id)).toEqual(['w-ghost', 'w-pend-ghost']);
    expect(result.handoffs.items.map(item => item.id)).toEqual(['ho-ghost']);
    // wakes keeps the hint whose own to/from pair the two; the room hint
    // and nova's hint drop inside the queue-tail match.
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['wk-ghost']);
    // inbox forwards to the shared read's own with: ghost's mail addressed
    // to atlas's identity — the room post never reaches it either.
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['blk-ghost', 'ho-ghost', 'post-RQ-J-G', 'th-ghost', 'w-ghost', 'w-pend-ghost']);
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-ghost']);
    // claims keep only the message claim whose leased envelope pairs the
    // two; the scope claim names no resolved message and never lists.
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-ghost']);
    // jobs keeps the announcements pairing atlas↔ghost in either direction
    // — ghost's to atlas and atlas's own to ghost; announced keeps only
    // atlas's ghost-bound announcement.
    expect(result.jobs.jobs.map(entry => entry.id).sort()).toEqual(['RQ-J-A', 'RQ-J-G']);
    expect(result.announced.items.map(entry => entry.id)).toEqual(['RQ-J-A']);
    // threads/awaiting/blocked pass agent+with into the one shared
    // conversations read: ghost's waiting note, handoff and announcement
    // threads survive; atlas's own ghost-bound ask and announcement pair
    // in reverse and land in awaiting.
    expect(result.threads.items.map(item => item.messageId).sort())
      .toEqual(['ho-ghost', 'post-RQ-J-G', 'th-ghost']);
    expect(result.awaiting.items.map(item => item.messageId).sort())
      .toEqual(['aw-ghost', 'post-RQ-J-A']);
    expect(result.blocked.items.map(item => item.messageId)).toEqual(['blk-ghost']);
    // Sessions, channels and seats carry no exchange endpoint pair and
    // stay unfiltered; the empty board reports its own honest state.
    expect(result.sessions).toEqual(all.sessions);
    expect(result.channels).toEqual(all.channels);
    expect(result.board).toEqual(all.board);

    // A peer nothing on the bus carries is an honest empty match, never an
    // error and never a widened one — and an invalid ref is refused before
    // any store read.
    const nobody = readBusWorkMine('atlas', { ...options, with: 'agent:nobody' });
    expect(nobody.status).toBe('ok');
    if (nobody.status !== 'ok') throw new Error('unreachable');
    if (nobody.next.status !== 'ok' || nobody.inbox.status !== 'ok' || nobody.threads.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(nobody.next.matched).toBe(0);
    expect(nobody.inbox.matched).toBe(0);
    expect(nobody.threads.matched).toBe(0);
    expect(readBusWorkMine('atlas', { ...options, with: 'bad label' }))
      .toEqual({ status: 'invalid', reason: 'invalid-with' });
  });

  it('filters wake hints by queue time under the read\'s own strictly-after boundary', () => {
    const options = setup();
    register(options, 'atlas');
    // The send path stamps wall-clock enqueue time; queue rows enqueued
    // directly carry the injected clock, so old/new discrimination is
    // provable here.
    const wake = (id: string, at: number): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: () => at })).toBe('queued');
    };
    wake('wk-old', 1_000);
    wake('wk-edge', 2_000);
    wake('wk-new', 3_000);

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    expect(all.wakes).toMatchObject({ status: 'ok', matched: 3 });

    const result = readBusWorkMine('atlas', { ...options, since: 2_000 });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // readBusWakes keeps hints strictly after sinceAt — the edge-time hint
    // drops where the inclusive sections would keep it.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['wk-new']);
  });

  it('filters the digest to one retained envelope id across the envelope-bearing sections', async () => {
    // Real wall time: mutateBusWorkClaim checks the leased envelope's TTL
    // against Date.now(), not the injected read clock.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Two claimable work envelopes and a worker-handoff addressed to atlas.
    postClaimable(options, 'w-one', { priority: 'P1' });
    postClaimable(options, 'w-two', { priority: 'P0' });
    post('ho-one', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-ID-H', prompt: 'one handoff' }, 'P1');

    // atlas announces a feed job to nova — its work.post wire id is
    // post-RQ-J-1, the citation the jobs/announced sections match on.
    await announce(options, 'atlas', 'RQ-J-1', ['queue:RQ-J-1'], 'agent:nova');

    // Message claims on both work envelopes plus a scope claim with no
    // message at all.
    takeWork(options, 'w-one', 'atlas');
    takeWork(options, 'w-two', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:id-scope', options.clock.now);

    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('w-one');
    wake('w-two');

    // Legacy mailbox mail.
    const mailboxSend = (id: string): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: `legacy ${id}` } }).replayed).toBe(false);
    };
    mailboxSend('mb-one');
    mailboxSend('mb-two');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.announced.status !== 'ok' ||
        all.inbox.status !== 'ok' || all.mailbox.status !== 'ok' || all.awaiting.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(all.next.matched).toBe(2);
    expect(all.handoffs.matched).toBe(1);
    expect(all.jobs.open).toBe(1);
    expect(all.announced.matched).toBe(1);
    expect(all.claims.claims.map(row => row.key).sort())
      .toEqual(['queue:w-one', 'queue:w-two', 'repo:a/b']);
    expect(all.wakes.matched).toBe(2);
    expect(all.inbox.matched).toBe(3);
    expect(all.mailbox.matched).toBe(2);
    expect(all.awaiting.matched).toBe(1);

    // id=w-one keeps only the pending items that ARE envelope w-one:
    // the claimable work row, its message claim, its wake hint and its
    // inbox mail — every other section's count is the filtered total.
    const result = readBusWorkMine('atlas', { ...options, id: 'w-one' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.id).toBe('w-one');
    expect(result.inReplyTo).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain('id=w-one');
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-one']);
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose leased envelope IS w-one;
    // the w-two lease names another envelope and the scope claim no
    // resolved message at all — both stay out under "unknown stays out".
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-one']);
    // No feed job cites w-one as its post/status/result receipt.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['w-one']);
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(1);
    expect(result.inbox.messages.map(message => message.id)).toEqual(['w-one']);
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 0, messages: [] });
    expect(result.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });
    // Board and channels carry no per-item envelope citation the digest
    // can prove and stay whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // id=post-RQ-J-1 exercises the feed citation join: the job's work.post
    // receipt is the wire id the announcement, announced and awaiting
    // sections match — next/handoffs/mailbox/claims name no such envelope.
    const posted = readBusWorkMine('atlas', { ...options, id: 'post-RQ-J-1' });
    expect(posted.status).toBe('ok');
    if (posted.status !== 'ok') throw new Error('unreachable');
    expect(posted.id).toBe('post-RQ-J-1');
    if (posted.jobs.status !== 'ok' || posted.announced.status !== 'ok' ||
        posted.next.status !== 'ok' || posted.handoffs.status !== 'ok' ||
        posted.claims.status !== 'ok' || posted.inbox.status !== 'ok' ||
        posted.mailbox.status !== 'ok' || posted.wakes.status !== 'ok' ||
        posted.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(posted.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-1']);
    expect(posted.announced.items.map(entry => entry.id)).toEqual(['RQ-J-1']);
    expect(posted.next.matched).toBe(0);
    expect(posted.handoffs.matched).toBe(0);
    expect(posted.claims.claims).toEqual([]);
    expect(posted.inbox.matched).toBe(0);
    expect(posted.mailbox.matched).toBe(0);
    expect(posted.wakes.matched).toBe(0);
    // The announcement thread survives the conversations id filter: its
    // member message IS post-RQ-J-1, atlas's own unanswered ask.
    expect(posted.awaiting.items.map(item => item.messageId)).toEqual(['post-RQ-J-1']);

    // An id nothing on the bus carries is an honest empty match — never
    // an error and never a widened one.
    const none = readBusWorkMine('atlas', { ...options, id: 'no-such-envelope' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    expect(none.id).toBe('no-such-envelope');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.jobs.open).toBe(0);
    expect(none.announced.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);

    // A value outside the printable-label bound is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, id: 'bad id' }))
      .toEqual({ status: 'invalid', reason: 'invalid-id' });
    expect(readBusWorkMine('atlas', { ...options, inReplyTo: 'bad id' }))
      .toEqual({ status: 'invalid', reason: 'invalid-in-reply-to' });
  });

  it('filters the digest to items citing one retained envelope through inReplyTo', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // The envelope being answered — claimable work so it joins no
    // conversation thread of its own.
    postClaimable(options, 'orig-1');
    // Pending items citing orig-1 through their own inReplyTo field: a
    // claimable work receipt (kind:'work' tolerates extra fields), a
    // note thread reply, and legacy mailbox mail.
    postClaimable(options, 'reply-w',
      { body: { kind: 'work', text: 'work answering orig', inReplyTo: 'orig-1' }, priority: 'P1' });
    // One thread carrying the citation on a member message while its
    // latest message is still an unanswered ask to atlas: th-1-cite
    // classifies reply (every bus read maps inReplyTo to reply, never
    // ask), th-2-ask is the waiting tail — ids order the sort so th-2-ask
    // stays last at the shared timestamp.
    post('th-1-cite', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'the citation', thread: 't-reply', inReplyTo: 'orig-1' });
    post('th-2-ask', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'still there?', thread: 't-reply' });
    post('ho-plain', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-IRT-H', prompt: 'plain handoff' }, 'P2');
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-reply', { text: 'legacy reply', inReplyTo: 'orig-1' });
    mailboxSend('mb-plain', { text: 'legacy plain' });

    // Feed announcements that carry no inReplyTo citation: one ghost job
    // atlas can claim, one atlas announced to nova — both must stay
    // listed unfiltered, proving the feed sections never evaluate the
    // citation they cannot see.
    await announce(options, 'ghost', 'RQ-J-R', ['queue:RQ-J-R'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-MINE', ['queue:RQ-J-MINE'], 'agent:nova');

    // Message claims on both work envelopes plus a scope claim.
    takeWork(options, 'orig-1', 'atlas');
    takeWork(options, 'reply-w', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:irt-scope', options.clock.now);

    // Wake hints whose bus.send ids are the envelopes they refer to:
    // reply-w's body cites orig-1, orig-1's cites nothing.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('reply-w');
    wake('orig-1');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.announced.status !== 'ok' ||
        all.inbox.status !== 'ok' || all.mailbox.status !== 'ok' || all.threads.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(all.next.matched).toBe(2);
    expect(all.handoffs.matched).toBe(1);
    expect(all.jobs.open).toBe(2);
    expect(all.announced.matched).toBe(1);
    expect(all.wakes.matched).toBe(2);
    expect(all.inbox.matched).toBe(6);
    expect(all.mailbox.matched).toBe(2);
    expect(all.threads.matched).toBe(3);

    // inReplyTo=orig-1 keeps only pending items whose body cites orig-1
    // through its own inReplyTo field — the same own-property exact match
    // every bus --in-reply-to read applies, never the replyTo alias.
    const result = readBusWorkMine('atlas', { ...options, inReplyTo: 'orig-1' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.inReplyTo).toBe('orig-1');
    expect(result.id).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain('in-reply-to=orig-1');
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['reply-w']);
    // Worker-handoff bodies are a strict {kind, taskId, prompt} record —
    // they can never carry an inReplyTo citation, so the section is
    // provably empty under the filter.
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose leased envelope cites
    // orig-1; the resolved message now carries the citation verbatim.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:reply-w']);
    const leased = result.claims.claims[0]!.message;
    expect(leased?.status === 'resolved' ? leased.inReplyTo : null).toBe('orig-1');
    // Feed jobs and announced jobs carry no retained body citation in
    // their projections, so both stay whole under the filter.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    // The conversations read keeps only threads with a member message
    // citing orig-1: t-reply survives on th-1-cite while its unanswered
    // th-2-ask tail still waits on atlas; the announcements' and
    // orig-1-free threads drop.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 1 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.messageId)).toEqual(['th-2-ask']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });
    // wakes keep only the hint whose resolved referent cites orig-1.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['reply-w']);
    // inbox and mailbox keep only mail whose body cites orig-1.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(2);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['reply-w', 'th-1-cite']);
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-reply']);
    // Board, channels and seats carry no retained body citation and stay
    // whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // A citation nothing on the bus carries is an honest empty match on
    // the citation-bearing sections while the unfiltered feed sections
    // still report their own totals.
    const none = readBusWorkMine('atlas', { ...options, inReplyTo: 'no-such-cite' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.jobs.open).toBe(2);
    expect(none.announced.matched).toBe(1);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);
  });

  it('filters the digest to pending items whose body carries one kind discriminator', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    // atlas also answers the fleet.deploy topic label — a protocol task's
    // `to` must equal its namespaced topic, so the alias is what makes the
    // task envelope atlas's pending work.
    registerAgentIdentity({ handle: 'atlas', aliases: ['fleet.deploy'],
      runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Pending items of every body kind the discriminator can name:
    // claimable work (kind:'work'), a protocol task (protocol.kind), a
    // worker-handoff assignment, a note and a kindless legacy body.
    postClaimable(options, 'w-work');
    post('w-task', 'agent:nova', 'fleet.deploy',
      { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy', payload_ref: 'deploy-ref-1' },
        correlation_id: 'c-bk', payload: {} });
    post('ho-handoff', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-BK-H', prompt: 'kinded handoff' }, 'P2');
    post('note-mail', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'just a note' });
    post('kindless-mail', 'agent:nova', 'agent:atlas', { text: 'no discriminator' });
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-work', { kind: 'work', text: 'legacy work' });
    mailboxSend('mb-note', { kind: 'note', text: 'legacy note' });
    mailboxSend('mb-kindless', { text: 'legacy kindless' });

    // Feed jobs whose citation slots carry different receipt kinds: one
    // ghost job atlas can claim that a status receipt has moved
    // (work.status citation), one atlas announced to nova that a result
    // receipt cites (work.result citation) — and every job cites its
    // work.post announcement.
    await announce(options, 'ghost', 'RQ-J-OPEN', ['queue:RQ-J-OPEN'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-J-ANN', ['queue:RQ-J-ANN'], 'agent:nova');
    // rescheduled keeps the job in the open set while its work.status
    // receipt still lands on the feed line's statusId citation.
    expect(await updateWorkStatus({ from: 'ghost', jobId: 'RQ-J-OPEN', status: 'rescheduled', id: 'ws-open' },
      options)).toMatchObject({ status: 'posted' });
    const postResult = (id: string, jobId: string, outcome: string): void => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'leaders', priority: 'P2', ttl: 120_000,
        body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
          queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome } };
      expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    };
    postResult('res-ann', 'RQ-J-ANN', 'complete');

    // Message claims on both claimable envelopes plus a scope claim —
    // each claim's resolved message carries its own body kind.
    takeWork(options, 'w-work', 'atlas');
    takeWork(options, 'w-task', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:bk-scope', options.clock.now);

    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('w-work');
    wake('w-task');
    wake('ho-handoff');
    wake('note-mail');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.announced.status !== 'ok' ||
        all.inbox.status !== 'ok' || all.mailbox.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(all.next.matched).toBe(2);
    expect(all.handoffs.matched).toBe(1);
    expect(all.jobs.open).toBe(2);
    expect(all.announced.matched).toBe(1);
    expect(all.wakes.matched).toBe(4);
    expect(all.inbox.matched).toBe(6);
    expect(all.mailbox.matched).toBe(3);

    // bodyKind=work keeps only pending items whose body reports the work
    // discriminator — the same busBodyKind match every bus --body-kind
    // read applies, exact and case-sensitive.
    const result = readBusWorkMine('atlas', { ...options, bodyKind: 'work' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.bodyKind).toBe('work');
    expect(result.inReplyTo).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain('body-kind=work');
    expect(result.next).toMatchObject({ status: 'ok', matched: 1 });
    if (result.next.status !== 'ok') throw new Error('unreachable');
    expect(result.next.items.map(item => item.id)).toEqual(['w-work']);
    // The protocol task reports 'task', the handoff 'worker-handoff' —
    // neither answers under 'work'.
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose leased envelope reports
    // work; the task claim and the scope claim name no provable kind and
    // never list.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:w-work']);
    const leased = result.claims.claims[0]!.message;
    expect(leased?.status === 'resolved' ? leased.bodyKind : null).toBe('work');
    // The feed fixes each citation slot's kind, so bare 'work' cites no
    // receipt a job line carries — both feed sections are an honest
    // empty match.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0 });
    // wakes keep only the hint whose resolved referent reports work.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['w-work']);
    // inbox and mailbox keep only mail whose body reports work — the
    // work.post announcement, the task, the handoff, the note and the
    // kindless body all stay out.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(1);
    expect(result.inbox.messages.map(message => message.id)).toEqual(['w-work']);
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-work']);
    // The thread sections pass the filter to the shared conversations
    // read — no member message reports work, so every thread drops.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });
    // Board, channels and seats carry no per-item retained body and
    // stay whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // bodyKind=task keeps the protocol task — its protocol.kind
    // discriminator — and drops the kind:'work' receipt under the same
    // exact match.
    const tasked = readBusWorkMine('atlas', { ...options, bodyKind: 'task' });
    expect(tasked.status).toBe('ok');
    if (tasked.status !== 'ok') throw new Error('unreachable');
    expect(tasked.next).toMatchObject({ status: 'ok', matched: 1 });
    if (tasked.next.status !== 'ok') throw new Error('unreachable');
    expect(tasked.next.items.map(item => item.id)).toEqual(['w-task']);
    expect(tasked.next.items[0]).toMatchObject({ kind: 'task' });
    expect(tasked.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    expect(tasked.claims.status).toBe('ok');
    if (tasked.claims.status !== 'ok') throw new Error('unreachable');
    expect(tasked.claims.claims.map(row =>
      row.message?.status === 'resolved' ? row.message.id : row.key)).toEqual(['w-task']);
    expect(tasked.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(tasked.announced).toMatchObject({ status: 'ok', matched: 0 });
    expect(tasked.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (tasked.wakes.status !== 'ok') throw new Error('unreachable');
    expect(tasked.wakes.wakes.map(row => row.id)).toEqual(['w-task']);
    expect(tasked.inbox.status).toBe('ok');
    if (tasked.inbox.status !== 'ok') throw new Error('unreachable');
    expect(tasked.inbox.matched).toBe(1);
    expect(tasked.inbox.messages.map(message => message.id)).toEqual(['w-task']);
    expect(tasked.mailbox).toMatchObject({ status: 'ok', matched: 0 });
    expect(tasked.board).toEqual(all.board);
    expect(tasked.channels).toEqual(all.channels);

    // bodyKind=worker-handoff keeps the handoff assignment everywhere
    // its kind reaches and empties the rest honestly.
    const handoff = readBusWorkMine('atlas', { ...options, bodyKind: 'worker-handoff' });
    expect(handoff.status).toBe('ok');
    if (handoff.status !== 'ok') throw new Error('unreachable');
    expect(handoff.handoffs).toMatchObject({ status: 'ok', matched: 1 });
    if (handoff.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(handoff.handoffs.items.map(item => item.id)).toEqual(['ho-handoff']);
    expect(handoff.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(handoff.claims.status).toBe('ok');
    if (handoff.claims.status !== 'ok') throw new Error('unreachable');
    expect(handoff.claims.claims).toEqual([]);
    expect(handoff.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(handoff.announced).toMatchObject({ status: 'ok', matched: 0 });
    expect(handoff.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (handoff.wakes.status !== 'ok') throw new Error('unreachable');
    expect(handoff.wakes.wakes.map(row => row.id)).toEqual(['ho-handoff']);
    expect(handoff.inbox.status).toBe('ok');
    if (handoff.inbox.status !== 'ok') throw new Error('unreachable');
    expect(handoff.inbox.matched).toBe(1);
    expect(handoff.inbox.messages.map(message => message.id)).toEqual(['ho-handoff']);
    expect(handoff.mailbox).toMatchObject({ status: 'ok', matched: 0 });
    expect(handoff.board).toEqual(all.board);
    expect(handoff.channels).toEqual(all.channels);

    // The feed citation kinds: work.post keeps every job (each cites
    // its announcement), work.status keeps the job a status receipt
    // moved, work.result keeps the job a result receipt cites — and the
    // work.post announcement envelope itself is atlas's inbox mail.
    const posted = readBusWorkMine('atlas', { ...options, bodyKind: 'work.post' });
    expect(posted.status).toBe('ok');
    if (posted.status !== 'ok') throw new Error('unreachable');
    expect(posted.jobs).toMatchObject({ status: 'ok', open: 2 });
    expect(posted.announced).toMatchObject({ status: 'ok', matched: 1 });
    expect(posted.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(posted.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    expect(posted.claims.status).toBe('ok');
    if (posted.claims.status !== 'ok') throw new Error('unreachable');
    expect(posted.claims.claims).toEqual([]);
    expect(posted.mailbox).toMatchObject({ status: 'ok', matched: 0 });
    expect(posted.wakes).toMatchObject({ status: 'ok', matched: 0 });
    expect(posted.inbox.status).toBe('ok');
    if (posted.inbox.status !== 'ok') throw new Error('unreachable');
    expect(posted.inbox.matched).toBe(1);
    expect(posted.inbox.messages.map(message => message.id)).toEqual(['post-RQ-J-OPEN']);
    const statused = readBusWorkMine('atlas', { ...options, bodyKind: 'work.status' });
    expect(statused.status).toBe('ok');
    if (statused.status !== 'ok' || statused.jobs.status !== 'ok') throw new Error('unreachable');
    expect(statused.jobs.open).toBe(1);
    expect(statused.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-OPEN']);
    expect(statused.announced).toMatchObject({ status: 'ok', matched: 0 });
    const resulted = readBusWorkMine('atlas', { ...options, bodyKind: 'work.result' });
    expect(resulted.status).toBe('ok');
    if (resulted.status !== 'ok' || resulted.jobs.status !== 'ok') throw new Error('unreachable');
    expect(resulted.jobs.open).toBe(1);
    expect(resulted.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-J-ANN']);
    expect(resulted.announced).toMatchObject({ status: 'ok', matched: 1 });

    // A kind nothing on the bus carries is an honest empty match on
    // every filtered section — never an error and never a widened one.
    const none = readBusWorkMine('atlas', { ...options, bodyKind: 'no-such-kind' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.jobs.open).toBe(0);
    expect(none.announced.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);

    // A value outside the printable-label bound is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, bodyKind: 'bad id' }))
      .toEqual({ status: 'invalid', reason: 'invalid-body-kind' });
  });

  it('filters the digest to pending items tied to a work.result receipt reporting one outcome', async () => {
    const options = setup(Date.now());
    // Announcements need a provider: each identity carries a runtime like
    // the body-kind filter test's senders do.
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Open feed jobs whose newest retained work.result citation reports a
    // different outcome — plus one nothing has reported on, which never
    // matches any --result read. The atlas-addressed result envelopes
    // double as the feed citations (the feed cites any retained
    // work.result naming the job) and as the agent's own pending mail.
    await announce(options, 'ghost', 'RQ-RES-C', ['queue:RQ-RES-C'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-RES-F', ['queue:RQ-RES-F'], 'agent:nova');
    await announce(options, 'atlas', 'RQ-RES-A', ['queue:RQ-RES-A'], 'agent:nova');
    await announce(options, 'ghost', 'RQ-RES-N', ['queue:RQ-RES-N'], 'agent:atlas');
    const postResult = (id: string, jobId: string, body: Record<string, unknown>): void => {
      const envelope: BusEnvelope = { id, from: 'agent:nova', to: 'agent:atlas', priority: 'P2',
        ttl: 120_000,
        body: { kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
          queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ...body } };
      expect(appendBusInbox(envelope, { root: options.root, now: options.now }).status).toBe('posted');
    };
    postResult('res-mail-c', 'RQ-RES-C', { outcome: 'complete' });
    postResult('res-mail-f', 'RQ-RES-F', { outcome: 'failed' });
    postResult('res-mail-a', 'RQ-RES-A', { outcome: 'admitted' });
    // A work.result carrying no outcome: schema-invalid for the feed
    // citation and outcome-less for every own-field match — it lists
    // unfiltered but never under --result.
    postResult('res-mail-none', 'RQ-RES-N', {});
    // A non-result body that must stay out under every outcome.
    post('note-mail', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'just a note' });
    // Legacy mailbox mail in the same shapes.
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-result-f', { kind: 'work.result', jobId: 'RQ-RES-F', claimKey: 'queue:RQ-RES-F',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-cccccccccccccccccccccccccccccccc', outcome: 'failed' });
    mailboxSend('mb-result-c', { kind: 'work.result', jobId: 'RQ-RES-C', claimKey: 'queue:RQ-RES-C',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd', outcome: 'complete' });
    mailboxSend('mb-note', { kind: 'note', text: 'legacy note' });
    // Pending work of the kinds --result can never keep: claimable work
    // and a worker-handoff assignment.
    postClaimable(options, 'w-work');
    post('ho-handoff', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-RES-H', prompt: 'handoff' }, 'P2');
    // Message claims on each result outcome plus the claimable work and
    // the outcome-less result — only a resolved leased envelope reporting
    // the filtered outcome may list.
    takeWork(options, 'res-mail-c', 'atlas');
    takeWork(options, 'res-mail-f', 'atlas');
    takeWork(options, 'res-mail-a', 'atlas');
    takeWork(options, 'res-mail-none', 'atlas');
    takeWork(options, 'w-work', 'atlas');
    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('res-mail-c');
    wake('res-mail-f');
    wake('res-mail-a');
    wake('res-mail-none');
    wake('w-work');
    wake('note-mail');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.jobs.status !== 'ok' || all.announced.status !== 'ok') throw new Error('unreachable');
    expect(all.jobs.open).toBe(4);
    expect(all.announced.matched).toBe(2);

    // result=failed keeps only pending items tied to a work.result
    // receipt reporting failed — the same kind-scoped busBodyResultOutcome
    // own-field match every bus --result read applies.
    const failed = readBusWorkMine('atlas', { ...options, result: 'failed' });
    expect(failed.status).toBe('ok');
    if (failed.status !== 'ok') throw new Error('unreachable');
    expect(failed.result).toBe('failed');
    expect(failed.bodyKind).toBeUndefined();
    expect(formatBusWorkMine(failed)[0]).toContain('result=failed');
    // jobs/announced keep the feed jobs whose newest retained work.result
    // citation reports failed — the feed's own --result rule.
    expect(failed.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (failed.jobs.status !== 'ok') throw new Error('unreachable');
    expect(failed.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-RES-F']);
    expect(failed.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (failed.announced.status !== 'ok') throw new Error('unreachable');
    expect(failed.announced.items.map(item => item.id)).toEqual(['RQ-RES-F']);
    // next/handoffs/mailbox keep envelopes whose body is a work.result
    // reporting failed — claimable work and worker-handoff bodies never
    // match, so the pending-work sections are provably empty.
    expect(failed.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(failed.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose resolved leased envelope
    // reports failed; the complete/admitted/outcome-less/work claims name
    // no provable failed outcome and never list.
    expect(failed.claims.status).toBe('ok');
    if (failed.claims.status !== 'ok') throw new Error('unreachable');
    expect(failed.claims.claims.map(row => row.key)).toEqual(['queue:res-mail-f']);
    const leasedFailed = failed.claims.claims[0]!.message;
    expect(leasedFailed?.status === 'resolved' ? leasedFailed.resultOutcome : null).toBe('failed');
    // wakes and inbox pass the outcome to their own reads' result
    // filters — only the hint and the mail whose resolved referent/body
    // reports failed survive.
    expect(failed.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (failed.wakes.status !== 'ok') throw new Error('unreachable');
    expect(failed.wakes.wakes.map(row => row.id)).toEqual(['res-mail-f']);
    expect(failed.inbox.status).toBe('ok');
    if (failed.inbox.status !== 'ok') throw new Error('unreachable');
    expect(failed.inbox.matched).toBe(1);
    expect(failed.inbox.messages.map(message => message.id)).toEqual(['res-mail-f']);
    expect(failed.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (failed.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(failed.mailbox.messages.map(message => message.id)).toEqual(['mb-result-f']);
    // The thread sections pass the outcome to the shared conversations
    // read's own member-message result filter: the blocked thread whose
    // member reports failed survives, while the worker-handoff thread —
    // no member reports failed — drops, the same whole-thread member
    // match `agents conversations --result` applies. Board and channels
    // carry no per-item result evidence and stay whole.
    expect(failed.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(failed.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(failed.blocked).toMatchObject({ status: 'ok', matched: 1 });
    if (failed.blocked.status !== 'ok') throw new Error('unreachable');
    expect(failed.blocked.items.map(item => item.id)).toEqual(['job:RQ-RES-F']);
    expect(failed.board).toEqual(all.board);
    expect(failed.channels).toEqual(all.channels);

    // result=complete keeps the mirror image: the complete-cited job,
    // its claim and its mail — atlas's own announcements report failed
    // and admitted, so announced comes back honestly empty.
    const complete = readBusWorkMine('atlas', { ...options, result: 'complete' });
    expect(complete.status).toBe('ok');
    if (complete.status !== 'ok') throw new Error('unreachable');
    expect(complete.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (complete.jobs.status !== 'ok') throw new Error('unreachable');
    expect(complete.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-RES-C']);
    expect(complete.announced).toMatchObject({ status: 'ok', matched: 0 });
    expect(complete.claims.status).toBe('ok');
    if (complete.claims.status !== 'ok') throw new Error('unreachable');
    expect(complete.claims.claims.map(row => row.key)).toEqual(['queue:res-mail-c']);
    expect(complete.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (complete.wakes.status !== 'ok') throw new Error('unreachable');
    expect(complete.wakes.wakes.map(row => row.id)).toEqual(['res-mail-c']);
    expect(complete.inbox.status).toBe('ok');
    if (complete.inbox.status !== 'ok') throw new Error('unreachable');
    expect(complete.inbox.messages.map(message => message.id)).toEqual(['res-mail-c']);
    expect(complete.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (complete.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(complete.mailbox.messages.map(message => message.id)).toEqual(['mb-result-c']);
    expect(complete.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(complete.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // No member of any waiting, awaiting or blocked thread reports
    // complete — the failed-report thread's members name no complete
    // outcome — so the thread sections come back honestly empty while
    // board and channels stay whole.
    expect(complete.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(complete.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(complete.blocked).toMatchObject({ status: 'ok', matched: 0 });
    expect(complete.board).toEqual(all.board);
    expect(complete.channels).toEqual(all.channels);

    // result=admitted keeps atlas's own admitted announcement on both
    // feed views and its claim/mail/wake — the outcome filter composes
    // with the announcer and addressed rules exactly like the feed's.
    const admitted = readBusWorkMine('atlas', { ...options, result: 'admitted' });
    expect(admitted.status).toBe('ok');
    if (admitted.status !== 'ok') throw new Error('unreachable');
    expect(admitted.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (admitted.jobs.status !== 'ok') throw new Error('unreachable');
    expect(admitted.jobs.jobs.map(entry => entry.id)).toEqual(['RQ-RES-A']);
    expect(admitted.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (admitted.announced.status !== 'ok') throw new Error('unreachable');
    expect(admitted.announced.items.map(item => item.id)).toEqual(['RQ-RES-A']);
    expect(admitted.claims.status).toBe('ok');
    if (admitted.claims.status !== 'ok') throw new Error('unreachable');
    expect(admitted.claims.claims.map(row => row.key)).toEqual(['queue:res-mail-a']);
    expect(admitted.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (admitted.wakes.status !== 'ok') throw new Error('unreachable');
    expect(admitted.wakes.wakes.map(row => row.id)).toEqual(['res-mail-a']);
    expect(admitted.inbox.status).toBe('ok');
    if (admitted.inbox.status !== 'ok') throw new Error('unreachable');
    expect(admitted.inbox.messages.map(message => message.id)).toEqual(['res-mail-a']);
    expect(admitted.mailbox).toMatchObject({ status: 'ok', matched: 0 });
    // The admitted report sits on a thread that is neither waiting on
    // atlas, awaiting its reply nor blocked, so no thread section lists
    // it; board and channels stay whole.
    expect(admitted.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(admitted.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(admitted.blocked).toMatchObject({ status: 'ok', matched: 0 });
    expect(admitted.board).toEqual(all.board);
    expect(admitted.channels).toEqual(all.channels);

    // result=reserved is an outcome nothing on the bus reports — an
    // honest empty match on every filtered section, never an error and
    // never a widened one; the unfiltered-evidence sections still read
    // whole.
    const reserved = readBusWorkMine('atlas', { ...options, result: 'reserved' });
    expect(reserved.status).toBe('ok');
    if (reserved.status !== 'ok') throw new Error('unreachable');
    if (reserved.next.status !== 'ok' || reserved.jobs.status !== 'ok' ||
        reserved.announced.status !== 'ok' || reserved.wakes.status !== 'ok' ||
        reserved.inbox.status !== 'ok' || reserved.mailbox.status !== 'ok' ||
        reserved.claims.status !== 'ok' || reserved.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(reserved.next.matched).toBe(0);
    expect(reserved.handoffs.matched).toBe(0);
    expect(reserved.jobs.open).toBe(0);
    expect(reserved.announced.matched).toBe(0);
    expect(reserved.wakes.matched).toBe(0);
    expect(reserved.inbox.matched).toBe(0);
    expect(reserved.mailbox.matched).toBe(0);
    expect(reserved.claims.claims).toEqual([]);
    // No member of any thread reports reserved either, so the thread
    // sections are an honest empty match too; board and channels stay
    // whole.
    expect(reserved.threads).toMatchObject({ status: 'ok', matched: 0 });
    expect(reserved.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(reserved.blocked).toMatchObject({ status: 'ok', matched: 0 });
    expect(reserved.board).toEqual(all.board);
    expect(reserved.channels).toEqual(all.channels);

    // A value outside WORK_RESULT_OUTCOMES is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, result: 'bogus' as never }))
      .toEqual({ status: 'invalid', reason: 'invalid-result' });
  });

  it('filters the digest to pending items tied to one v2 conversation thread label', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Pending work of the kinds --thread can never keep: claimable work
    // and a worker-handoff assignment declare no thread label.
    postClaimable(options, 'work-free');
    post('ho-plain', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-TH-H', prompt: 'plain handoff' }, 'P2');
    // Two labelled threads plus unlabelled mail: slice-1 carries a reply
    // and its unanswered ask tail, slice-2 one ask, note-free no label at
    // all (the synthesized pair bucket). Every note is addressed to atlas.
    post('th-1-note', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'context in slice', thread: 'slice-1', inReplyTo: 'work-free' });
    post('th-2-ask', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'still there?', thread: 'slice-1' });
    post('th-other', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'other slice still open?', thread: 'slice-2' });
    post('note-free', 'agent:nova', 'agent:atlas',
      { kind: 'note', text: 'no thread label' });
    // Legacy mailbox mail in the same shapes.
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-t1', { kind: 'note', text: 'legacy slice', thread: 'slice-1' });
    mailboxSend('mb-free', { text: 'legacy plain' });
    // Feed announcements carry no thread label in their projections —
    // one ghost job atlas can claim, one atlas announced to nova.
    await announce(options, 'ghost', 'RQ-T-R', ['queue:RQ-T-R'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-T-MINE', ['queue:RQ-T-MINE'], 'agent:nova');
    // Message claims on the labelled and unlabelled envelopes plus a
    // scope claim — only a resolved leased envelope whose body carries
    // the filtered label may list.
    takeWork(options, 'th-1-note', 'atlas');
    takeWork(options, 'th-other', 'atlas');
    takeWork(options, 'work-free', 'atlas');
    takeWork(options, 'note-free', 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:th-scope', options.clock.now);
    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('th-1-note');
    wake('th-2-ask');
    wake('th-other');
    wake('work-free');
    wake('note-free');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.announced.status !== 'ok' ||
        all.inbox.status !== 'ok' || all.mailbox.status !== 'ok' || all.threads.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(all.next.matched).toBe(1);
    expect(all.handoffs.matched).toBe(1);
    expect(all.wakes.matched).toBe(5);
    // work-free, ho-plain, the four notes and the ghost announcement all
    // land in atlas's inbox; the atlas announcement goes to nova.
    expect(all.inbox.matched).toBe(7);
    expect(all.mailbox.matched).toBe(2);
    // slice-1 and slice-2 wait on atlas's answer, the worker-handoff
    // assignment waits on its recipient and the ghost announcement's
    // work.post reads as an ask — four waiting threads.
    expect(all.threads.matched).toBe(4);
    expect(all.jobs.open).toBe(2);
    expect(all.announced.matched).toBe(1);

    // thread=slice-1 keeps only pending items tied to that v2 thread
    // label — the same kind-scoped busBodyThread own-field match every
    // bus --thread read applies.
    const result = readBusWorkMine('atlas', { ...options, thread: 'slice-1' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.thread).toBe('slice-1');
    expect(result.result).toBeUndefined();
    expect(formatBusWorkMine(result)[0]).toContain('thread=slice-1');
    // Claimable work and worker-handoff bodies declare no thread label,
    // so the pending-work sections are provably empty under the filter.
    expect(result.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep only the message claim whose resolved leased envelope
    // carries slice-1; the slice-2, work and unlabelled-note claims name
    // no provable slice-1 thread and never list.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    expect(result.claims.claims.map(row => row.key)).toEqual(['queue:th-1-note']);
    const leased = result.claims.claims[0]!.message;
    expect(leased?.status === 'resolved' ? leased.thread : null).toBe('slice-1');
    // Feed jobs and announced jobs carry no per-item thread label in
    // their projections, so both stay whole under the filter.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 2 });
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    // The conversations read keeps only threads with a member message
    // whose declared conversation bucket equals slice-1: the labelled
    // thread survives on its unanswered ask tail while the slice-2,
    // pair-bucket and job-bucket threads drop.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 1 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.id)).toEqual(['slice-1']);
    expect(result.threads.items.map(item => item.messageId)).toEqual(['th-2-ask']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });
    // wakes keep only the hints whose resolved referent is a note/context
    // body carrying slice-1.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 2 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id).sort()).toEqual(['th-1-note', 'th-2-ask']);
    // inbox and mailbox keep only mail whose body carries slice-1.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(2);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['th-1-note', 'th-2-ask']);
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-t1']);
    // Board, channels and seats carry no per-item thread label and stay
    // whole.
    expect(result.board).toEqual(all.board);
    expect(result.channels).toEqual(all.channels);

    // thread=slice-2 keeps the mirror image: its own claim, mail, wake
    // and waiting thread — nothing from slice-1 or the unlabelled mail.
    const other = readBusWorkMine('atlas', { ...options, thread: 'slice-2' });
    expect(other.status).toBe('ok');
    if (other.status !== 'ok') throw new Error('unreachable');
    expect(other.claims.status).toBe('ok');
    if (other.claims.status !== 'ok') throw new Error('unreachable');
    expect(other.claims.claims.map(row => row.key)).toEqual(['queue:th-other']);
    expect(other.threads).toMatchObject({ status: 'ok', matched: 1 });
    if (other.threads.status !== 'ok') throw new Error('unreachable');
    expect(other.threads.items.map(item => item.id)).toEqual(['slice-2']);
    expect(other.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (other.wakes.status !== 'ok') throw new Error('unreachable');
    expect(other.wakes.wakes.map(row => row.id)).toEqual(['th-other']);
    expect(other.inbox.status).toBe('ok');
    if (other.inbox.status !== 'ok') throw new Error('unreachable');
    expect(other.inbox.messages.map(message => message.id)).toEqual(['th-other']);
    expect(other.mailbox).toMatchObject({ status: 'ok', matched: 0 });
    expect(other.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(other.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    expect(other.awaiting).toMatchObject({ status: 'ok', matched: 0 });
    expect(other.blocked).toMatchObject({ status: 'ok', matched: 0 });
    expect(other.jobs).toMatchObject({ status: 'ok', open: 2 });
    expect(other.announced).toMatchObject({ status: 'ok', matched: 1 });
    expect(other.board).toEqual(all.board);
    expect(other.channels).toEqual(all.channels);

    // A label nothing on the bus carries is an honest empty match on the
    // thread-bearing sections while the unfiltered feed sections still
    // report their own totals.
    const none = readBusWorkMine('atlas', { ...options, thread: 'no-such-thread' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.announced.status !== 'ok' ||
        none.threads.status !== 'ok' || none.awaiting.status !== 'ok' || none.blocked.status !== 'ok' ||
        none.wakes.status !== 'ok' || none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.threads.matched).toBe(0);
    expect(none.awaiting.matched).toBe(0);
    expect(none.blocked.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.jobs.open).toBe(2);
    expect(none.announced.matched).toBe(1);
    expect(none.board).toEqual(all.board);
    expect(none.channels).toEqual(all.channels);

    // A value outside the printable-label bound is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, thread: 'bad id' }))
      .toEqual({ status: 'invalid', reason: 'invalid-thread' });
  });

  it('filters the digest to pending items touching one v2 claim key', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Pending work of the kinds --key can never keep: claimable work and
    // a worker-handoff assignment declare no claim keys.
    postClaimable(options, 'work-free');
    post('ho-plain', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-K-H', prompt: 'plain handoff' }, 'P2');
    // An unlabelled note the keyed result replies to — the pair forms one
    // conversation thread the member-match key filter must keep.
    post('note-free', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'no claim keys' });
    // A work.result receipt declaring repo:a/b — claim-key evidence on an
    // inbox/wakes/mailbox body the pending-work kinds never carry.
    post('res-keyed', 'agent:nova', 'agent:atlas',
      { kind: 'work.result', jobId: 'RQ-K-J', claimKey: 'repo:a/b', inReplyTo: 'note-free',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' });
    // Feed announcements: one declaring repo:a/b scope, one queue-scoped
    // that can never overlap a repo: query.
    await announce(options, 'ghost', 'RQ-K-MINE', ['repo:a/b', 'path:a/b:src/**'], 'agent:atlas');
    await announce(options, 'atlas', 'RQ-K-OTHER', ['queue:RQ-K-OTHER'], 'agent:nova');
    // Coordination claims: one whose own key overlaps, one that cannot.
    claim(options, 'repo:a/b', 'atlas', 'test:k-match', options.clock.now);
    claim(options, 'queue:elsewhere', 'atlas', 'test:k-other', options.clock.now);
    // Message claims on the keyed result and on keyless envelopes — only
    // a resolved leased body declaring an overlapping key may list.
    takeWork(options, 'res-keyed', 'atlas');
    takeWork(options, 'work-free', 'atlas');
    takeWork(options, 'note-free', 'atlas');
    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('res-keyed');
    wake('note-free');
    wake('work-free');
    // Legacy mailbox mail in the same shapes.
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-keyed', { kind: 'work.result', jobId: 'RQ-K-J', claimKey: 'repo:a/b',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-cccccccccccccccccccccccccccccccc', outcome: 'complete' });
    mailboxSend('mb-free', { text: 'legacy plain' });

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.inbox.status !== 'ok' ||
        all.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(all.next.matched).toBe(1);
    expect(all.handoffs.matched).toBe(1);
    expect(all.wakes.matched).toBe(3);
    // work-free, ho-plain, note-free, res-keyed and the ghost work.post
    // announcement all land in atlas's inbox; the atlas announcement
    // goes to nova.
    expect(all.inbox.matched).toBe(5);
    expect(all.mailbox.matched).toBe(2);
    expect(all.jobs.open).toBe(2);

    // key=repo:a/b keeps only pending items provably touching that claim
    // scope — the same busBodyClaimKeyMatch/claimKeysOverlap verdict every
    // bus --key read applies.
    const result = readBusWorkMine('atlas', { ...options, key: 'repo:a/b' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.key).toBe('repo:a/b');
    expect(formatBusWorkMine(result)[0]).toContain('key=repo:a/b');
    // Claimable work and worker-handoff bodies declare no claim keys, so
    // the pending-work sections are provably empty under the filter.
    expect(result.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep the repo:a/b coordination claim and the message claim
    // whose resolved leased body declares it; the queue:elsewhere claim
    // and the claims on keyless envelopes never list.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    const claimKeys = result.claims.claims.map(row => row.key);
    expect(claimKeys).toContain('repo:a/b');
    expect(claimKeys).not.toContain('queue:elsewhere');
    expect(result.claims.claims).toHaveLength(2);
    // The feed keeps only the job whose announced claimKeys overlap —
    // repo:a/b and the path: key inside it — while the queue-scoped
    // announcement drops.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(job => job.id)).toEqual(['RQ-K-MINE']);
    // announced keeps the agent's own announcements — atlas announced only
    // the queue-scoped job, which can never overlap a repo: query.
    expect(result.announced).toMatchObject({ status: 'ok', matched: 0 });
    // inbox keeps the work.result receipt and the work.post announcement
    // whose bodies declare overlapping keys; the keyless note, claimable
    // work and handoff drop.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(2);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['post-RQ-K-MINE', 'res-keyed']);
    // mailbox keeps only the legacy mail whose body declares the key.
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-keyed']);
    // wakes keep only the hint whose resolved referent body declares an
    // overlapping key.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['res-keyed']);
    // The note-free/res-keyed thread survives on its keyed member while
    // keyless exchanges drop.
    expect(result.threads.status).toBe('ok');
    // The fleet-wide context sections stay whole; the no-citation
    // pending sections report honestly empty — 'ok' or the verified-empty
    // 'missing' each section's own read state uses.
    expect(result.channels).toEqual(all.channels);
    for (const section of [result.board, result.coordination, result.forum,
        result.peers, result.peerDispatch, result.orgOutbox, result.subagents,
        result.sessions, result.workBoard, result.claimDrift, result.trail,
        result.deadLetters, result.contextReplies]) {
      if (section === undefined) continue;
      expect(['ok', 'missing']).toContain(section.status);
    }

    // A key nothing on the bus declares is an honest empty match on the
    // key-bearing sections.
    const none = readBusWorkMine('atlas', { ...options, key: 'queue:no-such-scope' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.wakes.status !== 'ok' ||
        none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.jobs.open).toBe(0);
    expect(none.announced).toMatchObject({ status: 'ok', matched: 0 });

    // A value outside the v2 claim-key grammar is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, key: 'bad key' }))
      .toEqual({ status: 'invalid', reason: 'invalid-key' });
  });

  it('filters the digest to pending items scoped to one owner/name repo', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    const post = (id: string, from: string, to: string, body: Record<string, unknown>,
      priority: BusPriority = 'P2'): void => {
      const posted = appendBusInbox({ id, from, to, priority, ttl: 120_000, body },
        { root: options.root, now: options.now });
      expect(posted.status).toBe('posted');
    };

    // Pending work of the kinds --repo can never keep: claimable work and
    // a worker-handoff assignment declare no repo.
    postClaimable(options, 'work-free');
    post('ho-plain', 'agent:nova', 'agent:atlas',
      { kind: 'worker-handoff', taskId: 'RQ-R-H', prompt: 'plain handoff' }, 'P2');
    // An unlabelled note the keyed result replies to — the pair forms one
    // conversation thread the member-match repo filter leaves whole.
    post('note-free', 'agent:nova', 'agent:atlas', { kind: 'note', text: 'no repo' });
    // A work.result receipt declaring repo:a/b claim scope — repo evidence
    // on an inbox/wakes/mailbox body the pending-work kinds never carry.
    post('res-keyed', 'agent:nova', 'agent:atlas',
      { kind: 'work.result', jobId: 'RQ-R-J', claimKey: 'repo:a/b', inReplyTo: 'note-free',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' });
    // Feed announcements: two scoped to a/b (one addressed to atlas, one
    // atlas's own announcement to nova) and two scoped to c/d that can
    // never match a a/b query.
    const announceRepo = async (from: string, jobId: string, repo: string,
      claimKeys: string[], to: string, id: string): Promise<void> => {
      const result = await announceWork({ from, jobId, title: `Job ${jobId}`, repo, claimKeys, to, id }, options);
      expect(result.status).toBe('posted');
    };
    await announceRepo('ghost', 'RQ-R-MINE', 'a/b', ['repo:a/b', 'path:a/b:src/**'], 'agent:atlas', 'post-RQ-R-MINE');
    await announceRepo('ghost', 'RQ-R-OUT', 'c/d', ['repo:c/d'], 'agent:atlas', 'post-RQ-R-OUT');
    await announceRepo('atlas', 'RQ-R-ANN-IN', 'a/b', ['queue:RQ-R-ANN-IN'], 'agent:nova', 'post-RQ-R-ANN-IN');
    await announceRepo('atlas', 'RQ-R-ANN-OUT', 'c/d', ['queue:RQ-R-ANN-OUT'], 'agent:nova', 'post-RQ-R-ANN-OUT');
    // Coordination claims: two whose own keys name a/b or c/d, one that
    // can never prove a repo.
    claim(options, 'repo:a/b', 'atlas', 'test:r-match', options.clock.now);
    claim(options, 'repo:c/d', 'atlas', 'test:r-other', options.clock.now);
    claim(options, 'queue:elsewhere', 'atlas', 'test:r-queue', options.clock.now);
    // Message claims on the keyed result and on keyless envelopes — only
    // a resolved leased body proving the repo may list.
    takeWork(options, 'res-keyed', 'atlas');
    takeWork(options, 'work-free', 'atlas');
    takeWork(options, 'note-free', 'atlas');
    // Status moves on atlas's own announcements so the durable registry
    // keeps one a/b row and one c/d row after the feed forgets them.
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-R-ANN-IN', status: 'running', id: 'ws-rin' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-R-ANN-OUT', status: 'blocked', id: 'ws-rout' }, options))
      .toMatchObject({ status: 'posted' });
    // Wake hints whose bus.send ids are the envelopes they refer to.
    const wake = (id: string): void => {
      expect(enqueueBusWake({ kind: 'bus.send', id, from: 'agent:nova', to: 'agent:atlas' },
        { root: options.runsRoot, now: options.now })).toBe('queued');
    };
    wake('res-keyed');
    wake('note-free');
    wake('work-free');
    // Legacy mailbox mail in the same shapes.
    const mailboxSend = (id: string, body: BusEnvelope['body']): void => {
      expect(createBusMailbox(dirname(options.root), options.now).send({ id, from: 'agent:nova',
        to: 'atlas', priority: 'P2', ttl: 120_000, body }).replayed).toBe(false);
    };
    mailboxSend('mb-keyed', { kind: 'work.result', jobId: 'RQ-R-J', claimKey: 'repo:a/b',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-cccccccccccccccccccccccccccccccc', outcome: 'complete' });
    mailboxSend('mb-free', { text: 'legacy plain' });

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    if (all.next.status !== 'ok' || all.handoffs.status !== 'ok' || all.wakes.status !== 'ok' ||
        all.claims.status !== 'ok' || all.jobs.status !== 'ok' || all.inbox.status !== 'ok' ||
        all.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(all.next.matched).toBe(1);
    expect(all.handoffs.matched).toBe(1);
    expect(all.wakes.matched).toBe(3);
    // work-free, ho-plain, note-free, res-keyed and both ghost work.post
    // announcements land in atlas's inbox; the atlas announcements go to nova.
    expect(all.inbox.matched).toBe(6);
    expect(all.mailbox.matched).toBe(2);
    // Only the two still-queued ghost announcements stay open — the
    // status moves above took atlas's own pair out of the open set.
    expect(all.jobs.open).toBe(2);
    expect(all.announced).toMatchObject({ status: 'ok', matched: 2 });

    // repo=a/b keeps only pending items provably scoped to that repo —
    // the same busWorkFeedRepoKey normalization and lowercase comparison
    // every sibling bus read's --repo applies.
    const result = readBusWorkMine('atlas', { ...options, repo: 'a/b' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.repo).toBe('a/b');
    expect(formatBusWorkMine(result)[0]).toContain('repo=a/b');
    // Claimable work and worker-handoff bodies declare no repo, so the
    // pending-work sections are provably empty under the filter.
    expect(result.next).toMatchObject({ status: 'ok', matched: 0 });
    expect(result.handoffs).toMatchObject({ status: 'ok', matched: 0 });
    // claims keep the repo:a/b coordination claim and the message claim
    // whose resolved leased body proves the repo through its declared
    // claim key; the repo:c/d and queue: claims and the claims on
    // repo-less envelopes never list.
    expect(result.claims.status).toBe('ok');
    if (result.claims.status !== 'ok') throw new Error('unreachable');
    const claimKeys = result.claims.claims.map(row => row.key);
    expect(claimKeys).toContain('repo:a/b');
    expect(claimKeys).not.toContain('repo:c/d');
    expect(claimKeys).not.toContain('queue:elsewhere');
    expect(result.claims.claims).toHaveLength(2);
    // The open set keeps only the job whose announced repo equals the
    // key — the ghost a/b announcement; the c/d announcement drops and
    // atlas's own a/b announcement already left the open set on its
    // status move.
    expect(result.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (result.jobs.status !== 'ok') throw new Error('unreachable');
    expect(result.jobs.jobs.map(job => job.id)).toEqual(['RQ-R-MINE']);
    // announced keeps atlas's own a/b announcement only.
    expect(result.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (result.announced.status !== 'ok') throw new Error('unreachable');
    expect(result.announced.items.map(item => item.id)).toEqual(['RQ-R-ANN-IN']);
    // inbox keeps the work.result receipt (declared repo:a/b claim key)
    // and the a/b work.post announcement (its own repo field); the c/d
    // announcement and the repo-less note, claimable work and handoff drop.
    expect(result.inbox.status).toBe('ok');
    if (result.inbox.status !== 'ok') throw new Error('unreachable');
    expect(result.inbox.matched).toBe(2);
    expect(result.inbox.messages.map(message => message.id).sort())
      .toEqual(['post-RQ-R-MINE', 'res-keyed']);
    // mailbox keeps only the legacy mail whose body proves the repo.
    expect(result.mailbox).toMatchObject({ status: 'ok', matched: 1 });
    if (result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['mb-keyed']);
    // wakes keep only the hint whose resolved referent body proves the repo.
    expect(result.wakes).toMatchObject({ status: 'ok', matched: 1 });
    if (result.wakes.status !== 'ok') throw new Error('unreachable');
    expect(result.wakes.wakes.map(row => row.id)).toEqual(['res-keyed']);
    // The three thread sections share the conversations read's repo
    // filter: a thread survives only when a member body provably scopes
    // to a/b — the ghost a/b post's ask to atlas and atlas's own a/b
    // announcement ask — while the c/d threads and every repo-less
    // exchange (the handoff, the claimable work) drop.
    expect(result.threads).toMatchObject({ status: 'ok', matched: 1 });
    if (result.threads.status !== 'ok') throw new Error('unreachable');
    expect(result.threads.items.map(item => item.id)).toEqual(['job:RQ-R-MINE']);
    expect(result.awaiting).toMatchObject({ status: 'ok', matched: 1 });
    if (result.awaiting.status !== 'ok') throw new Error('unreachable');
    expect(result.awaiting.items.map(item => item.id)).toEqual(['job:RQ-R-ANN-IN']);
    expect(result.blocked).toMatchObject({ status: 'ok', matched: 0 });
    // The fleet-wide context sections stay whole; the no-repo-evidence
    // pending sections report honestly empty — 'ok' or the verified-empty
    // 'missing' each section's own read state uses.
    expect(result.channels).toEqual(all.channels);
    expect(result.sendGate).toEqual(all.sendGate);
    expect(result.busMirror).toEqual(all.busMirror);
    expect(result.claimDrift).toEqual(all.claimDrift);
    for (const section of [result.board, result.coordination, result.forum,
        result.peers, result.peerDispatch, result.orgOutbox, result.subagents,
        result.sessions, result.workBoard, result.trail,
        result.deadLetters, result.contextReplies]) {
      if (section === undefined) continue;
      expect(['ok', 'missing']).toContain(section.status);
    }

    // key and repo compose conjunctively: a claim must satisfy both, so a
    // repo:c/d query under key repo:a/b keeps nothing.
    const both = readBusWorkMine('atlas', { ...options, key: 'repo:a/b', repo: 'c/d' });
    expect(both.status).toBe('ok');
    if (both.status !== 'ok') throw new Error('unreachable');
    if (both.claims.status !== 'ok' || both.jobs.status !== 'ok') throw new Error('unreachable');
    expect(both.claims.claims).toEqual([]);
    expect(both.jobs.open).toBe(0);
    const same = readBusWorkMine('atlas', { ...options, key: 'repo:a/b', repo: 'a/b' });
    expect(same.status).toBe('ok');
    if (same.status !== 'ok' || same.claims.status !== 'ok') throw new Error('unreachable');
    expect(same.claims.claims).toHaveLength(2);

    // Roll the clock past the work TTL: the feed forgets every job and
    // the durable statuses registry is the only trace — the repo filter
    // keeps only the row whose recorded repo equals the key.
    options.clock.now += 8 * 24 * 60 * 60 * 1000;
    const forgotten = readBusWorkMine('atlas', { ...options, repo: 'a/b' });
    expect(forgotten.status).toBe('ok');
    if (forgotten.status !== 'ok' || forgotten.statuses.status !== 'ok') throw new Error('unreachable');
    expect(forgotten.statuses).toMatchObject({ status: 'ok', matched: 1 });
    expect(forgotten.statuses.items.map(item => item.jobId)).toEqual(['RQ-R-ANN-IN']);
    const forgottenAll = readBusWorkMine('atlas', options);
    expect(forgottenAll.status).toBe('ok');
    if (forgottenAll.status !== 'ok' || forgottenAll.statuses.status !== 'ok') throw new Error('unreachable');
    expect(forgottenAll.statuses).toMatchObject({ status: 'ok', matched: 2 });

    // A repo nothing on the bus carries is an honest empty match on the
    // repo-bearing sections.
    const none = readBusWorkMine('atlas', { ...options, repo: 'z/z' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    if (none.next.status !== 'ok' || none.jobs.status !== 'ok' || none.wakes.status !== 'ok' ||
        none.inbox.status !== 'ok' || none.mailbox.status !== 'ok' ||
        none.claims.status !== 'ok' || none.handoffs.status !== 'ok') throw new Error('unreachable');
    expect(none.next.matched).toBe(0);
    expect(none.handoffs.matched).toBe(0);
    expect(none.wakes.matched).toBe(0);
    expect(none.inbox.matched).toBe(0);
    expect(none.mailbox.matched).toBe(0);
    expect(none.claims.claims).toEqual([]);
    expect(none.jobs.open).toBe(0);
    expect(none.announced).toMatchObject({ status: 'ok', matched: 0 });

    // A value outside the owner/name slug grammar is invalid, never a read.
    expect(readBusWorkMine('atlas', { ...options, repo: 'bad repo' }))
      .toEqual({ status: 'invalid', reason: 'invalid-repo' });
  });

  it('filters the digest\'s job sections by recorded status, provider and dispatch tier', async () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'ghost');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    registerAgentIdentity({ handle: 'ghost', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);

    // atlas's own announcements (the announced section): distinct provider,
    // dispatch-tier and status combos. RQ-F-C declares no dispatch spec, so
    // no --tier value can ever match it.
    const announceAttrs = async (from: string, jobId: string,
      provider: 'claude' | 'devin' | 'glm',
      tier: 'fast' | 'mid' | 'work' | 'frontier' | undefined,
      to?: string): Promise<void> => {
      const result = await announceWork({ from, jobId, title: `Job ${jobId}`, repo: 'a/b',
        claimKeys: [`queue:${jobId}`], provider,
        ...(tier === undefined ? {} : { dispatch: { tier, scope: 'test scope', acceptance: 'test acceptance' } }),
        ...(to === undefined ? {} : { to }), id: `post-${jobId}` }, options);
      expect(result.status).toBe('posted');
    };
    await announceAttrs('atlas', 'RQ-F-A', 'claude', 'fast');
    await announceAttrs('atlas', 'RQ-F-B', 'devin', 'work');
    await announceAttrs('atlas', 'RQ-F-C', 'claude', undefined);
    // ghost's announcements addressed to atlas (the jobs section): open,
    // claimable, each with its own provider/tier pair.
    await announceAttrs('ghost', 'RQ-F-D', 'devin', 'fast', 'agent:atlas');
    await announceAttrs('ghost', 'RQ-F-E', 'glm', 'frontier', 'agent:atlas');
    options.clock.now += 1_000;
    // RQ-F-A moves to running: out of the open jobs set, still announced
    // because running is non-terminal.
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-F-A', status: 'running', id: 'ws-fa' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    // RQ-F-B and RQ-F-C record queued/blocked so the durable registry keeps
    // a row per job after the feed forgets them; ghost's pair stays
    // announcement-only so atlas's statuses slice never sees them. Distinct
    // stamps keep the registry's newest-first order deterministic.
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-F-B', status: 'queued', id: 'ws-fb' }, options))
      .toMatchObject({ status: 'posted' });
    options.clock.now += 1_000;
    expect(await updateWorkStatus({ from: 'atlas', jobId: 'RQ-F-C', status: 'blocked', id: 'ws-fc' }, options))
      .toMatchObject({ status: 'posted' });

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    // The open set is every queued/rescheduled feed job with claim keys —
    // atlas's own RQ-F-B plus ghost's addressed pair; RQ-F-A runs and
    // RQ-F-C reads blocked, so neither is claimable.
    expect(all.jobs).toMatchObject({ status: 'ok', open: 3 });
    expect(all.announced).toMatchObject({ status: 'ok', matched: 3 });
    expect(all.statuses).toMatchObject({ status: 'ok', matched: 0, items: [] });
    expect(all.jobStatus).toBeUndefined();
    expect(all.provider).toBeUndefined();
    expect(all.tier).toBeUndefined();

    // --status keeps feed jobs whose recorded status equals the filter:
    // running drops both open ghost jobs but keeps atlas's own running
    // announcement; queued keeps the two open jobs and only RQ-F-B —
    // RQ-F-C's blocked status move already took it out of the queued set.
    const running = readBusWorkMine('atlas', { ...options, status: 'running' });
    expect(running.status).toBe('ok');
    if (running.status !== 'ok') throw new Error('unreachable');
    expect(running.jobStatus).toBe('running');
    expect(running.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(running.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (running.announced.status !== 'ok') throw new Error('unreachable');
    expect(running.announced.items.map(item => item.id)).toEqual(['RQ-F-A']);
    const queued = readBusWorkMine('atlas', { ...options, status: 'queued' });
    expect(queued.status).toBe('ok');
    if (queued.status !== 'ok') throw new Error('unreachable');
    expect(queued.jobs).toMatchObject({ status: 'ok', open: 3 });
    expect(queued.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (queued.announced.status !== 'ok') throw new Error('unreachable');
    expect(queued.announced.items.map(item => item.id)).toEqual(['RQ-F-B']);
    // blocked keeps RQ-F-C alone — the status its own move recorded.
    const blocked = readBusWorkMine('atlas', { ...options, status: 'blocked' });
    expect(blocked.status).toBe('ok');
    if (blocked.status !== 'ok') throw new Error('unreachable');
    expect(blocked.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (blocked.announced.status !== 'ok') throw new Error('unreachable');
    expect(blocked.announced.items.map(item => item.id)).toEqual(['RQ-F-C']);

    // --provider keeps feed jobs whose recorded provider equals the filter:
    // devin keeps the two open devin jobs — atlas's own RQ-F-B and ghost's
    // addressed RQ-F-D — plus atlas's RQ-F-B announcement; claude keeps no
    // open job and atlas's RQ-F-A/C announcements.
    const devin = readBusWorkMine('atlas', { ...options, provider: 'devin' });
    expect(devin.status).toBe('ok');
    if (devin.status !== 'ok') throw new Error('unreachable');
    expect(devin.provider).toBe('devin');
    expect(devin.jobs).toMatchObject({ status: 'ok', open: 2 });
    if (devin.jobs.status !== 'ok') throw new Error('unreachable');
    expect(devin.jobs.jobs.map(job => job.id)).toEqual(['RQ-F-B', 'RQ-F-D']);
    expect(devin.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (devin.announced.status !== 'ok') throw new Error('unreachable');
    expect(devin.announced.items.map(item => item.id)).toEqual(['RQ-F-B']);
    const claude = readBusWorkMine('atlas', { ...options, provider: 'claude' });
    expect(claude.status).toBe('ok');
    if (claude.status !== 'ok') throw new Error('unreachable');
    expect(claude.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(claude.announced).toMatchObject({ status: 'ok', matched: 2 });
    if (claude.announced.status !== 'ok') throw new Error('unreachable');
    expect(claude.announced.items.map(item => item.id).sort()).toEqual(['RQ-F-A', 'RQ-F-C']);

    // --tier keeps feed jobs whose dispatch spec declares the tier: fast
    // keeps ghost's RQ-F-D and atlas's RQ-F-A; work keeps only RQ-F-B; the
    // spec-less RQ-F-C never matches any tier.
    const fast = readBusWorkMine('atlas', { ...options, tier: 'fast' });
    expect(fast.status).toBe('ok');
    if (fast.status !== 'ok') throw new Error('unreachable');
    expect(fast.tier).toBe('fast');
    expect(fast.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (fast.jobs.status !== 'ok') throw new Error('unreachable');
    expect(fast.jobs.jobs.map(job => job.id)).toEqual(['RQ-F-D']);
    expect(fast.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (fast.announced.status !== 'ok') throw new Error('unreachable');
    expect(fast.announced.items.map(item => item.id)).toEqual(['RQ-F-A']);
    const work = readBusWorkMine('atlas', { ...options, tier: 'work' });
    expect(work.status).toBe('ok');
    if (work.status !== 'ok') throw new Error('unreachable');
    expect(work.jobs).toMatchObject({ status: 'ok', open: 1 });
    if (work.jobs.status !== 'ok') throw new Error('unreachable');
    expect(work.jobs.jobs.map(job => job.id)).toEqual(['RQ-F-B']);
    expect(work.announced).toMatchObject({ status: 'ok', matched: 1 });
    if (work.announced.status !== 'ok') throw new Error('unreachable');
    expect(work.announced.items.map(item => item.id)).toEqual(['RQ-F-B']);

    // The human header echoes the applied filters like every sibling read.
    expect(formatBusWorkMine(running)[0]).toContain(' status=running');
    expect(formatBusWorkMine(devin)[0]).toContain(' provider=devin');
    expect(formatBusWorkMine(fast)[0]).toContain(' tier=fast');
    expect(formatBusWorkMine(all)[0]).not.toContain(' status=');

    // Values outside the feed vocabularies are invalid before any store
    // read, never a silently-empty match.
    expect(readBusWorkMine('atlas', { ...options, status: 'bogus' as never }))
      .toEqual({ status: 'invalid', reason: 'invalid-status' });
    expect(readBusWorkMine('atlas', { ...options, provider: 'bogus' as never }))
      .toEqual({ status: 'invalid', reason: 'invalid-provider' });
    expect(readBusWorkMine('atlas', { ...options, tier: 'bogus' as never }))
      .toEqual({ status: 'invalid', reason: 'invalid-tier' });

    // Roll the clock past the work TTL: the feed forgets every job and the
    // durable registry rows are the only trace. --status/--provider keep
    // registry rows whose recorded fields equal the filter; --tier leaves
    // the section whole because the row carries no dispatch spec — the
    // same honest-unknown the announcement-scoped filters apply.
    options.clock.now += 8 * 24 * 60 * 60 * 1000;
    const forgotten = readBusWorkMine('atlas', options);
    expect(forgotten.status).toBe('ok');
    if (forgotten.status !== 'ok') throw new Error('unreachable');
    expect(forgotten.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(forgotten.announced).toMatchObject({ status: 'ok', matched: 0 });
    expect(forgotten.statuses).toMatchObject({ status: 'ok', matched: 3 });
    if (forgotten.statuses.status !== 'ok') throw new Error('unreachable');
    expect(forgotten.statuses.items.map(item => item.jobId)).toEqual(['RQ-F-C', 'RQ-F-B', 'RQ-F-A']);

    const forgottenRunning = readBusWorkMine('atlas', { ...options, status: 'running' });
    expect(forgottenRunning.status).toBe('ok');
    if (forgottenRunning.status !== 'ok' || forgottenRunning.statuses.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(forgottenRunning.statuses.items.map(item => item.jobId)).toEqual(['RQ-F-A']);
    const forgottenDevin = readBusWorkMine('atlas', { ...options, provider: 'devin' });
    expect(forgottenDevin.status).toBe('ok');
    if (forgottenDevin.status !== 'ok' || forgottenDevin.statuses.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(forgottenDevin.statuses.items.map(item => item.jobId)).toEqual(['RQ-F-B']);
    const forgottenFast = readBusWorkMine('atlas', { ...options, tier: 'fast' });
    expect(forgottenFast.status).toBe('ok');
    if (forgottenFast.status !== 'ok' || forgottenFast.statuses.status !== 'ok') {
      throw new Error('unreachable');
    }
    expect(forgottenFast.statuses.matched).toBe(3);
    expect(forgottenFast.statuses.items.map(item => item.jobId))
      .toEqual(['RQ-F-C', 'RQ-F-B', 'RQ-F-A']);
  });
});

describe('mailbox section', () => {
  type Setup = BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string };

  /** The legacy `phm bus` mailbox home: the fleet root's parent, as `mailboxHome` defaults it. */
  function mailbox(options: Setup) {
    return createBusMailbox(dirname(options.root), options.now);
  }

  function sendMail(options: Setup, id: string, to: string, changes: Partial<BusEnvelope> = {}): void {
    const envelope: BusEnvelope = { id, from: 'agent:nova', to, priority: 'P2', ttl: 120_000,
      body: { text: `legacy note ${id}` }, ...changes };
    expect(mailbox(options).send(envelope).replayed).toBe(false);
  }

  it('reports an absent store as verified empty and an unreadable one as unavailable', () => {
    const options = setup();
    register(options, 'atlas');
    const empty = readBusWorkMine('atlas', options);
    expect(empty.status).toBe('ok');
    if (empty.status !== 'ok') throw new Error('unreachable');
    expect(empty.mailbox).toEqual({ status: 'ok', agent: 'atlas', messages: [], matched: 0, truncated: false });

    // A non-directory at the store path is a storage fault, never an empty list.
    const base = dirname(options.root);
    writeFileSync(join(base, 'bus-mailbox'), 'not a directory', { mode: 0o600 });
    const broken = readBusWorkMine('atlas', options);
    expect(broken.status).toBe('ok');
    if (broken.status !== 'ok') throw new Error('unreachable');
    expect(broken.mailbox).toEqual({ status: 'unavailable', reason: 'mailbox-unreadable' });
  });

  it('lists pending legacy mail under every label of the identity in drain order', () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'] }, options).status).toBe('created');
    register(options, 'nova');
    const id = stableAgentId('atlas');
    sendMail(options, 'm-alias', 'atlas-alias', { priority: 'P1' });
    sendMail(options, 'm-address', 'agent:atlas');
    sendMail(options, 'm-bare', 'atlas');
    sendMail(options, 'm-id', id);
    sendMail(options, 'm-other', 'agent:nova', { priority: 'P0' });
    // Acknowledged and expired rows are not pending.
    sendMail(options, 'm-acked', 'atlas');
    expect(mailbox(options).ack('m-acked', 'atlas').acknowledged).toBe(true);
    sendMail(options, 'm-expired', 'atlas', { ttl: 1 });
    options.clock.now += 10_000;

    for (const ref of ['atlas', 'agent:atlas', 'atlas-alias', id]) {
      const result = readBusWorkMine(ref, options);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok' || result.mailbox.status !== 'ok') throw new Error('unreachable');
      expect(result.mailbox.matched).toBe(4);
      expect(result.mailbox.truncated).toBe(false);
      // P1 alias mail drains before the P2 rows; same priority keeps acceptance order.
      expect(result.mailbox.messages.map(message => message.id))
        .toEqual(['m-alias', 'm-address', 'm-bare', 'm-id']);
      const first = result.mailbox.messages[0]!;
      expect(first).toMatchObject({ to: 'atlas-alias', from: 'agent:nova', priority: 'P1',
        act: 'mailbox-ack' });
      expect(first.ts).toBe(new Date(options.clock.now - 10_000).toISOString());
      expect(first.expiresAt).toBe(new Date(options.clock.now - 10_000 + 120_000).toISOString());
      expect(first.summary.length).toBeGreaterThan(0);
    }
  });

  it('narrows to the literal ref when the registry is unreadable or the agent is unregistered', () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['atlas-alias'] }, options).status).toBe('created');
    sendMail(options, 'm-address', 'agent:atlas');
    sendMail(options, 'm-alias', 'atlas-alias');
    sendMail(options, 'm-bare', 'atlas');

    // Corrupt registry: identity state is unknown, so only the literal ref matches.
    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    const narrowed = readBusWorkMine('agent:atlas', options);
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok' || narrowed.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.mailbox.matched).toBe(1);
    expect(narrowed.mailbox.messages[0]).toMatchObject({ id: 'm-address', to: 'agent:atlas' });

    // An unregistered ref likewise matches only its literal label.
    sendMail(options, 'm-ghost', 'ghost');
    const literal = readBusWorkMine('ghost', options);
    expect(literal.status).toBe('ok');
    if (literal.status !== 'ok' || literal.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(literal.mailbox.matched).toBe(1);
    expect(literal.mailbox.messages[0]).toMatchObject({ id: 'm-ghost', to: 'ghost' });
  });

  it('caps shown mail at twenty with the true matched total', () => {
    const options = setup();
    register(options, 'atlas');
    for (let i = 0; i < 21; i++) sendMail(options, `m-cap-${String(i).padStart(2, '0')}`, 'atlas');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 21, truncated: true });
    expect(result.mailbox.messages).toHaveLength(20);
  });

  it('filters pending mail by the same job citation the unified inbox applies', () => {
    const options = setup();
    register(options, 'atlas');
    sendMail(options, 'm-job-thread', 'atlas',
      { body: { kind: 'note', thread: 'job:RQ-M-1', text: 'job one note' } });
    sendMail(options, 'm-job-handoff', 'atlas',
      { body: { kind: 'worker-handoff', taskId: 'RQ-M-1', prompt: 'job one handoff' } });
    sendMail(options, 'm-other-job', 'atlas',
      { body: { kind: 'note', thread: 'job:RQ-M-2', text: 'job two note' } });
    sendMail(options, 'm-plain', 'atlas');

    const result = readBusWorkMine('atlas', { ...options, job: 'RQ-M-1' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 2, truncated: false });
    expect(result.mailbox.messages.map(message => message.id).sort())
      .toEqual(['m-job-handoff', 'm-job-thread']);
  });

  it('filters pending mail by the displayed body summary like every --contains read', () => {
    const options = setup();
    register(options, 'atlas');
    sendMail(options, 'm-frob', 'atlas',
      { body: { text: 'frobnicate the legacy note' } });
    sendMail(options, 'm-other', 'atlas',
      { body: { text: 'tidy the shed' } });

    const result = readBusWorkMine('atlas', { ...options, contains: 'FROBNICATE' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || result.mailbox.status !== 'ok') throw new Error('unreachable');
    expect(result.mailbox).toMatchObject({ matched: 1, truncated: false });
    expect(result.mailbox.messages.map(message => message.id)).toEqual(['m-frob']);
  });
});

describe('board section', () => {
  type Setup = BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string };

  /** The shared task board at the paths `boardSection` derives from the fleet root. */
  function board(options: Setup) {
    return new BusBoard({ root: join(dirname(options.root), 'bus'),
      fleet: new SharedStore(join(options.root, 'bus-queue'), 60_000),
      cfg: { foundry: {} } as AshlrConfig });
  }

  function section(result: ReturnType<typeof readBusWorkMine>) {
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    return result.board;
  }

  it('reports an absent board as verified empty without creating its store', () => {
    const options = setup();
    register(options, 'atlas');
    expect(section(readBusWorkMine('atlas', options))).toEqual({
      status: 'ok', peers: [], claims: 'readable', threads: [],
      deliveries: { matched: 0, items: [], truncated: false },
      tasks: { matched: 0, items: [], truncated: false } });
    // Read-only: the digest never creates the board directory or lock file.
    expect(existsSync(join(dirname(options.root), 'bus'))).toBe(false);
    expect(existsSync(join(options.root, 'bus-queue'))).toBe(false);
  });

  it('lists unacknowledged deliveries and tasks under every board label', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Release coordination').id;
    store.joinThread('atlas', threadId);
    store.joinThread('agent:atlas', threadId);
    await store.post('nova', threadId, 'ping atlas');
    await store.post('nova', threadId, 'second ping');
    store.createTask('nova', threadId, 'item-review', 'Review the patch');

    const boardSection = section(readBusWorkMine('atlas', options));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    // The board knows the agent under its bare handle and agent: address —
    // never its stable id, which is not a member: matching never widens.
    expect(boardSection.peers.sort()).toEqual(['agent:atlas', 'atlas']);
    expect(boardSection.threads).toHaveLength(1);
    expect(boardSection.threads[0]).toMatchObject({ id: threadId, pendingDeliveries: 4 });
    // Two posts snapshot three members each; the agent's two labels match four deliveries.
    expect(boardSection.deliveries).toMatchObject({ matched: 4, truncated: false });
    expect(boardSection.deliveries.items.map(row => row.recipient).sort())
      .toEqual(['agent:atlas', 'agent:atlas', 'atlas', 'atlas']);
    const first = boardSection.deliveries.items.find(row => row.recipient === 'atlas')!;
    expect(first).toMatchObject({ id: expect.any(String), threadId, sender: 'nova', recipient: 'atlas',
      act: 'board-delivery-ack' });
    expect(first.summary).toBe('ping atlas');
    expect(first.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(boardSection.tasks).toMatchObject({ matched: 1, truncated: false });
    expect(boardSection.tasks.items[0]).toMatchObject({ id: expect.any(String), threadId,
      itemId: 'item-review', title: 'Review the patch', claimed: false, hold: 'open', owner: null,
      act: 'board-task-claim' });
  });

  it('lists board work addressed to the host default peer label', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Host lane').id;
    store.joinThread('testhost', threadId);
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'host ping');
    store.createTask('nova', threadId, 'item-host', 'Host task');

    // `phm bus board` acts as `shared.machineId ?? hostname()` when --peer is
    // omitted; pinning machineId makes the host peer 'testhost' deterministic.
    const boardSection = section(readBusWorkMine('atlas', { ...options,
      board: { config: { fleet: { sharedQueue: { mode: 'off', machineId: 'testhost' } } } as AshlrConfig } }));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    // The host peer joins the queried label set, so its delivery and the
    // thread's task list alongside the agent's own labels.
    expect(boardSection.peers.sort()).toEqual(['atlas', 'testhost']);
    expect(boardSection.deliveries.items.map(row => row.recipient)).toContain('testhost');
    expect(boardSection.tasks.items.map(row => row.itemId)).toContain('item-host');
  });

  it('annotates board task hold state from the live fleet queue', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Claims').id;
    store.joinThread('atlas', threadId);
    const open = store.createTask('nova', threadId, 'item-open', 'Open task');
    const held = store.createTask('nova', threadId, 'item-held', 'Held task');
    store.claimTask('nova', held.id);

    const boardSection = section(readBusWorkMine('atlas', options));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    const byItem = new Map(boardSection.tasks.items.map(row => [row.itemId, row]));
    expect(byItem.get('item-open')).toMatchObject({ hold: 'open', claimed: false, owner: null,
      act: 'board-task-claim' });
    expect(byItem.get('item-held')).toMatchObject({ hold: 'held', claimed: true });
    // A held task's claim path is fenced — the digest names no act for it.
    expect(byItem.get('item-held')).not.toHaveProperty('act');
    expect(byItem.get('item-held')!.owner).toMatchObject({ peerId: 'nova' });
    expect(boardSection.threads[0]!.tasks).toEqual({ open: 1, held: 1, ambiguous: 0, unknown: 0 });
    expect(open.id).not.toBe(held.id);
  });

  it('narrows board matching to the literal ref when the registry is unreadable', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Narrow').id;
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'bare label mail');

    writeFileSync(join(options.root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
    // 'agent:atlas' is not a board member — only the bare 'atlas' label is.
    const narrowed = section(readBusWorkMine('agent:atlas', options));
    expect(narrowed.status).toBe('ok');
    if (narrowed.status !== 'ok') throw new Error('unreachable');
    expect(narrowed.peers).toEqual([]);
    expect(narrowed.deliveries.matched).toBe(0);
    const literal = section(readBusWorkMine('atlas', options));
    expect(literal.status).toBe('ok');
    if (literal.status !== 'ok') throw new Error('unreachable');
    expect(literal.peers).toEqual(['atlas']);
    expect(literal.deliveries.matched).toBe(1);
    expect(literal.deliveries.items[0]!.summary).toBe('bare label mail');
  });

  it('narrows deliveries, tasks and thread rollups by displayed text while peers stay known', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    // The bare 'atlas' label joins the matching thread; 'agent:atlas'
    // joins only the quiet one — so peers staying complete proves the text
    // filter never narrows board membership.
    const matching = store.createThread('nova', 'Frobnicate coordination').id;
    store.joinThread('atlas', matching);
    await store.post('nova', matching, 'frobnicate the plan');
    await store.post('nova', matching, 'unrelated chatter');
    store.createTask('nova', matching, 'item-frob', 'Frobnicate task');
    store.createTask('nova', matching, 'item-other', 'Water plants');
    const quiet = store.createThread('nova', 'Watering rota').id;
    store.joinThread('agent:atlas', quiet);

    const boardSection = section(readBusWorkMine('atlas', { ...options, contains: 'frobnicate' }));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    // Peers report board membership inside the thread scope — the text
    // filter never narrows who the board knows, even though agent:atlas's
    // only thread carries nothing the needle names.
    expect(boardSection.peers.sort()).toEqual(['agent:atlas', 'atlas']);
    // Only the frobnicate post matches; the bare 'atlas' label is the
    // agent's sole member of that thread, so one delivery survives.
    expect(boardSection.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(boardSection.deliveries.items[0]).toMatchObject({ summary: 'frobnicate the plan' });
    expect(boardSection.tasks).toMatchObject({ matched: 1, truncated: false });
    expect(boardSection.tasks.items[0]).toMatchObject({ itemId: 'item-frob', title: 'Frobnicate task' });
    // The matching thread's rollup survives on its own title and counts
    // only the matching items; the quiet thread drops out entirely.
    expect(boardSection.threads).toHaveLength(1);
    expect(boardSection.threads[0]).toMatchObject({ id: matching, pendingDeliveries: 1 });
    expect(boardSection.threads[0]!.tasks).toEqual({ open: 1, held: 0, ambiguous: 0, unknown: 0 });
  });

  it('filters deliveries by sender label while tasks stay honest under from and excludeFrom', async () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    const store = board(options);
    const threadId = store.createThread('nova', 'Sender split').id;
    store.joinThread('atlas', threadId);
    store.joinThread('ghost', threadId);
    await store.post('nova', threadId, 'nova ping');
    await store.post('ghost', threadId, 'ghost ping');
    store.createTask('nova', threadId, 'item-sender', 'Sender task');

    const all = section(readBusWorkMine('atlas', options));
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    expect(all.deliveries.matched).toBe(2);
    expect(all.tasks.matched).toBe(1);

    // from=nova keeps only deliveries whose sender resolves to nova's
    // labels; the task records no author and never matches under `from`.
    const fromNova = section(readBusWorkMine('atlas', { ...options, from: 'nova' }));
    expect(fromNova.status).toBe('ok');
    if (fromNova.status !== 'ok') throw new Error('unreachable');
    expect(fromNova.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(fromNova.deliveries.items[0]).toMatchObject({ sender: 'nova', summary: 'nova ping' });
    expect(fromNova.tasks).toMatchObject({ matched: 0, items: [] });
    expect(fromNova.threads).toHaveLength(1);
    expect(fromNova.threads[0]).toMatchObject({ id: threadId, pendingDeliveries: 1 });
    expect(fromNova.threads[0]!.tasks).toEqual({ open: 0, held: 0, ambiguous: 0, unknown: 0 });

    // excludeFrom=nova drops nova's delivery but the task stays — nothing
    // proves a task came from the excluded sender.
    const exclNova = section(readBusWorkMine('atlas', { ...options, excludeFrom: 'nova' }));
    expect(exclNova.status).toBe('ok');
    if (exclNova.status !== 'ok') throw new Error('unreachable');
    expect(exclNova.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(exclNova.deliveries.items[0]).toMatchObject({ sender: 'ghost', summary: 'ghost ping' });
    expect(exclNova.tasks).toMatchObject({ matched: 1, truncated: false });
    expect(exclNova.threads).toHaveLength(1);
    expect(exclNova.threads[0]).toMatchObject({ id: threadId, pendingDeliveries: 1 });
    expect(exclNova.threads[0]!.tasks).toEqual({ open: 1, held: 0, ambiguous: 0, unknown: 0 });

    // A sender both included and excluded matches nothing.
    const both = section(readBusWorkMine('atlas', { ...options, from: 'nova', excludeFrom: 'nova' }));
    expect(both.status).toBe('ok');
    if (both.status !== 'ok') throw new Error('unreachable');
    // Deliveries drop (sender both included and excluded); tasks still
    // never match under `from`, so the rollup has nothing surviving.
    expect(both.deliveries.matched).toBe(0);
    expect(both.tasks.matched).toBe(0);
    expect(both.threads).toHaveLength(0);
  });

  it('reports an unreadable board and an unreadable queue honestly', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Faults').id;
    store.joinThread('atlas', threadId);
    store.createTask('nova', threadId, 'item-x', 'Task');

    // Corrupt board state: the section reports unavailable, never an empty list.
    writeFileSync(join(dirname(options.root), 'bus', 'state.json'), '{broken', { mode: 0o600 });
    expect(section(readBusWorkMine('atlas', options))).toEqual({ status: 'unavailable', reason: 'board-unreadable' });
  });

  it('marks every task hold unknown when the shared queue cannot be read', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Queue fault').id;
    store.joinThread('atlas', threadId);
    store.createTask('nova', threadId, 'item-x', 'Task');

    mkdirSync(join(options.root, 'bus-queue'), { recursive: true });
    writeFileSync(join(options.root, 'bus-queue', 'ashlr-fleet-queue.json'), '{broken', { mode: 0o600 });
    const boardSection = section(readBusWorkMine('atlas', options));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    expect(boardSection.claims).toBe('unreadable');
    expect(boardSection.tasks.items[0]).toMatchObject({ hold: 'unknown', owner: null });
    expect(boardSection.threads[0]!.tasks).toEqual({ open: 0, held: 0, ambiguous: 0, unknown: 1 });
  });

  it('derives board paths from a configured shared queue', async () => {
    const options = setup();
    register(options, 'atlas');
    const sharedDir = join(dirname(options.root), 'shared-queue');
    const store = new BusBoard({ root: join(sharedDir, 'bus'),
      fleet: new SharedStore(sharedDir, 60_000), cfg: { foundry: {} } as AshlrConfig });
    const threadId = store.createThread('nova', 'Shared').id;
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'shared queue mail');

    const cfg = { foundry: {}, fleet: { sharedQueue: { mode: 'filesystem' as const,
      path: sharedDir, trustedCoherentStorage: true } } } as AshlrConfig;
    options.board = { config: cfg };
    const boardSection = section(readBusWorkMine('atlas', options));
    expect(boardSection.status).toBe('ok');
    if (boardSection.status !== 'ok') throw new Error('unreachable');
    expect(boardSection.deliveries.matched).toBe(1);
    expect(boardSection.deliveries.items[0]!.summary).toBe('shared queue mail');

    // A shared-queue config without the coherent-storage attestation is unavailable.
    options.board = { config: { foundry: {}, fleet: { sharedQueue: { mode: 'filesystem' as const,
      path: sharedDir } } } as AshlrConfig };
    expect(section(readBusWorkMine('atlas', options))).toEqual({ status: 'unavailable', reason: 'board-unreadable' });
  });

  it('scopes the digest to threads carrying a task for the job', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const jobThread = store.createThread('nova', 'Job one coordination').id;
    store.joinThread('atlas', jobThread);
    store.createTask('nova', jobThread, 'RQ-J-1', 'Job one task');
    store.createTask('nova', jobThread, 'RQ-J-2', 'Sibling job task');
    await store.post('nova', jobThread, 'job one ping');
    // A second thread with no task for RQ-J-1 stays out of the filtered digest.
    const otherThread = store.createThread('nova', 'Unrelated coordination').id;
    store.joinThread('atlas', otherThread);
    store.createTask('nova', otherThread, 'RQ-J-9', 'Unrelated task');
    await store.post('nova', otherThread, 'unrelated ping');

    const unfiltered = section(readBusWorkMine('atlas', options));
    expect(unfiltered.status).toBe('ok');
    if (unfiltered.status !== 'ok') throw new Error('unreachable');
    expect(unfiltered.tasks.matched).toBe(3);
    expect(unfiltered.threads).toHaveLength(2);

    const filtered = section(readBusWorkMine('atlas', { ...options, job: 'RQ-J-1' }));
    expect(filtered.status).toBe('ok');
    if (filtered.status !== 'ok') throw new Error('unreachable');
    // Only the job-carrying thread lists; its rollup counts the job's task alone.
    expect(filtered.threads).toHaveLength(1);
    expect(filtered.threads[0]).toMatchObject({ id: jobThread, pendingDeliveries: 1,
      tasks: { open: 1, held: 0, ambiguous: 0, unknown: 0 } });
    // Tasks list only on the per-item citation: the sibling job's task drops.
    expect(filtered.tasks).toMatchObject({ matched: 1, truncated: false });
    expect(filtered.tasks.items[0]).toMatchObject({ threadId: jobThread, itemId: 'RQ-J-1',
      title: 'Job one task' });
    // The thread's delivery to atlas rides along; the other thread's does not.
    expect(filtered.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(filtered.deliveries.items[0]).toMatchObject({ threadId: jobThread, summary: 'job one ping' });
    expect(filtered.peers).toEqual(['atlas']);
  });

  it('keeps only deliveries at or after the cutoff and never matches tasks', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Since board').id;
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'fresh ping');
    store.createTask('nova', threadId, 'item-x', 'Undated task');

    // Board deliveries stamp real wall-clock createdAt: a past cutoff keeps
    // them, a future one drops them; tasks keep no timestamp and never match.
    const past = section(readBusWorkMine('atlas', { ...options, since: Date.now() - 60_000 }));
    expect(past.status).toBe('ok');
    if (past.status !== 'ok') throw new Error('unreachable');
    expect(past.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(past.deliveries.items[0]).toMatchObject({ summary: 'fresh ping' });
    expect(past.tasks).toMatchObject({ matched: 0, items: [], truncated: false });
    // The thread rollup survives on its delivery; peers still report
    // membership — board knowledge is not time-scoped.
    expect(past.threads).toHaveLength(1);
    expect(past.threads[0]).toMatchObject({ id: threadId, pendingDeliveries: 1 });
    expect(past.peers).toEqual(['atlas']);

    const future = section(readBusWorkMine('atlas', { ...options, since: Date.now() + 60_000 }));
    expect(future.status).toBe('ok');
    if (future.status !== 'ok') throw new Error('unreachable');
    expect(future.deliveries).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(future.tasks).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(future.threads).toHaveLength(0);
    expect(future.peers).toEqual(['atlas']);
  });

  it('keeps only deliveries strictly before the cutoff and never matches tasks', async () => {
    const options = setup();
    register(options, 'atlas');
    const store = board(options);
    const threadId = store.createThread('nova', 'Before board').id;
    store.joinThread('atlas', threadId);
    await store.post('nova', threadId, 'fresh ping');
    store.createTask('nova', threadId, 'item-x', 'Undated task');

    // Board deliveries stamp real wall-clock createdAt: a future cutoff keeps
    // them, a past one drops them on the exclusive bound; tasks keep no
    // timestamp and never match under either bound.
    const future = section(readBusWorkMine('atlas', { ...options, before: Date.now() + 60_000 }));
    expect(future.status).toBe('ok');
    if (future.status !== 'ok') throw new Error('unreachable');
    expect(future.deliveries).toMatchObject({ matched: 1, truncated: false });
    expect(future.deliveries.items[0]).toMatchObject({ summary: 'fresh ping' });
    expect(future.tasks).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(future.threads).toHaveLength(1);
    expect(future.threads[0]).toMatchObject({ id: threadId, pendingDeliveries: 1 });
    expect(future.peers).toEqual(['atlas']);

    const past = section(readBusWorkMine('atlas', { ...options, before: Date.now() - 60_000 }));
    expect(past.status).toBe('ok');
    if (past.status !== 'ok') throw new Error('unreachable');
    expect(past.deliveries).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(past.tasks).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(past.threads).toHaveLength(0);
    expect(past.peers).toEqual(['atlas']);
  });
});

describe('workBoard section', () => {
  type Setup = BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string };

  function board(options: Setup, agent = 'atlas') {
    const result = readBusWorkMine(agent, options);
    if (result.status !== 'ok') throw new Error(`work mine failed: ${result.status}`);
    const section = result.workBoard;
    if (section.status !== 'ok') throw new Error(`workBoard unavailable: ${section.reason}`);
    return section;
  }

  it('reports a verified-empty board and an unreadable inbox scan honestly', () => {
    const options = setup();
    register(options, 'atlas');
    const empty = readBusWorkMine('atlas', options);
    expect(empty.status).toBe('ok');
    if (empty.status !== 'ok') throw new Error('unreachable');
    expect(empty.workBoard).toMatchObject({ status: 'ok', matched: 0, items: [], truncated: false });

    // A poisoned inbox scan can never pass as an empty board.
    postClaimable(options, 'w-one');
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });
    const broken = readBusWorkMine('atlas', options);
    expect(broken.status).toBe('ok');
    if (broken.status !== 'ok') throw new Error('unreachable');
    expect(broken.workBoard).toEqual({ status: 'unavailable', reason: 'work-board-unreadable' });
  });

  it('lists only pending requests involving the agent, with honest roles and board states', () => {
    // Real clock: mutateBusWorkClaim stamps leaseUntil from Date.now(), so
    // claim-bound items need wall-time receipts like every takeWork test.
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    // Claim-bound items post while the test clock still equals real time —
    // mutateBusWorkClaim stamps leaseUntil from Date.now() and refuses a
    // receipt stamped in its future.
    // ASSIGNED to atlas: owner + claim receipt; the 3s lease is dead by the
    // board read below but inside the freshness window, so no running
    // evidence stands.
    postClaimable(options, 'w-own', { to: 'agent:nova', from: 'agent:ghost' });
    takeWork(options, 'w-own', 'atlas', 3_000);
    // RUNNING under nova's live lease — never a pending board row.
    postClaimable(options, 'w-run', { to: 'agent:atlas', from: 'agent:nova' });
    takeWork(options, 'w-run', 'nova');
    options.clock.now += 5_000;
    const laterAt = options.clock.now;
    // RECEIVED, addressed to atlas under its agent: label.
    postClaimable(options, 'w-addr', { to: 'agent:atlas', from: 'agent:nova' });
    // RECEIVED, sent by atlas — the 'sent' role, nobody addressed.
    postClaimable(options, 'w-sent', { to: 'agent:nova', from: 'agent:atlas' });
    // VERIFIED by nova's reply — done is not pending.
    postClaimable(options, 'w-ver', { to: 'agent:nova', from: 'agent:atlas' });
    expect(appendBusInbox({ id: 'r-ver', from: 'agent:nova', to: 'agent:atlas', priority: 'P2', ttl: 120_000,
      body: { inReplyTo: 'w-ver', verified: { pr: 7, head: 'abc123' } } }, { root: options.root, now: options.now }).status).toBe('posted');
    // BLOCKED: ghost's request to atlas answered with a named dependency.
    postClaimable(options, 'w-blk', { to: 'agent:atlas', from: 'agent:ghost' });
    expect(appendBusInbox({ id: 'r-blk', from: 'agent:atlas', to: 'agent:ghost', priority: 'P2', ttl: 120_000,
      body: { inReplyTo: 'w-blk', blocked: { dependency: 'needs api key' } } }, { root: options.root, now: options.now }).status).toBe('posted');
    // Involves nobody the digest asks about.
    postClaimable(options, 'w-other', { to: 'agent:ghost', from: 'agent:someone' });

    const section = board(options);
    expect(section.matched).toBe(4);
    expect(section.truncated).toBe(false);
    const byId = new Map(section.items.map(item => [item.id, item]));
    expect([...byId.keys()].sort()).toEqual(['w-addr', 'w-blk', 'w-own', 'w-sent']);

    const addr = byId.get('w-addr')!;
    expect(addr).toMatchObject({ state: 'RECEIVED', from: 'agent:nova', to: 'agent:atlas',
      channel: 'bus', channelRef: null, owner: null, claimReceipt: null, blockedOn: null,
      roles: ['addressed'] });
    expect(addr.missing).toEqual(expect.arrayContaining(['named owner', 'durable claim receipt']));
    expect(addr.receivedAt).toBe(new Date(laterAt).toISOString());

    expect(byId.get('w-sent')!.roles).toEqual(['sent']);

    const own = byId.get('w-own')!;
    expect(own).toMatchObject({ state: 'ASSIGNED', owner: 'atlas', roles: ['owner'], blockedOn: null });
    expect(own.claimReceipt).toMatch(/^bus-claim:w-own:\d+:\d+$/);

    const blk = byId.get('w-blk')!;
    expect(blk).toMatchObject({ state: 'BLOCKED', blockedOn: 'needs api key', roles: ['addressed'] });
    expect(blk.missing).toEqual([]);

    // The same pending requests surface under the other party's digest:
    // nova sent w-addr, is addressed by w-sent and w-own — w-blk involves
    // only atlas and ghost, and w-run/w-ver are RUNNING/VERIFIED for
    // everyone, so none of them list.
    const sent = board(options, 'nova');
    expect(sent.matched).toBe(3);
    const novaById = new Map(sent.items.map(item => [item.id, item]));
    expect(novaById.get('w-addr')!.roles).toEqual(['sent']);
    expect(novaById.get('w-sent')!.roles).toEqual(['addressed']);
    expect(novaById.get('w-own')!.roles).toEqual(['addressed']);
    expect(novaById.has('w-blk')).toBe(false);
    expect(novaById.has('w-run')).toBe(false);
    expect(novaById.has('w-ver')).toBe(false);
  });

  it('keeps an item out when no role matches and reports sub-read honesty', () => {
    const options = setup();
    register(options, 'atlas');
    postClaimable(options, 'w-theirs', { to: 'agent:nova', from: 'agent:ghost' });
    const section = board(options);
    expect(section).toMatchObject({ matched: 0, items: [], truncated: false });
    expect(section.claims).toBeDefined();
  });

  it('applies the shared filters: window, id, sender, channel, contains, job/inReplyTo', () => {
    const options = setup();
    register(options, 'atlas', 'nova', 'ghost');
    expect(createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['atlas', 'nova'] }, options).status)
      .toBe('created');
    postClaimable(options, 'w-one', { to: 'agent:atlas', from: 'agent:nova' });
    options.clock.now += 30_000;
    postClaimable(options, 'w-two', { to: 'agent:atlas', from: 'agent:nova' });
    options.clock.now += 30_000;
    postClaimable(options, 'w-three', { to: 'agent:atlas', from: 'agent:ghost' });
    postClaimable(options, 'w-grp', { to: 'group:eng:general', from: 'agent:nova' });

    expect(board(options).matched).toBe(4);

    // [since, before) on the envelope's recorded receivedAt.
    const windowed = board({ ...options, since: 31_000, before: 61_000 });
    expect(windowed.items.map(item => item.id)).toEqual(['w-two']);

    // Exact envelope id.
    const byId = board({ ...options, id: 'w-one' });
    expect(byId.items.map(item => item.id)).toEqual(['w-one']);

    // Sender filters resolve through the registry: 'nova' keeps the two
    // agent:nova rows; 'ghost' the third; excludeFrom inverts.
    expect(board({ ...options, from: 'nova' }).items.map(item => item.id).sort())
      .toEqual(['w-grp', 'w-one', 'w-two']);
    expect(board({ ...options, from: 'ghost' }).items.map(item => item.id)).toEqual(['w-three']);
    expect(board({ ...options, excludeFrom: 'nova' }).items.map(item => item.id)).toEqual(['w-three']);

    // with pairs the request's from/to endpoints: the two nova→atlas rows
    // pair, the ghost row drops, and the room-addressed row drops — a
    // group: to is a room, never the peer — while with=atlas proves no
    // exchange (the agent never pairs with itself) and matches nothing.
    expect(board({ ...options, with: 'nova' }).items.map(item => item.id).sort())
      .toEqual(['w-one', 'w-two']);
    expect(board({ ...options, with: 'ghost' }).items.map(item => item.id)).toEqual(['w-three']);
    expect(board({ ...options, with: 'atlas' }).matched).toBe(0);
    expect(board({ ...options, with: 'agent:nobody' }).matched).toBe(0);

    // Channel keeps requests whose `to` carries group:<name>: — membership
    // is what makes the room address involve atlas at all.
    expect(board({ ...options, channel: 'eng' }).items.map(item => item.id)).toEqual(['w-grp']);
    expect(board({ ...options, channel: 'ops' }).matched).toBe(0);

    // contains matches the scrubbed state/missing/dependency text — never
    // routing labels, so the ghost sender's row does not match 'ghost'.
    expect(board({ ...options, contains: 'named owner' }).matched).toBe(4);
    expect(board({ ...options, contains: 'ghost' }).matched).toBe(0);

    // job/inReplyTo are honestly empty — a request envelope carries neither.
    expect(board({ ...options, job: 'J-1' })).toMatchObject({ matched: 0, items: [] });
    expect(board({ ...options, inReplyTo: 'w-one' })).toMatchObject({ matched: 0, items: [] });

    // priority/bodyKind/result narrow through the board read's own
    // envelope filters — every fixture is a P2 kind:'work' request with
    // no work.result outcome — while thread still leaves the section
    // whole (the board read exposes no v2 thread-label filter).
    expect(board({ ...options, priority: 'P0' }).matched).toBe(0);
    expect(board({ ...options, priority: 'P2' }).matched).toBe(4);
    expect(board({ ...options, bodyKind: 'note' }).matched).toBe(0);
    expect(board({ ...options, bodyKind: 'work' }).matched).toBe(4);
    expect(board({ ...options, result: 'complete' }).matched).toBe(0);
    expect(board({ ...options, result: 'failed' }).matched).toBe(0);
    expect(board({ ...options, thread: 't-1' }).matched).toBe(4);
  });

  it('filters inside the board read so a match beyond the unfiltered window still lists', () => {
    const options = setup();
    register(options, 'atlas', 'nova');
    // One P0 request addressed to atlas, then enough newer P2 requests to
    // push it past the board read's newest-100 window — under the old
    // unfiltered read it could never list; the filtered read keeps it.
    postClaimable(options, 'w-p0', { priority: 'P0' });
    for (let i = 0; i < 100; i += 1) postClaimable(options, `w-fill-${i}`);

    // The unfiltered section lists only the newest-100 window — all P2 —
    // so w-p0 is provably outside it before any filter applies.
    const whole = board(options);
    expect(whole.matched).toBe(100);
    expect(whole.items.some(item => item.id === 'w-p0')).toBe(false);

    // The band filter reaches the board read itself: w-p0 is the only P0
    // request on the bus, so it lists even though the unfiltered window
    // never reached it — the same filtered read `phm fleet work-board
    // --priority` serves.
    const urgent = board({ ...options, priority: 'P0' });
    expect(urgent.matched).toBe(1);
    expect(urgent.items.map(item => item.id)).toEqual(['w-p0']);
    expect(urgent.items[0]).toMatchObject({ state: 'RECEIVED', roles: ['addressed'] });

    // The same holds for the other envelope filters the read owns: every
    // fixture is a kind:'work' request reporting no work.result outcome,
    // so composing either with the P0 band empties the match — proof the
    // read applied them, since no client-side check remains.
    expect(board({ ...options, priority: 'P0', bodyKind: 'note' }).matched).toBe(0);
    expect(board({ ...options, priority: 'P0', result: 'failed' }).matched).toBe(0);
  }, 20_000);

  it('renders the work-board section in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    postClaimable(options, 'w-one');
    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok') throw new Error('unreachable');
    const lines = formatBusWorkMine(result);
    expect(lines.some(line => line.startsWith('work-board=1 shown=1'))).toBe(true);
    expect(lines.some(line => line.includes('[RECEIVED id=w-one addressed'))).toBe(true);
  });
});

describe('sessions section', () => {
  const AT = '2026-11-20T10:00:00.000Z';
  const AT_MS = Date.parse(AT);

  function handoffRecord(job: string, extra: Record<string, unknown> = {}) {
    return {
      schema: 'session-handoff.v1', revision: 1, at: AT,
      signal: { kind: 'checkpoint' },
      job, attempt: 'att-1', repo: 'test/fixture', lane: 'codex-personal', model: 'model-a',
      minTier: 'work', needs: ['typescript'], goal: 'Do the fake thing',
      plan: [{ action: 'step 1', state: 'pending' }], filesTouched: ['result'],
      decisions: ['keep it'], evidence: ['e1'], nextAction: 'do step 1', contextDigest: 'ctx',
      repoState: { root: '/fake/host/root', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
      ...extra,
    };
  }

  function writeHandoffJournal(runsRoot: string, job: string, records: object[]): void {
    const dir = join(runsRoot, 'handffs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${job}.jsonl`), records.map(record => JSON.stringify(record)).join('\n') + '\n');
  }

  it('lists open checkpoints with their resume facts and excludes completed journals', () => {
    const options = setup();
    register(options, 'atlas');
    writeHandoffJournal(options.runsRoot, 'job-open', [handoffRecord('job-open')]);
    writeHandoffJournal(options.runsRoot, 'job-done', [
      handoffRecord('job-done'),
      handoffRecord('job-done', { revision: 2, at: '2026-11-20T11:00:00.000Z',
        signal: { kind: 'completed' }, plan: [{ action: 'step 1', state: 'done' }] }),
    ]);
    writeHandoffJournal(options.runsRoot, 'job-pressured', [
      handoffRecord('job-pressured', { at: '2026-11-20T11:00:00.000Z',
        signal: { kind: 'rate-limit', status: 429 } }),
    ]);

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.sessions).toMatchObject({ status: 'ok', source: 'available',
      matched: 2, unreadable: 0, truncated: false });
    if (result.sessions.status !== 'ok') throw new Error('unreachable');
    // Newest revision first: the 11:00 pressured checkpoint sorts ahead.
    expect(result.sessions.sessions.map(session => session.job)).toEqual(['job-pressured', 'job-open']);
    expect(result.sessions.sessions[1]).toEqual({
      job: 'job-open', attempt: 'att-1', revision: 1, at: AT,
      lane: 'codex-personal', model: 'model-a', minTier: 'work', repo: 'test/fixture',
      signal: 'checkpoint', pressure: false, needs: ['typescript'], head: 'a'.repeat(40),
      resumeBy: '2026-11-21T10:00:00.000Z', act: 'session-handoff-plan' });
    expect(result.sessions.sessions[0]).toMatchObject({ job: 'job-pressured',
      signal: 'rate-limit', pressure: true, act: 'session-handoff-failover' });
  });

  it('reports a missing runs store as missing and counts unreadable journals', () => {
    const options = setup();
    register(options, 'atlas');
    const missing = readBusWorkMine('atlas', options);
    expect(missing.status).toBe('ok');
    if (missing.status !== 'ok') throw new Error('unreachable');
    // No runs directory was ever written — verified-absent, never unavailable.
    expect(missing.sessions).toEqual({ status: 'ok', source: 'missing', matched: 0,
      sessions: [], unreadable: 0, truncated: false });

    writeHandoffJournal(options.runsRoot, 'job-open', [handoffRecord('job-open')]);
    mkdirSync(join(options.runsRoot, 'handffs'), { recursive: true });
    writeFileSync(join(options.runsRoot, 'handffs', 'corrupt.jsonl'), 'not json\n');
    const torn = join(options.runsRoot, 'handffs', 'torn.jsonl');
    writeFileSync(torn, JSON.stringify(handoffRecord('torn'))); // no trailing newline
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.sessions).toMatchObject({ status: 'ok', source: 'available',
      matched: 1, unreadable: 2 });
    if (result.sessions.status !== 'ok') throw new Error('unreachable');
    expect(result.sessions.sessions.map(session => session.job)).toEqual(['job-open']);
  });

  it('applies the shared job/contains/since/before filters and leaves the section whole under sender filters', () => {
    const options = setup();
    register(options, 'atlas');
    writeHandoffJournal(options.runsRoot, 'job-open', [handoffRecord('job-open')]);
    const sessionsOf = (over: BusWorkMineOptions) => {
      const result = readBusWorkMine('atlas', { ...options, ...over });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('unreachable');
      if (result.sessions.status !== 'ok') throw new Error('unreachable');
      return result.sessions;
    };

    expect(sessionsOf({}).matched).toBe(1);
    // job: the journal job id, delegated to the shared list filter.
    expect(sessionsOf({ job: 'job-open' }).matched).toBe(1);
    expect(sessionsOf({ job: 'job-other' }).matched).toBe(0);
    // contains: the scrubbed lane/model/repo/signal/tier/needs text — never the job id.
    expect(sessionsOf({ contains: 'codex-personal' }).matched).toBe(1);
    expect(sessionsOf({ contains: 'typescript' }).matched).toBe(1);
    expect(sessionsOf({ contains: 'job-open' }).matched).toBe(0);
    // since/before: the [since, before) window on the latest revision's at.
    expect(sessionsOf({ since: AT_MS }).matched).toBe(1);
    expect(sessionsOf({ since: AT_MS + 1 }).matched).toBe(0);
    expect(sessionsOf({ before: AT_MS + 1 }).matched).toBe(1);
    expect(sessionsOf({ before: AT_MS }).matched).toBe(0);
    // Every other filter leaves the section whole: a checkpoint record
    // carries no envelope, band, room or sender the digest could prove.
    expect(sessionsOf({ priority: 'P0' }).matched).toBe(1);
    expect(sessionsOf({ channel: 'eng' }).matched).toBe(1);
    expect(sessionsOf({ from: 'agent:nova' }).matched).toBe(1);
    expect(sessionsOf({ excludeFrom: 'agent:nova' }).matched).toBe(1);
    expect(sessionsOf({ id: 'env-1' }).matched).toBe(1);
    expect(sessionsOf({ inReplyTo: 'env-1' }).matched).toBe(1);
    expect(sessionsOf({ bodyKind: 'work' }).matched).toBe(1);
    expect(sessionsOf({ result: 'failed' }).matched).toBe(1);
    expect(sessionsOf({ thread: 'job:job-open' }).matched).toBe(1);
  });

  it('renders the sessions section in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    writeHandoffJournal(options.runsRoot, 'job-open', [handoffRecord('job-open')]);
    const lines = formatBusWorkMine(readBusWorkMine('atlas', options));
    expect(lines).toContain('sessions=1 shown=1 source=available unreadable=0');
    const row = lines.find(line => line.includes('job-open rev=1'));
    expect(row).toContain('lane=codex-personal model=model-a tier=work repo=test/fixture');
    expect(row).toContain('signal=checkpoint needs=typescript');
    expect(row).toContain(`head=${'a'.repeat(40)} resumeBy=2026-11-21T10:00:00.000Z`);
    expect(row).toContain('act=session-handoff-plan');
  });
});

describe('subagents section', () => {
  const AT = '2026-11-20T10:00:00.000Z';
  const AT_MS = Date.parse(AT);

  function subagentRecord(id: string, extra: Record<string, unknown> = {}) {
    return {
      schema: 'subagent.v1', id, parent_id: 'session-1', depth: 1, tier: 'fast',
      lane: 'local-1', model: 'model-x', tools_allowed: ['read', 'search'],
      write_scope: ['src/'], max_tokens: 16000, max_cost_class: 'local',
      state: 'held', result_ref: null, created_at: AT,
      reason_codes: ['apply-inert-no-scoped-live-path'], task_digest: 'a'.repeat(64),
      ...extra,
    };
  }

  function writeSubagentStore(dir: string, records: object[]): void {
    mkdirSync(dir, { recursive: true });
    for (const record of records) {
      const id = (record as { id: string }).id;
      writeFileSync(join(dir, `${id}.json`), JSON.stringify(record) + '\n');
    }
  }

  it('lists unsettled records newest-first and excludes settled states', () => {
    const options = setup();
    register(options, 'atlas');
    const dir = join(options.runsRoot, 'subagents');
    writeSubagentStore(dir, [
      subagentRecord('sa-00000000000000aa'),
      subagentRecord('sa-00000000000000bb', { state: 'running', created_at: '2026-11-20T11:00:00.000Z' }),
      subagentRecord('sa-00000000000000cc', { state: 'completed' }),
      subagentRecord('sa-00000000000000dd', { state: 'refused' }),
      subagentRecord('sa-00000000000000ee', { state: 'failed' }),
    ]);
    const opts = { ...options, subagents: { dir } };

    const result = readBusWorkMine('atlas', opts);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.subagents).toMatchObject({ status: 'ok', source: 'available',
      matched: 2, unreadable: 0, truncated: false });
    if (result.subagents.status !== 'ok') throw new Error('unreachable');
    expect(result.subagents.subagents.map(row => row.id)).toEqual(
      ['sa-00000000000000bb', 'sa-00000000000000aa']);
    expect(result.subagents.subagents[0]).toEqual({
      id: 'sa-00000000000000bb', parentId: 'session-1', depth: 1, tier: 'fast',
      lane: 'local-1', model: 'model-x', state: 'running',
      createdAt: '2026-11-20T11:00:00.000Z',
      reasonCodes: ['apply-inert-no-scoped-live-path'], writeScope: ['src/'], resultRef: null });
  });

  it('reports missing/unreadable stores honestly and applies contains/since/before while job never matches', () => {
    const options = setup();
    register(options, 'atlas');
    const dir = join(options.runsRoot, 'subagents');
    const missing = readBusWorkMine('atlas', { ...options, subagents: { dir } });
    expect(missing.status).toBe('ok');
    if (missing.status !== 'ok') throw new Error('unreachable');
    expect(missing.subagents).toEqual({ status: 'ok', source: 'missing', matched: 0,
      subagents: [], unreadable: 0, truncated: false });

    writeSubagentStore(dir, [
      subagentRecord('sa-00000000000000aa'),
      subagentRecord('sa-00000000000000bb', { state: 'planned', lane: null, model: null,
        created_at: '2026-11-19T10:00:00.000Z' }),
    ]);
    writeFileSync(join(dir, 'sa-ffffffffffffffff.json'), 'not json\n');
    const opts = { ...options, subagents: { dir } };
    const sectionOf = (over: BusWorkMineOptions) => {
      const result = readBusWorkMine('atlas', { ...opts, ...over });
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('unreachable');
      if (result.subagents.status !== 'ok') throw new Error('unreachable');
      return result.subagents;
    };

    expect(sectionOf({}).matched).toBe(2);
    expect(sectionOf({}).unreadable).toBe(1);
    // contains: the scrubbed rendered fields — parent, tier, lane, model,
    // state, reasons and scope — never the record id.
    expect(sectionOf({ contains: 'local-1' }).matched).toBe(1);
    expect(sectionOf({ contains: 'apply-inert' }).matched).toBe(2);
    expect(sectionOf({ contains: 'sa-00000000000000aa' }).matched).toBe(0);
    // since/before: the [since, before) window on created_at.
    expect(sectionOf({ since: AT_MS }).matched).toBe(1);
    expect(sectionOf({ since: AT_MS + 1 }).matched).toBe(0);
    expect(sectionOf({ before: AT_MS + 1 }).matched).toBe(2);
    expect(sectionOf({ before: AT_MS }).matched).toBe(1);
    // job never matches — a record carries no job citation.
    expect(sectionOf({ job: 'session-1' }).matched).toBe(0);
    // Every other filter leaves the section whole: a record carries no
    // envelope, band, room, sender, body kind, result or thread label.
    for (const filter of [
      { priority: 'P0' as const }, { channel: 'eng' }, { topic: 'ops' },
      { from: 'agent:nova' }, { excludeFrom: 'agent:nova' },
      { id: 'env-1' }, { inReplyTo: 'env-1' }, { bodyKind: 'work' },
      { result: 'failed' as const }, { thread: 'conv-1' }, { with: 'agent:nova' },
    ]) {
      expect(sectionOf(filter).matched, JSON.stringify(filter)).toBe(2);
    }
    // An uninspectable store is unavailable, never an empty list.
    const file = join(options.runsRoot, 'not-a-dir');
    writeFileSync(file, 'x');
    const bad = readBusWorkMine('atlas', { ...options, subagents: { dir: file } });
    expect(bad.status).toBe('ok');
    if (bad.status !== 'ok') throw new Error('unreachable');
    expect(bad.subagents).toEqual({ status: 'unavailable', reason: 'subagents-unreadable' });
  });

  it('renders the subagents section in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    const dir = join(options.runsRoot, 'subagents');
    writeSubagentStore(dir, [subagentRecord('sa-00000000000000aa')]);
    const lines = formatBusWorkMine(readBusWorkMine('atlas', { ...options, subagents: { dir } }));
    expect(lines).toContain('subagents=1 shown=1 source=available unreadable=0');
    const row = lines.find(line => line.includes('sa-00000000000000aa'));
    expect(row).toContain('parent=session-1 depth=1 tier=fast state=held');
    expect(row).toContain('lane=local-1 model=model-x');
    expect(row).toContain('scope=src/');
  });
});

describe('orgOutbox section', () => {
  const STORE_ID = '123e4567-e89b-42d3-a456-426614174000';
  const role = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: `fake role ${id}`, charter: 'fake charter',
    tier: 'WORKER_SESSION', reportsTo: 'orch', status: 'active', scope: 'engineering',
    needs: [], laneAffinities: [],
    budget: { tokens: 100, sessions: 2, maxCostClass: 'local' },
    sizing: { batchDepth: 10, fanOut: 2 },
    sessionId: null, ...over,
  });
  // A chart `validateChart` accepts: one active leader, one orchestrator under it.
  const agents = [
    role('leader', { tier: 'LEADER', reportsTo: null, budget: { tokens: 1000, sessions: 10, maxCostClass: 'local' }, sizing: { batchDepth: 10, fanOut: 8 } }),
    role('orch', { tier: 'ORCHESTRATOR', reportsTo: 'leader', budget: { tokens: 500, sessions: 5, maxCostClass: 'local' }, sizing: { batchDepth: 10, fanOut: 4 } }),
  ];
  const entry = (revision: number, edits: unknown[], over: Record<string, unknown> = {}) => ({
    revision, at: `2026-11-07T10:0${revision}:00.000Z`,
    proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: revision - 1,
      change: { kind: 'upsert', role: role(`worker-${revision}`) } },
    applied: true, edits, busDelivered: false, ...over,
  });
  const plane = (ledger: unknown[], over: Record<string, unknown> = {}) => ({
    schema: 'org.agents.v1', storeId: STORE_ID, revision: ledger.length,
    agents, ledger, ...over,
  });
  /** The store `readAgentPlane` reads — `<runsRoot>/org/agents.json`, private-file gated. */
  const writePlane = (options: BusWorkMineOptions, value: unknown) => {
    const dir = join(options.runsRoot!, 'org');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'agents.json'), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  };
  const outboxOf = (options: BusWorkMineOptions, over: BusWorkMineOptions = {}) => {
    const result = readBusWorkMine('atlas', { ...options, ...over });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    return result.orgOutbox;
  };

  it('lists undelivered org.membership events in ledger replay order and keeps delivered ones out', () => {
    const options = setup();
    register(options, 'atlas');
    writePlane(options, plane([
      // Delivered — history, not pending.
      entry(1, [{ before: null, after: role('worker-1') }], { busDelivered: true }),
      // Undelivered upsert — one pending org.membership event.
      entry(2, [{ before: null, after: role('worker-2') }]),
      // Undelivered retire edit — after null means status retired, role is the before row.
      entry(3, [{ before: role('worker-3'), after: null }], {
        proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: 2, change: { kind: 'retire', id: 'worker-3' } },
      }),
    ]));
    const outbox = outboxOf(options);
    expect(outbox).toMatchObject({ status: 'ok', source: 'available', matched: 2, truncated: false });
    if (outbox.status !== 'ok') throw new Error('unreachable');
    expect(outbox.events).toEqual([
      { id: `org-${STORE_ID}-2-worker-2`, revision: 2, roleId: 'worker-2',
        tier: 'WORKER_SESSION', status: 'active', actor: 'leader', at: '2026-11-07T10:02:00.000Z',
        act: 'org-sync-apply' },
      { id: `org-${STORE_ID}-3-worker-3`, revision: 3, roleId: 'worker-3',
        tier: 'WORKER_SESSION', status: 'retired', actor: 'leader', at: '2026-11-07T10:03:00.000Z',
        act: 'org-sync-apply' },
    ]);
  });

  it('reports the store state honestly: missing, unreadable, invalid chart, non-contiguous ledger, role-less edit', () => {
    const options = setup();
    register(options, 'atlas');
    // No org store was ever written — verified-absent, never unavailable.
    expect(outboxOf(options)).toEqual({ status: 'ok', source: 'missing', matched: 0, events: [], truncated: false });

    writePlane(options, '{not json');
    expect(outboxOf(options)).toEqual({ status: 'unavailable', reason: 'org-store-unreadable' });

    // A chart validateChart refuses — a second leader — is unavailable, never a partial backlog.
    writePlane(options, plane([entry(1, [{ before: null, after: role('worker-1') }])], {
      agents: [...agents, role('leader2', { tier: 'LEADER', reportsTo: null })],
    }));
    expect(outboxOf(options)).toEqual({ status: 'unavailable', reason: 'org-store-unreadable' });

    // A non-contiguous ledger is refused exactly like readAgentPlane refuses it.
    writePlane(options, plane([entry(2, [{ before: null, after: role('worker-2') }])]));
    expect(outboxOf(options)).toEqual({ status: 'unavailable', reason: 'org-store-unreadable' });

    // An undelivered edit with neither before nor after is one envelopes() cannot
    // form — the apply pass would crash on it, so the read reports unavailable.
    writePlane(options, plane([entry(1, [{ before: null, after: null }])]));
    expect(outboxOf(options)).toEqual({ status: 'unavailable', reason: 'org-store-unreadable' });
  });

  it('keeps one event per (revision, role) id even if edits repeat a role', () => {
    const options = setup();
    register(options, 'atlas');
    writePlane(options, plane([
      entry(1, [
        { before: null, after: role('worker-1') },
        { before: role('worker-1'), after: role('worker-1', { status: 'retired' }) },
      ]),
      // Same role in a later revision is a different stable event id — still pending.
      entry(2, [{ before: role('worker-1', { status: 'retired' }), after: null }], {
        proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: 1, change: { kind: 'retire', id: 'worker-1' } },
      }),
    ]));
    const outbox = outboxOf(options);
    expect(outbox).toMatchObject({ status: 'ok', source: 'available', matched: 2 });
    if (outbox.status !== 'ok') throw new Error('unreachable');
    expect(outbox.events.map(event => event.id).sort())
      .toEqual([`org-${STORE_ID}-1-worker-1`, `org-${STORE_ID}-2-worker-1`]);
  });

  it('applies job/id/contains/since/before and leaves the section whole under sender filters', () => {
    const options = setup();
    register(options, 'atlas');
    writePlane(options, plane([
      entry(1, [{ before: null, after: role('worker-1') }]),
      entry(2, [{ before: null, after: role('worker-2') }]),
    ]));
    const matched = (over: BusWorkMineOptions) => {
      const outbox = outboxOf(options, over);
      if (outbox.status !== 'ok') throw new Error('unreachable');
      return outbox.matched;
    };
    expect(matched({})).toBe(2);
    // job: an org event carries no job citation, so --job empties the section.
    expect(matched({ job: 'RQ-ANYTHING' })).toBe(0);
    // id: the stable envelope id the apply pass dedupes on.
    expect(matched({ id: `org-${STORE_ID}-2-worker-2` })).toBe(1);
    expect(matched({ id: 'org-other' })).toBe(0);
    // contains: the scrubbed role/tier/status/actor/id text — never the revision or charter.
    expect(matched({ contains: 'worker-2' })).toBe(1);
    expect(matched({ contains: 'worker_session' })).toBe(2);
    expect(matched({ contains: 'fake charter' })).toBe(0);
    // since/before: the [since, before) window on the ledger entry's at —
    // rev1 sits at 10:01, rev2 at 10:02.
    const t2 = Date.parse('2026-11-07T10:02:00.000Z');
    const t3 = Date.parse('2026-11-07T10:03:00.000Z');
    expect(matched({ since: t2 })).toBe(1);   // only rev2 — since is inclusive
    expect(matched({ before: t2 })).toBe(1);  // only rev1 — before is exclusive
    expect(matched({ before: t3 })).toBe(2);
    // Every other filter leaves the section whole: an org event is not yet a
    // posted bus envelope, so it carries no band, room or sender the digest could prove.
    expect(matched({ priority: 'P0' })).toBe(2);
    expect(matched({ channel: 'eng' })).toBe(2);
    expect(matched({ from: 'agent:nova' })).toBe(2);
    expect(matched({ excludeFrom: 'agent:nova' })).toBe(2);
    expect(matched({ inReplyTo: 'env-1' })).toBe(2);
    expect(matched({ bodyKind: 'work' })).toBe(2);
    expect(matched({ result: 'failed' })).toBe(2);
    expect(matched({ thread: 'job:x' })).toBe(2);
  });

  it('renders the orgOutbox section in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    writePlane(options, plane([
      entry(1, [{ before: null, after: role('worker-1') }]),
      entry(2, [{ before: null, after: role('worker-2') }]),
    ]));
    const lines = formatBusWorkMine(readBusWorkMine('atlas', options));
    expect(lines).toContain(`org-outbox=2 shown=2 source=available`);
    const row = lines.find(line => line.includes(`org-${STORE_ID}-2-worker-2`));
    expect(row).toContain('rev=2 role=worker-2 WORKER_SESSION active actor=leader');
    expect(row).toContain('at=2026-11-07T10:02:00.000Z');
    expect(row).toContain('act=org-sync-apply');
  });
});

describe('busMirror section', () => {
  const stamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const writeEvents = (options: BusWorkMineOptions, lines: string[]) => {
    mkdirSync(options.runsRoot!, { recursive: true });
    writeFileSync(join(options.runsRoot!, 'dispatch-events.log'), `${lines.join('\n')}\n`, { mode: 0o600 });
  };
  const writeCursor = (options: BusWorkMineOptions, text: string) => {
    mkdirSync(join(options.runsRoot!, 'queue'), { recursive: true });
    writeFileSync(join(options.runsRoot!, 'queue', 'bus-mirror.cursor'), text, { mode: 0o600 });
  };
  const mirrorOf = (options: BusWorkMineOptions, over: BusWorkMineOptions = {}) => {
    const result = readBusWorkMine('atlas', { ...options, ...over });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    return result.busMirror;
  };

  it('reports the dispatch→bus mirror lag verdict the health probe serves — counts and cursor state only', () => {
    const options = setup();
    register(options, 'atlas');
    const now = Date.parse('2026-11-07T12:00:00Z');
    options.clock.now = now;
    writeEvents(options, [
      `${stamp(now - 10 * 60_000)} LAUNCH RQ-PHX-A1 phantom claude frontier`,
      `${stamp(now - 60_000)} PUBLISHED RQ-PHX-A1 pr opened`,
      `${stamp(now - 30_000)} INBOX new entry from mason`,
    ]);
    // No cursor recorded: every feed event pends; only the 10-minute-old
    // one proves older than the 5-minute stale bound.
    expect(mirrorOf(options)).toEqual({ state: 'ok', pending: 3, stale: 1,
      cursor: 'missing', pendingSince: new Date(now - 10 * 60_000).toISOString(),
      omitted: 0, windowed: false });
    // Counts and cursor state only — never event text, job tokens or envelope ids.
    const result = readBusWorkMine('atlas', options);
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(JSON.stringify(result.busMirror)).not.toContain('RQ-PHX');
    expect(formatBusWorkMine(result)).toContain(
      `busMirror=ok pending=3 stale=1 cursor=missing ` +
      `since=${new Date(now - 10 * 60_000).toISOString()} omitted=0 windowed=false`);
  });

  it('reports missing on a verified feed with no complete dispatch events — real zeros', () => {
    const options = setup();
    register(options, 'atlas');
    // A runs root that never saw a dispatch event proves nothing pends —
    // the same verified-missing convention the sibling sections keep.
    expect(mirrorOf(options)).toEqual({ state: 'missing', pending: 0, stale: 0,
      cursor: null, pendingSince: null, omitted: null, windowed: null });
    expect(formatBusWorkMine(readBusWorkMine('atlas', options)))
      .toContain('busMirror=missing pending=0 stale=0 cursor=unknown');
  });

  it('keeps the pending count exact under an unreadable cursor and reports its state', () => {
    const options = setup();
    register(options, 'atlas');
    const now = Date.parse('2026-11-07T12:00:00Z');
    options.clock.now = now;
    writeEvents(options, [`${stamp(now - 60_000)} LAUNCH RQ-PHX-A1 x`]);
    writeCursor(options, '{"at":"2026-11-07 10:00:00","key":');
    expect(mirrorOf(options)).toMatchObject({ state: 'ok', pending: 1, stale: 0, cursor: 'unreadable' });
  });

  it('reports unavailable when the events file cannot be proven — never a guessed count', () => {
    const options = setup();
    register(options, 'atlas');
    // A directory where dispatch-events.log belongs fails the regular-file
    // check — the tail is unobserved, so pending is unknown, never 0.
    mkdirSync(join(options.runsRoot!, 'dispatch-events.log'), { recursive: true });
    expect(mirrorOf(options)).toEqual({ state: 'unavailable', pending: null, stale: null,
      cursor: null, pendingSince: null, omitted: null, windowed: null });
  });

  it('leaves the busMirror section whole under every filter — bus-health context, not pending work', () => {
    const options = setup();
    register(options, 'atlas');
    const now = Date.parse('2026-11-07T12:00:00Z');
    options.clock.now = now;
    writeEvents(options, [`${stamp(now - 60_000)} LAUNCH RQ-PHX-A1 x`]);
    const all = mirrorOf(options);
    for (const filtered of [
      mirrorOf(options, { job: 'RQ-X' }),
      mirrorOf(options, { contains: 'nothing' }),
      mirrorOf(options, { since: 1 }),
      mirrorOf(options, { before: 9_999_999_999_999 }),
      mirrorOf(options, { priority: 'P0' }),
      mirrorOf(options, { channel: 'eng' }),
      mirrorOf(options, { topic: 'general' }),
      mirrorOf(options, { from: 'nova' }),
      mirrorOf(options, { excludeFrom: 'nova' }),
      mirrorOf(options, { with: 'nova' }),
      mirrorOf(options, { id: 'env-1' }),
      mirrorOf(options, { inReplyTo: 'env-1' }),
      mirrorOf(options, { bodyKind: 'work' }),
      mirrorOf(options, { result: 'complete' }),
      mirrorOf(options, { thread: 'eng' }),
      mirrorOf(options, { key: 'queue:J' }),
    ]) {
      expect(filtered).toEqual(all);
    }
  });
});

describe('coordination section', () => {
  const ledgerPath = (options: BusWorkMineOptions) => join(dirname(options.root!), 'coordination.jsonl');
  const ledger = (options: BusWorkMineOptions, now?: number) =>
    ({ path: ledgerPath(options), now: now ?? options.now?.() ?? 0 });

  function postMessage(options: BusWorkMineOptions,
    input: { from: string; to: string; body: string; ttlMs?: number; id?: string }, now?: number): void {
    expect(postFleetMessage(input, ledger(options, now)).ok).toBe(true);
  }
  function propose(options: BusWorkMineOptions,
    input: { repo: string; task: string; to: string; ttlMs?: number }, now?: number): void {
    expect(proposeFleetAssignment(input, ledger(options, now)).ok).toBe(true);
  }
  /** A claim concluded `intended` whose receipt publish never ran — the unpublished RESULT intent class. */
  function pendingReturn(options: BusWorkMineOptions, agent: string, now?: number): void {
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
  const mine = (options: BusWorkMineOptions, over: BusWorkMineOptions = {}) =>
    readBusWorkMine('atlas', { ...options, coordination: { path: ledgerPath(options) }, ...over });
  const section = (options: BusWorkMineOptions, over: BusWorkMineOptions = {}) => {
    const result = mine(options, over);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    if (result.coordination.status !== 'ok') {
      throw new Error(`coordination unavailable: ${result.coordination.reason}`);
    }
    return result.coordination;
  };

  it('reports a verified-absent ledger as missing, never an invented backlog', () => {
    const options = setup();
    register(options, 'atlas');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // No coordination.path override — the default locator resolves under the
    // isolated test home, still a verified-absent ledger.
    expect(result.coordination).toEqual({ status: 'ok', source: 'missing',
      messages: { matched: 0, items: [], truncated: false },
      proposals: { matched: 0, items: [], truncated: false },
      returns: { matched: 0, items: [], truncated: false } });
  });

  it('scopes messages, proposals and returns to the agent\'s labels', () => {
    const options = setup();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['fleet-pilot'] }, options).status).toBe('created');
    register(options, 'nova');
    postMessage(options, { id: 'm-direct', from: 'agent:nova', to: 'agent:atlas', body: 'direct ping' }, 1_000);
    postMessage(options, { id: 'm-alias', from: 'agent:sol', to: 'fleet-pilot', body: 'alias ping' }, 1_001);
    postMessage(options, { id: 'm-all', from: 'agent:nova', to: 'all', body: 'broadcast note' }, 1_002);
    postMessage(options, { id: 'm-other', from: 'agent:atlas', to: 'agent:nova', body: 'not for atlas' }, 1_003);
    propose(options, { repo: 'ashlrai/phantom', task: 'review the queue migration', to: 'atlas' });
    propose(options, { repo: 'ashlrai/phantom', task: 'other work', to: 'agent:nova' });
    pendingReturn(options, 'atlas');
    pendingReturn(options, 'agent:nova');

    const coord = section(options);
    expect(coord.source).toBe('available');
    expect(coord.messages.matched).toBe(3);
    expect(coord.messages.items.map(item => item.id)).toEqual(['m-all', 'm-alias', 'm-direct']);
    expect(coord.messages.items[0]).toMatchObject({ from: 'agent:nova', to: 'all', body: 'broadcast note' });
    expect(coord.proposals.matched).toBe(1);
    expect(coord.proposals.items[0]).toMatchObject({ repo: 'ashlrai/phantom',
      task: 'review the queue migration', to: 'atlas' });
    expect(coord.returns.matched).toBe(1);
    expect(coord.returns.items[0]).toMatchObject({ agent: 'atlas',
      message: { to: 'all' } });
    expect(coord.returns.items[0]!.message.body).toContain('RESULT VERIFIED');
  });

  it('matches the literal ref alone when no identity resolves', () => {
    const options = setup();
    const path = ledgerPath(options);
    postMessage(options, { id: 'm-bare', from: 'agent:nova', to: 'ghost', body: 'bare label' });
    postMessage(options, { id: 'm-prefixed', from: 'agent:nova', to: 'agent:ghost', body: 'prefixed label' });
    const result = readBusWorkMine('ghost', { ...options, coordination: { path } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    if (result.coordination.status !== 'ok') throw new Error('unreachable');
    // The unregistered ref contributes only its literal label — `agent:ghost`
    // is a different coordination name and stays out, the same narrowing the
    // mailbox/board sections apply.
    expect(result.coordination.messages.matched).toBe(1);
    expect(result.coordination.messages.items[0]!.id).toBe('m-bare');
  });

  it('applies the shared job/contains/since/before/from/excludeFrom filters', () => {
    const options = setup(2_000);
    register(options, 'atlas');
    postMessage(options, { id: 'm-old', from: 'agent:nova', to: 'atlas', body: 'please review the diff' }, 500);
    postMessage(options, { id: 'm-new', from: 'agent:sol', to: 'atlas', body: 'standup notes' }, 1_500);
    propose(options, { repo: 'ashlrai/phantom', task: 'migrate the queue', to: 'atlas' }, 1_000);
    pendingReturn(options, 'atlas', 1_000);
    const counts = (over: BusWorkMineOptions) => {
      const coord = section(options, over);
      return { m: coord.messages.matched, p: coord.proposals.matched, r: coord.returns.matched };
    };

    expect(counts({})).toEqual({ m: 2, p: 1, r: 1 });
    // job: a ledger record carries no job citation the digest could prove.
    expect(counts({ job: 'RQ-X-1' })).toEqual({ m: 0, p: 0, r: 0 });
    // contains: scrubbed message bodies, proposal repo+task text, return receipt bodies.
    expect(counts({ contains: 'review the diff' })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ contains: 'queue' })).toEqual({ m: 0, p: 1, r: 0 });
    expect(counts({ contains: 'tests passed' })).toEqual({ m: 0, p: 0, r: 1 });
    expect(counts({ contains: 'agent:nova' })).toEqual({ m: 0, p: 0, r: 0 });
    // since/before: each record's own at on the [since, before) window.
    expect(counts({ since: 1_500 })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ before: 1_000 })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ before: 1_500 })).toEqual({ m: 1, p: 1, r: 1 });
    // from: exact recorded sender label — proposals carry no sender and drop out.
    expect(counts({ from: 'agent:nova' })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ from: 'atlas' })).toEqual({ m: 0, p: 0, r: 1 });
    // excludeFrom: drops only records whose sender label equals the value.
    expect(counts({ excludeFrom: 'agent:nova' })).toEqual({ m: 1, p: 1, r: 1 });
    expect(counts({ excludeFrom: 'atlas' })).toEqual({ m: 2, p: 1, r: 0 });
    // with: exact pairwise exchange on the recorded labels — the
    // nova→atlas message pairs, the sol→atlas one and the senderless
    // proposal drop, and the atlas→all return receipt pairs no peer.
    expect(counts({ with: 'agent:nova' })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ with: 'agent:sol' })).toEqual({ m: 1, p: 0, r: 0 });
    expect(counts({ with: 'agent:nobody' })).toEqual({ m: 0, p: 0, r: 0 });
    // Every other filter leaves the section whole: a ledger record carries
    // no envelope, band, room, wire id, body citation, kind, result or thread.
    for (const over of [{ priority: 'P0' as const }, { channel: 'eng' }, { id: 'env-1' },
      { inReplyTo: 'env-1' }, { bodyKind: 'work' }, { result: 'failed' as const }, { thread: 't' }]) {
      expect(counts(over)).toEqual({ m: 2, p: 1, r: 1 });
    }
  });

  it('caps each class at 20 newest-first with matched the true total', () => {
    const options = setup();
    register(options, 'atlas');
    for (let i = 0; i < 21; i += 1) {
      postMessage(options, { from: 'agent:nova', to: 'atlas', body: `note ${i}` }, 1_000 + i);
    }
    const coord = section(options);
    expect(coord.messages.matched).toBe(21);
    expect(coord.messages.items).toHaveLength(20);
    expect(coord.messages.truncated).toBe(true);
    expect(coord.messages.items[0]!.body).toBe('note 20');
    expect(coord.messages.items[19]!.body).toBe('note 1');
  });

  it('reports an unreadable ledger as unavailable, never an empty list', () => {
    const options = setup();
    register(options, 'atlas');
    writeFileSync(ledgerPath(options), 'this is not jsonl\n');
    const result = mine(options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.coordination).toEqual({ status: 'unavailable', reason: 'coordination-ledger-unreadable' });
  });

  it('renders the coordination section in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    postMessage(options, { id: 'm-fmt', from: 'agent:nova', to: 'atlas', body: 'please review the diff' });
    propose(options, { repo: 'ashlrai/phantom', task: 'migrate the queue', to: 'atlas' });
    pendingReturn(options, 'atlas');
    const lines = formatBusWorkMine(mine(options));
    expect(lines).toContain('coordination source=available messages=1 shown=1 proposals=1 shown=1 returns=1 shown=1');
    expect(lines.some(line => line.includes('[message id=m-fmt from agent:nova to atlas]') &&
      line.includes('please review the diff'))).toBe(true);
    expect(lines.some(line => line.includes('[proposal id=') && line.includes('ashlrai/phantom migrate the queue'))).toBe(true);
    expect(lines.some(line => line.includes('[return claim=') && line.includes('agent=atlas') &&
      line.includes('RESULT VERIFIED'))).toBe(true);
  });
});

describe('claimDrift section', () => {
  it('verifies a matched pair and keeps another agent\'s drift out of the slice', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    // atlas's claim is dual-written and the two stores agree on it.
    postClaimable(options, 'drift-ok');
    takeWork(options, 'drift-ok', 'atlas');
    // nova's lease lost its coordination partner — a bus-only row the
    // claims section (coordination reads only) can never show.
    postClaimable(options, 'drift-nova-bus');
    takeWork(options, 'drift-nova-bus', 'nova');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message',
      key: 'queue:drift-nova-bus', owner: 'nova', now: options.clock.now }).status).toBe('released');

    const atlasView = readBusWorkMine('atlas', options);
    expect(atlasView.status).toBe('ok');
    if (atlasView.status !== 'ok') throw new Error('unreachable');
    expect(atlasView.claimDrift).toMatchObject({ status: 'ok', state: 'VERIFIED',
      bus: 'available', coordination: 'available', missing: [], total: 0,
      items: [], truncated: false });

    const novaView = readBusWorkMine('nova', options);
    expect(novaView.status).toBe('ok');
    if (novaView.status !== 'ok') throw new Error('unreachable');
    const novaDrift = novaView.claimDrift;
    expect(novaDrift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 1,
      truncated: false, bus: 'available', coordination: 'available' });
    if (novaDrift.status !== 'ok') throw new Error('unreachable');
    expect(novaDrift.items).toEqual([expect.objectContaining({ kind: 'bus-only',
      id: 'drift-nova-bus', owner: 'nova', act: 'claim-drift-resolve' })]);
  });

  it('itemizes bus-only, coordination-only and owner-mismatch rows under any of the agent\'s labels', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova', 'orion');
    // bus-only: atlas's journal row lost its coordination partner.
    postClaimable(options, 'drift-bus');
    takeWork(options, 'drift-bus', 'atlas');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message',
      key: 'queue:drift-bus', owner: 'atlas', now: options.clock.now }).status).toBe('released');
    // coordination-only: a live queue lease the bus journal never recorded,
    // owned under another of atlas's labels — 'agent:atlas' resolves to the
    // same identity, so it is still atlas's slice.
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:drift-coord',
      owner: 'agent:atlas', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'drift-coord:1:1000', now: options.clock.now }).status).toBe('acquired');
    // owner-mismatch: the same lease coordinates the bus journal records
    // under atlas are held under nova in the coordination table.
    postClaimable(options, 'drift-pair');
    takeWork(options, 'drift-pair', 'atlas');
    const receipt = findBusInboxReceipt('drift-pair', { root: options.root });
    if (receipt === undefined) throw new Error('fixture receipt missing');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message',
      key: 'queue:drift-pair', owner: 'atlas', now: options.clock.now }).status).toBe('released');
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:drift-pair',
      owner: 'nova', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: `drift-pair:${receipt.cursor}:${receipt.receivedAt}`,
      now: options.clock.now }).status).toBe('acquired');

    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    const drift = result.claimDrift;
    expect(drift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 3,
      truncated: false, bus: 'available', coordination: 'available', missing: [] });
    if (drift.status !== 'ok') throw new Error('unreachable');
    // Verdict order: bus-only rows, then coordination-only, then owner-mismatch.
    expect(drift.items.map(item => item.kind)).toEqual(
      ['bus-only', 'coordination-only', 'owner-mismatch']);
    expect(drift.items[0]).toMatchObject({ id: 'drift-bus', owner: 'atlas' });
    expect(drift.items[1]).toMatchObject({ id: 'drift-coord', owner: 'agent:atlas' });
    expect(drift.items[2]).toMatchObject({ id: 'drift-pair', owner: 'atlas',
      busOwner: 'atlas', coordOwner: 'nova' });

    // The mismatch touches nova's lease too — its coordination side names
    // nova — while orion, party to none of it, verifies clean.
    const novaView = readBusWorkMine('nova', options);
    expect(novaView.status).toBe('ok');
    if (novaView.status !== 'ok') throw new Error('unreachable');
    const novaDrift = novaView.claimDrift;
    expect(novaDrift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 1 });
    if (novaDrift.status !== 'ok') throw new Error('unreachable');
    expect(novaDrift.items).toEqual([expect.objectContaining({ kind: 'owner-mismatch',
      id: 'drift-pair', busOwner: 'atlas', coordOwner: 'nova' })]);
    const orionView = readBusWorkMine('orion', options);
    expect(orionView.status).toBe('ok');
    if (orionView.status !== 'ok') throw new Error('unreachable');
    expect(orionView.claimDrift).toMatchObject({ status: 'ok', state: 'VERIFIED',
      total: 0, items: [] });
  });

  it('narrows the slice under --id and re-derives the verdict', () => {
    const options = setup();
    register(options, 'atlas');
    for (const [id, cursor] of [['drift-a', 1], ['drift-b', 2]] as const) {
      expect(acquireCoordination({ root: options.root, origin: 'message', key: `queue:${id}`,
        owner: 'atlas', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
        sourceId: `${id}:${cursor}:1000`, now: options.clock.now }).status).toBe('acquired');
    }

    const filtered = readBusWorkMine('atlas', { ...options, id: 'drift-b' });
    expect(filtered.status).toBe('ok');
    if (filtered.status !== 'ok') throw new Error('unreachable');
    const drift = filtered.claimDrift;
    expect(drift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 1, truncated: false });
    if (drift.status !== 'ok') throw new Error('unreachable');
    expect(drift.items).toEqual([expect.objectContaining({ kind: 'coordination-only', id: 'drift-b' })]);

    // An id no drift row names proves nothing — VERIFIED over the empty slice.
    const none = readBusWorkMine('atlas', { ...options, id: 'drift-none' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    expect(none.claimDrift).toMatchObject({ status: 'ok', state: 'VERIFIED',
      total: 0, items: [] });
  });

  it('narrows the slice under --repo through the drift read\'s retained-receipt join', () => {
    const options = setup(Date.now());
    register(options, 'atlas');
    // A bus-only drift row whose leased envelope's body declares repo:a/b
    // claim scope — the join proves the repo through the retained receipt.
    postClaimable(options, 'drift-repo', { body: { kind: 'work.result', jobId: 'RQ-D-R',
      claimKey: 'repo:a/b', outcome: 'complete' } });
    takeWork(options, 'drift-repo', 'atlas');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message',
      key: 'queue:drift-repo', owner: 'atlas', now: options.clock.now }).status).toBe('released');
    // A second bus-only row whose body names no repo — it can never match.
    postClaimable(options, 'drift-free');
    takeWork(options, 'drift-free', 'atlas');
    expect(releaseLiveClaimByOwner({ root: options.root, origin: 'message',
      key: 'queue:drift-free', owner: 'atlas', now: options.clock.now }).status).toBe('released');

    const all = readBusWorkMine('atlas', options);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    expect(all.claimDrift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 2 });

    const filtered = readBusWorkMine('atlas', { ...options, repo: 'a/b' });
    expect(filtered.status).toBe('ok');
    if (filtered.status !== 'ok') throw new Error('unreachable');
    const drift = filtered.claimDrift;
    expect(drift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 1, truncated: false });
    if (drift.status !== 'ok') throw new Error('unreachable');
    expect(drift.items).toEqual([expect.objectContaining({ kind: 'bus-only', id: 'drift-repo' })]);

    // A repo no drift row's receipt proves leaves an honestly empty slice.
    const none = readBusWorkMine('atlas', { ...options, repo: 'c/d' });
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('unreachable');
    expect(none.claimDrift).toMatchObject({ status: 'ok', state: 'VERIFIED',
      total: 0, items: [] });
  });

  it('reports UNKNOWN with a null total when the coordination table cannot be read', () => {
    const options = setup();
    register(options, 'atlas');
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);
    // Poison the coordination table after the lease lands: the comparison
    // cannot run, so the slice reports unknown — never a verified zero.
    writeFileSync(join(options.root, 'coordination', 'claims.json'), 'invalid JSON');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.claimDrift).toMatchObject({ status: 'ok', state: 'UNKNOWN',
      bus: 'missing', coordination: 'unavailable', missing: ['coordination'],
      total: null, items: [], truncated: false });
  });

  it('reports UNKNOWN naming the bus store when the claims journal cannot be read', () => {
    const options = setup(Date.now());
    register(options, 'atlas');
    postClaimable(options, 'drift-journal');
    takeWork(options, 'drift-journal', 'atlas');
    writeFileSync(join(options.root, 'bus-work-claims', 'claims.json'), 'invalid JSON');
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.claimDrift).toMatchObject({ status: 'ok', state: 'UNKNOWN',
      bus: 'unavailable', coordination: 'available', missing: ['bus'],
      total: null, items: [], truncated: false });
  });

  it('caps the shown drift rows while total keeps the true count', () => {
    const options = setup();
    register(options, 'atlas');
    for (let i = 1; i <= 21; i++) {
      expect(acquireCoordination({ root: options.root, origin: 'message',
        key: `queue:drift-cap-${i}`, owner: 'atlas', leaseMs: 60_000,
        leaseUntil: options.clock.now + 60_000,
        sourceId: `drift-cap-${i}:1:1000`, now: options.clock.now }).status).toBe('acquired');
    }
    const result = readBusWorkMine('atlas', options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    const drift = result.claimDrift;
    expect(drift).toMatchObject({ status: 'ok', state: 'DRIFT', total: 21, truncated: true });
    if (drift.status !== 'ok') throw new Error('unreachable');
    expect(drift.items).toHaveLength(20);
    expect(drift.items[0]).toMatchObject({ kind: 'coordination-only', id: 'drift-cap-1' });
    expect(drift.items[19]).toMatchObject({ id: 'drift-cap-20' });
  });

  it('renders the claim-drift verdict and rows in the human digest', () => {
    const options = setup();
    register(options, 'atlas');
    // Verified-empty first: both claim stores absent.
    const clean = formatBusWorkMine(readBusWorkMine('atlas', options));
    expect(clean).toContain('claim-drift=VERIFIED total=0 shown=0 bus=missing coordination=missing');
    // Then a coordination-only lease naming atlas.
    expect(acquireCoordination({ root: options.root, origin: 'message', key: 'queue:drift-fmt',
      owner: 'atlas', leaseMs: 60_000, leaseUntil: options.clock.now + 60_000,
      sourceId: 'drift-fmt:1:1000', now: options.clock.now }).status).toBe('acquired');
    const lines = formatBusWorkMine(readBusWorkMine('atlas', options));
    expect(lines).toContain('claim-drift=DRIFT total=1 shown=1 bus=missing coordination=available');
    expect(lines.some(line => line.includes('coordination-only id=drift-fmt') &&
      line.includes('owner=atlas'))).toBe(true);
  });
});

describe('formatBusWorkMine', () => {
  it('renders every section with unknown states spelled out', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    await announce(options, 'atlas', 'RQ-F-1', ['queue:RQ-F-1']);
    expect(createBusMailbox(dirname(options.root), options.now).send({ id: 'm-fmt', from: 'agent:nova',
      to: 'atlas', priority: 'P2', ttl: 120_000, body: { text: 'legacy ping' } }).replayed).toBe(false);
    const result = readBusWorkMine('atlas', options);
    const text = formatBusWorkMine(result).join('\n');
    expect(text).toContain('agent=atlas');
    expect(text).toContain('claims=0 source=missing');
    expect(text).toContain('jobs=1 shown=1 holds=complete');
    expect(text).toContain('RQ-F-1 queued "Job RQ-F-1" claimable=yes act=claim-work addressed=false announced=true');
    // The announced view lists the same live job with its feed citations.
    expect(text).toContain('announced=1 shown=1');
    expect(text).toContain('RQ-F-1 queued "Job RQ-F-1" owner=agent:atlas');
    expect(text).toContain('post=post-RQ-F-1');
    expect(text).toContain('next=0 shown=0 holds=complete');
    expect(text).toContain('handoffs=0 shown=0 holds=complete');
    expect(text).toContain('threads=0 shown=0');
    expect(text).toContain('blocked=0 shown=0');
    expect(text).toContain('wakes=0');
    expect(text).toContain('inbox=0');
    expect(text).toContain('mailbox=1 shown=1');
    expect(text).toContain('[P2 legacy id=m-fmt from agent:nova to atlas]');
    // A non-ok top-level result renders its status line only.
    expect(formatBusWorkMine({ status: 'invalid', reason: 'invalid-agent' })).toEqual(['invalid: invalid-agent']);
  });

  it('renders the announced dispatch spec on the jobs and announced lines', async () => {
    const options = setup();
    register(options, 'atlas');
    registerAgentIdentity({ handle: 'atlas', runtime: { cli: 'claude', provider: 'claude', model: null } }, options);
    const posted = await announceWork({ from: 'atlas', jobId: 'RQ-D-1', title: 'Dispatch job',
      repo: 'a/b', claimKeys: ['queue:RQ-D-1'], id: 'post-RQ-D-1',
      dispatch: { tier: 'mid', scope: 'the scope', acceptance: 'the check' } }, options);
    expect(posted.status).toBe('posted');
    const lines = formatBusWorkMine(readBusWorkMine('atlas', options));
    const tag = 'tier=mid scope="the scope" acceptance="the check"';
    const jobLines = lines.filter(line => line.includes('RQ-D-1 queued'));
    expect(jobLines).toHaveLength(2);
    for (const line of jobLines) expect(line).toContain(tag);
  });
});

describe('phm agents bus work mine', () => {
  let base: string;
  let root: string;
  let previousRuns: string | undefined;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'bus-work-mine-cli-'));
    dirs.push(base);
    root = join(base, 'fleet');
    previousRuns = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = join(base, 'runs');
  });
  afterEach(() => {
    if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  });

  async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, '--root', root, '--json'], t => out.push(t), t => err.push(t), env);
    return { code, json: out.length ? JSON.parse(out.join('\n')) : JSON.parse(err.join('\n')) };
  }

  it('prints the digest as JSON and honors PHM_AGENT_ID', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    expect((await run(['id', 'register', 'atlas', '--cli', 'claude'], env)).json).toMatchObject({ status: 'created' });
    const result = await run(['work', 'mine'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok',
      agent: { ref: 'atlas', handle: 'atlas', registry: 'available' },
      claims: { status: 'ok', source: 'missing', claims: [] },
      jobs: { status: 'ok', holds: 'complete', jobs: [] },
      announced: { status: 'ok', matched: 0, items: [], truncated: false },
      next: { status: 'ok', holds: 'complete', matched: 0, items: [], truncated: false },
      handoffs: { status: 'ok', holds: 'complete', matched: 0, items: [], truncated: false },
      threads: { status: 'ok', source: 'missing', matched: 0, items: [], truncated: false },
      wakes: { status: 'ok', wakes: [] },
      inbox: { status: 'ok', messages: [], truncated: false },
      mailbox: { status: 'ok', matched: 0, messages: [], truncated: false },
      coordination: { status: 'ok', source: 'missing',
        messages: { matched: 0, items: [], truncated: false },
        proposals: { matched: 0, items: [], truncated: false },
        returns: { matched: 0, items: [], truncated: false } },
      seats: { status: 'ok', matched: 0, seats: [], truncated: false } });
  });

  it('prints human lines without --json', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const out: string[] = [];
    const code = await runAgentsBusUnified(['work', 'mine', '--root', root], t => out.push(t), () => {}, env);
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('agent=atlas');
    expect(out.join('\n')).toContain('claims=0 source=missing');
  });

  it('requires an agent or PHM_AGENT_ID and rejects extra operands', async () => {
    expect((await run(['work', 'mine'], {})).code).toBe(2);
    expect((await run(['work', 'mine', 'atlas', 'extra'], {})).code).toBe(2);
    expect((await run(['work', 'mine', 'bad agent'], {})).code).toBe(2);
  });

  it('accepts --job and echoes the applied filter', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--job', 'RQ-X-1'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', job: 'RQ-X-1',
      jobs: { status: 'ok', open: 0, jobs: [] },
      handoffs: { status: 'ok', matched: 0 } });
    const bad = await run(['work', 'mine', '--job', 'bad job'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ status: 'invalid', reason: 'invalid-job' });
  });

  it('accepts --since, echoes the applied cutoff and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const before = Date.now();
    const result = await run(['work', 'mine', '--since', '2h'], env);
    expect(result.code).toBe(0);
    const since = Date.parse(result.json.since);
    expect(Number.isFinite(since)).toBe(true);
    // The shared grammar resolves 2h against the read clock: the echoed ISO
    // cutoff lands within the test's own wall-clock window.
    expect(since).toBeGreaterThanOrEqual(before - 2 * 3_600_000 - 5_000);
    expect(since).toBeLessThanOrEqual(Date.now() - 2 * 3_600_000 + 5_000);
    const bad = await run(['work', 'mine', '--since', 'bogus'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --before, echoes the applied cutoff and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const before = Date.now();
    const result = await run(['work', 'mine', '--before', '2h'], env);
    expect(result.code).toBe(0);
    const cutoff = Date.parse(result.json.before);
    expect(Number.isFinite(cutoff)).toBe(true);
    // The shared grammar resolves 2h against the read clock: the echoed ISO
    // cutoff lands within the test's own wall-clock window.
    expect(cutoff).toBeGreaterThanOrEqual(before - 2 * 3_600_000 - 5_000);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - 2 * 3_600_000 + 5_000);
    const bad = await run(['work', 'mine', '--before', 'bogus'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --priority, echoes the applied band and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--priority', 'P1'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', priority: 'P1' });
    const bad = await run(['work', 'mine', '--priority', 'P9'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --channel, echoes the applied room and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--channel', 'eng'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', channel: 'eng' });
    const bad = await run(['work', 'mine', '--channel', 'Bad Name'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --topic, echoes the applied topic and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--topic', 'general'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', topic: 'general' });
    const bad = await run(['work', 'mine', '--topic', 'Bad Name'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --from and --exclude-from, echoes the applied senders and rejects bad values', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    await run(['id', 'register', 'nova', '--cli', 'codex'], env);
    const result = await run(['work', 'mine', '--from', 'nova', '--exclude-from', 'ghost'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', from: 'nova', excludeFrom: 'ghost' });
    const badFrom = await run(['work', 'mine', '--from', 'bad label'], env);
    expect(badFrom.code).toBe(2);
    expect(badFrom.json).toMatchObject({ error: 'invalid-argument' });
    const badExclude = await run(['work', 'mine', '--exclude-from', 'bad label'], env);
    expect(badExclude.code).toBe(2);
    expect(badExclude.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --with, echoes the applied peer and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    await run(['id', 'register', 'ghost', '--cli', 'codex'], env);
    const result = await run(['work', 'mine', '--with', 'ghost'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', with: 'ghost' });
    const bad = await run(['work', 'mine', '--with', 'bad label'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --id and --in-reply-to, echoes the applied citations and rejects bad values', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--id', 'env-1', '--in-reply-to', 'env-0'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', id: 'env-1', inReplyTo: 'env-0' });
    const badId = await run(['work', 'mine', '--id', 'bad id'], env);
    expect(badId.code).toBe(2);
    expect(badId.json).toMatchObject({ status: 'invalid', reason: 'invalid-id' });
    const badReply = await run(['work', 'mine', '--in-reply-to', 'bad id'], env);
    expect(badReply.code).toBe(2);
    expect(badReply.json).toMatchObject({ status: 'invalid', reason: 'invalid-in-reply-to' });
  });

  it('accepts --body-kind, echoes the applied discriminator and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--body-kind', 'work.result'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', bodyKind: 'work.result',
      next: { status: 'ok', matched: 0 },
      jobs: { status: 'ok', open: 0 } });
    const bad = await run(['work', 'mine', '--body-kind', 'bad id'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ status: 'invalid', reason: 'invalid-body-kind' });
  });

  it('accepts --result, echoes the applied outcome and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--result', 'failed'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', result: 'failed',
      next: { status: 'ok', matched: 0 },
      jobs: { status: 'ok', open: 0 } });
    const bad = await run(['work', 'mine', '--result', 'bogus'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --thread, echoes the applied label and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--thread', 'eng-slice'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', thread: 'eng-slice',
      next: { status: 'ok', matched: 0 },
      jobs: { status: 'ok', open: 0 } });
    const bad = await run(['work', 'mine', '--thread', 'bad id'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ status: 'invalid', reason: 'invalid-thread' });
  });

  it('accepts --key, echoes the applied claim key and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--key', 'repo:a/b'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', key: 'repo:a/b',
      next: { status: 'ok', matched: 0 },
      jobs: { status: 'ok', open: 0 } });
    const bad = await run(['work', 'mine', '--key', 'bogus'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });

  it('accepts --repo, echoes the applied repo key and rejects a bad value', async () => {
    const env = { PHM_AGENT_ID: 'atlas' };
    await run(['id', 'register', 'atlas', '--cli', 'claude'], env);
    const result = await run(['work', 'mine', '--repo', 'a/b'], env);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ status: 'ok', repo: 'a/b',
      next: { status: 'ok', matched: 0 },
      jobs: { status: 'ok', open: 0 } });
    const bad = await run(['work', 'mine', '--repo', 'bad repo'], env);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ error: 'invalid-argument' });
  });
});

describe('seats section', () => {
  type Setup = ReturnType<typeof setup>;
  const botsDir = (home: string) => join(home, '.phantom', 'bots');
  const seatQuota = (now: number) => ({ status: 'measured' as const, usedPct: 30,
    asOf: new Date(now).toISOString(), resetAt: null, source: 'test' });
  const seatRecord = (id: string, participantId: string, nodeId?: string) => ({ id, kind: 'devin-bot',
    displayName: id, participantId, capabilities: ['code'], quota: { source: 'none' },
    ...(nodeId === undefined ? {} : { nodeId }) });
  const draining = (now: number) => ({ state: 'draining', since: new Date(now).toISOString(), exhaustedReset: null });

  function seatHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'bus-work-mine-seat-'));
    dirs.push(home);
    return home;
  }
  function writeSeatStore(home: string, seats: unknown[], state?: unknown, journal: unknown[] = [],
    notices?: Record<string, unknown>): void {
    const dir = botsDir(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats }));
    if (state !== undefined) writeFileSync(join(dir, 'seat-state.json'), JSON.stringify(state));
    if (journal.length > 0) writeFileSync(join(dir, 'handoffs.jsonl'),
      journal.map(row => JSON.stringify(row)).join('\n') + '\n');
    if (notices !== undefined) writeFileSync(join(dir, 'handoff-notices.json'), JSON.stringify(notices));
  }
  function seatOptions(options: Setup, home: string): SeatOptions {
    return { home, fleetRoot: options.root, runs: options.runsRoot, now: () => options.clock.now,
      readQuota: async () => seatQuota(options.clock.now) };
  }
  const withSeats = (options: Setup, home: string): BusWorkMineOptions =>
    ({ ...options, seats: seatOptions(options, home) });

  it('leaves seats absent on the synchronous read and reports an empty roster as ok', async () => {
    const options = setup();
    register(options, 'atlas');
    const home = seatHome();
    writeSeatStore(home, []);

    const sync = readBusWorkMine('atlas', options);
    expect(sync.status).toBe('ok');
    if (sync.status !== 'ok') throw new Error('unreachable');
    expect(sync.seats).toBeUndefined();
    expect(formatBusWorkMine(sync).some(line => line.startsWith('seats='))).toBe(false);

    const seats = await readBusWorkMineSeats('atlas', withSeats(options, home));
    expect(seats).toEqual({ status: 'ok', matched: 0, seats: [], truncated: false,
      notices: { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 } });
  });

  it('skips the seat plan read entirely under includeSeats:false', async () => {
    const options = setup();
    register(options, 'atlas');
    const home = seatHome();
    writeSeatStore(home,
      [seatRecord('helper', 'atlas')],
      { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);
    let quotaReads = 0;
    const counted: BusWorkMineOptions = { ...withSeats(options, home),
      seats: { ...seatOptions(options, home),
        readQuota: async () => { quotaReads += 1; return seatQuota(options.clock.now); } } };

    const skipped = await readBusWorkMineWithSeats('atlas', { ...counted, includeSeats: false });
    expect(skipped.status).toBe('ok');
    if (skipped.status !== 'ok') throw new Error('unreachable');
    expect(skipped.seats).toBeUndefined();
    expect(formatBusWorkMine(skipped).some(line => line.startsWith('seats='))).toBe(false);
    // The plan's per-seat quota evidence never ran — the read was skipped,
    // not merely filtered to an empty section.
    expect(quotaReads).toBe(0);

    const full = await readBusWorkMineWithSeats('atlas', counted);
    expect(full.status).toBe('ok');
    if (full.status !== 'ok') throw new Error('unreachable');
    expect(full.seats).toMatchObject({ status: 'ok', matched: 1 });
    expect(quotaReads).toBeGreaterThan(0);
  });

  it('lists pending seat handoffs only for seats the agent denotes', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas', 'nova');
    writeSeatStore(home,
      [seatRecord('helper', 'atlas'), seatRecord('other', 'nova')],
      { helper: draining(options.clock.now), other: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);
    claim(options, 'repo:c/d', 'nova', 'test:nova-1', options.clock.now);

    const result = await readBusWorkMineWithSeats('atlas', withSeats(options, home));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats).toMatchObject({ status: 'ok', matched: 1, truncated: false });
    const seats = result.seats?.status === 'ok' ? result.seats.seats : [];
    expect(seats).toHaveLength(1);
    expect(seats[0]).toMatchObject({ seatId: 'helper', participantId: 'atlas', state: 'draining' });
    expect(seats[0]!.handoffs).toHaveLength(1);
    expect(seats[0]!.handoffs[0]).toMatchObject({
      work: { kind: 'bus-claim', ref: 'repo:a/b' }, branch: null, pr: null,
      act: 'seat-handoff-apply' });
    expect(seats[0]!.handoffs[0]!.handoffId).toMatch(/^[0-9a-f]{64}$/);

    const lines = formatBusWorkMine(result);
    expect(lines.some(line => line.startsWith('seats=1 '))).toBe(true);
    expect(lines.some(line => line.includes('seat=helper participant=atlas state=draining'))).toBe(true);
    expect(lines.some(line => line.includes('act=seat-handoff-apply'))).toBe(true);

    // The same projection `phm bots handoffs` serves agrees on the pending set.
    const plan = await planSeatHandoffs(seatOptions(options, home));
    const pending = plan.seats.find(s => s.seatId === 'helper');
    expect(pending?.handoffs.map(h => h.work.ref)).toEqual(['repo:a/b']);
  });

  it('keeps only seat handoffs whose bus-claim ref scopes to the repo', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    // Two pending claims on different repos give the seat two bus-claim
    // handoffs; a bus-claim ref IS a claim key, so `claimKeyRepoMatch`
    // places each inside exactly one repo.
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-ab', options.clock.now);
    claim(options, 'repo:c/d', 'atlas', 'test:atlas-cd', options.clock.now);

    const all = await readBusWorkMineSeats('atlas', withSeats(options, home));
    expect(all).toMatchObject({ status: 'ok', matched: 1 });
    if (all.status !== 'ok') throw new Error('unreachable');
    expect(all.seats[0]!.handoffs.map(h => h.work.ref).sort()).toEqual(['repo:a/b', 'repo:c/d']);

    const ab = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), repo: 'a/b' });
    expect(ab).toMatchObject({ status: 'ok', matched: 1 });
    if (ab.status !== 'ok') throw new Error('unreachable');
    expect(ab.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['repo:a/b']);

    const cd = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), repo: 'c/d' });
    expect(cd).toMatchObject({ status: 'ok', matched: 1 });
    if (cd.status !== 'ok') throw new Error('unreachable');
    expect(cd.seats[0]!.handoffs.map(h => h.work.ref)).toEqual(['repo:c/d']);

    // A repo no claim names leaves the seat nothing pending — the seat
    // itself drops rather than listing an empty handoff set.
    const none = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), repo: 'z/z' });
    expect(none).toMatchObject({ status: 'ok', matched: 0, seats: [] });
  });

  it('stays unfiltered under since — handoff records stamp the plan read, not work age', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    // A cutoff beyond every record still lists the pending handoffs: no
    // per-record recency exists to filter on, so the section stays whole.
    const result = await readBusWorkMineSeats('atlas', { ...withSeats(options, home),
      since: options.clock.now + 3_600_000 });
    expect(result).toMatchObject({ status: 'ok', matched: 1 });
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats[0]!.handoffs).toHaveLength(1);
  });

  it('stays unfiltered under before — handoff records stamp the plan read, not work age', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    // A cutoff in the past would drop every record if it applied: no
    // per-record recency exists to bound on, so the section stays whole.
    const result = await readBusWorkMineSeats('atlas', { ...withSeats(options, home),
      before: options.clock.now - 3_600_000 });
    expect(result).toMatchObject({ status: 'ok', matched: 1 });
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats[0]!.handoffs).toHaveLength(1);
  });

  it('stays unfiltered under channel — seat work carries no per-record room', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    // A room filter narrows the address-bearing sections but seat handoff
    // records hold no room relation, so the section stays whole like it
    // does under since.
    const result = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), channel: 'eng' });
    expect(result).toMatchObject({ status: 'ok', matched: 1 });
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats[0]!.handoffs).toHaveLength(1);
  });

  it('stays unfiltered under from and exclude-from — seat work carries no per-record sender', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    // Sender filters narrow the sender-bearing sections but seat handoff
    // records hold no sender relation, so the section stays whole like it
    // does under channel.
    const from = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), from: 'ghost' });
    expect(from).toMatchObject({ status: 'ok', matched: 1 });
    const exclude = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), excludeFrom: 'ghost' });
    expect(exclude).toMatchObject({ status: 'ok', matched: 1 });
  });

  it('stays unfiltered under id and in-reply-to — seat work names no retained envelope', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    // Envelope-citation filters narrow the bus-envelope sections but seat
    // handoff records hold no envelope id or body citation, so the section
    // stays whole like it does under channel.
    const byId = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), id: 'env-1' });
    expect(byId).toMatchObject({ status: 'ok', matched: 1 });
    const byReply = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), inReplyTo: 'env-0' });
    expect(byReply).toMatchObject({ status: 'ok', matched: 1 });
  });

  it('matches a seat by literal seat id when the ref resolves to no identity', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    const result = await readBusWorkMineWithSeats('helper', withSeats(options, home));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats).toMatchObject({ status: 'ok', matched: 1 });
    expect(result.seats?.status === 'ok' ? result.seats.seats[0]?.seatId : null).toBe('helper');
  });

  it('drops seat handoffs the journal already recorded', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    const first = await readBusWorkMineWithSeats('atlas', withSeats(options, home));
    const handoffId = first.status === 'ok' && first.seats?.status === 'ok'
      ? first.seats.seats[0]?.handoffs[0]?.handoffId : undefined;
    expect(handoffId).toMatch(/^[0-9a-f]{64}$/);

    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) },
      [{ schema: 'phantom-bot-handoff.v1', handoffId, seatId: 'helper',
        work: { kind: 'bus-claim', ref: 'repo:a/b' }, done: 'unknown', left: 'unknown',
        branch: null, pr: null, createdAt: new Date(options.clock.now).toISOString() }]);
    const second = await readBusWorkMineWithSeats('atlas', withSeats(options, home));
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('unreachable');
    // The journaled record leaves the pending list but its unconfirmed
    // notices stay owed — no receipts file means both channels are debt.
    expect(second.seats).toMatchObject({ status: 'ok', matched: 0, seats: [], truncated: false,
      notices: { status: 'ok', source: 'ok', matched: 1, truncated: false, skipped: 0 } });
    const notice = second.seats?.status === 'ok' ? second.seats.notices : undefined;
    expect(notice?.status === 'ok' ? notice.notices[0] : undefined).toMatchObject({
      handoffId, seatId: 'helper', participantId: 'atlas', state: 'draining',
      work: { kind: 'bus-claim', ref: 'repo:a/b' }, owed: ['bus', 'owner'] });
  });

  it('reports the seats section unavailable when the seat store cannot be read', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    mkdirSync(botsDir(home), { recursive: true });
    writeFileSync(join(botsDir(home), 'seats.json'), '{not json');

    const result = await readBusWorkMineWithSeats('atlas', withSeats(options, home));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats).toEqual({ status: 'unavailable', reason: 'seat-handoff-plan-unreadable',
      notices: { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 } });
  });

  it('matches node-job handoff refs under --job and keeps claim keys out', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas', 'n1')], { helper: draining(options.clock.now) });
    claim(options, 'repo:a/b', 'atlas', 'test:atlas-1', options.clock.now);

    const nodes = emptyState();
    const nodesStore: NodesStore = { transaction: fn => fn(nodes) };
    // A node job counts as held work only while the release fence still honors
    // its claim — a live node session and a live leader lease — so J-1 is built
    // through the real join/heartbeat/enqueue/claim path. A bare pushed claim
    // has neither and `heldJobs` correctly reports nothing held.
    const router = new DriveNodes(nodesStore, { now: () => options.clock.now });
    const worker = router.join('n1')!;
    const leader = router.heartbeat(worker)!.leader!;
    router.enqueue('J-1');
    expect(router.claim(leader, worker, 'J-1')).not.toBeNull();
    const seats: SeatOptions = { ...seatOptions(options, home), nodesStore };

    const unfiltered = await readBusWorkMineSeats('atlas', { ...options, seats });
    expect(unfiltered).toMatchObject({ status: 'ok', matched: 1 });
    if (unfiltered.status !== 'ok') throw new Error('unreachable');
    expect(unfiltered.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`).sort())
      .toEqual(['bus-claim:repo:a/b', 'node-job:J-1']);

    const filtered = await readBusWorkMineSeats('atlas', { ...options, seats, job: 'J-1' });
    expect(filtered).toMatchObject({ status: 'ok', matched: 1 });
    if (filtered.status !== 'ok') throw new Error('unreachable');
    expect(filtered.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`)).toEqual(['node-job:J-1']);

    const missed = await readBusWorkMineSeats('atlas', { ...options, seats, job: 'J-404' });
    expect(missed).toEqual({ status: 'ok', matched: 0, seats: [], truncated: false,
      notices: { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 } });
  });

  it('matches bus-claim handoffs under --job through announced feed claim-key overlap', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas', 'nova');
    registerAgentIdentity({ handle: 'nova', runtime: { cli: 'codex', provider: 'codex-personal', model: null } }, options);
    writeSeatStore(home, [seatRecord('helper', 'atlas')], { helper: draining(options.clock.now) });
    claim(options, 'queue:RQ-SEAT-1', 'atlas', 'test:atlas-1', options.clock.now);
    await announce(options, 'nova', 'RQ-SEAT-1', ['queue:RQ-SEAT-1']);
    await announce(options, 'nova', 'RQ-SEAT-2', ['repo:a/b']);

    // The seat's `queue:RQ-SEAT-1` claim provably overlaps the announced
    // job's declared key — the same verdict `claim list --job` applies — so
    // the pending handoff is work the job filter must find.
    const hit = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), job: 'RQ-SEAT-1' });
    expect(hit).toMatchObject({ status: 'ok', matched: 1 });
    if (hit.status !== 'ok') throw new Error('unreachable');
    expect(hit.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`)).toEqual(['bus-claim:queue:RQ-SEAT-1']);

    // A job whose declared keys the claim does not overlap stays out, and a
    // claim key no announced job declares cites nothing.
    const miss = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), job: 'RQ-SEAT-2' });
    expect(miss).toEqual({ status: 'ok', matched: 0, seats: [], truncated: false,
      notices: { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 } });
    const unannounced = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), job: 'RQ-GHOST' });
    expect(unannounced).toEqual({ status: 'ok', matched: 0, seats: [], truncated: false,
      notices: { status: 'ok', source: 'missing', matched: 0, notices: [], truncated: false, skipped: 0 } });
  });

  it('busWorkMineSeatsFromPlan keeps only denoted eligible seats with pending records', () => {
    const handoff = (kind: 'node-job' | 'bus-claim', ref: string, id = `${kind}:${ref}`) => ({
      schema: 'phantom-bot-handoff.v1' as const, handoffId: id, seatId: 's',
      work: { kind, ref }, done: 'unknown', left: 'unknown', branch: null, pr: null, createdAt: 'x' });
    const plan: SeatHandoffsPlan = { schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats: [
      { seatId: 's1', participantId: 'atlas', state: 'draining', eligible: true,
        handoffs: [handoff('bus-claim', 'repo:a/b'), handoff('node-job', 'J-1'), handoff('bus-claim', 'J-1', 'claim-J-1')] },
      { seatId: 's2', participantId: 'nova', state: 'draining', eligible: true, handoffs: [handoff('bus-claim', 'repo:c/d')] },
      { seatId: 's3', participantId: 'atlas', state: 'active', eligible: false, handoffs: [] },
      { seatId: 's4', participantId: 'atlas', state: 'idle', eligible: true, handoffs: [] },
    ] };
    const denotes = (seat: { seatId: string; participantId: string }) => seat.participantId === 'atlas';

    const all = busWorkMineSeatsFromPlan(plan, denotes);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('unreachable');
    expect(all.matched).toBe(1);
    expect(all.seats[0]).toMatchObject({ seatId: 's1', participantId: 'atlas', state: 'draining' });
    expect(all.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`))
      .toEqual(['bus-claim:repo:a/b', 'node-job:J-1', 'bus-claim:J-1']);

    const byJob = busWorkMineSeatsFromPlan(plan, denotes, 'J-1');
    expect(byJob).toMatchObject({ status: 'ok', matched: 1, truncated: false });
    if (byJob.status !== 'ok') throw new Error('unreachable');
    expect(byJob.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`)).toEqual(['node-job:J-1']);

    // With the caller's claim-key citation a `bus-claim` ref matches the feed
    // jobs its key provably blocks; without one claim keys stay uncited.
    const cited = busWorkMineSeatsFromPlan(plan, denotes, 'RQ-SEAT-1', undefined,
      key => key === 'repo:a/b' ? ['RQ-SEAT-1'] : []);
    expect(cited).toMatchObject({ status: 'ok', matched: 1, truncated: false });
    if (cited.status !== 'ok') throw new Error('unreachable');
    expect(cited.seats[0]!.handoffs.map(h => `${h.work.kind}:${h.work.ref}`)).toEqual(['bus-claim:repo:a/b']);
    const citedMiss = busWorkMineSeatsFromPlan(plan, denotes, 'RQ-SEAT-2', undefined,
      key => key === 'repo:a/b' ? ['RQ-SEAT-1'] : []);
    expect(citedMiss).toEqual({ status: 'ok', matched: 0, seats: [], truncated: false });

    expect(busWorkMineSeatsFromPlan(plan, denotes, 'J-404'))
      .toEqual({ status: 'ok', matched: 0, seats: [], truncated: false });

    // --contains matches the held-work fields a record carries: refs,
    // branch and pr — never seat id, participant or state.
    const branchy: SeatHandoffsPlan = { schema: 'phantom-bot-handoffs-plan.v1', apply: false,
      seats: [{ seatId: 's1', participantId: 'atlas', state: 'draining', eligible: true,
        handoffs: [
          { ...handoff('node-job', 'J-9', 'h-frob'), branch: 'feat/frobnicate-widget' },
          { ...handoff('node-job', 'J-8', 'h-other'), branch: 'fix/tidy-shed' },
        ] }] };
    const byText = busWorkMineSeatsFromPlan(branchy, denotes, undefined, ' frobnicate ');
    expect(byText).toMatchObject({ status: 'ok', matched: 1, truncated: false });
    if (byText.status !== 'ok') throw new Error('unreachable');
    expect(byText.seats[0]!.handoffs.map(h => h.handoffId)).toEqual(['h-frob']);
    expect(busWorkMineSeatsFromPlan(branchy, denotes, undefined, 'atlas'))
      .toEqual({ status: 'ok', matched: 0, seats: [], truncated: false });
  });

  it('caps shown seats while matched keeps the true total', () => {
    const handoff = (ref: string) => ({ schema: 'phantom-bot-handoff.v1' as const, handoffId: `h-${ref}`,
      seatId: 's', work: { kind: 'bus-claim' as const, ref }, done: 'unknown', left: 'unknown',
      branch: null, pr: null, createdAt: 'x' });
    const plan: SeatHandoffsPlan = { schema: 'phantom-bot-handoffs-plan.v1', apply: false,
      seats: Array.from({ length: 25 }, (_, i) => ({ seatId: `s${i}`, participantId: 'atlas',
        state: 'draining' as const, eligible: true, handoffs: [handoff(`k${i}`)] })) };
    const result = busWorkMineSeatsFromPlan(plan, () => true);
    expect(result).toMatchObject({ status: 'ok', matched: 25, truncated: true });
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.seats).toHaveLength(20);
  });

  const journaledHandoff = (handoffId: string, seatId: string,
    work: { kind: 'node-job' | 'bus-claim'; ref: string }, createdAt?: string) => ({
    schema: 'phantom-bot-handoff.v1', handoffId, seatId, work, done: 'unknown', left: 'unknown',
    branch: null, pr: null, ...(createdAt === undefined ? {} : { createdAt }) });
  const seatNotices = (result: BusWorkMineSeats | undefined) => result?.notices;

  it('lists unconfirmed notice debt only for seats the agent denotes', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas', 'nova');
    writeSeatStore(home,
      [seatRecord('helper', 'atlas'), seatRecord('other', 'nova')],
      { helper: draining(options.clock.now), other: draining(options.clock.now) },
      [journaledHandoff('h-1', 'helper', { kind: 'bus-claim', ref: 'repo:a/b' },
        new Date(options.clock.now - 60_000).toISOString()),
        journaledHandoff('h-2', 'other', { kind: 'node-job', ref: 'J-9' },
          new Date(options.clock.now - 30_000).toISOString())],
      { 'h-1': { bus: 'failed', owner: 'accepted' }, 'h-2': { bus: 'posted', owner: 'sent' } });

    const digest = await readBusWorkMineWithSeats('atlas', withSeats(options, home));
    expect(digest.status).toBe('ok');
    if (digest.status !== 'ok') throw new Error('unreachable');
    const notices = seatNotices(digest.seats);
    expect(notices).toMatchObject({ status: 'ok', source: 'ok', matched: 1, truncated: false, skipped: 0 });
    if (notices?.status !== 'ok') throw new Error('unreachable');
    // h-1 owes only the bus channel — owner confirmed; h-2 confirmed both
    // channels and never lists; h-2's seat belongs to nova anyway.
    expect(notices.notices).toHaveLength(1);
    // The seat's journaled work left no live claims, so the plan projects
    // it idle — the debt still lists: owed notices are not pending work.
    expect(notices.notices[0]).toMatchObject({ handoffId: 'h-1', seatId: 'helper',
      participantId: 'atlas', state: 'idle', work: { kind: 'bus-claim', ref: 'repo:a/b' },
      owed: ['bus'], bus: 'failed', owner: 'accepted', act: 'seat-handoff-apply' });

    const lines = formatBusWorkMine(digest);
    expect(lines.some(line => line.startsWith('seat-notices=1 shown=1'))).toBe(true);
    expect(lines.some(line => line.includes('[seat-notice id=h-1 seat=helper') &&
      line.includes('owed=bus') && line.includes('bus=failed') &&
      line.includes('act=seat-handoff-apply'))).toBe(true);

    const other = await readBusWorkMineSeats('nova', withSeats(options, home));
    expect(seatNotices(other)).toMatchObject({ status: 'ok', matched: 0 });
  });

  it('keeps notice debt visible when the seat plan cannot be read', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    const dir = botsDir(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seats.json'), '{not json');
    writeFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify(
      journaledHandoff('h-9', 'helper', { kind: 'node-job', ref: 'J-7' })) + '\n');

    // The plan read fails on the corrupt roster, but the notice ledger is
    // independent — the debt still lists with unprovable routing fields.
    const result = await readBusWorkMineSeats('helper', withSeats(options, home));
    expect(result).toMatchObject({ status: 'unavailable', reason: 'seat-handoff-plan-unreadable' });
    const notices = seatNotices(result);
    // 'helper' denotes the seat by literal seatId even with no roster read.
    expect(notices).toMatchObject({ status: 'ok', source: 'ok', matched: 1 });
    if (notices?.status !== 'ok') throw new Error('unreachable');
    expect(notices.notices[0]).toMatchObject({ handoffId: 'h-9', seatId: 'helper',
      participantId: null, state: null, owed: ['bus', 'owner'] });
  });

  it('bounds notice debt by since/before on the journaled stamp and never on an absent one', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    const stamp = new Date(options.clock.now - 60_000).toISOString();
    writeSeatStore(home, [seatRecord('helper', 'atlas')],
      { helper: draining(options.clock.now) },
      [journaledHandoff('h-old', 'helper', { kind: 'bus-claim', ref: 'repo:a/b' }, stamp),
        journaledHandoff('h-unstamped', 'helper', { kind: 'bus-claim', ref: 'repo:c/d' })]);

    const unfiltered = await readBusWorkMineSeats('atlas', withSeats(options, home));
    const unfilteredNotices = seatNotices(unfiltered);
    expect(unfilteredNotices).toMatchObject({ status: 'ok', matched: 2 });
    if (unfilteredNotices?.status !== 'ok') throw new Error('unreachable');
    // Newest stamp first; the unstamped record trails in journal order.
    expect(unfilteredNotices.notices.map(n => n.handoffId)).toEqual(['h-old', 'h-unstamped']);

    const cutoff = options.clock.now - 30_000;
    const since = await readBusWorkMineSeats('atlas',
      { ...withSeats(options, home), since: cutoff });
    expect(seatNotices(since)).toMatchObject({ status: 'ok', matched: 0 });
    const before = await readBusWorkMineSeats('atlas',
      { ...withSeats(options, home), before: cutoff });
    const beforeNotices = seatNotices(before);
    expect(beforeNotices).toMatchObject({ status: 'ok', matched: 1 });
    if (beforeNotices?.status !== 'ok') throw new Error('unreachable');
    expect(beforeNotices.notices[0]!.handoffId).toBe('h-old');
  });

  it('filters notice debt by id, contains and job through the shared record verdict', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')],
      { helper: draining(options.clock.now) },
      [journaledHandoff('h-1', 'helper', { kind: 'node-job', ref: 'J-1' }),
        journaledHandoff('h-2', 'helper', { kind: 'bus-claim', ref: 'repo:a/b' })]);

    const byId = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), id: 'h-2' });
    const idNotices = seatNotices(byId);
    expect(idNotices).toMatchObject({ status: 'ok', matched: 1 });
    if (idNotices?.status !== 'ok') throw new Error('unreachable');
    expect(idNotices.notices[0]!.handoffId).toBe('h-2');

    const byText = await readBusWorkMineSeats('atlas',
      { ...withSeats(options, home), contains: 'repo:a' });
    expect(seatNotices(byText)).toMatchObject({ status: 'ok', matched: 1 });

    const byJob = await readBusWorkMineSeats('atlas', { ...withSeats(options, home), job: 'J-1' });
    const jobNotices = seatNotices(byJob);
    expect(jobNotices).toMatchObject({ status: 'ok', matched: 1 });
    if (jobNotices?.status !== 'ok') throw new Error('unreachable');
    expect(jobNotices.notices[0]!.work).toEqual({ kind: 'node-job', ref: 'J-1' });
  });

  it('reports notice-debt skipped rows and an unreadable receipts file honestly', async () => {
    const options = setup();
    const home = seatHome();
    register(options, 'atlas');
    writeSeatStore(home, [seatRecord('helper', 'atlas')],
      { helper: draining(options.clock.now) },
      [journaledHandoff('h-1', 'helper', { kind: 'bus-claim', ref: 'repo:a/b' }),
        // A journaled row missing the fields a receipt joins on counts as
        // skipped coverage, not a fabricated debt row.
        { schema: 'phantom-bot-handoff.v1', handoffId: 'h-bad' }]);

    const result = await readBusWorkMineSeats('atlas', withSeats(options, home));
    expect(seatNotices(result)).toMatchObject({ status: 'ok', source: 'ok', matched: 1, skipped: 1 });

    const dir = botsDir(home);
    writeFileSync(join(dir, 'handoff-notices.json'), '{not json');
    const corrupt = await readBusWorkMineSeats('atlas', withSeats(options, home));
    expect(corrupt.status).toBe('ok');
    expect(seatNotices(corrupt)).toEqual({ status: 'unavailable' });
  });
});

describe('bus work mine peers section', () => {
  const PEER_AT = 1_800_000_000_000;
  const agentnetDir = () => join(realHome()!, '.ashlr', 'agentnet');
  const peerId = (n: number) => `peer-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

  afterEach(() => { rmSync(agentnetDir(), { recursive: true, force: true }); });

  function writeBindings(peers: Array<Record<string, unknown>>): void {
    mkdirSync(agentnetDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir(), 'bindings.json'), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
  }

  const liveBinding = (over: Record<string, unknown> = {}) => ({
    callsign: 'agent1', lane: 'atlas', sessionId: 'session-1',
    sessionHash: 'a'.repeat(64), expiresAt: PEER_AT + 86_400_000,
    teamId: 'TTEAM', userId: 'UAGENT1', botId: 'BAGENT1', topic: 'mesh', ...over });

  /** The same two writes `sendPeerMessage` commits — the coordination
   * ledger admission row, then the bus-inbox envelope — both stamped at
   * `at` so the receipt time and the ledger `at` agree exactly. `admit:
   * false` posts the envelope with no ledger proof. */
  function postPeerMail(options: BusWorkMineOptions, input: {
    id: string; from?: string; to?: string; text?: string; at?: number;
    admit?: boolean; body?: BusEnvelope['body'];
  }): void {
    const at = input.at ?? PEER_AT;
    const from = input.from ?? 'agent0', to = input.to ?? 'agent1';
    const envelope: BusEnvelope = { id: input.id, from, to, priority: 'P2', ttl: 86_400_000,
      body: input.body ?? { kind: 'peer.message', peer: { fromAgent: from, toAgent: to,
        kind: 'task', text: input.text ?? 'peer mail', refs: [], threadId: input.id,
        origin: input.id, hopCount: 1 } } };
    if (input.admit !== false) {
      const digest = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
      const directory = join(options.root!, 'agentnet');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = join(directory, 'coordination.json');
      const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown[] : [];
      rows.push({ id: input.id, fromAgent: from, target: to, origin: input.id, hopCount: 1,
        threadId: input.id, at, digest });
      writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
    }
    expect(appendBusInbox(envelope, { root: options.root, now: () => at }).status).toBe('posted');
  }

  it('lists peer mail admitted for the callsigns the agent’s bindings name', async () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    postPeerMail(options, { id: peerId(1), text: 'please review the parser' });
    // Admitted for a callsign this agent does not denote: never listed.
    postPeerMail(options, { id: peerId(2), to: 'agent2', text: 'for another peer' });
    // On the bus and addressed to agent1 but carrying no admission proof.
    postPeerMail(options, { id: peerId(3), text: 'unproven mail', admit: false });

    const peers = readBusWorkMinePeers('atlas', options);
    expect(peers.status).toBe('ok');
    if (peers.status !== 'ok') throw new Error('unreachable');
    expect(peers.matched).toBe(1);
    expect(peers.truncated).toBe(false);
    expect(peers.items).toHaveLength(1);
    expect(peers.items[0]).toMatchObject({ id: peerId(1), from: 'agent0', to: 'agent1',
      priority: 'P2', receivedAt: PEER_AT, admittedFor: ['agent1'] });
    expect(peers.items[0]!.summary).toContain('review the parser');
    expect(peers.items[0]!.expiresAt).toBe(PEER_AT + 86_400_000);
    expect(peers.items[0]!.jobIds).toEqual([]);

    // An agent no binding denotes gets a verified-empty section, and the
    // async digest read carries the same section into the human format.
    expect(readBusWorkMinePeers('nova', options)).toEqual(
      { status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });
    const digest = await readBusWorkMineWithSeats('atlas', { ...options, includeSeats: false });
    expect(digest.status).toBe('ok');
    if (digest.status !== 'ok') throw new Error('unreachable');
    expect(digest.peers).toMatchObject({ status: 'ok', matched: 1 });
    const text = formatBusWorkMine(digest).join('\n');
    expect(text).toContain('peers=1 shown=1');
    expect(text).toContain(`peer id=${peerId(1)}`);
    expect(text).toContain('admitted=agent1');
  });

  it('admits nothing while the binding is expired, then drops feed-owned bodies', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding({ expiresAt: PEER_AT })]);
    postPeerMail(options, { id: peerId(4), text: 'expired binding mail' });
    expect(readBusWorkMinePeers('atlas', options)).toEqual(
      { status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });

    // The same envelope admits once the binding is live again — expiry is
    // the read's verdict, not a property stamped on the mail.
    writeBindings([liveBinding()]);
    const live = readBusWorkMinePeers('atlas', options);
    expect(live).toMatchObject({ status: 'ok', matched: 1 });
    if (live.status !== 'ok') throw new Error('unreachable');
    expect(live.items.map(item => item.id)).toEqual([peerId(4)]);

    // A work.post body is feed-owned: jobs/announced own it, so the peers
    // section drops it exactly like the unified inbox's peer-inbox source.
    postPeerMail(options, { id: peerId(5), text: 'feed work',
      body: { kind: 'work.post', jobId: 'RQ-PEER-9', title: 'Peer job', repo: 'a/b',
        claimKeys: [], provider: 'codex-cmp' } });
    const after = readBusWorkMinePeers('atlas', options);
    expect(after).toMatchObject({ status: 'ok', matched: 1 });
    if (after.status !== 'ok') throw new Error('unreachable');
    expect(after.items.map(item => item.id)).toEqual([peerId(4)]);
  });

  it('reports unavailable when the bindings store cannot be read', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    mkdirSync(agentnetDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir(), 'bindings.json'), '{not json', { mode: 0o600 });
    expect(readBusWorkMinePeers('atlas', options)).toEqual(
      { status: 'unavailable', reason: 'peer-bindings-unavailable' });
  });

  it('applies the shared contains, since, before, id and job filters', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    postPeerMail(options, { id: peerId(6), text: 'review the parser' });
    postPeerMail(options, { id: peerId(7), text: 'update the lexer', at: PEER_AT - 1_000 });

    const all = readBusWorkMinePeers('atlas', options);
    expect(all).toMatchObject({ status: 'ok', matched: 2 });
    if (all.status !== 'ok') throw new Error('unreachable');
    // Newest receipt first.
    expect(all.items.map(item => item.id)).toEqual([peerId(6), peerId(7)]);

    const needle = readBusWorkMinePeers('atlas', { ...options, contains: 'lexer' });
    expect(needle).toMatchObject({ status: 'ok', matched: 1 });
    if (needle.status !== 'ok') throw new Error('unreachable');
    expect(needle.items.map(item => item.id)).toEqual([peerId(7)]);

    const since = readBusWorkMinePeers('atlas', { ...options, since: PEER_AT - 500 });
    expect(since).toMatchObject({ status: 'ok', matched: 1 });
    if (since.status !== 'ok') throw new Error('unreachable');
    expect(since.items.map(item => item.id)).toEqual([peerId(6)]);

    const window = readBusWorkMinePeers('atlas', { ...options, since: PEER_AT - 2_000, before: PEER_AT - 500 });
    expect(window).toMatchObject({ status: 'ok', matched: 1 });
    if (window.status !== 'ok') throw new Error('unreachable');
    expect(window.items.map(item => item.id)).toEqual([peerId(7)]);

    const byId = readBusWorkMinePeers('atlas', { ...options, id: peerId(7) });
    expect(byId).toMatchObject({ status: 'ok', matched: 1 });
    if (byId.status !== 'ok') throw new Error('unreachable');
    expect(byId.items.map(item => item.id)).toEqual([peerId(7)]);

    // peer.message bodies carry no job citation, so --job is an honest
    // empty match, never a widened one.
    expect(readBusWorkMinePeers('atlas', { ...options, job: 'RQ-ANY' }))
      .toEqual({ status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });
  });

  it('matches --contains on the shared unclipped summary, not the display clip', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    // A note body summarizes unclipped: the needle sits past the 200-char
    // display clip every other bus-envelope section still searches through,
    // so `inbox`/`next`/the thread sections would list this mail while a
    // clip-bound peers match would silently drop it.
    const filler = 'x'.repeat(300);
    postPeerMail(options, { id: peerId(8),
      body: { kind: 'note', text: `${filler} needle-word ${filler}` } });
    postPeerMail(options, { id: peerId(9), text: 'plain peer mail' });

    const hit = readBusWorkMinePeers('atlas', { ...options, contains: 'needle-word' });
    expect(hit).toMatchObject({ status: 'ok', matched: 1 });
    if (hit.status !== 'ok') throw new Error('unreachable');
    expect(hit.items.map(item => item.id)).toEqual([peerId(8)]);
    // The stored summary stays display-clipped — only the match haystack is full.
    expect(hit.items[0]!.summary.length).toBeLessThanOrEqual(200);
    expect(hit.items[0]!.summary).not.toContain('needle-word');
  });

  it('applies --thread through the peer-aware label peers read uses', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    // A peer.message's thread is its payload `threadId` — the label
    // `peers send --thread` stamps — while a note/context body carries the
    // shared v2 `thread` field. Both are the labels `phm agentnet peers
    // read --thread` matches, so the digest's peers section agrees with
    // that read instead of staying whole.
    const peerMessage = (threadId: string): BusEnvelope['body'] => ({ kind: 'peer.message',
      peer: { fromAgent: 'agent0', toAgent: 'agent1', kind: 'task', text: `msg on ${threadId}`,
        refs: [], threadId, origin: threadId, hopCount: 1 } });
    postPeerMail(options, { id: peerId(10), at: PEER_AT, body: peerMessage('conv-alpha') });
    postPeerMail(options, { id: peerId(11), at: PEER_AT - 100, body: peerMessage('conv-beta') });
    postPeerMail(options, { id: peerId(12), at: PEER_AT - 200,
      body: { kind: 'note', thread: 'conv-alpha', text: 'note on alpha' } });
    // A body carrying no provable thread label never lists under the filter —
    // the same "unknown stays out" rule every other section follows.
    postPeerMail(options, { id: peerId(13), at: PEER_AT - 300,
      body: { kind: 'note', text: 'threadless note' } });

    const all = readBusWorkMinePeers('atlas', options);
    expect(all).toMatchObject({ status: 'ok', matched: 4 });

    const alpha = readBusWorkMinePeers('atlas', { ...options, thread: 'conv-alpha' });
    expect(alpha).toMatchObject({ status: 'ok', matched: 2 });
    if (alpha.status !== 'ok') throw new Error('unreachable');
    // Newest receipt first: the peer.message (PEER_AT) then the note (-200).
    expect(alpha.items.map(item => item.id)).toEqual([peerId(10), peerId(12)]);

    const beta = readBusWorkMinePeers('atlas', { ...options, thread: 'conv-beta' });
    expect(beta).toMatchObject({ status: 'ok', matched: 1 });
    if (beta.status !== 'ok') throw new Error('unreachable');
    expect(beta.items.map(item => item.id)).toEqual([peerId(11)]);

    // A thread label nothing carries is an honest empty match.
    expect(readBusWorkMinePeers('atlas', { ...options, thread: 'conv-none' }))
      .toEqual({ status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });
  });

  it('keeps only peer mail whose body provably scopes to the repo', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    // A work.result body is not feed-owned (only post/status/claim/
    // release/wake are), so it lists — and its declared claimKey is the
    // repo evidence `busBodyRepoMatch` reads.
    const resultBody = (claimKey: string): BusEnvelope['body'] => ({ kind: 'work.result',
      jobId: 'RQ-PEER-REPO', claimKey,
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' });
    postPeerMail(options, { id: peerId(20), at: PEER_AT, body: resultBody('repo:a/b') });
    postPeerMail(options, { id: peerId(21), at: PEER_AT - 100, body: resultBody('repo:c/d') });
    // Plain peer mail declares no repo — it drops under every repo query.
    postPeerMail(options, { id: peerId(22), at: PEER_AT - 200, text: 'repo-less peer mail' });

    const all = readBusWorkMinePeers('atlas', options);
    expect(all).toMatchObject({ status: 'ok', matched: 3 });

    const ab = readBusWorkMinePeers('atlas', { ...options, repo: 'a/b' });
    expect(ab).toMatchObject({ status: 'ok', matched: 1 });
    if (ab.status !== 'ok') throw new Error('unreachable');
    expect(ab.items.map(item => item.id)).toEqual([peerId(20)]);

    const cd = readBusWorkMinePeers('atlas', { ...options, repo: 'c/d' });
    expect(cd).toMatchObject({ status: 'ok', matched: 1 });
    if (cd.status !== 'ok') throw new Error('unreachable');
    expect(cd.items.map(item => item.id)).toEqual([peerId(21)]);

    // A repo nothing declares is an honest empty match.
    expect(readBusWorkMinePeers('atlas', { ...options, repo: 'z/z' }))
      .toEqual({ status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });
  });
});

describe('bus work mine peerDispatch section', () => {
  const PEER_AT = 1_800_000_000_000;
  const agentnetDir = () => join(realHome()!, '.ashlr', 'agentnet');
  const queueId = (c: string) => `peer-work-${c.repeat(32)}`;
  const receiptId = (c: string) => `pw-${c.repeat(32)}`;

  afterEach(() => { rmSync(agentnetDir(), { recursive: true, force: true }); });

  function writeBindings(peers: Array<Record<string, unknown>>): void {
    mkdirSync(agentnetDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir(), 'bindings.json'), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
  }

  const liveBinding = (over: Record<string, unknown> = {}) => ({
    callsign: 'agent1', lane: 'atlas', sessionId: 'session-1',
    sessionHash: 'a'.repeat(64), expiresAt: PEER_AT + 86_400_000,
    teamId: 'TTEAM', userId: 'UAGENT1', botId: 'BAGENT1', topic: 'mesh', ...over });

  /** One `work-dispatch.json` receipt — the same shape `consumePeerWork`
   * journals under `<busRoot>/agentnet/`; `sent` absent means the outcome
   * was never confirmed published. */
  const receipt = (over: Record<string, unknown> = {}) => ({
    kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: `queue:${queueId('a')}`,
    queueId: queueId('a'), receiptId: receiptId('b'), outcome: 'admitted',
    peer: 'agent0', consumer: 'agent1', digest: 'c'.repeat(64),
    at: PEER_AT, ...over,
  });

  /** The journal the peer verbs read under `<busRoot>/agentnet/` — the
   * same path the section resolves from the digest's `root`. */
  function writeJournal(options: BusWorkMineOptions, receipts: unknown[]): void {
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
  }

  it('lists unpublished results for the callsigns the agent’s bindings name', async () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    writeJournal(options, [
      // sent trails outcome — the peer still waits on the newer outcome.
      receipt({ sent: 'reserved', at: PEER_AT }),
      // sent absent entirely — never published.
      receipt({ outcome: 'complete', queueId: queueId('d'), receiptId: receiptId('e'),
        claimKey: `queue:${queueId('d')}`, reason: 'repo-denied', at: PEER_AT - 1_000 }),
      // sent equals outcome — published, never lists.
      receipt({ outcome: 'failed', sent: 'failed', queueId: queueId('f'), receiptId: receiptId('0'),
        claimKey: `queue:${queueId('f')}`, at: PEER_AT - 2_000 }),
      // Consumed by a callsign this agent does not denote — never lists.
      receipt({ consumer: 'agent2', queueId: queueId('1'), receiptId: receiptId('2'),
        claimKey: `queue:${queueId('1')}`, at: PEER_AT - 3_000 }),
      // A duplicated receipt id is one pending thing, not two.
      receipt({ queueId: queueId('3'), receiptId: receiptId('4'),
        claimKey: `queue:${queueId('3')}`, at: PEER_AT - 4_000 }),
      receipt({ queueId: queueId('3'), receiptId: receiptId('4'),
        claimKey: `queue:${queueId('3')}`, at: PEER_AT - 5_000 }),
    ]);

    const dispatch = readBusWorkMinePeerDispatch('atlas', options);
    expect(dispatch.status).toBe('ok');
    if (dispatch.status !== 'ok') throw new Error('unreachable');
    // Newest receipt first; the published and foreign-consumer rows drop.
    expect(dispatch.matched).toBe(3);
    expect(dispatch.truncated).toBe(false);
    expect(dispatch.items.map(item => item.receiptId)).toEqual(
      [receiptId('b'), receiptId('e'), receiptId('4')]);
    expect(dispatch.items[0]).toMatchObject({ peer: 'agent0', consumer: 'agent1',
      jobId: 'RQ-PEER-1', queueId: queueId('a'), outcome: 'admitted',
      sent: 'reserved', at: PEER_AT, act: 'peer-dispatch-apply' });
    expect(dispatch.items[0]!.reason).toBeUndefined();
    expect(dispatch.items[1]).toMatchObject({ outcome: 'complete', reason: 'repo-denied',
      at: PEER_AT - 1_000 });
    expect(dispatch.items[1]!.sent).toBeUndefined();

    // An agent no live binding denotes gets a verified-empty section —
    // never an unknown one — and the async digest carries the same
    // section into the human format.
    expect(readBusWorkMinePeerDispatch('nova', options)).toEqual(
      { status: 'ok', matched: 0, items: [], truncated: false });
    const digest = await readBusWorkMineWithSeats('atlas', { ...options, includeSeats: false });
    expect(digest.status).toBe('ok');
    if (digest.status !== 'ok') throw new Error('unreachable');
    expect(digest.peerDispatch).toMatchObject({ status: 'ok', matched: 3 });
    const text = formatBusWorkMine(digest).join('\n');
    expect(text).toContain('peer-dispatch=3 shown=3');
    expect(text).toContain(`receipt=${receiptId('b')}`);
    expect(text).toContain('outcome=admitted sent=reserved');
    expect(text).toContain('outcome=complete sent=none');
    expect(text).toContain('reason=repo-denied');
  });

  it('reports a missing journal and missing bindings as verified-empty, an unreadable journal unavailable', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    // No bindings file at all is a verified-empty peer plane — the
    // journal is never even read.
    expect(readBusWorkMinePeerDispatch('atlas', options)).toEqual(
      { status: 'ok', matched: 0, items: [], truncated: false });

    writeBindings([liveBinding()]);
    // Dispatch never ran: no journal file is a verified-empty backlog.
    expect(readBusWorkMinePeerDispatch('atlas', options)).toEqual(
      { status: 'ok', matched: 0, items: [], truncated: false });

    // A corrupt journal proves nothing published — unavailable, never
    // an invented empty backlog.
    const dir = join(options.root!, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), '{not json', { mode: 0o600 });
    expect(readBusWorkMinePeerDispatch('atlas', options)).toEqual(
      { status: 'unavailable', reason: 'peer-dispatch-journal-unavailable' });
  });

  it('applies the journal-provable filters and keeps envelope dims whole', () => {
    const options = setup(PEER_AT);
    register(options, 'atlas');
    writeBindings([liveBinding()]);
    writeJournal(options, [
      receipt({ jobId: 'RQ-ALPHA', receiptId: receiptId('a'), queueId: queueId('a'),
        claimKey: `queue:${queueId('a')}`, outcome: 'admitted', at: PEER_AT }),
      receipt({ jobId: 'RQ-BETA', receiptId: receiptId('c'), queueId: queueId('c'),
        claimKey: `queue:${queueId('c')}`, outcome: 'failed', reason: 'repo-denied',
        peer: 'agent9', at: PEER_AT - 1_000 }),
    ]);

    const all = readBusWorkMinePeerDispatch('atlas', options);
    expect(all).toMatchObject({ status: 'ok', matched: 2 });

    const byJob = readBusWorkMinePeerDispatch('atlas', { ...options, job: 'RQ-BETA' });
    expect(byJob).toMatchObject({ status: 'ok', matched: 1 });
    if (byJob.status !== 'ok') throw new Error('unreachable');
    expect(byJob.items.map(item => item.jobId)).toEqual(['RQ-BETA']);

    const byId = readBusWorkMinePeerDispatch('atlas', { ...options, id: receiptId('a') });
    expect(byId).toMatchObject({ status: 'ok', matched: 1 });
    if (byId.status !== 'ok') throw new Error('unreachable');
    expect(byId.items.map(item => item.receiptId)).toEqual([receiptId('a')]);

    const byResult = readBusWorkMinePeerDispatch('atlas', { ...options, result: 'failed' });
    expect(byResult).toMatchObject({ status: 'ok', matched: 1 });
    if (byResult.status !== 'ok') throw new Error('unreachable');
    expect(byResult.items.map(item => item.outcome)).toEqual(['failed']);

    // --contains searches the displayed id fields — the peer callsign here.
    const byContains = readBusWorkMinePeerDispatch('atlas', { ...options, contains: 'agent9' });
    expect(byContains).toMatchObject({ status: 'ok', matched: 1 });
    if (byContains.status !== 'ok') throw new Error('unreachable');
    expect(byContains.items.map(item => item.peer)).toEqual(['agent9']);

    // A receipt is not a bus envelope: time, band, address, sender and
    // thread dims have nothing to match, so the whole backlog stays —
    // the same "unsupported dims stay unfiltered" rule seats/forum keep.
    for (const filter of [
      { since: PEER_AT + 86_400_000 }, { before: PEER_AT - 86_400_000 },
      { priority: 'P0' as const }, { thread: 'conv-none' },
      { channel: 'general' }, { topic: 'ops' }, { from: 'agent0' },
      { inReplyTo: receiptId('a') }, { bodyKind: 'work.result' as const },
      { with: 'agent0' },
    ]) {
      const kept = readBusWorkMinePeerDispatch('atlas', { ...options, ...filter });
      expect(kept, JSON.stringify(filter)).toMatchObject({ status: 'ok', matched: 2 });
    }
    // Filters that do apply still compose with the unfiltered dims.
    const composed = readBusWorkMinePeerDispatch('atlas',
      { ...options, job: 'RQ-ALPHA', since: PEER_AT + 86_400_000, priority: 'P0' as const });
    expect(composed).toMatchObject({ status: 'ok', matched: 1 });
  });

  it('keeps only receipts whose jobId a feed job the key provably blocks', async () => {
    const options = setup(PEER_AT);
    // The announcer needs a runtime provider for the feed projection to
    // resolve; the agent denoting the callsigns stays 'atlas'.
    expect(registerAgentIdentity({ handle: 'atlas',
      runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options).status).toBe('created');
    writeBindings([liveBinding()]);
    writeJournal(options, [
      receipt({ jobId: 'RQ-KEY-1', receiptId: receiptId('a'), queueId: queueId('a'),
        claimKey: `queue:${queueId('a')}`, outcome: 'admitted', at: PEER_AT }),
      receipt({ jobId: 'RQ-OTHER-1', receiptId: receiptId('c'), queueId: queueId('c'),
        claimKey: `queue:${queueId('c')}`, outcome: 'failed', reason: 'repo-denied',
        at: PEER_AT - 1_000 }),
    ]);
    // Announce the first receipt's job with a claim key overlapping the
    // query; the second job is never announced, so its jobId cites no
    // provable scope — the same citation join the unified inbox's
    // peer-dispatch items and the agentSessions section apply.
    const announced = await announceWork({ from: 'atlas', jobId: 'RQ-KEY-1', title: 'Keyed peer job',
      repo: 'a/b', claimKeys: ['queue:RQ-KEY-1'], id: 'post-RQ-KEY-1' }, options);
    expect(announced.status).toBe('posted');

    const keyed = readBusWorkMinePeerDispatch('atlas', { ...options, key: 'queue:RQ-KEY-1' });
    expect(keyed).toMatchObject({ status: 'ok', matched: 1 });
    if (keyed.status !== 'ok') throw new Error('unreachable');
    expect(keyed.items.map(item => item.jobId)).toEqual(['RQ-KEY-1']);

    // A key nothing declares is an honest empty match, and the filter
    // still composes with the receipt-provable dims.
    const none = readBusWorkMinePeerDispatch('atlas', { ...options, key: 'queue:RQ-NOPE' });
    expect(none).toMatchObject({ status: 'ok', matched: 0 });
    const composed = readBusWorkMinePeerDispatch('atlas',
      { ...options, key: 'queue:RQ-KEY-1', result: 'admitted' });
    expect(composed).toMatchObject({ status: 'ok', matched: 1 });
  });

  it('keeps only receipts whose jobId a feed job in the repo provably is', async () => {
    const options = setup(PEER_AT);
    expect(registerAgentIdentity({ handle: 'atlas',
      runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options).status).toBe('created');
    writeBindings([liveBinding()]);
    writeJournal(options, [
      receipt({ jobId: 'RQ-REPO-1', receiptId: receiptId('a'), queueId: queueId('a'),
        claimKey: `queue:${queueId('a')}`, outcome: 'admitted', at: PEER_AT }),
      receipt({ jobId: 'RQ-REPO-2', receiptId: receiptId('c'), queueId: queueId('c'),
        claimKey: `queue:${queueId('c')}`, outcome: 'failed', reason: 'repo-denied',
        at: PEER_AT - 1_000 }),
    ]);
    // Announce one feed job per receipt jobId at a different repo — the
    // repo leg of the shared lazy feed join keeps only the receipt whose
    // job the feed places in the queried owner/name.
    expect((await announceWork({ from: 'atlas', jobId: 'RQ-REPO-1', title: 'Repo one peer job',
      repo: 'a/b', claimKeys: ['queue:RQ-REPO-1'], id: 'post-RQ-REPO-1' }, options)).status).toBe('posted');
    expect((await announceWork({ from: 'atlas', jobId: 'RQ-REPO-2', title: 'Repo two peer job',
      repo: 'c/d', claimKeys: ['queue:RQ-REPO-2'], id: 'post-RQ-REPO-2' }, options)).status).toBe('posted');

    const repod = readBusWorkMinePeerDispatch('atlas', { ...options, repo: 'a/b' });
    expect(repod).toMatchObject({ status: 'ok', matched: 1 });
    if (repod.status !== 'ok') throw new Error('unreachable');
    expect(repod.items.map(item => item.jobId)).toEqual(['RQ-REPO-1']);

    // The other repo keeps the other receipt; a repo nothing declares is
    // an honest empty match.
    const other = readBusWorkMinePeerDispatch('atlas', { ...options, repo: 'c/d' });
    expect(other).toMatchObject({ status: 'ok', matched: 1 });
    if (other.status !== 'ok') throw new Error('unreachable');
    expect(other.items.map(item => item.jobId)).toEqual(['RQ-REPO-2']);
    const none = readBusWorkMinePeerDispatch('atlas', { ...options, repo: 'z/z' });
    expect(none).toMatchObject({ status: 'ok', matched: 0 });
  });
});

describe('workClaims section', () => {
  it('lists only the agent\'s lapsed unsettled journal rows and narrows by priority/id', () => {
    const options = setup(Date.now());
    register(options, 'atlas', 'nova');
    postClaimable(options, 'wc-lapsed');
    postClaimable(options, 'wc-urgent', { priority: 'P0' });
    postClaimable(options, 'wc-live');
    postClaimable(options, 'wc-nova');
    takeWork(options, 'wc-lapsed', 'atlas', 1_000);
    takeWork(options, 'wc-urgent', 'atlas', 1_000);
    takeWork(options, 'wc-live', 'atlas', 60_000);
    takeWork(options, 'wc-nova', 'nova', 1_000);
    // The journal stamps leases on the real clock; move the digest clock past them.
    options.clock.now = Date.now() + 5_000;

    const view = readBusWorkMine('atlas', options);
    if (view.status !== 'ok') throw new Error('unreachable');
    expect(view.workClaims).toMatchObject({ status: 'ok', source: 'available', matched: 2, truncated: false });
    if (view.workClaims.status !== 'ok') throw new Error('unreachable');
    expect(view.workClaims.claims.map(row => row.id).sort()).toEqual(['wc-lapsed', 'wc-urgent']);
    expect(view.workClaims.claims.every(row => row.state === 'expired')).toBe(true);
    expect(formatBusWorkMine(view).some(line => line.startsWith('work-claims=2 shown=2'))).toBe(true);

    const p0 = readBusWorkMine('atlas', { ...options, priority: 'P0' });
    if (p0.status !== 'ok' || p0.workClaims.status !== 'ok') throw new Error('unreachable');
    expect(p0.workClaims.claims.map(row => row.id)).toEqual(['wc-urgent']);

    const byId = readBusWorkMine('atlas', { ...options, id: 'wc-lapsed' });
    if (byId.status !== 'ok' || byId.workClaims.status !== 'ok') throw new Error('unreachable');
    expect(byId.workClaims.claims.map(row => row.id)).toEqual(['wc-lapsed']);
  });

  it('reports a verified-empty missing journal', () => {
    const options = setup(Date.now());
    register(options, 'atlas');
    const view = readBusWorkMine('atlas', options);
    if (view.status !== 'ok') throw new Error('unreachable');
    expect(view.workClaims).toMatchObject({ status: 'ok', claims: [], matched: 0, truncated: false });
  });
});
