import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdFleetReplay } from '../src/cli/fleet-replay.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import {
  appendJobClockRecords, deriveJobClocks, formatClockMs, JOB_CLOCKS_SCHEMA, MAX_CLOCK_LINE_BYTES,
  mergeJobClockRecords, parseJobClockRecord, quantile, readJobClockRecords, replayText, summarizeJobClocks,
  type JobClockRecord,
} from '../src/core/fleet/job-clocks.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> { const d = await mkdtemp(join(tmpdir(), 'phantom-job-clocks-')); dirs.push(d); return d; }

const t = (s: number) => new Date(Date.UTC(2026, 11, 17, 12, 0, s)).toISOString();
const row = (job: string, event: string, s: number, extra: Record<string, unknown> = {}) => JSON.stringify({ job, event, ts: t(s), ...extra });

const fullJob = [
  row('j1', 'enqueue', 0), row('j1', 'launch', 10), row('j1', 'checkout_complete', 15), row('j1', 'first_token', 17),
  row('j1', 'finish', 47), row('j1', 'publish', 50), row('j1', 'ci_start', 52), row('j1', 'ci_complete', 110),
  JSON.stringify({ jobId: 'j1', outcome: 'MERGED', mergedAt: t(130), ts: t(500) }), row('j1', 'installed', 200),
].join('\n');

describe('deriveJobClocks', () => {
  it('measures all six clocks and both totals for a complete job', () => {
    const [r] = deriveJobClocks(fullJob);
    expect(r).toMatchObject({
      schema: JOB_CLOCKS_SCHEMA, job: 'j1',
      clocks: { queue_wait: 10_000, lane_start: 5_000, first_token: 2_000, tool_dispatch: 30_000, verify: 60_000, merge: 20_000 },
      totals: { pr_to_merged: 80_000, end_to_end: 150_000 },
    });
  });

  it('leaves missing or reversed boundaries null instead of guessing', () => {
    const [r] = deriveJobClocks([row('j2', 'launch', 30), row('j2', 'finish', 20), row('j2', 'queued', 5)].join('\n'));
    expect(r!.clocks).toEqual({ queue_wait: 25_000, lane_start: null, first_token: null, tool_dispatch: null, verify: null, merge: null });
    expect(r!.totals).toEqual({ pr_to_merged: null, end_to_end: null });
  });

  it('falls back to launch as lane-ready when checkout_complete is absent', () => {
    const [r] = deriveJobClocks([row('j3', 'launch', 0), row('j3', 'finish', 9)].join('\n'));
    expect(r!.clocks.tool_dispatch).toBe(9_000);
  });

  it('skips malformed, oversized, idless, closed-only and unknown rows', () => {
    const text = ['not json', '[1,2]', JSON.stringify({ event: 'launch', ts: t(1) }), row('x'.repeat(300), 'launch', 1),
      JSON.stringify({ job: 'c', outcome: 'CLOSED', ts: t(3) }), row('u', 'heartbeat', 4), '{"job":"big","pad":"' + 'a'.repeat(MAX_CLOCK_LINE_BYTES * 17) + '"}'].join('\n');
    expect(deriveJobClocks(text)).toEqual([]);
  });

  it('keeps the first start stamp and the last retry finish', () => {
    const [r] = deriveJobClocks([row('j4', 'launch', 0), row('j4', 'launch', 5), row('j4', 'finish', 10), row('j4', 'finish', 20)].join('\n'));
    expect(r!.clocks.tool_dispatch).toBe(20_000);
  });
});

describe('records on disk', () => {
  const rec = (job: string, ms: number, last = ms): JobClockRecord => ({
    schema: JOB_CLOCKS_SCHEMA, job, last_ms: last,
    clocks: { queue_wait: ms, lane_start: null, first_token: null, tool_dispatch: null, verify: null, merge: null },
    totals: { pr_to_merged: null, end_to_end: null },
  });

  it('round-trips appended records with 0600 mode and skips bad lines', async () => {
    const d = await tmp();
    const path = join(d, 'nested', 'job-clocks.jsonl');
    expect(await appendJobClockRecords(path, [rec('a', 1), rec('b', 2)])).toBe(2);
    await writeFile(path, (await readFile(path, 'utf8')) + 'garbage\n{"schema":"other"}\n' + JSON.stringify({ ...rec('c', 3), job: 'c', pad: 'x'.repeat(MAX_CLOCK_LINE_BYTES) }) + '\n');
    const read = await readJobClockRecords(path);
    expect(read!.records.map(r => r.job)).toEqual(['a', 'b']);
    expect(read!.skipped).toBe(3);
    if (process.platform !== 'win32') expect((await lstat(path)).mode & 0o777).toBe(0o600);
  });

  it('reads only a bounded tail and reports truncation', async () => {
    const d = await tmp();
    const path = join(d, 'job-clocks.jsonl');
    await appendJobClockRecords(path, Array.from({ length: 50 }, (_, i) => rec('job' + i, i)));
    const read = await readJobClockRecords(path, 600);
    expect(read!.truncated).toBe(true);
    expect(read!.records.length).toBeGreaterThan(0);
    expect(read!.records.length).toBeLessThan(50);
    expect(read!.records.at(-1)!.job).toBe('job49');
  });

  it('returns null for a missing file and refuses invalid records on write', async () => {
    const d = await tmp();
    expect(await readJobClockRecords(join(d, 'missing.jsonl'))).toBeNull();
    expect(await appendJobClockRecords(join(d, 'x.jsonl'), [{ ...rec('a', 1), clocks: { ...rec('a', 1).clocks, merge: -5 } }])).toBe(0);
    expect(parseJobClockRecord({ ...rec('a', 1), schema: 'nope' })).toBeNull();
    expect(parseJobClockRecord({ ...rec('a', 1), totals: {} })).toBeNull();
  });

  it('lets recorded rows win over derived rows for the same job', () => {
    expect(mergeJobClockRecords([rec('a', 9, 1)], [rec('a', 1, 1), rec('b', 2, 2)]).map(r => [r.job, r.clocks.queue_wait])).toEqual([['a', 9], ['b', 2]]);
  });
});

describe('summary', () => {
  it('computes nearest-rank p50/p95 and names the slowest stage', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(quantile([], 0.5)).toBeNull();
    const records = deriveJobClocks(fullJob + '\n' + [row('k', 'queued', 0), row('k', 'launch', 100)].join('\n'));
    const s = summarizeJobClocks(records);
    const queue = s.stages.find(x => x.stage === 'queue_wait')!;
    expect(queue).toMatchObject({ jobs: 2, p50_ms: 10_000, p95_ms: 100_000, max_ms: 100_000 });
    expect(s.slowest).toEqual({ stage: 'verify', p50_ms: 60_000 });
    const text = replayText(s);
    expect(text).toContain('Fleet replay: 2 jobs');
    expect(text).toContain('Slowest stage: verify (p50 1m 00s)');
    expect(text).not.toContain('\u001b[');
  });

  it('formats durations', () => {
    expect([formatClockMs(null), formatClockMs(850), formatClockMs(12_300), formatClockMs(245_000), formatClockMs(7_380_000)])
      .toEqual(['-', '850ms', '12.3s', '4m 05s', '2h 03m']);
    expect(replayText(summarizeJobClocks([]))).toContain('no measured jobs');
  });
});

describe('phm fleet replay', () => {
  it('is registered and prints usage', async () => {
    expect(typeof (await FLEET_SUBCOMMAND_LOADERS['replay']!()).cmdFleetReplay).toBe('function');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetReplay(['--help'])).toBe(0);
    expect(String(log.mock.calls[0]![0])).toMatch(/^Usage: phm fleet replay/);
  });

  it('rejects unknown, repeated and malformed flags', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [['--bogus'], ['--json', '--json'], ['--limit', '0'], ['--jobs']]) expect(await cmdFleetReplay(args)).toBe(2);
  });

  it('prints JSON, applies --limit, records once and reads $ASHLR_RUNS_DIR', async () => {
    const runs = await tmp();
    vi.stubEnv('ASHLR_RUNS_DIR', runs);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), fullJob + '\n' + [row('k', 'queued', 900), row('k', 'launch', 1000)].join('\n') + '\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetReplay(['--json', '--record'])).toBe(0);
    const first = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(first).toMatchObject({ schema: 'fleet.replay.v1', jobs: 2, known: true, recorded: 2, slowest: { stage: 'verify' } });
    expect(await cmdFleetReplay(['--json', '--record', '--limit', '1'])).toBe(0);
    const second = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(second).toMatchObject({ jobs: 1, recorded: 0 });
    expect((await readFile(join(runs, 'metrics', 'job-clocks.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2);
    expect(await cmdFleetReplay([])).toBe(0);
    expect(String(log.mock.calls.at(-1)![0])).toContain('Slowest stage:');
  });

  it('reports an unreadable ledger honestly with exit 1', async () => {
    const d = await tmp();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetReplay(['--jobs', join(d, 'none.jsonl'), '--clocks', join(d, 'none2.jsonl'), '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.replay.v1', known: false, jobs: 0 });
  });
});
