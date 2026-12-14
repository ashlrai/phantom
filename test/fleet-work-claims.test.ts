import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { cmdFleetWorkClaims } from '../src/cli/fleet-work-claims.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let root: string;
let now = NOW;
const previousRuns = process.env['ASHLR_RUNS_DIR'];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-work-claims-'));
  now = NOW;
  process.env['ASHLR_RUNS_DIR'] = join(root, 'runs');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
  else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  rmSync(root, { recursive: true, force: true });
});

/** Post one bus envelope received at `receivedAt`; returns nothing. */
function post(id: string, receivedAt: number, ttl = 3_600_000, body: unknown = 'work'): void {
  const res = appendBusInbox({ id, from: 'fake', to: 'shared', priority: 'P1', ttl, body },
    { root, now: () => receivedAt });
  expect(res.status).toBe('posted');
}
/** Acquire a claim on `id` at the current mocked `now`; returns the fencing token. */
function acquire(id: string, owner: string, leaseMs = 60_000): string {
  const res = mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root });
  expect(res.status).toBe('acquired');
  return res.token!;
}
function complete(id: string, token: string): void {
  expect(mutateBusWorkClaim({ action: 'complete', id, token, root }).status).toBe('completed');
}
/**
 * Seed one claim: post the envelope received at `receivedAt`, then acquire at
 * mock-time `at` so `leaseUntil = at + leaseMs`. `done` settles it completed.
 * The acquire clock must not precede the receipt's receivedAt.
 */
function seedClaim(id: string, owner: string,
  opts: { receivedAt: number; at?: number; leaseMs?: number; done?: boolean; body?: unknown } = { receivedAt: NOW }): string {
  post(id, opts.receivedAt, 3_600_000, opts.body ?? 'work');
  now = opts.at ?? NOW;
  const token = acquire(id, owner, opts.leaseMs ?? 60_000);
  if (opts.done) complete(id, token);
  now = NOW;
  return token;
}
/** A four-row fixture covering live, completed and expired claims. */
function seedFixture(): void {
  seedClaim('msg-live-a', 'worker-a', { receivedAt: NOW - 30_000 });
  seedClaim('msg-done', 'worker-a', { receivedAt: NOW - 20_000, done: true });
  seedClaim('msg-live-b', 'worker-b', { receivedAt: NOW - 10_000 });
  // Acquired far enough back that its lease lapsed before the read clock.
  seedClaim('msg-exp', 'worker-b', { receivedAt: NOW - 130_000, at: NOW - 120_000 });
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet work-claims', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-claims')).toEqual({ module: './fleet-work-claims.js', exportName: 'cmdFleetWorkClaims' });
  });

  it('reads an empty store as verified-missing', async () => {
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toBe(`claims=0 source=missing as-of=${new Date(NOW).toISOString()}`);
    const wire = await cmdFleetWorkClaims(['--root', root, '--json']);
    expect(wire).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'ok', source: 'missing', claims: [], asOf: new Date(NOW).toISOString() });
  });

  it('lists journaled claims newest-first with live/completed/expired states', async () => {
    seedFixture();
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines[0]).toContain('msg-live-b owner=worker-b state=live cursor=');
    expect(lines[0]).toContain(`received=${new Date(NOW - 10_000).toISOString()}`);
    expect(lines[0]).toContain(`leaseUntil=${new Date(NOW + 60_000).toISOString()}`);
    expect(lines[1]).toContain('msg-done owner=worker-a state=completed');
    expect(lines[1]).toContain(' completed=');
    expect(lines[2]).toContain('msg-live-a owner=worker-a state=live');
    expect(lines[3]).toContain('msg-exp owner=worker-b state=expired');
    expect(lines[4]).toBe(`claims=4 source=available as-of=${new Date(NOW).toISOString()}`);
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--state', 'expired', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      claims: [{ id: 'msg-exp', state: 'expired' }] });
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--owner', 'worker-a'])).toBe(0);
    const ownerLines = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(ownerLines).toContain('msg-live-a');
    expect(ownerLines).toContain('msg-done');
    expect(ownerLines).not.toContain('msg-live-b');
    expect(ownerLines).not.toContain('msg-exp');
    expect(ownerLines).toContain('claims=2 source=available');
  });

  it('pages with --limit and reports matched/omitted honestly', async () => {
    seedClaim('msg-a', 'worker', { receivedAt: NOW - 30_000 });
    seedClaim('msg-b', 'worker', { receivedAt: NOW - 20_000 });
    seedClaim('msg-c', 'worker', { receivedAt: NOW - 10_000 });
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root, '--limit', '2', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      matched: 3, omitted: 1 });
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--limit', '2'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('matched=3 omitted=1');
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('msg-a');
  });

  it('keeps an unreadable journal unavailable rather than an invented empty page', async () => {
    seedClaim('msg-1', 'worker', { receivedAt: NOW - 5_000 });
    writeFileSync(join(root, 'bus-work-claims', 'claims.json'), 'invalid JSON', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root])).toBe(1);
    expect(log.mock.calls.at(-1)?.[0]).toBe(`unavailable claims=unknown as-of=${new Date(NOW).toISOString()}`);
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'unavailable', asOf: new Date(NOW).toISOString() });
  });

  it('frames the journal as one bounded untrusted block under its own markers', async () => {
    seedClaim('msg-frame', 'worker', { receivedAt: NOW - 5_000 });
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK CLAIMS');
    expect(framed).toContain('msg-frame owner=worker state=live');
    expect(framed).toContain('claims=1 source=available');
    expect(framed).toContain('END UNTRUSTED AGENT BUS WORK CLAIMS');
    expect(framed).not.toContain('AGENT BUS WORK FEED');
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK CLAIMS');
  });

  it('refuses malformed flags and --with without --to as usage errors', async () => {
    seedClaim('msg-1', 'worker', { receivedAt: NOW - 5_000 });
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--state', 'bogus'], ['--key', 'not a key'], ['--limit', '0'], ['--limit', '1025'],
      ['--repo', 'not a slug'], ['--provider', 'not-a-provider'], ['--status', 'bogus'],
      ['--tier', 'bogus'], ['--result', 'bogus'], ['--channel', 'Bad Channel'],
      ['--since', 'not a time'], ['--with', 'peer'], ['--frame', 'gemini'],
      ['--id', 'bad id'], ['--owner', 'has space'], ['--contains', '   '],
      ['--unknown-flag'], ['--state'],
    ]) {
      expect(await cmdFleetWorkClaims(['--root', root, ...args])).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('answers the same projection the agents bus read serves', async () => {
    seedFixture();
    seedClaim('msg-job', 'worker-b', { receivedAt: NOW - 8_000,
      body: { kind: 'work.post', jobId: 'job-parity', title: 'Ship the lane', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom', 'queue:job-parity'] } });
    const log = output();
    expect(await cmdFleetWorkClaims(['--root', root, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { claims: unknown[] };
    log.mockClear();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['work', 'claims', '--json', '--root', root],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const busWire = JSON.parse(out.join('\n')) as { claims: unknown[] };
    expect(fleetWire.claims).toEqual(busWire.claims);
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--job', 'job-parity', '--json'])).toBe(0);
    const fleetJob = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { claims: { id: string }[] };
    expect(fleetJob.claims.map(row => row.id)).toEqual(['msg-job']);
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--repo', 'AshlrAI/Phantom', '--json'])).toBe(0);
    const fleetRepo = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { claims: { id: string }[] };
    expect(fleetRepo.claims.map(row => row.id)).toEqual(['msg-job']);
    log.mockClear();
    expect(await cmdFleetWorkClaims(['--root', root, '--key', 'repo:ashlrai/phantom', '--json'])).toBe(0);
    const fleetKey = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { claims: { id: string }[] };
    expect(fleetKey.claims.map(row => row.id)).toEqual(['msg-job']);
  });
});
