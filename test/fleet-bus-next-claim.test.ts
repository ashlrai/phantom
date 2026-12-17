import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendBusInbox, BUS_INBOX_MAX_READ } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope, BusPriority } from '../src/core/fleet/bus-envelope.js';
import { claimNextBusWork, type BusNextRequest } from '../src/core/fleet/bus-next-claim.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let root: string, now: number;
const request = () => ({ to: 'worker-a', owner: 'worker-a', leaseMs: 60_000, root });
function post(id: string, changes: Partial<BusEnvelope> = {}) {
  const envelope: BusEnvelope = { id, from: 'fake-sender', to: 'worker-a', priority: 'P2', ttl: 120_000, body: { kind: 'work', text: 'fake work' }, ...changes };
  expect(appendBusInbox(envelope, { root, now: () => now }).status).toBe('posted');
}
function acquired() {
  const result = claimNextBusWork(request());
  expect(result.status).toBe('acquired');
  if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
  return result;
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bus-next-')); now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it('orders priority then cursor, fences live leases, and honors completion and release', () => {
  post('low', { priority: 'P3' }); post('first-high', { priority: 'P0' }); post('second-high', { priority: 'P0' });
  post('chat', { priority: 'P0', body: 'fake chat' }); post('other', { priority: 'P0', to: 'worker-b' });
  const first = acquired();
  expect(first.receipt.envelope.id).toBe('first-high');
  expect(first.leaseUntil).toBe(now + 60_000);
  const second = acquired();
  expect(second.receipt.envelope.id).toBe('second-high');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'first-high', token: first.token, root }).status).toBe('completed');
  expect(mutateBusWorkClaim({ action: 'release', id: 'second-high', token: second.token, root }).status).toBe('released');
  const again = acquired();
  expect(again.receipt.envelope.id).toBe('second-high');
  expect(again.token).not.toBe(second.token);
  expect(acquired().receipt.envelope.id).toBe('low');
  // Three live claimable receipts still address worker-a: first-high is
  // completed, second-high and low stay held under worker-a's leases.
  expect(claimNextBusWork({ ...request(), owner: 'worker-b' }))
    .toEqual({ status: 'empty', candidates: 3, held: 2 });
});

it('passes the first page, follows sparse high-water cursors and ignores expired work', () => {
  post('expired', { ttl: 1, priority: 'P0' });
  now += 2;
  post('chat-0', { body: { kind: 'chat' } });
  const path = join(root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const seed = snapshot.rows[0];
  // Construct retained sparse history, then append the matching receipt normally.
  snapshot.rows = Array.from({ length: BUS_INBOX_MAX_READ }, (_, i) => ({
    ...seed, cursor: 10_001 + i, envelope: { ...seed.envelope, id: `chat-${i}` },
  }));
  snapshot.highWater = 10_000 + BUS_INBOX_MAX_READ;
  writeFileSync(path, JSON.stringify(snapshot), { mode: 0o600 });
  post('beyond', { priority: 'P1' });
  const result = acquired();
  expect(result.receipt.envelope.id).toBe('beyond');
  expect(result.receipt.cursor).toBeGreaterThan(10_000 + BUS_INBOX_MAX_READ);
  now += 120_000;
  // Every claimable receipt has lapsed past its TTL, so the live scan finds
  // no candidates at all — a verified-empty well, not held work.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 0, held: 0 });
}, 120_000);

it('scans the whole live store in one pass, past the first read page', () => {
  // BUS_INBOX_MAX_READ live non-claimable rows fill the first page; the one
  // claimable receipt sits beyond it, so a scan that stopped at the page
  // bound would report an empty well.
  for (let i = 0; i < BUS_INBOX_MAX_READ; i++) post(`chat-${i}`, { body: { kind: 'chat' } });
  post('tail-work');
  const result = acquired();
  expect(result.receipt.envelope.id).toBe('tail-work');
  expect(result.receipt.cursor).toBeGreaterThan(BUS_INBOX_MAX_READ);
  // The same whole-store scan reports the one claimable receipt it saw.
  expect(claimNextBusWork({ ...request(), owner: 'worker-b' }))
    .toEqual({ status: 'empty', candidates: 1, held: 1 });
});

it('reports actual lock contention and claim storage errors without returning a body or token', () => {
  post('work');
  const first = acquired();
  expect(mutateBusWorkClaim({ action: 'release', id: 'work', token: first.token, root }).status).toBe('released');
  const lock = acquireLocalStoreLockWithOutcome(join(root, 'bus-work-claims', 'writer.lock'), 0, { anchorPath: root, exactPrivateStorage: true });
  expect(lock.state).toBe('acquired');
  try { expect(claimNextBusWork(request())).toEqual({ status: 'retryable' }); }
  finally { if (lock.state === 'acquired') releaseLocalStoreLock(lock.lock); }
  writeFileSync(join(root, 'bus-work-claims', 'claims.json'), '{invalid', { mode: 0o600 });
  expect(claimNextBusWork(request())).toEqual({ status: 'unavailable' });
});

it('returns empty for missing inbox and unavailable for corrupt inbox', () => {
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 0, held: 0 });
  post('work');
  writeFileSync(join(root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });
  expect(claimNextBusWork(request())).toEqual({ status: 'unavailable' });
});

it('fails closed but names the damaged-row count when the claim scan hits a damaged row', () => {
  post('work');
  post('work2');
  // The first retained row is unreadable: the strict claim scan still refuses
  // to pick "next" over a store it cannot verify — it never claims the
  // surviving work2 — but the failure now names the one row a tolerant read
  // proved damaged instead of a bare unavailable indistinguishable from a
  // dead store.
  const file = join(root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.rows[0].envelope = {};
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  expect(claimNextBusWork(request())).toEqual({ status: 'unavailable', skipped: 1 });
});

it('claims work addressed under any label of the named agent identity', () => {
  expect(registerAgentIdentity({ handle: 'worker-a', aliases: ['wa-alias'] }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'worker-b', aliases: ['wb-alias'] }, { root }).status).toBe('created');
  post('a-bare');                                             // to worker-a, P2
  post('a-again', { to: 'wa-alias' });                        // P2, later cursor
  post('a-alias', { to: 'wa-alias', priority: 'P1' });
  post('a-address', { to: 'agent:worker-a', priority: 'P3' });
  post('b-alias', { to: 'wb-alias', priority: 'P0' });
  post('topic', { to: 'fleet.deploy', priority: 'P0' });
  const take = (to: string) => {
    const result = claimNextBusWork({ ...request(), to });
    expect(result.status).toBe('acquired');
    if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
    // Complete, not release: a released receipt stays claimable and would be
    // picked again ahead of the lower-priority remainder.
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };
  // Every ref form names the same identity and sees work under every label,
  // highest priority first; worker-b's alias and the topic never qualify.
  expect(take('agent:worker-a')).toBe('a-alias');
  expect(take('wa-alias')).toBe('a-bare');
  expect(take(stableAgentId('worker-a'))).toBe('a-again');
  expect(take('worker-a')).toBe('a-address');
  // All four worker-a-addressed receipts are completed but still live, so the
  // scan counts them as candidates that answer 'completed', never 'held'.
  expect(claimNextBusWork({ ...request(), to: 'agent:worker-a' }))
    .toEqual({ status: 'empty', candidates: 4, held: 0 });
  // Non-identity addresses keep exact-label matching.
  expect(take('fleet.deploy')).toBe('topic');
  expect(take('agent:worker-b')).toBe('b-alias');
});

it('claims work addressed to a channel the --to identity belongs to, minus its own posts', () => {
  expect(registerAgentIdentity({ handle: 'worker-a', aliases: ['wa-alias'] }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'worker-b' }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'worker-c' }, { root }).status).toBe('created');
  // eng: worker-a + worker-b. ops: worker-c only.
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a', members: ['worker-b'] }, { root }).status).toBe('created');
  expect(createAgentChannel({ name: 'ops', createdBy: 'worker-c' }, { root }).status).toBe('created');
  post('shared', { to: 'group:eng:general', priority: 'P1' });
  post('self-post', { to: 'group:eng:alerts', from: 'agent:worker-a', priority: 'P0' });
  post('ops-post', { to: 'group:ops:general', priority: 'P0' });
  post('direct-a', { to: 'worker-a', priority: 'P2' });
  post('direct-b', { to: 'worker-b', priority: 'P3' });
  const take = (to: string, owner: string) => {
    const result = claimNextBusWork({ ...request(), to, owner });
    expect(result.status).toBe('acquired');
    if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };
  // worker-a (via its alias) sees the shared channel work and its own direct
  // mail; its own channel post and the ops channel stay out.
  expect(take('wa-alias', 'worker-a')).toBe('shared');
  expect(take('worker-a', 'worker-a')).toBe('direct-a');
  // shared and direct-a are completed but still live candidates; self-post is
  // the identity's own channel post and ops-post is not a member address.
  expect(claimNextBusWork({ ...request(), to: 'worker-a' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
  // worker-b claims the channel post worker-a sent — pending for every member
  // but its author — then its own direct mail; the completed shared work is fenced.
  expect(take('worker-b', 'worker-b')).toBe('self-post');
  expect(take('worker-b', 'worker-b')).toBe('direct-b');
  // shared, self-post and direct-b are completed but still live candidates for
  // worker-b; ops-post belongs to a channel worker-b is not a member of.
  expect(claimNextBusWork({ ...request(), to: 'worker-b' }))
    .toEqual({ status: 'empty', candidates: 3, held: 0 });
  // worker-c belongs to ops only: the eng channel work is not its to claim.
  expect(take('worker-c', 'worker-c')).toBe('ops-post');
  expect(claimNextBusWork({ ...request(), to: 'worker-c' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // An unresolvable ref and a bare channel name keep exact-label matching.
  expect(claimNextBusWork({ ...request(), to: 'worker-d' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), to: 'group:eng' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  // A literal group:<channel>:<topic> ref still exact-matches, sender aside.
  post('late', { to: 'group:eng:alerts', from: 'agent:worker-b', priority: 'P0' });
  expect(take('group:eng:alerts', 'worker-a')).toBe('late');
});

it('keeps a case-variant agent ref on exact-label matching, never a folded identity', () => {
  expect(registerAgentIdentity({ handle: 'worker-a' }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'worker-b' }, { root }).status).toBe('created');
  // eng: worker-a + worker-b.
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a', members: ['worker-b'] }, { root }).status).toBe('created');
  post('chan-work', { to: 'group:eng:general', priority: 'P1' });
  post('direct-a', { to: 'worker-a', priority: 'P2' });
  post('case-literal', { to: 'Worker-A', priority: 'P0' });
  const take = (to: string) => {
    const result = claimNextBusWork({ ...request(), to });
    expect(result.status).toBe('acquired');
    if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };
  // 'Worker-A' is no registered handle, alias, stable id or agent: address, so
  // it resolves to no identity: it claims only the envelope literally
  // addressed 'Worker-A', never worker-a's channel or label-addressed work —
  // the same exact-label rule an unknown ref or unreadable registry follows.
  expect(take('Worker-A')).toBe('case-literal');
  expect(claimNextBusWork({ ...request(), to: 'Worker-A' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // The real 'worker-a' still claims its member-channel post and direct mail;
  // the 'Worker-A'-addressed receipt reaches it through the envelope-label
  // rule but is already completed, so it stays a fenced candidate.
  expect(take('worker-a')).toBe('chan-work');
  expect(take('worker-a')).toBe('direct-a');
  expect(claimNextBusWork({ ...request(), to: 'worker-a' }))
    .toEqual({ status: 'empty', candidates: 3, held: 0 });
});

it('keeps channel work unmatched when the identity registry is unreadable', () => {
  expect(registerAgentIdentity({ handle: 'worker-a' }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'worker-b' }, { root }).status).toBe('created');
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a', members: ['worker-b'] }, { root }).status).toBe('created');
  post('chan-work', { to: 'group:eng:general', priority: 'P0' });
  post('direct', { to: 'worker-a', priority: 'P1' });
  writeFileSync(join(root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
  const result = claimNextBusWork(request());
  expect(result.status).toBe('acquired');
  if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
  // The higher-priority channel-addressed receipt stays unmatched: an
  // unreadable registry narrows to the literal label, never widens.
  expect(result.receipt.envelope.id).toBe('direct');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'direct', token: result.token, root }).status).toBe('completed');
  // 'direct' is completed but still a live candidate; 'chan-work' stays
  // unmatched under literal matching, so nothing is held.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 1, held: 0 });
});

it('keeps exact-label matching when the identity registry is unreadable [fleet-bus-next-claim]', () => {
  expect(registerAgentIdentity({ handle: 'worker-a', aliases: ['wa-alias'] }, { root }).status).toBe('created');
  post('exact', { to: 'agent:worker-a' });
  post('alias-work', { to: 'wa-alias', priority: 'P0' });
  writeFileSync(join(root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
  const result = claimNextBusWork({ ...request(), to: 'agent:worker-a' });
  expect(result.status).toBe('acquired');
  if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
  // The higher-priority alias-addressed receipt stays unmatched: an
  // unreadable registry narrows to the literal label, never widens.
  expect(result.receipt.envelope.id).toBe('exact');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'exact', token: result.token, root }).status).toBe('completed');
  // 'exact' is completed but still a live candidate; 'alias-work' stays
  // unmatched under literal matching, so nothing is held.
  expect(claimNextBusWork({ ...request(), to: 'agent:worker-a' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
});

it('reports held and completed candidates separately from a dry well', () => {
  post('held-task', { priority: 'P0' });
  post('done-task', { priority: 'P1' });
  // A peer holds the high-priority task; the worker takes and completes the rest.
  const held = claimNextBusWork({ ...request(), owner: 'peer' });
  expect(held.status).toBe('acquired');
  const done = acquired();
  expect(done.receipt.envelope.id).toBe('done-task');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'done-task', token: done.token, root }).status).toBe('completed');
  // Both addressed receipts are now unclaimable — one held by the peer's live
  // lease, one completed — so empty reports candidates with only the held one.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 2, held: 1 });
  // An address with nothing posted is a verified-empty well, not held work.
  expect(claimNextBusWork({ ...request(), to: 'worker-b' })).toEqual({ status: 'empty', candidates: 0, held: 0 });
});

it('applies contains, since and priority to the claimable scan and its empty totals', () => {
  const t0 = now;
  post('old-alpha', { priority: 'P0', body: { kind: 'work', text: 'deploy alpha' } });
  now += 30_000;
  post('new-chore', { priority: 'P3', body: { kind: 'work', text: 'unrelated chore' } });
  post('new-alpha', { priority: 'P1', body: { kind: 'work', text: 'ship ALPHA build' } });
  const complete = (result: ReturnType<typeof claimNextBusWork>) => {
    if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
  };

  // --priority keeps only the exact band: the P1 alpha claims while the
  // higher-priority old-alpha and lower-priority chore stay outside it.
  const byPriority = claimNextBusWork({ ...request(), priority: 'P1' });
  expect(byPriority.status).toBe('acquired');
  if (byPriority.status === 'acquired' && 'token' in byPriority) expect(byPriority.receipt.envelope.id).toBe('new-alpha');
  complete(byPriority);

  // --contains matches the scrubbed rendered summary case-insensitively:
  // both alpha receipts remain candidates (one completed), so claim order
  // takes the P0 old-alpha; the chore never enters the filtered scan.
  const byContains = claimNextBusWork({ ...request(), contains: '  ALPHA  ' });
  expect(byContains.status).toBe('acquired');
  if (byContains.status === 'acquired' && 'token' in byContains) expect(byContains.receipt.envelope.id).toBe('old-alpha');
  complete(byContains);

  // --since is the inclusive receivedAt cutoff: old-alpha arrived at t0, the
  // rest at t0+30s. A P0 band cut off at t0+1 finds nothing; at t0 it finds
  // the completed receipt again — a candidate that answers 'completed'.
  expect(claimNextBusWork({ ...request(), priority: 'P0', since: t0 + 1 }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), priority: 'P0', since: t0 }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });

  // A peer holds the only unclaimed chore; the filtered totals count just it,
  // and a needle nothing matches reports a verified-empty well.
  const held = claimNextBusWork({ ...request(), owner: 'peer' });
  expect(held.status).toBe('acquired');
  if (held.status === 'acquired' && 'token' in held) expect(held.receipt.envelope.id).toBe('new-chore');
  expect(claimNextBusWork({ ...request(), contains: 'chore' }))
    .toEqual({ status: 'empty', candidates: 1, held: 1 });
  expect(claimNextBusWork({ ...request(), contains: 'zzz' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
});

it('applies the exclusive before bound to the claimable scan and its empty totals', () => {
  const t0 = now;
  post('pre-work', { priority: 'P0' });
  now += 30_000;
  const t1 = now;
  post('edge-work', { priority: 'P1' });
  now += 30_000;
  const t2 = now;
  post('post-work', { priority: 'P2' });
  const take = (filters: Partial<BusNextRequest> = {}) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };

  // --before is the exclusive receivedAt ceiling: the t1 receipt sits exactly
  // on the bound and never matches, so only the t0 work is inside the window.
  expect(take({ before: t1 })).toBe('pre-work');
  // [since, before) composes both bounds on the same receivedAt field: the
  // completed t0 receipt is the only candidate the window still holds — it
  // answers 'completed', never 'held'.
  expect(claimNextBusWork({ ...request(), since: t0, before: t1 }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // The window [t1, t2) holds only the boundary-stamped edge receipt; the
  // t2 receipt sits exactly on the ceiling and stays outside.
  expect(take({ since: t1, before: t2 })).toBe('edge-work');
  // A ceiling at or before the oldest receipt, an inverted or empty window,
  // and a window the newest receipt sits on are all honest empty scans —
  // never a widened claim.
  expect(claimNextBusWork({ ...request(), before: t0 }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), since: t1, before: t1 }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), since: t1 + 1, before: t2 }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), since: t1, before: t2 }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // Unbounded, the one remaining live receipt still claims.
  expect(take()).toBe('post-work');
});

it('applies the channel and sender filters to the claimable scan and its empty totals', () => {
  expect(registerAgentIdentity({ handle: 'worker-a' }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'coord', aliases: ['coordinator'] }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'noisy' }, { root }).status).toBe('created');
  // eng: worker-a alone; the room prefix needs no sender membership.
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a' }, { root }).status).toBe('created');
  post('eng-coord', { to: 'group:eng:general', from: 'agent:coord', priority: 'P0' });
  post('eng-noisy', { to: 'group:eng:alerts', from: 'noisy', priority: 'P1' });
  post('direct-coord', { to: 'worker-a', from: 'coordinator', priority: 'P2' });
  post('direct-other', { to: 'worker-a', from: 'fake-sender', priority: 'P3' });
  const take = (filters: Partial<BusNextRequest>) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };

  // --channel keeps only the room's whole traffic under every topic: the
  // P0 group:eng:* receipt claims ahead of the direct mail.
  expect(take({ channel: 'eng' })).toBe('eng-coord');
  // --from resolves the ref through the registry: 'coord' names the identity
  // behind both 'agent:coord' and alias 'coordinator' senders, so the
  // coord-posted direct receipt claims while eng-noisy and direct-other
  // stay out; the completed eng-coord still counts as a filtered candidate.
  expect(take({ from: 'coord' })).toBe('direct-coord');
  expect(claimNextBusWork({ ...request(), from: 'coord' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
  // --exclude-from drops every registered spelling of one sender: coord's
  // two posts leave the noisy and unregistered-sender receipts, and a
  // sender both included and excluded matches nothing.
  expect(take({ excludeFrom: 'coord' })).toBe('eng-noisy');
  expect(take({ excludeFrom: 'coord' })).toBe('direct-other');
  expect(claimNextBusWork({ ...request(), from: 'coord', excludeFrom: 'coord' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  // The filters compose with each other and the existing ones: channel eng
  // plus sender coord leaves exactly the completed eng-coord candidate, and
  // channel eng minus noisy leaves it too.
  expect(claimNextBusWork({ ...request(), channel: 'eng', from: 'coord' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  expect(claimNextBusWork({ ...request(), channel: 'eng', excludeFrom: 'noisy' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // Unfiltered, all four receipts are candidates; the channel filter keeps
  // only the two room posts.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 4, held: 0 });
  expect(claimNextBusWork({ ...request(), channel: 'eng' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
});

it('applies the with exchange filter to the claimable scan and its empty totals', () => {
  expect(registerAgentIdentity({ handle: 'worker-a' }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'coord', aliases: ['coordinator'] }, { root }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'noisy' }, { root }).status).toBe('created');
  // eng: worker-a + coord — the peer's room post is pending for the member
  // but its group: to is a room, never the agent, so the exchange drops it.
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a', members: ['coord'] }, { root }).status).toBe('created');
  post('peer-dm', { to: 'worker-a', from: 'coordinator', priority: 'P0' });
  post('peer-room', { to: 'group:eng:general', from: 'agent:coord', priority: 'P1' });
  post('other-dm', { to: 'worker-a', from: 'noisy', priority: 'P2' });
  post('ghost-dm', { to: 'worker-a', from: 'ghost', priority: 'P3' });
  const take = (filters: Partial<BusNextRequest>) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };

  // --with keeps only the exchange worker-a and coord name — the same
  // pairwise rule work mine --with's next section and every bus read's
  // --with apply: the alias-sent DM claims while the peer's room post,
  // pending for the member but addressed to a group: room that is never
  // the agent, and the other senders stay out.
  expect(take({ with: 'coord' })).toBe('peer-dm');
  // The completed DM stays a live candidate; nothing else pairs the two.
  expect(claimNextBusWork({ ...request(), with: 'coord' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // --from coord alone would also take the peer's room post — the exchange
  // filter is the narrower private-thread rule the read shows.
  expect(take({ from: 'coord' })).toBe('peer-room');
  // An unresolvable peer ref keeps exact-label matching: only the literal
  // 'ghost' sender pairs, never a widened identity guess.
  expect(take({ with: 'ghost' })).toBe('ghost-dm');
  // The exchange composes with the room filter into an honest empty: a
  // group: to never stands as an endpoint of the pair.
  expect(claimNextBusWork({ ...request(), channel: 'eng', with: 'coord' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  // The one receipt no exchange named still claims unfiltered.
  expect(take({})).toBe('other-dm');
  // Unfiltered, all four addressed receipts count — completed ones included.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 4, held: 0 });
});

it('keeps sender filters on exact-label matching when the registry is unreadable', () => {
  post('alias-sent', { from: 'coordinator', priority: 'P0' });
  post('literal-sent', { from: 'coord', priority: 'P1' });
  mkdirSync(join(root, 'agent-identities'), { mode: 0o700 });
  writeFileSync(join(root, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
  const take = (filters: Partial<BusNextRequest>) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };
  // 'coord' resolves to no identity under an unreadable registry, so --from
  // matches only the literal 'coord' sender — never the 'coordinator' alias
  // spelling — and --exclude-from 'coord' drops only that literal row.
  expect(take({ from: 'coord' })).toBe('literal-sent');
  expect(take({ excludeFrom: 'coord' })).toBe('alias-sent');
});

it('applies the topic filter to the claimable scan and its empty totals', () => {
  expect(registerAgentIdentity({ handle: 'worker-a' }, { root }).status).toBe('created');
  // worker-a belongs to both rooms, so every group:<room>:* post is pending for it.
  expect(createAgentChannel({ name: 'eng', createdBy: 'worker-a' }, { root }).status).toBe('created');
  expect(createAgentChannel({ name: 'ops', createdBy: 'worker-a' }, { root }).status).toBe('created');
  post('eng-deploy', { to: 'group:eng:deploy', priority: 'P0' });
  post('eng-general', { to: 'group:eng:general', priority: 'P1' });
  post('ops-deploy', { to: 'group:ops:deploy', priority: 'P2' });
  post('direct', { to: 'worker-a', priority: 'P3' });
  // Addressed through the eng: prefix but not well-formed two-component
  // group addresses — their topic component fails the channel grammar, so
  // --topic never resolves them even though --channel eng would keep them.
  post('deep-label', { to: 'group:eng:deploy:extra', priority: 'P0' });
  post('empty-topic', { to: 'group:eng:', priority: 'P0' });
  const take = (filters: Partial<BusNextRequest> = {}) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };

  // --topic keeps the exact topic component across every member room: the
  // P0 eng deploy claims ahead of the P2 ops deploy; the general post, the
  // direct mail and the malformed group labels stay out.
  expect(take({ topic: 'deploy' })).toBe('eng-deploy');
  expect(take({ topic: 'deploy' })).toBe('ops-deploy');
  expect(claimNextBusWork({ ...request(), topic: 'deploy' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
  // --channel composes into one room AND one topic.
  expect(claimNextBusWork({ ...request(), channel: 'eng', topic: 'deploy' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  expect(claimNextBusWork({ ...request(), channel: 'ops', topic: 'deploy' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  // A well-formed topic nothing addresses is an honest empty match, never a
  // widened claim; the general topic still claims its live receipt.
  expect(claimNextBusWork({ ...request(), topic: 'absent' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(take({ topic: 'general' })).toBe('eng-general');
  // Unfiltered, all six addressed receipts count — completed ones stay
  // candidates — and claim order still prefers the P0 malformed labels
  // ahead of the P3 direct mail.
  expect(take()).toBe('deep-label');
  expect(take()).toBe('empty-topic');
  expect(take()).toBe('direct');
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 6, held: 0 });
});

it('applies the id filter to the claimable scan and its empty totals', () => {
  post('target', { priority: 'P3' });
  post('decoy', { priority: 'P0' });
  post('foreign', { to: 'worker-b', priority: 'P0' });
  post('chat', { body: { kind: 'chat' }, priority: 'P0' });
  post('old', { ttl: 1 });
  now += 2;
  // --id claims the named envelope even when higher-priority claimable work
  // exists — a targeted claim never picks work the matching read would hide.
  const result = claimNextBusWork({ ...request(), id: 'target' });
  expect(result.status).toBe('acquired');
  if (result.status !== 'acquired' || !('token' in result)) throw new Error('expected a claim');
  expect(result.receipt.envelope.id).toBe('target');
  // The held named envelope answers conflict — held work, not a dry well.
  expect(claimNextBusWork({ ...request(), id: 'target' }))
    .toEqual({ status: 'empty', candidates: 1, held: 1 });
  // Another named claimable receipt claims under its own id the same way.
  const second = claimNextBusWork({ ...request(), id: 'decoy' });
  expect(second.status).toBe('acquired');
  if (second.status !== 'acquired' || !('token' in second)) throw new Error('expected a claim');
  expect(second.receipt.envelope.id).toBe('decoy');
  // An id naming no live claimable receipt addressed to --to is an honest
  // empty match: absent, expired, foreign, or not claimable work.
  for (const id of ['missing', 'old', 'foreign', 'chat']) {
    expect(claimNextBusWork({ ...request(), id })).toEqual({ status: 'empty', candidates: 0, held: 0 });
  }
  // The filter composes: a named receipt outside another filter's slice is
  // not a candidate, and inside it claims.
  post('prio', { priority: 'P2' });
  expect(claimNextBusWork({ ...request(), id: 'prio', priority: 'P0' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), id: 'prio', priority: 'P2' }).status).toBe('acquired');
});

it('applies the in-reply-to and body-kind filters to the claimable scan and its empty totals', () => {
  post('reply-work', { priority: 'P1', body: { kind: 'work', text: 'answer the root', inReplyTo: 'root-msg' } });
  post('reply-other', { priority: 'P0', body: { kind: 'work', text: 'answer something else', inReplyTo: 'other-msg' } });
  post('reply-alias', { priority: 'P0', body: { kind: 'work', text: 'replyTo alias only', replyTo: 'root-msg' } });
  post('plain-work', { priority: 'P0', body: { kind: 'work', text: 'no citation' } });
  post('proto-task', { priority: 'P0', body: { protocol: { version: 1, kind: 'task' }, text: 'protocol task' } });
  post('proto-reply', { priority: 'P2', body: { protocol: { version: 1, kind: 'task' }, inReplyTo: 'root-msg' } });
  post('result-kind', { priority: 'P0', body: { kind: 'work.result', outcome: 'complete' } });
  post('chat-msg', { priority: 'P0', body: { kind: 'chat' } });
  const take = (filters: Partial<BusNextRequest>) => {
    const result = claimNextBusWork({ ...request(), ...filters });
    if (result.status !== 'acquired' || !('token' in result)) throw new Error(`expected a claim, got ${result.status}`);
    expect(mutateBusWorkClaim({ action: 'complete', id: result.receipt.envelope.id, token: result.token, root }).status).toBe('completed');
    return result.receipt.envelope.id;
  };

  // --in-reply-to keeps only receipts whose own body cites the id: the P1
  // legacy reply claims ahead of the P2 protocol reply; the other citation,
  // the replyTo alias (never an inReplyTo own-field) and the uncited work
  // stay out, and the non-claimable kinds never enter the scan at all.
  expect(take({ inReplyTo: 'root-msg' })).toBe('reply-work');
  expect(take({ inReplyTo: 'root-msg' })).toBe('proto-reply');
  expect(claimNextBusWork({ ...request(), inReplyTo: 'root-msg' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
  // The other citation claims its own receipt the same way; completed, it
  // stays a live candidate rather than disappearing from the filtered scan.
  expect(take({ inReplyTo: 'other-msg' })).toBe('reply-other');
  expect(claimNextBusWork({ ...request(), inReplyTo: 'other-msg' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  expect(claimNextBusWork({ ...request(), inReplyTo: 'missing' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });

  // --body-kind splits the claimable set on the body's own discriminator:
  // 'task' keeps only the protocol-v1 envelopes, 'work' only the legacy
  // {kind:'work'} convention — 'work.result' and 'chat' are not claimable
  // work, so even their exact kind names an honest empty scan.
  expect(take({ bodyKind: 'task' })).toBe('proto-task');
  expect(claimNextBusWork({ ...request(), bodyKind: 'task' }))
    .toEqual({ status: 'empty', candidates: 2, held: 0 });
  expect(take({ bodyKind: 'work' })).toBe('reply-alias');
  expect(take({ bodyKind: 'work' })).toBe('plain-work');
  expect(claimNextBusWork({ ...request(), bodyKind: 'work' }))
    .toEqual({ status: 'empty', candidates: 4, held: 0 });
  expect(claimNextBusWork({ ...request(), bodyKind: 'work.result' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });
  expect(claimNextBusWork({ ...request(), bodyKind: 'chat' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });

  // The two filters compose into one intersection and with the rest of the
  // set: the citing protocol reply is the only 'task' receipt under
  // root-msg, and a band it is not in empties honestly.
  expect(claimNextBusWork({ ...request(), inReplyTo: 'root-msg', bodyKind: 'task' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  expect(claimNextBusWork({ ...request(), inReplyTo: 'root-msg', bodyKind: 'work' }))
    .toEqual({ status: 'empty', candidates: 1, held: 0 });
  expect(claimNextBusWork({ ...request(), inReplyTo: 'root-msg', bodyKind: 'task', priority: 'P0' }))
    .toEqual({ status: 'empty', candidates: 0, held: 0 });

  // Unfiltered, every live claimable receipt counts — the six work/task
  // bodies, completed ones included; the result and chat kinds never do.
  expect(claimNextBusWork(request())).toEqual({ status: 'empty', candidates: 6, held: 0 });
});

it('rejects malformed channel, topic, from and exclude-from filters before scanning', () => {
  post('work');
  const bad: Partial<BusNextRequest>[] = [
    { channel: 'Bad Channel' },
    { channel: 'x'.repeat(33) },
    { channel: '' },
    { topic: 'Bad Name' },
    { topic: 'deploy:extra' },
    { topic: 'x'.repeat(33) },
    { topic: '' },
    { from: 'has space' },
    { from: '' },
    { from: 'x'.repeat(129) },
    { excludeFrom: 'has space' },
    { excludeFrom: '' },
    { with: 'has space' },
    { with: '' },
    { with: 'x'.repeat(129) },
    { id: 'has space' },
    { id: '' },
    { id: 'x'.repeat(129) },
    { inReplyTo: 'has space' },
    { inReplyTo: '' },
    { inReplyTo: 'x'.repeat(129) },
    { bodyKind: 'has space' },
    { bodyKind: '' },
    { bodyKind: 'x'.repeat(129) },
  ];
  for (const filters of bad) {
    expect(claimNextBusWork({ ...request(), ...filters })).toEqual({ status: 'invalid' });
  }
});

it('rejects malformed contains, since and priority filters before scanning', () => {
  post('work');
  const bad: Partial<BusNextRequest>[] = [
    { contains: '   ' },
    { contains: 'x'.repeat(513) },
    { contains: 42 as unknown as string },
    { since: -1 },
    { since: 1.5 },
    { since: Number.MAX_SAFE_INTEGER + 1 },
    { since: NaN },
    { before: -1 },
    { before: 1.5 },
    { before: Number.MAX_SAFE_INTEGER + 1 },
    { before: NaN },
    { priority: 'P9' as unknown as BusPriority },
  ];
  for (const filters of bad) {
    expect(claimNextBusWork({ ...request(), ...filters })).toEqual({ status: 'invalid' });
  }
});

it('reports full claim storage rather than declaring the queue empty', () => {
  post('first');
  acquired();
  const path = join(root, 'bus-work-claims', 'claims.json');
  const [row] = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify(Array.from({ length: 1024 }, (_, i) => ({ ...row, id: `old-${i}` }))), { mode: 0o600 });
  expect(claimNextBusWork(request())).toEqual({ status: 'full' });
});
