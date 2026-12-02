import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { waitClaimBusWork } from '../src/core/fleet/bus-wait-claim.js';
import { cmdFleetBusWaitClaim } from '../src/cli/fleet-bus-wait-claim.js';
import { cmdFleet } from '../src/cli/fleet-entry.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let root: string;
const request = () => ({ to: 'worker-a', owner: 'worker-a', leaseMs: 60000, waitMs: 12000, root });
const args = () => ['--to', 'worker-a', '--owner', 'worker-a', '--lease-ms', '60000', '--wait-ms', '12000', '--root', root, '--json'];
function post(id: string, to = 'worker-a', ttl = 60000, now = Date.now()) {
  expect(appendBusInbox({ id, from: 'sender', to, priority: 'P2', ttl, body: { kind: 'work' } }, { root, now: () => now }).status).toBe('posted');
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bus-wait-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it('waits for publication and fences two competing waiters with a durable claim', async () => {
  const first = waitClaimBusWork(request());
  const second = waitClaimBusWork({ ...request(), owner: 'worker-b' });
  await new Promise(resolve => setTimeout(resolve, 50));
  post('work');
  const results = await Promise.all([first, second]);
  expect(results.map(r => r.status).sort()).toEqual(['acquired', 'timeout']);
  const acquired = results.find(r => r.status === 'acquired');
  if (!acquired || !('token' in acquired)) throw new Error('missing claim');
  expect(acquired.receipt.envelope.id).toBe('work');
  expect(acquired.token).toMatch(/^[a-f0-9]{64}$/);
  expect(acquired.leaseUntil).toBeGreaterThan(Date.now());
  expect(mutateBusWorkClaim({ action: 'complete', id: 'work', token: acquired.token, root }).status).toBe('completed');
  expect((await waitClaimBusWork({ ...request(), waitMs: 20 })).status).toBe('timeout');
});

it('ignores other destinations and expired work, then times out without claims', async () => {
  post('other', 'worker-b'); post('expired', 'worker-a', 1, Date.now() - 1000);
  expect(await waitClaimBusWork({ ...request(), waitMs: 20 })).toEqual({ status: 'timeout' });
  expect(existsSync(join(root, 'bus-work-claims', 'claims.json'))).toBe(false);
});

it('cancels promptly without a claim and reports store errors', async () => {
  const controller = new AbortController();
  const waiting = waitClaimBusWork(request(), controller.signal);
  controller.abort();
  expect(await waiting).toEqual({ status: 'cancelled' });
  expect(existsSync(join(root, 'bus-work-claims', 'claims.json'))).toBe(false);
  post('work');
  writeFileSync(join(root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });
  expect(await waitClaimBusWork(request())).toEqual({ status: 'unavailable' });
});

it('carries the proven damaged-row count when the claim scan cannot verify the store', async () => {
  post('work');
  // One retained row is unreadable: the wait does not retry an unverifiable
  // store — the first poll's strict scan fails closed and the tolerant probe's
  // count rides the verdict, naming the damage a bare unavailable would hide.
  const file = join(root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.rows[0].envelope = {};
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  expect(await waitClaimBusWork(request())).toEqual({ status: 'unavailable', skipped: 1 });
});

it('applies the read filters to each poll of the wait', async () => {
  expect(appendBusInbox({ id: 'p0-chore', from: 'sender', to: 'worker-a', priority: 'P0', ttl: 60000,
    body: { kind: 'work', text: 'unrelated chore' } }, { root }).status).toBe('posted');
  // A band nothing occupies waits honestly to timeout rather than widening
  // to the higher-priority chore.
  expect(await waitClaimBusWork({ ...request(), priority: 'P1', waitMs: 30 })).toEqual({ status: 'timeout' });
  expect(appendBusInbox({ id: 'p1-alpha', from: 'sender', to: 'worker-a', priority: 'P1', ttl: 60000,
    body: { kind: 'work', text: 'ship ALPHA' } }, { root }).status).toBe('posted');
  const acquired = await waitClaimBusWork({ ...request(), priority: 'P1', waitMs: 5000, contains: 'alpha' });
  expect(acquired.status).toBe('acquired');
  if (!('token' in acquired)) throw new Error('missing claim');
  expect(acquired.receipt.envelope.id).toBe('p1-alpha');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'p1-alpha', token: acquired.token, root }).status).toBe('completed');
  // --before bounds the window above on every poll: a ceiling before the
  // posts' arrival waits honestly to timeout rather than claiming newer work.
  expect(await waitClaimBusWork({ ...request(), before: Date.now() - 60_000, waitMs: 30 }))
    .toEqual({ status: 'timeout' });
});

it('applies the topic filter to each poll of the wait', async () => {
  post('gen-work', 'group:eng:general');
  post('dep-work', 'group:eng:deploy');
  // --topic keeps only well-formed group:<room>:<topic> addresses carrying
  // that exact topic on every poll: the deploy receipt claims while the
  // general post — addressed to a different topic — never enters the scan.
  const acquired = await waitClaimBusWork({ ...request(), to: 'group:eng:deploy', topic: 'deploy', waitMs: 5000 });
  expect(acquired.status).toBe('acquired');
  if (!('token' in acquired)) throw new Error('missing claim');
  expect(acquired.receipt.envelope.id).toBe('dep-work');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'dep-work', token: acquired.token, root }).status).toBe('completed');
  // The held deploy receipt and the unaddressed general post leave nothing
  // for the general topic under this claim address: an honest timeout.
  expect(await waitClaimBusWork({ ...request(), to: 'group:eng:deploy', topic: 'general', waitMs: 30 }))
    .toEqual({ status: 'timeout' });
  // A malformed topic refuses before any poll, never a widened claim.
  expect(await waitClaimBusWork({ ...request(), topic: 'Bad Name' })).toEqual({ status: 'invalid' });
});

it('applies the in-reply-to and body-kind filters to each poll of the wait', async () => {
  // Only an uncited protocol task exists: a citing-work wait and a
  // legacy-work wait both honestly time out rather than widening to it.
  expect(appendBusInbox({ id: 'wc-task', from: 'sender', to: 'worker-a', priority: 'P2', ttl: 60000,
    body: { protocol: { version: 1, kind: 'task' } } }, { root }).status).toBe('posted');
  expect(await waitClaimBusWork({ ...request(), inReplyTo: 'root-msg', waitMs: 30 })).toEqual({ status: 'timeout' });
  expect(await waitClaimBusWork({ ...request(), bodyKind: 'work', waitMs: 30 })).toEqual({ status: 'timeout' });
  // A citing legacy-work receipt arriving mid-wait claims under both filters.
  expect(appendBusInbox({ id: 'wc-reply', from: 'sender', to: 'worker-a', priority: 'P2', ttl: 60000,
    body: { kind: 'work', inReplyTo: 'root-msg' } }, { root }).status).toBe('posted');
  const acquired = await waitClaimBusWork({ ...request(), inReplyTo: 'root-msg', bodyKind: 'work', waitMs: 5000 });
  expect(acquired.status).toBe('acquired');
  if (!('token' in acquired)) throw new Error('missing claim');
  expect(acquired.receipt.envelope.id).toBe('wc-reply');
  expect(mutateBusWorkClaim({ action: 'complete', id: 'wc-reply', token: acquired.token, root }).status).toBe('completed');
  // A body-kind nothing claimable carries waits honestly to timeout, and a
  // malformed value is invalid before any poll — never a widened claim.
  expect(await waitClaimBusWork({ ...request(), bodyKind: 'result', waitMs: 30 })).toEqual({ status: 'timeout' });
  expect(await waitClaimBusWork({ ...request(), inReplyTo: 'has space' })).toEqual({ status: 'invalid' });
  expect(await waitClaimBusWork({ ...request(), bodyKind: '' })).toEqual({ status: 'invalid' });
});

it('claims only the named envelope under id and refuses malformed ids', async () => {
  post('id-decoy');
  post('id-target');
  // --id waits for and claims the named receipt only: the earlier decoy —
  // which unfiltered claim order would take first — never enters the scan.
  const acquired = await waitClaimBusWork({ ...request(), id: 'id-target', waitMs: 5000 });
  expect(acquired.status).toBe('acquired');
  if (!('token' in acquired)) throw new Error('missing claim');
  expect(acquired.receipt.envelope.id).toBe('id-target');
  // An absent id waits honestly to timeout rather than widening to held work.
  expect(await waitClaimBusWork({ ...request(), id: 'id-absent', waitMs: 30 })).toEqual({ status: 'timeout' });
  // A malformed id refuses before any poll, never a widened claim.
  expect(await waitClaimBusWork({ ...request(), id: 'has space' })).toEqual({ status: 'invalid' });
});

it('rejects malformed arguments before creating storage', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const bad of [[], [...args(), '--json'], [...args(), '--to', 'duplicate'], [...args(), '--bad'],
    args().slice(0, -1), args().map(x => x === '12000' ? '0' : x), args().map(x => x === '12000' ? '300001' : x),
    args().map(x => x === '12000' ? '1e2' : x), args().map(x => x === '60000' ? '3600001' : x),
    args().map(x => x === root ? 'relative' : x), args().slice(0, -2),
    [...args(), '--priority', 'P9'], [...args(), '--since', 'bogus'], [...args(), '--before', 'bogus'], [...args(), '--contains', '   '],
    [...args(), '--topic', 'Bad Name'], [...args(), '--topic', 'deploy:extra'],
    [...args(), '--id', 'has space'], [...args(), '--id', ''],
    [...args(), '--in-reply-to', 'has space'], [...args(), '--body-kind', 'has space'],
    [...args(), '--with', 'has space'], [...args(), '--with', '']]) {
    expect(await cmdFleetBusWaitClaim(bad)).toBe(2);
    expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ status: 'invalid' });
  }
  expect(existsSync(join(root, 'bus-inbox'))).toBe(false);
});

it('invokes the command via fleet convention dispatch', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  post('work');
  expect(await cmdFleet(['bus-wait-claim', ...args()])).toBe(0);
  expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toMatchObject({ status: 'acquired', receipt: { envelope: { id: 'work' } } });
  expect(output).toHaveBeenCalledTimes(1);
});

it('frames the acquired receipt on the CLI and refuses a bad --frame cli', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  post('frame-work');
  expect(await cmdFleetBusWaitClaim([...args(), '--frame', 'devin'])).toBe(0);
  const acquired = JSON.parse(String(output.mock.calls.at(-1)![0]));
  expect(acquired.status).toBe('acquired');
  expect(acquired.framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
  expect(acquired.framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
  expect(acquired.framed).toContain('id=frame-work');
  // A wait that ends without a receipt — the held claim answers conflict —
  // frames nothing.
  expect(await cmdFleetBusWaitClaim([...args().map(x => x === '12000' ? '30' : x), '--frame', 'devin'])).toBe(1);
  expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ status: 'timeout' });
  expect(await cmdFleetBusWaitClaim([...args(), '--frame', 'not-a-cli'])).toBe(2);
  expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ status: 'invalid' });
});
