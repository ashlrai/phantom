import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { announceWork, sendWakeRequest } from '../src/core/agents/bus-unified.js';
import { cmdFleetWorkMine } from '../src/cli/fleet-work-mine.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-work-mine-'));
  fleetRoot = join(base, 'fleet');
  runsRoot = join(base, 'runs');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
  vi.stubEnv('ASHLR_RUNS_DIR', runsRoot);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const register = (handle: string) => {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
};

const options = () => ({ root: fleetRoot, now: () => NOW });

const announce = async (from: string, jobId: string, claimKeys: string[], to?: string) => {
  const result = await announceWork({ from, jobId, title: `Job ${jobId}`, repo: 'a/b', claimKeys,
    provider: 'claude',
    ...(to === undefined ? {} : { to }), id: `post-${jobId}` }, options());
  expect(result.status).toBe('posted');
};

const wake = async (id: string, to: string, from = 'agent:nova') => {
  expect(await sendWakeRequest({ from, to, reason: `wake ${id}`, id }, options())).toMatchObject({ status: 'posted' });
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, any>;

describe('fleet work-mine', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-mine')).toEqual({ module: './fleet-work-mine.js', exportName: 'cmdFleetWorkMine' });
  });

  it('answers an honest empty digest on a verified-missing store', async () => {
    const log = output();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'agent:nova', '--json'])).toBe(0);
    const digest = lastJson(log);
    expect(digest.status).toBe('ok');
    expect(digest.agent).toMatchObject({ ref: 'agent:nova' });
    expect(digest.jobs).toMatchObject({ status: 'ok', open: 0 });
    expect(digest.wakes).toMatchObject({ status: 'ok', matched: 0 });
    // --no-seats leaves the seat-handoff section absent like the sync read;
    // the default digest reports it.
    expect(digest.seats).toBeDefined();
    log.mockClear();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'agent:nova', '--no-seats', '--json'])).toBe(0);
    expect(lastJson(log).seats).toBeUndefined();
  });

  it('falls back to PHM_AGENT_ID when no agent operand is given', async () => {
    register('nova');
    vi.stubEnv('PHM_AGENT_ID', 'nova');
    const log = output();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, '--json'])).toBe(0);
    expect(lastJson(log).agent).toMatchObject({ ref: 'nova' });
  });

  it('composes the pending-work sections for one agent in one snapshot', async () => {
    register('atlas');
    register('nova');
    await announce('atlas', 'RQ-M-1', ['queue:RQ-M-1']);
    await announce('nova', 'RQ-M-2', ['queue:RQ-M-2', 'repo:a/b'], 'agent:atlas');
    await wake('wk-mine-1', 'agent:atlas');
    const log = output();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', '--json'])).toBe(0);
    const digest = lastJson(log);
    expect(digest.status).toBe('ok');
    expect(digest.agent).toMatchObject({ ref: 'atlas', handle: 'atlas', registry: 'available' });
    // Both announced jobs are open claim-key work in the fleet-wide preview.
    expect(digest.jobs).toMatchObject({ status: 'ok', open: 2 });
    const ids = (digest.jobs.jobs as { id: string }[]).map(row => row.id).sort();
    expect(ids).toEqual(['RQ-M-1', 'RQ-M-2']);
    // The wake hint addressed to atlas under any of its labels.
    expect(digest.wakes).toMatchObject({ status: 'ok', matched: 1 });
    // The RQ-M-2 announcement addressed to agent:atlas and the wake request
    // are the only mail; the leaders-sink announcement stays out.
    expect(digest.inbox).toMatchObject({ status: 'ok', matched: 2 });
  });

  it('narrows through the shared digest filters', async () => {
    register('atlas');
    register('nova');
    await announce('atlas', 'RQ-M-1', ['queue:RQ-M-1']);
    await announce('nova', 'RQ-M-2', ['queue:RQ-M-2', 'repo:a/b'], 'agent:atlas');
    await wake('wk-mine-1', 'agent:atlas');
    const log = output();
    const run = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', ...args, '--json'])).toBe(0);
      return lastJson(log);
    };
    const jobIds = (digest: Record<string, any>) =>
      (digest.jobs.jobs as { id: string }[]).map(row => row.id);
    expect(jobIds(await run(['--job', 'RQ-M-2']))).toEqual(['RQ-M-2']);
    expect(jobIds(await run(['--contains', 'RQ-M-1']))).toEqual(['RQ-M-1']);
    expect(jobIds(await run(['--key', 'queue:RQ-M-2']))).toEqual(['RQ-M-2']);
    expect(jobIds(await run(['--repo', 'a/b']))).toEqual(['RQ-M-1', 'RQ-M-2']);
    expect(jobIds(await run(['--repo', 'x/y']))).toEqual([]);
    expect(jobIds(await run(['--status', 'done']))).toEqual([]);
    expect(jobIds(await run(['--channel', 'ops']))).toEqual([]);
    expect(jobIds(await run(['--diverged']))).toEqual([]);
    // --from narrows the inbox slice to one sender; both items are nova's.
    expect((await run(['--from', 'agent:nova'])).inbox).toMatchObject({ matched: 2 });
    expect((await run(['--from', 'agent:atlas'])).inbox).toMatchObject({ matched: 0 });
    // --since/--before bound the envelope window on the same [since, before)
    // rule every bus read applies.
    expect((await run(['--since', String(NOW - 1)])).inbox).toMatchObject({ matched: 2 });
    expect((await run(['--before', String(NOW - 1)])).inbox).toMatchObject({ matched: 0 });
  });

  it('frames the digest as one bounded untrusted block under the shared markers', async () => {
    register('atlas');
    await announce('atlas', 'RQ-M-1', ['queue:RQ-M-1']);
    const log = output();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK DIGEST');
    expect(framed).toContain('RQ-M-1');
    expect(framed).toContain('END UNTRUSTED AGENT BUS WORK DIGEST');
    log.mockClear();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK DIGEST');
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and missing addressees as usage errors', async () => {
    const log = output();
    for (const args of [
      ['atlas', 'extra'], ['--since', 'not a time'], ['--before', 'not a time'],
      ['--priority', 'P9'], ['--result', 'bogus'], ['--status', 'bogus'],
      ['--provider', 'bogus'], ['--tier', 'bogus'], ['--key', 'not a key'],
      ['--repo', 'not a slug'], ['--channel', 'Bad Channel'], ['--topic', 'Bad Topic'],
      ['--from', 'has space'], ['--exclude-from', 'has space'], ['--with', 'has space'],
      ['--frame', 'gemini'], ['--unknown-flag'], ['--root', 'relative/path'],
      ['--json', '--json'], ['--diverged', '--diverged'],
    ]) {
      const before = log.mock.calls.length;
      expect(await cmdFleetWorkMine(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
      // A --json usage refusal answers the typed command envelope on
      // stdout; every other refusal stays stderr-only.
      if (args.includes('--json')) {
        expect(log.mock.calls.length).toBe(before + 1);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          schemaVersion: 1, command: 'work-mine', readOnly: true,
          error: { code: 'usage', fix: 'Run: phm fleet work-mine --help' } });
      } else {
        expect(log.mock.calls.length).toBe(before);
      }
    }
    // No operand and no PHM_AGENT_ID: the digest has no subject — and no
    // --json on argv, so the refusal stays stderr-only.
    const before = log.mock.calls.length;
    expect(await cmdFleetWorkMine(['--root', fleetRoot])).toBe(2);
    expect(log.mock.calls.length).toBe(before);
  });

  it('passes core-invalid filter values through as named invalid results', async () => {
    register('atlas');
    const log = output();
    // --job/--id/--in-reply-to/--body-kind/--thread/--contains are not
    // CLI-grammar flags on the agents bus read either: the core read names
    // the invalid dimension, never a silent empty digest.
    for (const [flag, reason] of [
      ['--job', 'invalid-job'], ['--id', 'invalid-id'], ['--in-reply-to', 'invalid-in-reply-to'],
      ['--body-kind', 'invalid-body-kind'], ['--thread', 'invalid-thread'], ['--contains', 'invalid-contains'],
    ] as const) {
      log.mockClear();
      const value = flag === '--contains' ? '   ' : 'has space';
      expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', flag, value, '--json']), flag).toBe(2);
      expect(lastJson(log)).toMatchObject({ status: 'invalid', reason });
    }
    // An agent ref outside the printable-label grammar is the same named
    // invalid result, never a usage error.
    log.mockClear();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'has space', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({ status: 'invalid', reason: 'invalid-agent' });
  });

  it('answers the same projection the agents bus read serves', async () => {
    register('atlas');
    register('nova');
    await announce('atlas', 'RQ-M-1', ['queue:RQ-M-1']);
    await announce('nova', 'RQ-M-2', ['queue:RQ-M-2'], 'agent:atlas');
    await wake('wk-parity', 'agent:atlas');
    const fleet = output();
    expect(await cmdFleetWorkMine(['--root', fleetRoot, 'atlas', '--json'])).toBe(0);
    const fleetWire = lastJson(fleet);
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['work', 'mine', 'atlas', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
  });
});
