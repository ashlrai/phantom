import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetRunning, parseTs, readJobsLedger, runningJobs } from '../src/cli/fleet-running.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const fixture = 'test/fixtures/fleet-running/jobs.jsonl';
const now = Date.parse('2026-11-03T12:00:00Z');
const dirs: string[] = [];
/** Point the production reader at a scratch runs root for one call, then
 *  restore whatever ASHLR_RUNS_DIR the ambient environment carried. */
async function withRunsDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.ASHLR_RUNS_DIR;
  process.env.ASHLR_RUNS_DIR = dir;
  try { return await fn(); }
  finally {
    if (prev === undefined) delete process.env.ASHLR_RUNS_DIR;
    else process.env.ASHLR_RUNS_DIR = prev;
  }
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('lists unfinished launches from the last 6 hours, sorted by lane then age', async () => {
  const report = runningJobs(await readFile(fixture, 'utf8'), now);
  expect(report.by_lane).toEqual({ claude: 2, codex: 2 });
  expect(report.jobs.map(j => [j.job, j.lane, j.minutes])).toEqual([
    ['redo', 'claude', 40], ['b1', 'claude', 10], ['a1', 'codex', 60], ['a2', 'codex', 30],
  ]);
  expect(report.jobs[3]).toMatchObject({ model: 'gpt-x', repo: 'hub', tier: 'fix' });
});

it('accepts -0500 style offsets', () => {
  expect(parseTs('2026-11-03T06:00:00-0500')).toBe(Date.parse('2026-11-03T11:00:00Z'));
  expect(parseTs('2026-11-03 06:00:00+0530')).toBe(Date.parse('2026-11-03T00:30:00Z'));
  expect(parseTs('nope')).toBeNaN();
});

it('only reads the last 3000 lines', () => {
  const filler = Array.from({ length: 3000 }, (_, i) => `{"job":"x${i}","event":"finish","ts":"2026-11-03T11:00:00Z"}`);
  const first = '{"job":"early","event":"launch","ts":"2026-11-03T11:00:00Z","lane":"l"}';
  expect(runningJobs([first, ...filler].join('\n'), now).total).toBe(0);
  expect(runningJobs([...filler.slice(1), first].join('\n'), now).total).toBe(1);
});

it('prints the count line first, supports --json, errors and is registered', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = () => readFile(fixture, 'utf8');
  expect(await cmdFleetRunning([], read, () => now)).toBe(0);
  expect((log.mock.calls[0]![0] as string).split('\n')[0]).toBe('Running now: 4 (claude=2 codex=2)');
  expect(await cmdFleetRunning(['--json'], read, () => now)).toBe(0);
  expect(JSON.parse(log.mock.calls[1]![0] as string)).toMatchObject({ schema: 'fleet.running.v1', total: 4 });
  expect(await cmdFleetRunning([], async () => { throw new Error('x'); })).toBe(1);
  expect(await cmdFleetRunning(['--bad'])).toBe(2);
  expect(err).toHaveBeenCalled();
  // A --json usage failure answers with the typed report envelope on stdout,
  // keeping the usage text on stderr — --json can sit after the bad flag.
  expect(await cmdFleetRunning(['--bad', '--json'], read, () => now)).toBe(2);
  expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toEqual({
    schema: 'fleet.running.v1', readOnly: true, error: 'Usage: phm fleet running [--json]',
  });
  expect(typeof (await FLEET_SUBCOMMAND_LOADERS['running']!()).cmdFleetRunning).toBe('function');
});

it('answers ledger failures with a degraded report — unknown stays null, never 0', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const boom = async () => { throw new Error('x'); };
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const missing = async () => { throw enoent; };
  // --json: a parseable degraded report on stdout, the error on stderr, exit 1.
  expect(await cmdFleetRunning(['--json'], boom, () => now)).toBe(1);
  expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toEqual({
    schema: 'fleet.running.v1', sourceState: 'degraded', by_lane: {}, total: null, jobs: [],
  });
  expect(await cmdFleetRunning(['--json'], missing, () => now)).toBe(1);
  expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ sourceState: 'missing', total: null });
  // Text mode names the unknown instead of printing nothing.
  expect(await cmdFleetRunning([], boom, () => now)).toBe(1);
  expect(log).toHaveBeenCalledWith('Running now: unknown (jobs ledger unreadable)');
  expect(await cmdFleetRunning([], missing, () => now)).toBe(1);
  expect(log).toHaveBeenCalledWith('Running now: unknown (jobs ledger missing)');
  expect(err).toHaveBeenCalledWith('error: unable to read jobs ledger');
});

it('reads the runs root ASHLR_RUNS_DIR names, like the sibling fleet reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-running-'));
  dirs.push(dir);
  await mkdir(join(dir, 'metrics'), { recursive: true });
  await writeFile(join(dir, 'metrics', 'jobs.jsonl'), await readFile(fixture, 'utf8'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  // The production readJobsLedger — no injected reader — must fold the
  // relocated ledger: before the fix it probed only ~/.ashlr-runs and
  // reported the scratch fleet's jobs as missing.
  await withRunsDir(dir, async () => {
    expect(await cmdFleetRunning(['--json'], readJobsLedger, () => now)).toBe(0);
  });
  expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({
    schema: 'fleet.running.v1', sourceState: 'healthy', total: 4, by_lane: { claude: 2, codex: 2 },
  });
});

it('uses event timestamps, ignores future events, and does not reuse stale launch metadata', () => {
  const ledger = [
    { job: 'a', event: 'finish', ts: '2026-11-03T11:45:00Z' },
    { job: 'a', event: 'launch', ts: '2026-11-03T11:00:00Z', lane: 'old' },
    { job: 'b', event: 'finish', ts: '2026-11-03T13:00:00Z' },
    { job: 'b', event: 'launch', ts: '2026-11-03T11:30:00Z', lane: 'current' },
    { job: 'b', event: 'launch', ts: '2026-11-03T10:00:00Z', lane: 'stale' },
    { job: 'c', event: 'launch', ts: '2026-11-03T05:00:00Z', lane: 'stale' },
  ].map(row => JSON.stringify(row)).join('\n');
  expect(runningJobs(ledger, now)).toMatchObject({ total: 1, by_lane: { current: 1 }, jobs: [{ job: 'b', lane: 'current' }] });
});
