import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetJobLatency, jobLatency } from '../src/cli/fleet-job-latency.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { cmdPulse } from '../src/cli/pulse.js';
import { mergeQueueLatency } from '../src/core/fleet/job-latency.js';
import { defaultGitRunner } from '../src/core/verse/git-ops.js';

const fixture = 'test/fixtures/job-latency/jobs.jsonl';
const gitFixture = 'test/fixtures/job-latency/git-observations.jsonl';
afterEach(() => vi.restoreAllMocks());

it.each([undefined, '   ', 'configured'])('reads local Git observations with ASHLR_RUNS_DIR %j', async (runsSetting) => {
  const cwd = await mkdtemp(join(tmpdir(), 'phantom-git-observations-'));
  const wt = join(cwd, 'wt');
  const git = async (...args: string[]) => (await defaultGitRunner('git', args, { cwd })).code;
  const home = await mkdtemp(join(tmpdir(), 'phantom-git-observations-home-'));
  const defaultRuns = join(home, '.ashlr-runs');
  const configuredRuns = join(home, 'fleet-runs');
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_RUNS_DIR', runsSetting === 'configured' ? configuredRuns : runsSetting);
  try {
    expect(await git('init', '-q')).toBe(0);
    expect(await git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'initial')).toBe(0);
    expect(await git('worktree', 'add', '--detach', wt)).toBe(0);
    expect(await git('worktree', 'remove', wt)).toBe(0);
    expect(await git('fetch', '.', 'HEAD')).toBe(0);
    expect(await git('push', '.', 'HEAD:refs/heads/observed')).toBe(0);
    await writeFile(join(cwd, '.git', 'index.lock'), '');
    expect(await git('add', '.')).not.toBe(0);
    const runsDir = runsSetting === 'configured' ? configuredRuns : defaultRuns;
    await access(join(runsDir, 'metrics', 'jobs.jsonl'));
    if (runsSetting === 'configured') await expect(access(defaultRuns)).rejects.toMatchObject({ code: 'ENOENT' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetJobLatency(['--json'])).toBe(0);
    const report: ReturnType<typeof jobLatency> = JSON.parse(log.mock.calls[0]![0] as string);
    expect(report.git_contention?.machines?.[0]?.lanes[0]?.operations).toMatchObject([
      { operation: 'index.lock', failures: { samples: 1, total: 1 } },
      { operation: 'worktree_add', timed_samples: 1, p90_ms: expect.any(Number) },
      { operation: 'worktree_remove', timed_samples: 1, p90_ms: expect.any(Number) },
      { operation: 'fetch', timed_samples: 1, retries: { samples: 1, total: 0 } },
      { operation: 'push', timed_samples: 1, retries: { samples: 1, total: 0 } },
    ]);
    expect(await cmdPulse(['merge-latency', '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ schema: 'pulse.merge-latency.v1', known: true });
    expect(await cmdFleetJobLatency(['--jobs', fixture, '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ jobs: 3 });
  } finally {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
}, 15000);

it('ranks measured phases and excludes ambiguous and missing boundaries', async () => {
  const report = jobLatency(`${await readFile(fixture, 'utf8')}\ninvalid\n`);
  expect(report).toMatchObject({ jobs: 3, ignored_events: 1 });
  expect(report.top_wastes.map(x => [x.phase, x.total_seconds, x.measured_jobs, x.missing_jobs])).toEqual([
    ['worker', 150, 2, 1], ['merge', 50, 1, 2], ['ci', 40, 1, 2],
    ['queue_wait', 30, 2, 1], ['model', 30, 1, 2], ['publish_wait', 30, 1, 2], ['checkout', 20, 1, 2],
  ]);
  expect(report.top_wastes.every(x => x.fix_line.length > 0)).toBe(true);
  expect(jobLatency('{"job":"a","event":"launch","ts":"2026-01-01T00:00:02Z"}\n{"job":"a","event":"queued","ts":"2026-01-01T00:00:03Z"}').top_wastes).toEqual([]);
});

it('reads the production ledger dialects: enqueue arrival, PUBLISHED/published publish, reconciler MERGED', () => {
  const rows = [
    // dispatchd's queue-arrival stamp is `enqueue`; the publish producer's
    // claim is an outcome/state PUBLISHED row; the reconciler appends MERGED.
    { job: 'RQ-A', event: 'enqueue', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-A', event: 'launch', ts: '2026-01-01T00:00:10Z' },
    { job: 'RQ-A', event: 'finish', ts: '2026-01-01T00:01:00Z' },
    { jobId: 'RQ-A', prUrl: 'https://github.com/x/y/pull/1', outcome: 'PUBLISHED', ts: '2026-01-01T00:01:30Z' },
    // The reconciler copies the publish row and only swaps the outcome: this
    // is merge evidence, never a second publish boundary.
    { event: 'publish', jobId: 'RQ-A', prUrl: 'https://github.com/x/y/pull/1', outcome: 'MERGED', ts: '2026-01-01T00:04:00Z', mergedAt: '2026-01-01T00:04:00Z' },
    // `published` is the publish spelling visit-sync and dispatchd normalize.
    { job: 'RQ-B', event: 'enqueue', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-B', event: 'launch', ts: '2026-01-01T00:00:05Z' },
    { job: 'RQ-B', event: 'finish', ts: '2026-01-01T00:00:50Z' },
    { job: 'RQ-B', event: 'published', url: 'https://github.com/x/y/pull/2', ts: '2026-01-01T00:01:00Z' },
    // A closed-PR reconciler row is close evidence, never a second publish.
    { event: 'publish', jobId: 'RQ-B', prUrl: 'https://github.com/x/y/pull/2', outcome: 'CLOSED', ts: '2026-01-01T00:02:00Z', closedAt: '2026-01-01T00:02:00Z' },
  ];
  const text = rows.map(row => JSON.stringify(row)).join('\n');
  const report = jobLatency(text);
  const phase = (name: string) => report.phases.find(p => p.phase === name)!;
  expect(phase('queue_wait')).toMatchObject({ total_seconds: 15, measured_jobs: 2, missing_jobs: 0 });
  expect(phase('worker')).toMatchObject({ total_seconds: 95, measured_jobs: 2, missing_jobs: 0 });
  expect(phase('publish_wait')).toMatchObject({ total_seconds: 40, measured_jobs: 2, missing_jobs: 0 });
  // publish→merged is measurable even though no ci_start/ci_complete exists.
  const merge = mergeQueueLatency(text);
  expect(merge.phases.find(p => p.phase === 'open_to_merge')).toMatchObject({ total_seconds: 150, measured_jobs: 1, missing_jobs: 1 });
});

it('excludes non-execution receipts without losing recorded timings for the same job', () => {
  const rows = [
    { job: 'RQ-SKIPPED', event: 'outcome', state: 'DONE-NOOP', launched: false, ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-A', event: 'launch', ts: '2026-01-01T00:00:10Z' },
    { job: 'RQ-A', event: 'finish', ts: '2026-01-01T00:00:20Z' },
    { job: 'RQ-A', event: 'publish', ts: '2026-01-01T00:00:30Z' },
    { job: 'RQ-A', event: 'claim', launched: false, ts: '2026-01-01T00:00:40Z' },
    { job: 'RQ-A', event: 'merged', ts: '2026-01-01T00:00:50Z' },
  ];
  const ledger = rows.map(row => JSON.stringify(row)).join('\n');
  const jobs = jobLatency(ledger);
  const merges = mergeQueueLatency(ledger);
  for (const report of [jobs, merges]) expect(report).toMatchObject({ jobs: 1, ignored_events: 0 });
  expect(jobs.phases.find(p => p.phase === 'worker'))
    .toMatchObject({ total_seconds: 10, measured_jobs: 1, missing_jobs: 0 });
  expect(merges.phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: 20, measured_jobs: 1, missing_jobs: 0 });
});

it('uses terminal verdicts even when earlier fields carry publish or unknown states', () => {
  const text = [
    { job: 'RQ-M', event: 'publish', ts: '2026-01-01T00:01:00Z' },
    { job: 'RQ-M', event: 'publish', state: 'PUBLISHED', status: 'MERGED', mergedAt: '2026-01-01T00:03:00Z' },
    { job: 'RQ-C', event: 'finish', ts: '2026-01-01T00:01:00Z' },
    { job: 'RQ-C', outcome: 'unknown', status: 'PUBLISHED', ts: '2026-01-01T00:02:00Z' },
    { job: 'RQ-C', event: 'publish', outcome: 'unknown', status: 'CLOSED', closedAt: '2026-01-01T00:04:00Z' },
  ].map(row => JSON.stringify(row)).join('\n');
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: 120, measured_jobs: 1, missing_jobs: 1 });
  expect(jobLatency(text).phases.find(p => p.phase === 'publish_wait'))
    .toMatchObject({ total_seconds: 60, measured_jobs: 1, missing_jobs: 1 });
});

it('keeps conflicting publish dialects ambiguous rather than picking one', () => {
  const text = [
    { job: 'RQ-C', event: 'enqueue', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-C', event: 'launch', ts: '2026-01-01T00:00:10Z' },
    { job: 'RQ-C', event: 'finish', ts: '2026-01-01T00:01:00Z' },
    { job: 'RQ-C', event: 'publish', url: 'https://github.com/x/y/pull/3', ts: '2026-01-01T00:01:20Z' },
    { jobId: 'RQ-C', prUrl: 'https://github.com/x/y/pull/3', outcome: 'PUBLISHED', ts: '2026-01-01T00:01:40Z' },
  ].map(row => JSON.stringify(row)).join('\n');
  const report = jobLatency(text);
  expect(report.phases.find(p => p.phase === 'publish_wait')).toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('measures job attempts without counting batch sessions or node-pool telemetry', () => {
  const rows = [
    { job: 'RQ-BATCH-1', event: 'launch', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-BATCH-1', event: 'finish', ts: '2026-01-01T00:10:00Z' },
    { job: 'RQ-MEMBER', batch: 'RQ-BATCH-1', event: 'publish', ts: '2026-01-01T00:02:00Z' },
    { job: 'RQ-MEMBER', outcome: 'MERGED', mergedAt: '2026-01-01T00:03:00Z' },
    { schema: 'fleet.session-pool.v1', job: 'session:1', event: 'launch', ts: '2026-01-01T00:00:00Z' },
    { schema: 'fleet.session-pool.v1', job: 'session:1', event: 'finish', ts: '2026-01-01T00:05:00Z' },
    { schema: 'phm-node-runner.v1', job: 'node:1', event: 'launch', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-SOLO', event: 'launch', ts: '2026-01-01T00:00:00Z' },
    { job: 'RQ-SOLO', event: 'finish', ts: '2026-01-01T00:01:00Z' },
  ];
  const text = rows.map(row => JSON.stringify(row)).join('\n');
  const report = jobLatency(text);
  expect(report).toMatchObject({ jobs: 2, ignored_events: 0 });
  expect(report.phases.find(p => p.phase === 'worker')).toMatchObject({ total_seconds: 60, measured_jobs: 1, missing_jobs: 1 });
  const merge = mergeQueueLatency(text);
  expect(merge).toMatchObject({ jobs: 2, ignored_events: 0 });
  expect(merge.phases.find(p => p.phase === 'open_to_merge')).toMatchObject({ total_seconds: 60, measured_jobs: 1, missing_jobs: 1 });
});

it('supports JSON, reports read errors, and is registered', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetJobLatency(['--jobs', fixture, '--json'])).toBe(0);
  expect(JSON.parse(log.mock.calls[0]![0] as string).schema).toBe('fleet.job-latency.v1');
  // An unreadable ledger still prints the honest known:false report — the same
  // contract pulse merge-latency keeps — in text and --json mode, exit 1.
  expect(await cmdFleetJobLatency(['--jobs', '/missing'])).toBe(1);
  const textReport = JSON.parse(log.mock.calls.at(-1)![0] as string);
  expect(textReport).toMatchObject({ schema: 'fleet.job-latency.v1', known: false, jobs: null });
  expect(await cmdFleetJobLatency(['--jobs', '/missing', '--json'])).toBe(1);
  const jsonReport = JSON.parse(log.mock.calls.at(-1)![0] as string);
  expect(jsonReport).toMatchObject({ schema: 'fleet.job-latency.v1', known: false, jobs: null, ignored_events: null });
  expect(jsonReport.phases.every((p: { total_seconds: unknown }) => p.total_seconds === null)).toBe(true);
  expect(jsonReport.git_contention).toEqual({
    checkout_p90_ms: null, checkout_measured_jobs: null, recovery_measured_jobs: null,
    manual_recoveries_per_100_observed_jobs: null, slow_fetch_ms: 5000, repositories: null, machines: null,
  });
  expect(await cmdFleetJobLatency(['--json', '--json'])).toBe(2);
  expect(typeof (await FLEET_SUBCOMMAND_LOADERS['job-latency']!()).cmdFleetJobLatency).toBe('function');
});

it('reports measured local Git operations and exact cross-lane overlaps only', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetJobLatency(['--jobs', gitFixture, '--json'])).toBe(0);
  const report: ReturnType<typeof jobLatency> = JSON.parse(log.mock.calls[0]![0] as string);
  expect(report).toMatchObject({ jobs: 3, ignored_events: 0, git_contention: {
    checkout_p90_ms: 4000, checkout_measured_jobs: 3, recovery_measured_jobs: 2, manual_recoveries_per_100_observed_jobs: 50,
  } });
  const op = (machine: string, lane: string, operation: string) => report.git_contention?.machines
    ?.find(m => m.machine === machine)?.lanes.find(l => l.lane === lane)?.operations.find(o => o.operation === operation);
  expect(op('mac-a', 'work', 'index.lock')).toMatchObject({ timed_samples: 2, p90_ms: 110, failures: { samples: 2, total: 1 } });
  expect(op('mac-a', 'work', 'worktree_add')).toMatchObject({ timed_samples: 1, p90_ms: 325 });
  expect(op('mac-a', 'work', 'worktree_remove')).toMatchObject({ timed_samples: 1, p90_ms: 100 });
  expect(op('mac-a', 'work', 'fetch')).toMatchObject({ p90_ms: 1000, retries: { samples: 2, total: 2 }, concurrent_retries: { samples: 2, total: 2 } });
  expect(op('mac-a', 'fast', 'push')).toMatchObject({ retries: { samples: 2, total: 5 }, concurrent_retries: { samples: 1, total: 1 } });
  expect(op('mac-b', 'mid', 'fetch')).toMatchObject({ retries: { samples: 1, total: 0 }, concurrent_retries: { samples: null, total: null } });
  expect(op('mac-b', 'mid', 'worktree_remove')).toMatchObject({ timed_samples: null, p90_ms: null });
  expect(jobLatency(await readFile(fixture, 'utf8')).git_contention).toMatchObject({ machines: null, recovery_measured_jobs: null });
  expect(mergeQueueLatency(await readFile(gitFixture, 'utf8'))).not.toHaveProperty('git_contention');
});

const event = (event: string, ts: string | null) => ({ job: 'attempt-1', event, ts });
it('counts dated Git-operation replays once even when JSON serialization changes', async () => {
  const lockFailure = JSON.stringify({ event: 'git_operation', machine: 'mac-a', lane: 'work',
    operation: 'index.lock', ts: '2026-01-01T00:00:01Z', elapsed_ms: 110, failed: true });
  const original = [(await readFile(gitFixture, 'utf8')).trimEnd(), lockFailure].join('\n');
  const datedReceipts = original.split('\n').filter(line => line.includes('"git_operation"') && line.includes('"ts"'));
  expect(datedReceipts).toHaveLength(6);

  const reordered = datedReceipts.map(line =>
    JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse())));
  const replayed = [original, ...datedReceipts.map(line => `  ${line}  `), ...reordered].join('\n');
  expect(jobLatency(replayed)).toEqual(jobLatency(original));

  const reformatted = datedReceipts.map(line =>
    JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(line)).reverse()), null, 1)
      .replace(/\n/g, ' '));
  expect(jobLatency([original, ...reformatted].join('\n'))).toEqual(jobLatency(original));
});

it('preserves repeated Git-operation measurements without a timestamp', () => {
  const receipt = JSON.stringify({ event: 'git_operation', machine: 'mac-a', lane: 'work',
    operation: 'fetch', elapsed_ms: 900, retries: 2 });
  const operations = jobLatency([receipt, receipt].join('\n')).git_contention?.machines?.[0]?.lanes[0]?.operations;
  expect(operations?.find(op => op.operation === 'fetch')).toMatchObject({
    timed_samples: 2, retries: { samples: 2, total: 4 }, concurrent_retries: { samples: null, total: null },
  });
});

const start = '2026-01-01T00:00:00Z', end = '2026-01-01T00:01:00Z';
it('excludes no-launch receipts from both latency reports', () => {
  const rows = [
    event('launch', start),
    event('finish', end),
    event('publish', end),
    event('merged', '2026-01-01T00:02:00Z'),
  ];
  const skipped = { event: 'outcome', state: 'DONE-NOOP', launched: false, ts: start };
  const ledger = (entries: readonly object[]) => entries.map(row => JSON.stringify(row)).join('\n');
  const actual = ledger([
    ...rows,
    { ...skipped, job: 'retired-before-launch' },
    { ...rows[0], ...skipped },
  ]);
  for (const report of [jobLatency, mergeQueueLatency]) {
    expect(report(actual)).toEqual(report(ledger(rows)));
  }
});

it('keeps phases that span a recorded relaunch unmeasured', () => {
  const firstLaunch = event('launch', start);
  const relaunch = event('launch', end);
  const checkout = event('checkout_complete', '2026-01-01T00:00:30Z');
  const finish = event('finish', end);
  const merged = event('merged', '2026-01-01T00:02:00Z');
  const text = [merged, relaunch, event('publish', checkout.ts), finish, firstLaunch, checkout]
    .map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(p => p.phase === 'model'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('measures phases whose boundaries both follow the last launch', () => {
  const text = [
    event('launch', start), event('launch', end),
    event('checkout_complete', '2026-01-01T00:01:10Z'),
    event('finish', '2026-01-01T00:01:30Z'),
    event('publish', '2026-01-01T00:02:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(p => p.phase === 'model'))
    .toMatchObject({ total_seconds: 20, measured_jobs: 1, missing_jobs: 0 });
  expect(jobLatency(text).phases.find(p => p.phase === 'publish_wait'))
    .toMatchObject({ total_seconds: 30, measured_jobs: 1, missing_jobs: 0 });
});

it('measures check_wait between publish and ci_start like the merge-queue report', () => {
  const text = [
    event('publish', start),
    event('ci_start', '2026-01-01T00:00:45Z'),
    event('ci_complete', end),
    event('merged', '2026-01-01T00:02:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  // The fleet report names the publish→ci_start admission wait the
  // merge-queue variant already measured under the same phase name.
  expect(jobLatency(text).phases.find(p => p.phase === 'check_wait'))
    .toMatchObject({ total_seconds: 45, measured_jobs: 1, missing_jobs: 0 });
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'check_wait'))
    .toMatchObject({ total_seconds: 45, measured_jobs: 1, missing_jobs: 0 });
});

it('leaves check_wait unmeasured when ci_start is absent', () => {
  const text = [
    event('publish', start),
    event('merged', '2026-01-01T00:02:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(p => p.phase === 'check_wait'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('withholds check_wait when the span names conflicting pull requests', () => {
  const text = [
    { ...event('publish', start), prUrl: 'https://github.com/acme/phantom/pull/1' },
    { ...event('ci_start', '2026-01-01T00:00:45Z'), prUrl: 'https://github.com/acme/phantom/pull/2' },
  ].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(p => p.phase === 'check_wait'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('withholds phase timings when a retry launch ties a non-launch start boundary', () => {
  const text = [
    event('launch', start),
    event('checkout_complete', end),
    event('publish', end),
    event('launch', end),
    event('finish', '2026-01-01T00:01:30Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(phase => phase.phase === 'model'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it.each([start, end, null])('withholds latency across a batch member claim at %s', timestamp => {
  const text = [
    event('publish', start),
    { ...event('batch_claim', timestamp), batch: 'RQ-BATCH-2' },
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('uses batch claims to separate attempts while requiring a launch for worker timing', () => {
  const text = [
    event('enqueue', start), event('finish', start),
    { ...event('batch_claim', end), batch: 'RQ-BATCH-2' },
    event('publish', '2026-01-01T00:02:00Z'), event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  for (const name of ['queue_wait', 'worker', 'publish_wait']) {
    expect(report.phases.find(phase => phase.phase === name))
      .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  }
  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: 60, measured_jobs: 1, missing_jobs: 0 });
});

it('withholds latency across a solo re-claim inside a measured span', () => {
  const text = [
    event('launch', start),
    event('finish', '2026-01-01T00:01:30Z'),
    event('claim', '2026-01-01T00:01:45Z'),
    event('publish', '2026-01-01T00:02:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  // worker ended before the re-claim: still one clean attempt.
  expect(report.phases.find(p => p.phase === 'worker'))
    .toMatchObject({ total_seconds: 90, measured_jobs: 1, missing_jobs: 0 });
  // publish_wait contains the re-claim: the publish may belong to attempt two.
  expect(report.phases.find(p => p.phase === 'publish_wait'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  // The re-claim precedes the PR span, so open_to_merge stays measured.
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: 60, measured_jobs: 1, missing_jobs: 0 });
});

it('withholds timings when a solo re-claim ties a non-launch start boundary', () => {
  const text = [
    event('launch', start),
    event('checkout_complete', end),
    event('claim', end),
    event('finish', '2026-01-01T00:01:30Z'),
    event('publish', '2026-01-01T00:02:00Z'),
    event('claim', '2026-01-01T00:02:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(text).phases.find(phase => phase.phase === 'model'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('keeps a claim stamped with its own launch inside post-queue spans', () => {
  const text = [
    event('claim', start),
    event('launch', start),
    event('checkout_complete', '2026-01-01T00:00:30Z'),
    event('finish', '2026-01-01T00:01:30Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  expect(report.phases.find(p => p.phase === 'checkout'))
    .toMatchObject({ total_seconds: 30, measured_jobs: 1, missing_jobs: 0 });
  expect(report.phases.find(p => p.phase === 'worker'))
    .toMatchObject({ total_seconds: 90, measured_jobs: 1, missing_jobs: 0 });
});

it('keeps queue wait measured across claims inside the admission span', () => {
  const text = [
    event('enqueue', start),
    event('claim', '2026-01-01T00:00:05Z'),
    event('claim', '2026-01-01T00:00:10Z'),
    event('launch', '2026-01-01T00:00:20Z'),
    event('finish', '2026-01-01T00:01:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  expect(report.phases.find(p => p.phase === 'queue_wait'))
    .toMatchObject({ total_seconds: 20, measured_jobs: 1, missing_jobs: 0 });
  expect(report.phases.find(p => p.phase === 'worker'))
    .toMatchObject({ total_seconds: 40, measured_jobs: 1, missing_jobs: 0 });
});

it.each([null, 'bad-date'])('withholds post-queue phase timings when a claim timestamp is %s', timestamp => {
  const text = [
    event('enqueue', start),
    event('claim', timestamp),
    event('launch', '2026-01-01T00:00:20Z'),
    event('finish', '2026-01-01T00:01:00Z'),
    event('publish', '2026-01-01T00:02:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  expect(report.phases.find(p => p.phase === 'queue_wait'))
    .toMatchObject({ total_seconds: 20, measured_jobs: 1, missing_jobs: 0 });
  for (const name of ['worker', 'publish_wait']) {
    expect(report.phases.find(p => p.phase === name))
      .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
  }
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it.each([null, 'bad-date'])('withholds phase timings when a launch timestamp is %s', timestamp => {
  const text = [
    event('enqueue', start),
    event('launch', end),
    event('checkout_complete', '2026-01-01T00:01:10Z'),
    event('finish', '2026-01-01T00:01:30Z'),
    event('publish', '2026-01-01T00:02:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
    event('launch', timestamp),
  ].map(row => JSON.stringify(row)).join('\n');

  for (const report of [jobLatency(text), mergeQueueLatency(text)]) {
    expect(report).toMatchObject({ jobs: 1, ignored_events: 1, top_wastes: [] });
    expect(report.phases.every(phase => phase.missing_jobs === 1 && phase.total_seconds === null)).toBe(true);
  }
});

it.each([
  ['missing', [event('ci_start', start)]],
  ['reversed', [event('ci_start', end), event('ci_complete', start)]],
  ['ambiguous', [event('ci_start', start), event('ci_start', end), event('ci_complete', end)]],
  ['invalid', [event('ci_start', 'bad-date'), event('ci_complete', end)]],
  ['invalid duplicate', [event('ci_start', start), event('ci_start', null), event('ci_complete', end)]],
] as const)('keeps %s check boundaries unknown', (_name, rows) => {
  const report = mergeQueueLatency(rows.map(row => JSON.stringify(row)).join('\n'));
  expect(report.phases[1]).toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('reports typed unavailable reasons for missing queue-to-merge boundaries', () => {
  const text = [
    event('publish', start),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).queue_to_merge_timing).toMatchObject({
    state: 'partially_unavailable',
    unavailable_reason: 'some_attempts_unavailable',
    jobs: 1,
    stages: expect.arrayContaining([
      expect.objectContaining({
        key: 'check_wait',
        state: 'unavailable',
        total_seconds: null,
        unavailable_jobs: 1,
        unavailable_reasons: { missing_end_boundary: 1 },
      }),
      expect.objectContaining({
        key: 'queue_to_merge',
        state: 'measured',
        total_seconds: 180,
        measured_jobs: 1,
        unavailable_jobs: 0,
      }),
    ]),
    attempts: [
      {
        job: 'attempt-1',
        stages: expect.arrayContaining([
          expect.objectContaining({ key: 'check_wait', state: 'unavailable', unavailable_reason: 'missing_end_boundary' }),
          expect.objectContaining({ key: 'queue_to_merge', state: 'measured', seconds: 180, unavailable_reason: null }),
        ]),
      },
    ],
  });
});

it('reports reversed and overlapping queue-to-merge timings as unavailable instead of guessing', () => {
  const reversed = [
    event('publish', '2026-01-01T00:03:00Z'),
    event('merged', '2026-01-01T00:02:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');
  expect(mergeQueueLatency(reversed).queue_to_merge_timing.stages.find(stage => stage.key === 'queue_to_merge'))
    .toMatchObject({ state: 'unavailable', total_seconds: null, unavailable_reasons: { reversed_boundaries: 1 } });

  const overlapping = [
    event('publish', start),
    event('launch', '2026-01-01T00:01:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');
  expect(mergeQueueLatency(overlapping).queue_to_merge_timing.stages.find(stage => stage.key === 'queue_to_merge'))
    .toMatchObject({ state: 'unavailable', total_seconds: null, unavailable_reasons: { overlapping_attempt: 1 } });
});

it('aggregates measured queue-to-merge timing totals with explicit availability state', () => {
  const text = [
    { job: 'attempt-1', event: 'publish', ts: start },
    { job: 'attempt-1', event: 'ci_start', ts: end },
    { job: 'attempt-1', event: 'ci_complete', ts: '2026-01-01T00:02:00Z' },
    { job: 'attempt-1', event: 'merged', ts: '2026-01-01T00:03:00Z' },
    { job: 'attempt-2', event: 'publish', ts: '2026-01-01T01:00:00Z' },
    { job: 'attempt-2', event: 'ci_start', ts: '2026-01-01T01:00:15Z' },
    { job: 'attempt-2', event: 'ci_complete', ts: '2026-01-01T01:00:45Z' },
    { job: 'attempt-2', event: 'merged', ts: '2026-01-01T01:01:00Z' },
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).queue_to_merge_timing).toMatchObject({
    state: 'measured',
    unavailable_reason: null,
    jobs: 2,
    stages: expect.arrayContaining([
      expect.objectContaining({ key: 'check_wait', state: 'measured', total_seconds: 75, measured_jobs: 2, unavailable_jobs: 0 }),
      expect.objectContaining({ key: 'ci', state: 'measured', total_seconds: 90, measured_jobs: 2, unavailable_jobs: 0 }),
      expect.objectContaining({ key: 'merge', state: 'measured', total_seconds: 75, measured_jobs: 2, unavailable_jobs: 0 }),
      expect.objectContaining({ key: 'queue_to_merge', state: 'measured', total_seconds: 240, measured_jobs: 2, unavailable_jobs: 0 }),
    ]),
  });
});

it('uses actual merge time, aliases and shuffled events without counting duplicate boundaries twice', () => {
  const rows = [
    { job_id: 'attempt-1', type: 'outcome', state: 'MERGED', timestamp: '2026-01-02T00:00:00Z', mergedAt: '2026-01-01T00:03:00Z' },
    event('ci_complete', '2026-01-01T00:02:00Z'), event('publish', start), event('ci_start', end), event('ci_start', end),
  ];
  const report = mergeQueueLatency(rows.map(row => JSON.stringify(row)).join('\n'));
  expect(report.schema).toBe('pulse.merge-latency.v1');
  expect(report.phases.map(p => [p.phase, p.total_seconds, p.measured_jobs, p.missing_jobs])).toEqual([
    ['check_wait', 60, 1, 0], ['ci', 60, 1, 0], ['merge', 60, 1, 0], ['open_to_merge', 180, 1, 0],
  ]);
  expect(mergeQueueLatency([event('ci_start', start), event('ci_complete', start)].map(row => JSON.stringify(row)).join('\n')).phases[1]?.total_seconds).toBe(0);
});

it.each([
  { type: 'published' },
  { source: 'metrics-outcomes-reconciler', mergedAt: 'invalid-date' },
])('does not use the publish timestamp of a terminal receipt (%j)', terminal => {
  const prUrl = 'https://github.com/acme/phantom/pull/1';
  const text = [
    { ...event('publish', start), prUrl },
    { ...event('ci_complete', start), prUrl },
    { job: 'attempt-1', outcome: 'MERGED', ts: start, prUrl, ...terminal },
  ].map(row => JSON.stringify(row)).join('\n');

  for (const report of [jobLatency(text), mergeQueueLatency(text)]) {
    for (const phase of report.phases.filter(row => ['merge', 'open_to_merge'].includes(row.phase))) {
      expect(phase).toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
    }
  }
});

it('measures merges only from merge timestamps or explicit merged events', () => {
  const text = [
    { job: 'status-only', event: 'publish', ts: start },
    { job: 'status-only', event: 'ci_complete', ts: end },
    { job: 'status-only', event: 'outcome', state: 'MERGED', ts: '2026-01-02T00:00:00Z' },
    { job: 'reconciled', event: 'publish', ts: start },
    { job: 'reconciled', event: 'ci_complete', ts: end },
    { job: 'reconciled', event: 'publish', outcome: 'MERGED', ts: start },
    { job: 'reconciled', outcome: 'MERGED', pr_merged_at: '2026-01-01T00:02:00Z' },
    { job: 'explicit', event: 'publish', ts: start },
    { job: 'explicit', event: 'ci_complete', ts: start },
    { job: 'explicit', kind: 'merged', ts: end },
  ].map(row => JSON.stringify(row)).join('\n');

  const fleet = jobLatency(text);
  expect(fleet).toMatchObject({ jobs: 3, ignored_events: 2 });
  const mergePhase = { phase: 'merge', total_seconds: 120, measured_jobs: 2, missing_jobs: 1 };
  expect(fleet.phases).toContainEqual(expect.objectContaining(mergePhase));
  expect(mergeQueueLatency(text).phases).toEqual(expect.arrayContaining([
    expect.objectContaining(mergePhase),
    expect.objectContaining({ phase: 'open_to_merge', total_seconds: 180, measured_jobs: 2, missing_jobs: 1 }),
  ]));
});

it('reads merged_at and pr_merged_at and ignores a reconciler event timestamp', () => {
  const text = [
    { job: 'snake', event: 'publish', ts: start },
    { job: 'snake', event: 'ci_complete', ts: start },
    { job: 'snake', event: 'outcome', state: 'MERGED', ts: '2026-01-02T00:00:00Z', merged_at: end },
    { job: 'alias', event: 'ci_complete', ts: start },
    { job: 'alias', kind: 'merged', ts: '2026-01-02T00:00:00Z', pr_merged_at: end },
    { job: 'copied', event: 'publish', ts: start },
    { job: 'copied', event: 'ci_complete', ts: end },
    { job: 'copied', event: 'merged', source: 'metrics-outcomes-reconciler', ts: '2026-01-02T00:00:00Z' },
  ].map(row => JSON.stringify(row)).join('\n');

  const fleet = jobLatency(text);
  expect(fleet).toMatchObject({ jobs: 3, ignored_events: 1 });
  expect(fleet.phases.find(phase => phase.phase === 'merge')).toMatchObject({
    total_seconds: 120, measured_jobs: 2, missing_jobs: 1,
  });
  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge')).toMatchObject({
    total_seconds: 60, measured_jobs: 1, missing_jobs: 2,
  });
});

it('lets a later merge time stand when an earlier status receipt has none', () => {
  const first = 'https://github.com/acme/phantom/pull/1';
  const second = 'https://github.com/acme/phantom/pull/2';
  const text = [
    { job: 'attempt-1', event: 'publish', ts: start, url: first },
    { job: 'attempt-1', event: 'ci_start', ts: start, url: first },
    { job: 'attempt-1', event: 'ci_complete', ts: end, url: first },
    { job: 'attempt-1', event: 'outcome', state: 'MERGED', ts: start, url: second },
    { job: 'attempt-1', outcome: 'MERGED', merged_at: '2026-01-01T00:02:00Z', url: first },
  ].map(row => JSON.stringify(row)).join('\n');

  for (const report of [jobLatency(text), mergeQueueLatency(text)]) {
    expect(report).toMatchObject({ jobs: 1, ignored_events: 1 });
    expect(report.phases.find(phase => phase.phase === 'ci')).toMatchObject({
      total_seconds: null, measured_jobs: 0, missing_jobs: 1,
    });
    expect(report.phases.find(phase => phase.phase === 'merge')).toMatchObject({
      total_seconds: 60, measured_jobs: 1, missing_jobs: 0,
    });
  }
  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge')).toMatchObject({
    total_seconds: 120, measured_jobs: 1, missing_jobs: 0,
  });
});

it('retains undated close receipts as possible intervening PR evidence', () => {
  const text = [
    { ...event('publish', start), url: 'https://github.com/acme/phantom/pull/1' },
    { ...event('publish', '2025-12-31T23:59:59Z'), outcome: 'CLOSED', url: 'https://github.com/acme/phantom/pull/2' },
    event('merged', end),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: null, measured_jobs: 0, missing_jobs: 1 });
});

it('withholds phases whose boundaries name different pull requests', () => {
  const first = 'https://github.com/acme/phantom/pull/1';
  const second = 'https://github.com/acme/phantom/pull/2';
  const text = [
    { ...event('publish', start), prUrl: first },
    { ...event('ci_start', end), pr_url: 'https://github.com/Acme/Phantom/pull/1/' },
    { ...event('ci_complete', '2026-01-01T00:02:00Z'), url: second },
    { ...event('merged', '2026-01-01T00:03:00Z'), pr: second },
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).phases.map(phase => [phase.phase, phase.total_seconds])).toEqual([
    ['check_wait', 60], ['ci', null], ['merge', 60], ['open_to_merge', null],
  ]);
  expect(jobLatency(text).phases.find(phase => phase.phase === 'ci'))
    .toMatchObject({ measured_jobs: 0, missing_jobs: 1, total_seconds: null });
});

it('retains conflicting PR claims on otherwise duplicate boundaries', () => {
  const text = [
    event('ci_start', start),
    { ...event('ci_complete', end), url: 'https://github.com/acme/phantom/pull/1' },
    { ...event('ci_complete', end), url: 'https://github.com/acme/phantom/pull/2' },
  ].map(row => JSON.stringify(row)).join('\n');

  for (const report of [jobLatency(text), mergeQueueLatency(text)]) {
    expect(report.phases.find(phase => phase.phase === 'ci'))
      .toMatchObject({ measured_jobs: 0, missing_jobs: 1, total_seconds: null });
  }
});

it.each([
  ['matching CI identity', 'ci_start', end, 1, 180],
  ['conflicting CI start', 'ci_start', end, 2, null],
  ['conflicting CI completion', 'ci_complete', end, 2, null],
  ['undated conflicting CI identity', 'ci_start', null, 2, null],
  ['conflicting CI identity before publish', 'ci_start', '2025-12-31T23:59:59Z', 2, 180],
  ['conflicting CI identity after merge', 'ci_complete', '2026-01-01T00:03:01Z', 2, 180],
] as const)('checks the publish-to-merge span with %s', (_name, stage, at, pr, seconds) => {
  const text = [
    { ...event('publish', start), url: 'https://github.com/acme/phantom/pull/1' },
    { ...event(stage, at), url: `https://github.com/acme/phantom/pull/${pr}` },
    event('merged', '2026-01-01T00:03:00Z'),
  ].map(row => JSON.stringify(row)).join('\n');

  expect(mergeQueueLatency(text).phases.find(phase => phase.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: seconds, measured_jobs: seconds === null ? 0 : 1 });
});

it.each([
  ['check_wait', 'publish', 'ci_start', 'closed'],
  ['ci', 'ci_start', 'ci_complete', 'publish'],
  ['merge', 'ci_complete', 'merged', 'closed'],
] as const)('checks intervening PR evidence for %s', (phase, from, to, intervening) => {
  const first = 'https://github.com/acme/phantom/pull/1';
  const second = 'https://github.com/acme/phantom/pull/2';
  for (const [at, url, expected] of [
    ['2026-01-01T00:00:30Z', second, null],
    [null, second, null],
    ['2026-01-01T00:00:30Z', first, 60],
    ['2026-01-01T00:01:01Z', second, 60],
  ] as const) {
    const text = [
      { ...event(from, start), url: first },
      { ...event(intervening, at), url },
      event(to, end),
    ].map(row => JSON.stringify(row)).join('\n');
    const reports = phase === 'check_wait' ? [mergeQueueLatency(text)] : [mergeQueueLatency(text), jobLatency(text)];
    for (const report of reports) {
      expect(report.phases.find(row => row.phase === phase)).toMatchObject({
        total_seconds: expected, measured_jobs: expected === null ? 0 : 1,
      });
    }
  }
});

it('reads the remaining timestamp aliases and the kind event key', () => {
  const rows = [
    { job: 'attempt-1', kind: 'enqueue', time: '2026-01-01T00:00:00Z' },
    { job: 'attempt-1', type: 'launch', at: '2026-01-01T00:00:10Z' },
    { job: 'attempt-1', event: 'finish', recordedAt: '2026-01-01T00:01:00Z' },
    { job: 'attempt-1', outcome: 'PUBLISHED', updatedAt: '2026-01-01T00:01:30Z' },
  ];
  const text = rows.map(row => JSON.stringify(row)).join('\n');
  const report = jobLatency(text);
  const phase = (name: string) => report.phases.find(p => p.phase === name)!;
  expect(report).toMatchObject({ jobs: 1, ignored_events: 0 });
  expect(phase('queue_wait')).toMatchObject({ total_seconds: 10, measured_jobs: 1 });
  expect(phase('worker')).toMatchObject({ total_seconds: 50, measured_jobs: 1 });
  expect(phase('publish_wait')).toMatchObject({ total_seconds: 30, measured_jobs: 1 });
});

it('joins latency boundaries using the first usable lifecycle aliases', () => {
  const text = [
    { job: ' ', job_id: 'attempt-1', event: '', type: ' Enqueue ', ts: '2026-01-01T00:00:00Z' },
    { job: 42, jobId: 'attempt-1', event: false, type: ' ', kind: 'Launch', at: '2026-01-01 01:00:10+0100' },
    { id: ' attempt-1 ', event: ' Finish ', ts: '2026-01-01T00:01:00Z' },
    { job: 'attempt-1', event: 'Published', ts: '2026-01-01T00:02:00Z' },
    { job: 'attempt-1', outcome: 'MERGED', mergedAt: '2026-01-01T00:04:00Z' },
  ].map(row => JSON.stringify(row)).join('\n');

  const report = jobLatency(text);
  expect(report).toMatchObject({ jobs: 1, ignored_events: 0 });
  expect(report.phases.find(p => p.phase === 'queue_wait')).toMatchObject({ total_seconds: 10, measured_jobs: 1 });
  expect(report.phases.find(p => p.phase === 'worker')).toMatchObject({ total_seconds: 50, measured_jobs: 1 });
  expect(report.phases.find(p => p.phase === 'publish_wait')).toMatchObject({ total_seconds: 60, measured_jobs: 1 });
  expect(mergeQueueLatency(text).phases.find(p => p.phase === 'open_to_merge'))
    .toMatchObject({ total_seconds: 120, measured_jobs: 1 });
});

it('exposes versioned pulse JSON and plain text, including unreadable ledgers and usage errors', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdPulse(['merge-latency', '--jobs', fixture, '--json'])).toBe(0);
  expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({
    schema: 'pulse.merge-latency.v1', known: true, jobs: 3,
    queue_to_merge_timing: {
      state: 'partially_unavailable',
      unavailable_reason: 'some_attempts_unavailable',
      jobs: 3,
      stages: expect.arrayContaining([
        expect.objectContaining({ key: 'check_wait', state: 'unavailable' }),
        expect.objectContaining({ key: 'ci', total_seconds: 40, measured_jobs: 1 }),
        expect.objectContaining({ key: 'merge', total_seconds: 50, measured_jobs: 1, unavailable_jobs: 2 }),
        expect.objectContaining({ key: 'queue_to_merge', total_seconds: 150, measured_jobs: 1, unavailable_jobs: 2, state: 'partially_unavailable' }),
      ]),
    },
  });
  expect(await cmdPulse(['merge-latency', '--jobs', fixture])).toBe(0);
  expect(log.mock.calls.at(-1)![0]).toContain('Waiting for checks: unknown');
  expect(log.mock.calls.at(-1)![0]).toContain('Running checks: 40s total observed');
  expect(log.mock.calls.at(-1)![0]).toContain('Queue to merge: 150s total observed');
  expect(await cmdPulse(['merge-latency', '--jobs', '/missing', '--json'])).toBe(1);
  const missing = JSON.parse(log.mock.calls.at(-1)![0] as string);
  expect(missing).toMatchObject({
    schema: 'pulse.merge-latency.v1', known: false, jobs: null,
    queue_to_merge_timing: {
      state: 'unavailable', unavailable_reason: 'jobs_ledger_unreadable', jobs: null,
      stages: expect.arrayContaining([
        expect.objectContaining({ key: 'queue_to_merge', state: 'unavailable', total_seconds: null, unavailable_jobs: null }),
      ]),
      attempts: null,
    },
  });
  expect(missing.phases.every((p: { total_seconds: null }) => p.total_seconds === null)).toBe(true);
  expect(await cmdPulse(['merge-latency', '--jobs'])).toBe(2);
  expect(await cmdPulse(['merge-latency', '--json', '--json'])).toBe(2);
  expect(await cmdPulse(['merge-latency', '--help'])).toBe(0);
});

it('reads metrics/jobs.jsonl under ASHLR_RUNS_DIR for both latency reports', async () => {
  const runs = await mkdtemp(join(tmpdir(), 'phantom-job-latency-runs-'));
  try {
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [
      { job: 'attempt-1', event: 'enqueue', ts: '2026-01-01T00:00:00Z' },
      { job: 'attempt-1', event: 'launch', ts: '2026-01-01T00:00:10Z' },
      { job: 'attempt-1', event: 'finish', ts: '2026-01-01T00:01:00Z' },
      { job: 'attempt-1', event: 'publish', ts: '2026-01-01T00:01:30Z' },
      { job: 'attempt-1', outcome: 'MERGED', mergedAt: '2026-01-01T00:04:00Z' },
    ].map(row => JSON.stringify(row)).join('\n'));
    vi.stubEnv('ASHLR_RUNS_DIR', runs);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetJobLatency(['--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ schema: 'fleet.job-latency.v1', known: true, jobs: 1 });
    expect(await cmdPulse(['merge-latency', '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ schema: 'pulse.merge-latency.v1', known: true, jobs: 1 });
  } finally {
    vi.unstubAllEnvs();
    await rm(runs, { recursive: true, force: true });
  }
});

it('excludes non-launch receipts from the attempt population and timing boundaries', () => {
  const observed = [
    event('launch', start),
    event('finish', end),
    event('publish', '2026-01-01T00:02:00Z'),
    event('merged', '2026-01-01T00:03:00Z'),
  ];
  const skipped = [
    { job: 'RQ-SKIPPED', event: 'outcome', state: 'DONE-NOOP', ts: start, launched: false },
    { ...event('batch_claim', end), launched: false },
    { ...event('launch', '2026-01-01T00:02:30Z'), launched: false },
  ];
  const baseline = observed.map(row => JSON.stringify(row)).join('\n');
  const mixed = [...observed, ...skipped].map(row => JSON.stringify(row)).join('\n');

  expect(jobLatency(mixed)).toEqual(jobLatency(baseline));
  expect(mergeQueueLatency(mixed)).toEqual(mergeQueueLatency(baseline));
});

const gitRow = (o: Record<string, unknown>) => JSON.stringify({ event: 'git_operation', machine: 'mac-a', lane: 'work', ...o });
it('reports per-repository slow fetches, repeated fetch timeouts, and concurrent failures', async () => {
  const text = [
    gitRow({ operation: 'fetch', repo: 'phantom', ts: '2026-01-01T00:00:10Z', elapsed_ms: 6000, retries: 0 }),
    gitRow({ operation: 'fetch', repo: 'phantom', ts: '2026-01-01T00:01:10Z', elapsed_ms: 400, retries: 0 }),
    gitRow({ operation: 'fetch', repo: 'phantom', ts: '2026-01-01T00:02:10Z', retries: 0 }),
    gitRow({ operation: 'fetch', repo: 'phantom', ts: '2026-01-01T00:04:10Z', elapsed_ms: 5100, retries: 2, timed_out: true }),
    gitRow({ operation: 'push', repo: 'phantom', ts: '2026-01-01T00:05:10Z', elapsed_ms: 5200, retries: 0 }),
    // Another lane's lock failures land inside the 6s fetch window, and two lanes fail together.
    gitRow({ lane: 'fast', operation: 'index.lock', repo: 'phantom', ts: '2026-01-01T00:00:08Z', failed: true }),
    gitRow({ lane: 'fast', operation: 'index.lock', repo: 'phantom', ts: '2026-01-01T00:03:00Z', failed: true }),
    gitRow({ lane: 'mid', operation: 'index.lock', repo: 'phantom', ts: '2026-01-01T00:03:00Z', failed: true }),
    gitRow({ lane: 'fast', operation: 'index.lock', repo: 'phantom', ts: '2026-01-01T00:09:00Z', failed: true }),
    gitRow({ operation: 'fetch', repo: 'other', ts: '2026-01-01T00:00:10Z', elapsed_ms: 100, retries: 0 }),
    gitRow({ operation: 'fetch', repo: 'other', ts: '2026-01-01T00:00:20Z', elapsed_ms: 5200, retries: 1, timed_out: true }),
    // Missing repo and missing timing fold into one unknown bucket without inventing numbers.
    gitRow({ operation: 'fetch', ts: '2026-01-01T00:00:10Z', retries: 0 }),
    gitRow({ operation: 'index.lock', ts: '2026-01-01T00:00:11Z', failed: false }),
  ].join('\n');
  const repos = jobLatency(text).git_contention?.repositories;
  expect(repos).toEqual([
    { repo: 'other', fetches: 2, timed_fetches: 2, slow_fetches: 1, repeated_fetch_timeouts: 1, fetch_timeout_events: 1, slow_operations: 1,
      fetch_total_ms: 5300, fetch_p90_ms: 5200, fetch_max_ms: 5200, index_lock_failures: 0, concurrent_index_lock_failures: null },
    { repo: 'phantom', fetches: 4, timed_fetches: 3, slow_fetches: 2, repeated_fetch_timeouts: 2, fetch_timeout_events: 1, slow_operations: 3,
      fetch_total_ms: 11500, fetch_p90_ms: 6000, fetch_max_ms: 6000, index_lock_failures: 4, concurrent_index_lock_failures: 3 },
    { repo: null, fetches: 1, timed_fetches: null, slow_fetches: null, repeated_fetch_timeouts: 0, fetch_timeout_events: 0, slow_operations: 0,
      fetch_total_ms: null, fetch_p90_ms: null, fetch_max_ms: null, index_lock_failures: 0, concurrent_index_lock_failures: null },
  ]);
});

it('prints git diagnostics only, as one JSON line or plain words', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phantom-git-diag-'));
  try {
    const path = join(dir, 'jobs.jsonl');
    await writeFile(path, [
      gitRow({ operation: 'fetch', repo: 'phantom', ts: '2026-01-01T00:00:10Z', elapsed_ms: 7000, retries: 2, timed_out: true }),
      gitRow({ operation: 'push', repo: 'phantom', ts: '2026-01-01T00:00:11Z', elapsed_ms: 5100, retries: 0 }),
      gitRow({ operation: 'index.lock', repo: 'phantom', ts: '2026-01-01T00:00:12Z', failed: true }),
    ].join('\n'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetJobLatency(['--git', '--json', '--jobs', path])).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'fleet.git-diagnostics.v1', known: true, slow_fetch_ms: 5000,
      repositories: [{ repo: 'phantom', fetches: 1, slow_fetches: 1, repeated_fetch_timeouts: 2, fetch_timeout_events: 1, slow_operations: 2, fetch_max_ms: 7000, index_lock_failures: 1 }] });
    expect(await cmdFleetJobLatency(['--git', '--jobs', path])).toBe(0);
    expect(log.mock.calls[1]![0]).toContain('phantom: 1 fetches, 1 slow, 2 repeated fetch timeouts, 1 timed-out fetches, 2 slow operations, slowest 7000ms');
    expect(await cmdFleetJobLatency(['--git', '--json', '--jobs', join(dir, 'missing')])).toBe(1);
    expect(JSON.parse(log.mock.calls[2]![0] as string)).toMatchObject({ schema: 'fleet.git-diagnostics.v1', known: false, repositories: null });
    expect(await cmdFleetJobLatency(['--git', '--git'])).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('records the repository folder name and timeout metadata on Git observations', async () => {
  const { observeGit } = await import('../src/core/fleet/git-observations.js');
  const home = await mkdtemp(join(tmpdir(), 'phantom-git-repo-home-'));
  vi.stubEnv('HOME', home);
  try {
    observeGit('t', ['-C', '/tmp/some/phantom/', 'fetch'])({ timedOut: true, retries: 3 });
    observeGit('t', ['fetch'], '/tmp/other')();
    observeGit('t', ['fetch'])();
    const rows = (await readFile(join(home, '.ashlr-runs', 'metrics', 'jobs.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(rows.map(r => r.repo)).toEqual(['phantom', 'other', undefined]);
    expect(rows[0]).toMatchObject({ repo: 'phantom', operation: 'fetch', timed_out: true, retries: 3 });
    expect(rows[1]).not.toHaveProperty('timed_out');
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
