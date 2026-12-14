import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireCoordination, setWorkStatus } from '../src/core/agents/claim-store.js';
import { cmdFleetWorkStatuses } from '../src/cli/fleet-work-statuses.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-work-statuses-'));
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

const status = (jobId: string, over: Partial<Parameters<typeof setWorkStatus>[0]> = {}) => {
  expect(setWorkStatus({ root, jobId, owner: 'dot-main', provider: 'devin', repo: 'ashlrai/phantom',
    claimKeys: [`queue:${jobId}`], status: 'running', updatedAt: NOW, ...over }).status).toBe('acquired');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet work-statuses', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-statuses')).toEqual({ module: './fleet-work-statuses.js', exportName: 'cmdFleetWorkStatuses' });
  });

  it('reads an empty store as verified-missing', async () => {
    const log = output();
    expect(await cmdFleetWorkStatuses(['--root', root])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toBe(`statuses=0 source=missing as-of=${new Date(NOW).toISOString()}`);
    const wire = await cmdFleetWorkStatuses(['--root', root, '--json']);
    expect(wire).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'ok', source: 'missing', statuses: [], asOf: new Date(NOW).toISOString() });
  });

  it('lists recorded statuses newest-first and filters like the agents bus read', async () => {
    status('RQ-OLD', { status: 'done', updatedAt: NOW - 60_000 });
    status('RQ-NEW', { status: 'running', updatedAt: NOW });
    status('RQ-MID', { status: 'blocked', provider: 'claude', repo: 'ashlrai/other',
      claimKeys: ['repo:ashlrai/other'], updatedAt: NOW - 30_000 });
    const log = output();
    expect(await cmdFleetWorkStatuses(['--root', root])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines[0]).toContain('RQ-NEW status=running owner=dot-main provider=devin repo=ashlrai/phantom');
    expect(lines[1]).toContain('RQ-MID status=blocked');
    expect(lines[2]).toContain('RQ-OLD status=done');
    expect(lines[3]).toContain('statuses=3 source=available');
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--status', 'done'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toContain('RQ-OLD');
    expect(log.mock.calls.at(-1)?.[0]).toContain('statuses=1 source=available');
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--provider', 'claude', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      statuses: [{ jobId: 'RQ-MID', provider: 'claude' }] });
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--repo', 'AshlrAI/Phantom', '--key', 'queue:RQ-NEW', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      statuses: [{ jobId: 'RQ-NEW' }] });
  });

  it('joins live holds under --claims and reports the holder resolution', async () => {
    status('RQ-OPEN', { status: 'queued', claimKeys: ['repo:fake/repo'], updatedAt: NOW });
    status('RQ-DONE', { status: 'done', claimKeys: ['repo:fake/repo'], updatedAt: NOW - 10_000 });
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: NOW + 60_000, sourceId: 'work:fake-claim', now: NOW };
    expect(acquireCoordination(claim).status).toBe('acquired');
    const log = output();
    expect(await cmdFleetWorkStatuses(['--root', root, '--claims'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('RQ-OPEN status=queued');
    expect(text).toContain('claimable=no');
    expect(text).toContain('held RQ-OPEN repo:fake/repo owner=fake-holder');
    expect(text).toContain('origin=resource');
    expect(text).toContain('claims=available');
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--holder', 'fake-holder', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      holder: { ref: 'fake-holder', identity: null, registry: 'missing' },
      claims: { source: 'available', truncated: false },
      statuses: [{ jobId: 'RQ-OPEN' }, { jobId: 'RQ-DONE' }] });
  });

  it('pages with --limit and reports matched/omitted honestly', async () => {
    status('RQ-A', { updatedAt: NOW - 20_000 });
    status('RQ-B', { updatedAt: NOW - 10_000 });
    status('RQ-C', { updatedAt: NOW });
    const log = output();
    expect(await cmdFleetWorkStatuses(['--root', root, '--limit', '2', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok',
      matched: 3, omitted: 1 });
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--limit', '2'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('matched=3 omitted=1');
  });

  it('frames the registry as one bounded untrusted block under its own markers', async () => {
    status('RQ-FRAME', { status: 'running', updatedAt: NOW });
    const log = output();
    expect(await cmdFleetWorkStatuses(['--root', root, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed).toContain('RQ-FRAME status=running');
    expect(framed).toContain('statuses=1 source=available');
    expect(framed).toContain('END UNTRUSTED AGENT BUS WORK STATUSES');
    expect(framed).not.toContain('AGENT BUS WORK FEED');
    log.mockClear();
    expect(await cmdFleetWorkStatuses(['--root', root, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK STATUSES');
    expect(await cmdFleetWorkStatuses(['--root', root, '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and --with without --to as usage errors', async () => {
    status('RQ-1', { updatedAt: NOW });
    const log = output();
    for (const args of [
      ['--status', 'bogus'], ['--provider', 'not-a-provider'], ['--repo', 'not a slug'],
      ['--key', 'not a key'], ['--tier', 'bogus'], ['--result', 'bogus'],
      ['--channel', 'Bad Channel'], ['--limit', '0'], ['--limit', '999'],
      ['--since', 'not a time'], ['--with', 'peer'], ['--frame', 'gemini'],
      ['--unknown-flag'],
    ]) {
      expect(await cmdFleetWorkStatuses(['--root', root, ...args])).toBe(2);
    }
    expect(log.mock.calls).toHaveLength(0);
  });

  it('answers the same projection the agents bus read serves', async () => {
    status('RQ-PARITY', { status: 'running', claimKeys: ['repo:ashlrai/phantom'], updatedAt: NOW });
    status('RQ-OTHER', { status: 'done', provider: 'claude', updatedAt: NOW - 10_000 });
    const fleet = output();
    expect(await cmdFleetWorkStatuses(['--root', root, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as { statuses: unknown[] };
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['work', 'statuses', '--json', '--root', root],
      t => out.push(t), t => err.push(t), {});
    expect(code).toBe(0);
    const busWire = JSON.parse(out.join('\n')) as { statuses: unknown[] };
    expect(fleetWire.statuses).toEqual(busWire.statuses);
  });
});
