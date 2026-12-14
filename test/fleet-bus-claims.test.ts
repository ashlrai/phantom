import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCoordination, teamClaimKey } from '../src/core/agents/claim-store.js';
import { executeBusClaimBody } from '../src/core/agents/bus-claims.js';
import { cmdFleetBusClaims } from '../src/cli/fleet-bus-claims.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;
const AS_OF = new Date(NOW).toISOString();

let root: string;
let now = NOW;
const previousRuns = process.env['ASHLR_RUNS_DIR'];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-bus-claims-'));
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

/** Acquire a v2 resource claim through the same body `claim acquire` executes. */
function acquire(claimKey: string, owner: string, leaseMs = 600_000, opId = 'op-1'): void {
  const res = executeBusClaimBody({ kind: 'work.claim', op: 'acquire', claimKey, owner, leaseMs },
    opId, { root, now: NOW });
  expect(res).toMatchObject({ status: 'acquired' });
}
/** A four-row fixture: three live resource claims and one live team lease. */
function seedFixture(): void {
  acquire('repo:ashlrai/phantom', 'atlas', 600_000, 'op-1');
  acquire('queue:RQ-B', 'nova', 600_000, 'op-2');
  acquire('pr:ashlrai/phantom#7', 'atlas', 600_000, 'op-3');
  const team = acquireCoordination({ root, origin: 'team',
    key: teamClaimKey({ repo: 'other/repo', path: 'src' }), owner: 'agent:team-lane',
    leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1', now: NOW,
    started: AS_OF, teamTarget: { repo: 'other/repo', path: 'src' } });
  expect(team.status).toBe('acquired');
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet bus-claims', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-claims')).toEqual({ module: './fleet-bus-claims.js', exportName: 'cmdFleetBusClaims' });
  });

  it('reads an empty store as verified-missing', async () => {
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toBe(`claims=0 source=missing as-of=${AS_OF}`);
    const wire = await cmdFleetBusClaims(['--root', root, '--json']);
    expect(wire).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'ok', source: 'missing', claims: [], asOf: AS_OF });
  });

  it('lists live claims newest-table order with key, owner, origin and source', async () => {
    seedFixture();
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines[0]).toContain('repo:ashlrai/phantom owner=atlas origin=resource');
    expect(lines[0]).toContain(`until=${new Date(NOW + 600_000).toISOString()}`);
    expect(lines[0]).toContain('source=agentbus:op-1:');
    expect(lines[1]).toContain('queue:RQ-B owner=nova origin=resource');
    expect(lines[2]).toContain('pr:ashlrai/phantom#7 owner=atlas origin=resource');
    expect(lines[3]).toContain('team:other/repo::src owner=agent:team-lane origin=team');
    expect(lines[4]).toBe(`claims=4 source=available as-of=${AS_OF}`);
    // The projection never carries a fencing token.
    expect(lines.join('\n')).not.toContain('token=');
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; claims: { key: string }[] };
    expect(wire.status).toBe('ok');
    expect(wire.claims.map(row => row.key)).toEqual([
      'repo:ashlrai/phantom', 'queue:RQ-B', 'pr:ashlrai/phantom#7', 'team:other/repo::src']);
  });

  it('narrows by --key overlap, --owner and --origin', async () => {
    seedFixture();
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root, '--key', 'path:ashlrai/phantom:src/**'])).toBe(0);
    const keyLines = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(keyLines).toContain('repo:ashlrai/phantom');
    expect(keyLines).not.toContain('queue:RQ-B');
    expect(keyLines).toContain('claims=1 source=available');
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--owner', 'atlas'])).toBe(0);
    const ownerLines = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(ownerLines).toContain('repo:ashlrai/phantom');
    expect(ownerLines).toContain('pr:ashlrai/phantom#7');
    expect(ownerLines).not.toContain('queue:RQ-B');
    expect(ownerLines).not.toContain('team:other/repo::src');
    expect(ownerLines).toContain('claims=2 source=available');
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--origin', 'team'])).toBe(0);
    const originLines = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(originLines).toContain('team:other/repo::src');
    expect(originLines).not.toContain('repo:ashlrai/phantom');
    expect(originLines).toContain('claims=1 source=available');
  });

  it('pages with --limit and reports matched/omitted honestly', async () => {
    seedFixture();
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root, '--limit', '2', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      matched: 4, omitted: 2 });
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--limit', '2'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('matched=4 omitted=2');
    const page = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(page).toContain('repo:ashlrai/phantom');
    expect(page).toContain('queue:RQ-B');
    expect(page).not.toContain('team:other/repo::src');
  });

  it('keeps an unreadable claims table unavailable rather than an invented empty page', async () => {
    acquire('repo:ashlrai/phantom', 'atlas');
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root])).toBe(1);
    expect(log.mock.calls.at(-1)?.[0]).toBe(`unavailable claims=unknown as-of=${AS_OF}`);
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'unavailable', asOf: AS_OF });
  });

  it('frames the table as one bounded untrusted block under its own markers', async () => {
    acquire('repo:ashlrai/phantom', 'atlas');
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CLAIMS');
    expect(framed).toContain('repo:ashlrai/phantom owner=atlas origin=resource');
    expect(framed).toContain('claims=1 source=available');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CLAIMS');
    expect(framed).not.toContain('AGENT BUS WORK CLAIMS');
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS CLAIMS');
  });

  it('refuses malformed flags as usage errors', async () => {
    acquire('repo:ashlrai/phantom', 'atlas');
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--key', 'not a key'], ['--origin', 'bogus'], ['--limit', '0'], ['--limit', '1025'],
      ['--limit', 'abc'], ['--repo', 'not a slug'], ['--provider', 'not-a-provider'],
      ['--status', 'bogus'], ['--tier', 'bogus'], ['--result', 'bogus'],
      ['--priority', 'P9'], ['--channel', 'Bad Channel'], ['--topic', 'Bad Topic'],
      ['--since', 'not a time'], ['--before', 'not a time'], ['--frame', 'gemini'],
      ['--id', 'bad id'], ['--owner', 'has space'], ['--exclude-owner', 'has space'],
      ['--announcer', 'has space'], ['--exclude-announcer', 'has space'],
      ['--to', 'has space'], ['--job', 'has space'], ['--contains', '   '],
      ['--unknown-flag'], ['--owner'], ['--root', 'relative/path'],
    ]) {
      expect(await cmdFleetBusClaims(['--root', root, ...args])).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('answers the same projection the agents bus claim list serves', async () => {
    seedFixture();
    const log = output();
    expect(await cmdFleetBusClaims(['--root', root, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { claims: unknown[] };
    log.mockClear();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['claim', 'list', '--json', '--root', root],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const busWire = JSON.parse(out.join('\n')) as { claims: unknown[] };
    expect(fleetWire.claims).toEqual(busWire.claims);
    // The human lines share the same renderer too.
    log.mockClear();
    expect(await cmdFleetBusClaims(['--root', root, '--key', 'repo:ashlrai/phantom'])).toBe(0);
    const fleetText = log.mock.calls.map(call => String(call[0])).join('\n');
    const busText: string[] = [];
    expect(await runAgentsBusUnified(['claim', 'list', '--key', 'repo:ashlrai/phantom', '--root', root],
      t => busText.push(t), () => {}, {})).toBe(0);
    expect(fleetText).toBe(busText.join('\n'));
  });
});
