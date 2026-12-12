import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetWaiting, explainFleetWaiting, type FleetWaitingReaders } from '../src/cli/fleet-waiting.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = Date.parse('2026-11-04T12:00:00Z');
const ready = (id: string, extra = 'src=leader') => `- READY ${id} pool=codex-personal repo=phantom ${extra} private prompt`;
const input = (queue = ready('RQ-A'), jobs = '', events = ''): FleetWaitingReaders => ({
  queue: vi.fn(async () => queue), jobs: vi.fn(async () => jobs),
  events: vi.fn(() => (async function* () { yield* events.split('\n'); })()),
});
const dirs: string[] = [];
/** Point the production readers at a scratch runs root for one call, then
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

describe('fleet waiting', () => {
  it('loads through the fleet registry', async () => {
    expect((await FLEET_SUBCOMMAND_LOADERS.waiting!()).cmdFleetWaiting).toBe(cmdFleetWaiting);
  });
  it('selects READY leader jobs, projects metadata and removes duplicates', () => {
    const queue = [ready('RQ-A'), ready('RQ-A'), ready('RQ-B', 'src=leaderish'), ready('RQ-C', 'src=other'),
      ready('RQ-D').replace('- READY', '- DONE'), ` ${ready('RQ-E')}`, '- READY RQ-F src=leader',
      '- READY RQ-G (pool=claude-api, repo=ashlrai/phantom, src=leader)'].join('\n');
    expect(explainFleetWaiting(queue, '', '', now)).toEqual([
      { id: 'RQ-A', pool: 'codex-personal', repo: 'phantom', ageSeconds: 'unknown' },
      { id: 'RQ-G', pool: 'claude-api', repo: 'ashlrai/phantom', ageSeconds: 'unknown' },
    ]);
  });
  it('drops exact ids with launch or precheck_skip, tolerating malformed ledger rows', () => {
    const queue = ['RQ-A', 'RQ-B', 'RQ-C', 'RQ-D'].map(id => ready(id)).join('\n');
    const jobs = ['broken', 'null', JSON.stringify({ event: 'launch', job: 'RQ-A' }),
      JSON.stringify({ event: 'precheck_skip', job_id: 'RQ-B' }),
      JSON.stringify({ event: 'launch', jobId: 'RQ-C-RETRY' }), JSON.stringify({ event: 'finish', job: 'RQ-D' })].join('\n');
    expect(explainFleetWaiting(queue, jobs, '', now).map(row => row.id)).toEqual(['RQ-C', 'RQ-D']);
  });
  it('retires READY rows for launches spelled in the alternate ledger dialect', () => {
    // jobs.jsonl is written by several producers in several dialects: the
    // event name may sit under type|kind and the job id under id, and a
    // non-string job field must fall through to the next id key. A launch
    // recorded any of those ways still means the job is not waiting.
    const queue = ['RQ-A', 'RQ-B', 'RQ-C', 'RQ-D', 'RQ-E'].map(id => ready(id)).join('\n');
    const jobs = [
      JSON.stringify({ type: 'launch', id: 'RQ-A' }),
      JSON.stringify({ kind: 'launch', jobId: 'RQ-B' }),
      JSON.stringify({ event: 'launch', job: 7, job_id: 'RQ-C' }),
      JSON.stringify({ event: 'launch', job: '', jobId: 'RQ-D' }),
      JSON.stringify({ event: 'finish', id: 'RQ-E' }),
    ].join('\n');
    expect(explainFleetWaiting(queue, jobs, '', now).map(row => row.id)).toEqual(['RQ-E']);
  });
  it('drops ids declined under the live skipped_empty+code spelling but keeps empty-gate declines waiting', () => {
    const queue = ['RQ-A', 'RQ-B', 'RQ-C'].map(id => ready(id)).join('\n');
    const jobs = [
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-A', code: 10, ts: '2026-11-04T11:00:00Z' }),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-B', reason: 'task_empty_repeat_24h', ts: '2026-11-04T11:00:00Z' }),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-C', code: 14, applied: false, ts: '2026-11-04T11:00:00Z' }),
    ].join('\n');
    expect(explainFleetWaiting(queue, jobs, '', now).map(row => row.id)).toEqual(['RQ-B', 'RQ-C']);
  });
  it('considers only the last 3000 metric lines', () => {
    const launch = JSON.stringify({ event: 'launch', job: 'RQ-A' });
    expect(explainFleetWaiting(ready('RQ-A'), [launch, ...Array<string>(3000).fill('{}')].join('\n') + '\n', '', now)).toHaveLength(1);
    expect(explainFleetWaiting(ready('RQ-A'), [...Array<string>(2999).fill('{}'), launch].join('\n'), '', now)).toEqual([]);
    expect(explainFleetWaiting(ready('RQ-A'), launch + '\n'.repeat(3001), '', now)).toHaveLength(1);
  });
  it('uses the first exact event match, with unknown for invalid or future dates', () => {
    const events = ['2026-11-04T11:00:00Z RQ-A-RETRY', '2026-11-04T11:58:00Z RQ-A',
      '2026-11-04T11:59:00Z RQ-A', 'undated RQ-B', '2026-11-04T11:00:00Z RQ-B',
      '2026-11-05T12:00:00Z RQ-C'].join('\n');
    expect(explainFleetWaiting(['RQ-A', 'RQ-B', 'RQ-C'].map(id => ready(id)).join('\n'), '', events, now)
      .map(row => row.ageSeconds)).toEqual([120, 'unknown', 'unknown']);
  });
  it('prints typed JSON and one plain line per waiting job without prompt text', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const readers = input(ready('RQ-A'), '', '2026-11-04T11:59:00Z RQ-A');
    expect(await cmdFleetWaiting(['--json'], readers, now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true,
      rows: [{ id: 'RQ-A', pool: 'codex-personal', repo: 'phantom', ageSeconds: 60 }] });
    output.mockClear();
    expect(await cmdFleetWaiting([], readers, now)).toBe(0);
    expect(output.mock.calls).toEqual([['RQ-A pool=codex-personal repo=phantom age=60s']]);
    output.mockClear();
    await cmdFleetWaiting([], input(), now);
    expect(output.mock.calls).toEqual([['RQ-A pool=codex-personal repo=phantom age=unknown']]);
    output.mockClear();
    // An empty report still prints its own "nothing" line in text mode —
    // the same explicit empty state every sibling fleet read carries —
    // while --json keeps the typed {rows: []} envelope.
    expect(await cmdFleetWaiting([], input(''), now)).toBe(0);
    expect(output.mock.calls).toEqual([['No READY leader jobs waiting.']]);
    output.mockClear();
    expect(await cmdFleetWaiting(['--json'], input(''), now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true, rows: [] });
  });
  it('reports read failures without echoing their contents', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const key of ['queue', 'jobs', 'events'] as const) {
      const readers = input();
      if (key === 'events') readers.events = () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('private contents')) }) });
      else readers[key] = async () => { throw new Error('private contents'); };
      expect(await cmdFleetWaiting(['--json'], readers, now)).toBe(2);
      expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true, error: 'Waiting-job evidence is unreadable.' });
    }
  });
  it('folds streamed dispatch-events lines, never buffering the log whole', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // The events reader yields lines lazily: the same first-mention stamps the
    // string form builds, consumed one line at a time so the append-only log
    // stays flat in memory however large it grows.
    const events = ['2026-11-04T11:00:00Z RQ-A-RETRY', '2026-11-04T11:58:00Z RQ-A',
      'undated RQ-B', '2026-11-04T11:00:00Z RQ-B'].join('\n');
    const readers: FleetWaitingReaders = {
      queue: async () => [ready('RQ-A'), ready('RQ-B')].join('\n'),
      jobs: async () => '',
      events: () => (async function* () { yield* events.split('\n'); })(),
    };
    expect(await cmdFleetWaiting(['--json'], readers, now)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true,
      rows: [
        { id: 'RQ-A', pool: 'codex-personal', repo: 'phantom', ageSeconds: 120 },
        { id: 'RQ-B', pool: 'codex-personal', repo: 'phantom', ageSeconds: 'unknown' },
      ] });
  });
  it('reads the runs root ASHLR_RUNS_DIR names, like the sibling fleet reads', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-waiting-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'router-queue.md'), `${ready('RQ-A')}\n`);
    await writeFile(join(dir, 'dispatch-events.log'), '2026-11-04T11:59:00Z RQ-A\n');
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // No injected readers: the production `readers` resolve the runs root at
    // call time, so this exercises the real file reads under ASHLR_RUNS_DIR —
    // including the absent metrics/jobs.jsonl, which reads as no recorded
    // launches rather than failing the report.
    await withRunsDir(dir, async () => {
      expect(await cmdFleetWaiting(['--json'], undefined, now)).toBe(0);
    });
    expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true,
      rows: [{ id: 'RQ-A', pool: 'codex-personal', repo: 'phantom', ageSeconds: 60 }] });
  });
  it('reports an empty list when the runs root holds no evidence files yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-waiting-'));
    dirs.push(dir);
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await withRunsDir(dir, async () => {
      expect(await cmdFleetWaiting(['--json'], undefined, now)).toBe(0);
      expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true, rows: [] });
      output.mockClear();
      expect(await cmdFleetWaiting([], undefined, now)).toBe(0);
      expect(output.mock.calls).toEqual([['No READY leader jobs waiting.']]);
    });
  });
  it('lists READY rows with unknown age when only the queue file exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-waiting-'));
    dirs.push(dir);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'router-queue.md'), `${ready('RQ-A')}\n`);
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await withRunsDir(dir, async () => {
      expect(await cmdFleetWaiting(['--json'], undefined, now)).toBe(0);
    });
    // Absent jobs.jsonl excludes nothing; absent dispatch-events.log leaves
    // the age unknown — each missing file degrades its own evidence only.
    expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true,
      rows: [{ id: 'RQ-A', pool: 'codex-personal', repo: 'phantom', ageSeconds: 'unknown' }] });
  });
  it('still reports unreadable when an evidence path is not a readable file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-waiting-'));
    dirs.push(dir);
    // A directory where router-queue.md belongs exists but cannot be read as
    // a file — absent is empty, present-but-unreadable is still an error.
    await mkdir(join(dir, 'queue', 'router-queue.md'), { recursive: true });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await withRunsDir(dir, async () => {
      expect(await cmdFleetWaiting(['--json'], undefined, now)).toBe(2);
    });
    expect(JSON.parse(String(output.mock.calls.at(-1)![0]))).toEqual({ schema: 'fleet.waiting.v1', readOnly: true, error: 'Waiting-job evidence is unreadable.' });
  });
  it('handles help and invalid flags before reading', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const readers = input();
    expect(await cmdFleetWaiting(['--help'], readers)).toBe(0);
    expect(await cmdFleetWaiting(['-h'], readers)).toBe(0);
    expect(await cmdFleetWaiting(['--json', '--json'], readers)).toBe(2);
    expect(await cmdFleetWaiting(['--apply'], readers)).toBe(2);
    expect(readers.queue).not.toHaveBeenCalled();
  });
  it('answers a --json usage failure with the typed envelope, not bare stderr', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const readers = input();
    expect(await cmdFleetWaiting(['--apply', '--json'], readers)).toBe(2);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.waiting.v1', readOnly: true, error: 'Usage: ashlr fleet waiting [--json]',
    });
    expect(err).toHaveBeenCalledOnce();
    output.mockClear();
    expect(await cmdFleetWaiting(['--json', '--json'], readers)).toBe(2);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.waiting.v1', readOnly: true });
    expect(readers.queue).not.toHaveBeenCalled();
  });
});
