import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCiRerunMaintenance, readCiReruns, readCiRerunStatus } from '../src/core/fleet/ci-rerun.js';
import type { CiRerunOptions } from '../src/core/fleet/ci-rerun.js';
import { cmdCiBaseline } from '../src/cli/ci-baseline.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
function setup(classification = 'probable-flake') {
  const dir = mkdtempSync(join(tmpdir(), 'ci-rerun-')); dirs.push(dir);
  const run: { pr: number; head: string; runId: number; runAttempt?: number } = { pr: 1, head: 'a'.repeat(40), runId: 123 };
  const report = { v: 1, repo: 'org/repo', groups: [{ file: 'test/a.test.ts', names: 'a', testId: 'test/a.test.ts > a', excerpt: '', classification, action: classification === 'shared-baseline' ? 'queue-master-fix' : 'rerun-failed', runs: [run], prs: [1], unaffectedPrs: [1], master: 'pass', jobId: 'RQ-CIBASE-TEST', brief: 'fix baseline' }], freshness: [], master: { head: 'b'.repeat(40), known: true }, updates: [], errors: [], degradedReads: { runsLists: 0, jobLogs: 0, masterRef: 0, failureLogs: 0 } };
  const gh = vi.fn(async (_args: string[]) => ({ ok: true, stdout: '', stderr: '' }));
  const opts: CiRerunOptions = { repos: ['org/repo'], signal: new AbortController().signal, gh, analyzer: async () => report, now: () => Date.parse('2026-01-01T12:00:00Z'), journalPath: join(dir, 'journal.jsonl'), statusPath: join(dir, 'status.json'), queueFile: join(dir, 'queue.md'), autonomyEffective: () => true, killOff: () => true };
  return { opts, gh, report };
}

describe('resident CI reruns', () => {
  it.each([true, false])('preserves rerun deduplication only for a complete receipt at the tail cutoff (complete: %s)', async (complete) => {
    const { opts, gh } = setup();
    const attempt = { at: new Date(opts.now!()).toISOString(), repo: 'org/repo', head: 'a'.repeat(40), runId: 123, pr: 1, outcome: 'attempt' };
    const tail = `${JSON.stringify(attempt)}\n`;
    const padding = ' '.repeat(4 * 1024 * 1024 - Buffer.byteLength(tail));
    writeFileSync(opts.journalPath!, `\n${complete ? '\n' : 'x'}${tail}${padding}`);

    expect(readCiReruns(opts.journalPath!, opts.now!()).counts.attempted).toBe(complete ? 1 : 0);
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.skippedDuplicate).toBe(complete ? 1 : 0);
    expect(gh).toHaveBeenCalledTimes(complete ? 0 : 1);
  });

  it('journals before rerunning and deduplicates by workflow run even when the reported head changes', async () => {
    const { opts, gh, report } = setup();
    gh.mockImplementation(async () => {
      expect(readCiReruns(opts.journalPath, opts.now!()).recent.at(-1)?.outcome).toBe('attempt');
      return { ok: true, stdout: '', stderr: '' };
    });
    await runCiRerunMaintenance(opts);
    expect(gh.mock.calls).toEqual([[['run', 'rerun', '123', '--failed', '--repo', 'org/repo']]]);
    const second = await runCiRerunMaintenance(opts);
    expect(second.repos['org/repo']?.skippedDuplicate).toBe(1);
    expect(gh).toHaveBeenCalledTimes(1);
    report.groups[0]!.runs[0]!.head = 'c'.repeat(40);
    const conflicting = await runCiRerunMaintenance(opts);
    expect(conflicting.repos['org/repo']?.skippedDuplicate).toBe(1);
    expect(gh).toHaveBeenCalledTimes(1);

    report.groups[0]!.runs[0]!.runId = 124;
    await runCiRerunMaintenance(opts);
    expect(gh).toHaveBeenCalledTimes(2);
  });

  it('withholds dispatch when the report assigns two heads to a run', async () => {
    const { opts, gh, report } = setup();
    const group = report.groups[0]!;
    const run = group.runs[0]!;
    group.runs.push({ ...run, head: 'c'.repeat(40) }, { ...run, runId: 124 });

    const status = await runCiRerunMaintenance(opts);

    expect(status.repos['org/repo']?.errors).toEqual(['conflicting heads for workflow run 123']);
    expect(gh.mock.calls).toEqual([[['run', 'rerun', '124', '--failed', '--repo', 'org/repo']]]);
    expect(readCiReruns(opts.journalPath, opts.now!()).recent.map(entry => entry.runId)).toEqual([124, 124]);
  });
  it('enforces a global hourly cap across repos and expires old attempts', async () => {
    const { opts, gh } = setup();
    opts.repos.push('org/other'); opts.maxPerHour = 1;
    const reruns = () => gh.mock.calls.filter(call => call[0][0] === 'run');
    const status = await runCiRerunMaintenance(opts);
    expect(reruns()).toHaveLength(1);
    expect(status.repos['org/other']?.skippedCap).toBe(1);
    opts.now = () => Date.parse('2026-01-01T13:01:00Z');
    await runCiRerunMaintenance(opts);
    expect(reruns()).toHaveLength(2);
  });

  it('reconciles rerun receipts and polls pending calls across repository casing changes', async () => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    const original = readCiReruns(opts.journalPath, opts.now!()).recent;
    const repo = 'Org/Repo';
    appendFileSync(opts.journalPath!, original.map(row => JSON.stringify({ ...row, repo })).join('\n') + '\n');
    expect(readCiReruns(opts.journalPath, opts.now!())).toMatchObject({
      counts: { attempted: 1, ok: 1, failed: 0 },
      lastHour: 1,
      verdicts: { pending: 1 },
    });

    opts.repos = [repo];
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockClear();
    gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({
      id: 123, head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success',
      run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z', updated_at: '2026-01-01T12:08:00Z',
    }), stderr: '' });
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos[repo]).toMatchObject({ attempted: 0, skippedDuplicate: 1, verdictsResolved: 1 });
    expect(gh.mock.calls).toEqual([[['api', 'repos/Org/Repo/actions/runs/123']]]);

    const verdict = readCiReruns(opts.journalPath, opts.now!()).recent.at(-1)!;
    appendFileSync(opts.journalPath!, JSON.stringify({ ...verdict, repo }) + '\n');
    const read = readCiReruns(opts.journalPath, opts.now!());
    expect(read.verdicts).toMatchObject({ pass: 1, pending: 0 });
    expect(read.recent.filter(row => row.outcome === 'verdict').map(row => row.repo)).toEqual(['org/repo', repo]);
  });

  it('counts replayed attempts once and preserves the original hourly boundary', async () => {
    const { opts, gh, report } = setup();
    opts.maxPerHour = 2;
    const attempt = {
      ...report.groups[0]!.runs[0]!, repo: report.repo, outcome: 'attempt',
      tests: [report.groups[0]!.testId, 'test/b.test.ts > b'],
    };
    const rows = [
      { ...attempt, at: '2026-01-01T11:59:00Z' },
      { ...attempt, at: '2026-01-01T10:00:00Z' },
      { ...attempt, at: '2026-01-01T10:00:00Z' },
      { ...attempt, head: 'b'.repeat(40), runId: 124, at: '2026-01-01T11:30:00Z' },
      { ...attempt, head: 'c'.repeat(40), runId: 125, at: '2026-01-01T10:30:00Z' },
    ];
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.counts.attempted).toBe(3);
    expect(read.lastHour).toBe(1);
    expect(read.recent).toHaveLength(5);
    expect(read.recurringFlakes.map(flake => [flake.test, flake.attempts])).toEqual([
      [report.groups[0]!.testId, 3],
      ['test/b.test.ts > b', 3],
    ]);

    report.groups[0]!.runs.push({ pr: 2, head: 'd'.repeat(40), runId: 126 });
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos[report.repo]).toMatchObject({ attempted: 1, skippedDuplicate: 1, skippedCap: 0 });
    expect(gh.mock.calls).toEqual([[['run', 'rerun', '126', '--failed', '--repo', report.repo]]]);
  });
  it.each([
    ['triggering tests', { tests: ['test/b.test.ts > b'] }],
    ['head SHA', { head: 'd'.repeat(40) }],
  ])('withholds stabilization evidence when attempt receipts disagree on %s', async (_field, conflict) => {
    const { opts, report } = setup();
    const test = report.groups[0]!.testId;
    const other = 'test/b.test.ts > b';
    const attempts = ['a', 'b', 'c'].map((head, i) => ({
      at: '2026-01-01T11:30:00Z', repo: report.repo, head: head.repeat(40),
      runId: 123 + i, pr: i + 1, outcome: 'attempt', tests: [test, other],
    }));
    const rows = [
      ...attempts,
      { ...attempts[0]!, tests: [other, test, test] },
      { ...attempts[0]!, ...conflict, at: '2026-01-01T12:01:00Z' },
    ];
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(readCiReruns(opts.journalPath!, opts.now!()).recurringFlakes).toHaveLength(2);

    opts.now = () => Date.parse('2026-01-01T12:01:00Z');
    const read = readCiReruns(opts.journalPath!, opts.now());
    expect(read.counts.attempted).toBe(3);
    expect(read.lastHour).toBe(3);
    expect(read.recurringFlakes).toEqual([]);
    report.groups[0]!.runs = [];
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos[report.repo]).toMatchObject({ recurringFlakes: 0, flakeFixesQueued: 0 });
  });

  it.each([
    ['matching singleton aliases', ['test/a.test.ts > a'], 1],
    ['conflicting singleton aliases', ['test/b.test.ts > b'], 0],
    ['singleton and multiple tests', ['test/a.test.ts > a', 'test/b.test.ts > b'], 0],
    ['partially invalid array', ['test/a.test.ts > a', null], 0],
    ['malformed array field', 'test/a.test.ts > a', 0],
  ] as const)('attributes recurrence with %s only when the test identity agrees', async (_case, tests, expected) => {
    const { opts, report } = setup();
    const test = 'test/a.test.ts > a';
    const rows = ['a', 'b', 'c'].map((head, i) => ({
      at: '2026-01-01T11:30:00Z', repo: report.repo, head: head.repeat(40),
      runId: 123 + i, pr: i + 1, outcome: 'attempt', test,
      ...(i === 0 ? { tests } : {}),
    }));
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.counts.attempted).toBe(3);
    expect(read.recurringFlakes.map(flake => flake.test)).toEqual(expected ? [test] : []);
    report.groups[0]!.runs = [];
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos[report.repo]).toMatchObject({ recurringFlakes: expected, flakeFixesQueued: expected });
  });

  it('records a workflow-only verdict when the attempt belongs to a different head', async () => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    const [attempt, call] = readCiReruns(opts.journalPath, opts.now!()).entries;
    writeFileSync(opts.journalPath!, [
      JSON.stringify({ ...attempt, head: 'b'.repeat(40) }),
      JSON.stringify(call),
    ].join('\n') + '\n');
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({
      id: 123, head_sha: 'a'.repeat(40), status: 'completed', conclusion: 'success',
      run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z', updated_at: '2026-01-01T12:08:00Z',
    }), stderr: '' });

    await runCiRerunMaintenance(opts);

    const read = readCiReruns(opts.journalPath, opts.now());
    expect(read.verdicts).toMatchObject({ pass: 1, pending: 0 });
    expect(read.entries.at(-1)).toMatchObject({ outcome: 'verdict', verdict: 'pass' });
    expect(read.entries.at(-1)).not.toHaveProperty('test');
  });

  it('excludes future attempts from the hourly cap while preserving deduplication', async () => {
    const { opts, gh, report } = setup();
    opts.maxPerHour = 1;
    const future = report.groups[0]!.runs[0]!;
    report.groups[0]!.runs.push({ pr: 2, head: 'c'.repeat(40), runId: 124 });
    appendFileSync(opts.journalPath!, JSON.stringify({
      ...future, repo: 'org/repo', at: '2026-01-01T12:01:00Z', outcome: 'attempt',
    }) + '\n');

    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']).toMatchObject({ skippedDuplicate: 1, attempted: 1 });
    expect(gh.mock.calls).toEqual([[['run', 'rerun', '124', '--failed', '--repo', 'org/repo']]]);
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.lastHour).toBe(1);
    expect(read.counts).toEqual({ attempted: 1, ok: 1, failed: 0 });
    expect(read.recent.map(row => row.runId)).toEqual([124, 124]);
  });

  it.each([false, true])('polls from the original successful call despite a replay (test conflict: %s)', async conflict => {
    const { opts, gh, report } = setup();
    await runCiRerunMaintenance(opts);
    const original = readCiReruns(opts.journalPath!, opts.now!()).recent.find(row => row.outcome === 'ok')!;
    appendFileSync(opts.journalPath!, JSON.stringify({
      ...original, at: '2026-01-01T12:09:00Z',
      test: conflict ? 'test/b.test.ts > b' : original.test,
    }) + '\n');
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockClear();
    gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({
      id: original.runId, head_sha: original.head, status: 'completed', conclusion: 'success',
      run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z', updated_at: '2026-01-01T12:08:00Z',
    }), stderr: '' });

    await runCiRerunMaintenance(opts);

    expect(gh.mock.calls).toEqual([[['api', 'repos/org/repo/actions/runs/123']]]);
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toMatchObject({ pass: 1, pending: 0 });
    expect(read.recent.at(-1)?.test).toBe(conflict ? undefined : report.groups[0]!.testId);
  });

  it.each(['different test', 'multiple tests', 'conflicting replay'])(
    'records a workflow-only verdict when the attempt has %s', async evidence => {
      const { opts, gh } = setup();
      await runCiRerunMaintenance(opts);
      const attempt = readCiReruns(opts.journalPath!, opts.now!()).recent.find(row => row.outcome === 'attempt')!;
      const otherTest = 'test/b.test.ts > b';
      const changed = evidence === 'multiple tests'
        ? { ...attempt, test: undefined, tests: [attempt.test!, otherTest] }
        : { ...attempt, test: otherTest };
      const rows = readCiReruns(opts.journalPath!, opts.now!()).recent;
      const journal = evidence === 'conflicting replay'
        ? [...rows, changed]
        : rows.map(row => row.outcome === 'attempt' ? changed : row);
      writeFileSync(opts.journalPath!, journal.map(row => JSON.stringify(row)).join('\n') + '\n');
      opts.now = () => Date.parse('2026-01-01T12:10:00Z');
      gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({
        id: attempt.runId, head_sha: attempt.head, status: 'completed', conclusion: 'failure',
        run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z', updated_at: '2026-01-01T12:08:00Z',
      }), stderr: '' });

      await runCiRerunMaintenance(opts);

      const read = readCiReruns(opts.journalPath!, opts.now!());
      expect(read.verdicts).toMatchObject({ fail: 1, pending: 0 });
      expect(read.recent.at(-1)).toMatchObject({ outcome: 'verdict', verdict: 'fail' });
      expect(read.recent.at(-1)).not.toHaveProperty('test');
    },
  );

  it('does not reopen the pending window when an expired successful call is replayed', async () => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    const original = readCiReruns(opts.journalPath!, opts.now!()).recent.find(row => row.outcome === 'ok')!;
    appendFileSync(opts.journalPath!, JSON.stringify({ ...original, at: '2026-01-02T12:00:00Z' }) + '\n');
    opts.now = () => Date.parse('2026-01-02T12:10:00Z');
    gh.mockClear();

    const status = await runCiRerunMaintenance(opts);

    expect(status.repos['org/repo']?.verdictsPending).toBe(0);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts.pending).toBe(0);
    expect(gh).not.toHaveBeenCalled();
  });

  it('counts replayed call results once and withholds contradictory calls from polling', async () => {
    const { opts, gh } = setup();
    const first = {
      repo: 'org/repo', head: 'a'.repeat(40), pr: 1, runId: 123,
      at: '2026-01-01T11:40:00Z', outcome: 'ok',
    };
    const failed = { ...first, runId: 124, outcome: 'failed' };
    const conflict = { ...first, runId: 125 };
    const headConflict = { ...first, runId: 126 };
    const rows = [
      first, { ...first, at: '2026-01-01T11:59:00Z' },
      failed, failed, conflict, { ...conflict, outcome: 'failed' },
      headConflict, { ...headConflict, repo: 'Org/Repo', head: 'b'.repeat(40) },
      { ...first, outcome: 'failed', at: '2026-01-01T12:01:00Z' },
    ];
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.counts).toEqual({ attempted: 0, ok: 1, failed: 1 });
    expect(read.recent).toEqual(rows.slice(0, -1));
    expect(read.verdicts.pending).toBe(1);

    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.verdictsPending).toBe(1);
    expect(gh.mock.calls).toEqual([[['api', 'repos/org/repo/actions/runs/123']]]);
    expect(readCiReruns(opts.journalPath!, Date.parse('2026-01-01T12:01:00Z')).verdicts.pending).toBe(0);
  });

  it.each([false, true])('withholds duplicate polling for a future verdict (different head: %s)', async differentHead => {
    const { opts, gh, report } = setup();
    await runCiRerunMaintenance(opts);
    appendFileSync(opts.journalPath!, JSON.stringify({
      ...report.groups[0]!.runs[0]!, repo: 'org/repo', at: '2026-01-01T12:11:00Z',
      ...(differentHead ? { head: 'b'.repeat(40) } : {}),
      outcome: 'verdict', verdict: 'pass',
    }) + '\n');
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockClear();

    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']).toMatchObject({ verdictsPending: 1, verdictsResolved: 0 });
    expect(gh).not.toHaveBeenCalled();
    expect(readCiReruns(opts.journalPath!, opts.now()).verdicts).toMatchObject({
      pass: 0, pending: 1, resolutionRate: null,
    });
    expect(readCiReruns(opts.journalPath!, Date.parse('2026-01-01T12:11:00Z')).verdicts).toMatchObject({
      pass: 1, pending: 0, resolutionRate: 1,
    });
  });
  it('reconciles replayed and conflicting workflow verdicts in reports and stabilization briefs', async () => {
    const { opts, gh, report } = setup();
    const test = report.groups[0]!.testId;
    const repo = report.repo;
    const at = '2026-01-01T11:00:00Z';
    const attempts = ['a', 'b', 'c', 'd'].map((letter, index) => ({
      at, repo, test, outcome: 'attempt', head: letter.repeat(40), runId: 123 + index, pr: 1 + index,
    }));
    const [first, second, third, fourth] = attempts;
    const verdicts = [
      { ...first, verdict: 'pass' },
      { ...first, verdict: 'pass', at: '2026-01-01T11:59:00Z' },
      { ...second, verdict: 'fail' },
      { ...second, verdict: 'fail', test: 'test/b.test.ts > b' },
      { ...third, verdict: 'fail' },
      { ...third, verdict: 'pass' },
      { ...fourth, verdict: 'fail' },
      { ...fourth, verdict: 'fail', head: 'e'.repeat(40) },
    ].map(row => ({ ...row, outcome: 'verdict' }));
    appendFileSync(opts.journalPath!, [...attempts, ...verdicts].map(row => JSON.stringify(row)).join('\n') + '\n');

    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toEqual({ pass: 1, fail: 1, inconclusive: 0, pending: 0, resolutionRate: 0.5 });
    expect(read.recurringFlakes).toEqual([expect.objectContaining({
      test, attempts: 4, verdicts: { pass: 1, fail: 0, inconclusive: 0 },
    })]);
    expect(read.recent.filter(row => row.outcome === 'verdict')).toHaveLength(8);

    await runCiRerunMaintenance(opts);
    expect(gh).not.toHaveBeenCalled();
    expect(readFileSync(opts.queueFile!, 'utf8')).toContain('1 passed, 0 failed, 0 inconclusive');
  });
  it('attributes recurring-flake verdicts only to matching recent attempts', async () => {
    const { opts, report } = setup();
    const test = report.groups[0]!.testId;
    const attempts = ['a', 'b', 'c'].map((letter, index) => ({
      at: '2026-01-01T11:00:00Z', repo: report.repo, test, outcome: 'attempt',
      head: letter.repeat(40), runId: 123 + index, pr: index + 1,
    }));
    const first = attempts[0]!;
    const other = 'test/b.test.ts > b';
    const rows = [
      ...attempts,
      { ...first, runId: 126, at: '2025-12-24T11:00:00Z' },
      { ...first, runId: 127, tests: [test, other] },
      { ...first, runId: 128 },
      { ...first, runId: 128, test: other },
      { ...first, runId: 129, at: '2026-01-01T11:45:00Z' },
      ...[123, 126, 127, 128, 129, 130].map(runId => ({
        ...first, runId, at: '2026-01-01T11:30:00Z', outcome: 'verdict',
        verdict: runId === 123 ? 'pass' : 'fail',
      })),
    ];
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toMatchObject({ pass: 1, fail: 5 });
    expect(read.recurringFlakes.find(flake => flake.test === test)?.verdicts)
      .toEqual({ pass: 1, fail: 0, inconclusive: 0 });

    await runCiRerunMaintenance(opts);
    expect(readFileSync(opts.queueFile!, 'utf8')).toContain('1 passed, 0 failed, 0 inconclusive');
  });

  it.each(['pr-caused', 'shared-baseline', 'unknown'])('never reruns %s', async kind => {
    const { opts, gh } = setup(kind);
    await runCiRerunMaintenance(opts);
    expect(gh).not.toHaveBeenCalled();
  });
  it.each([[false, true, 'autonomy-off'], [true, false, 'kill-on-or-unknown'], [true, true, null]])('gates baseline queueing (%s, %s)', async (authority, kill, reason) => {
    const { opts } = setup('shared-baseline');
    opts.autonomyEffective = () => authority; opts.killOff = () => kill;
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.queueBlocked).toBe(reason);
    expect(status.repos['org/repo']?.queued).toBe(reason ? 0 : 1);
    if (!reason) expect(readFileSync(opts.queueFile!, 'utf8')).toContain('RQ-CIBASE-TEST');
  });
  it('does no work on an aborted deadline and persists aborted status', async () => {
    const { opts, gh } = setup();
    opts.signal = AbortSignal.abort();
    const result = await runCiRerunMaintenance(opts);
    expect(gh).not.toHaveBeenCalled();
    expect(result.status).toBe('aborted');
    expect(readCiRerunStatus(opts.statusPath)?.status).toBe('aborted');
  });
  it('guards analyzer gh calls after abort', async () => {
    const { opts, gh } = setup();
    const controller = new AbortController(); opts.signal = controller.signal;
    opts.analyzer = async (_repo, guardedGh) => { controller.abort(); await guardedGh!(['api', 'test']); throw new Error('unreachable'); };
    expect((await runCiRerunMaintenance(opts)).status).toBe('aborted');
    expect(gh).not.toHaveBeenCalled();
  });
  it('settles an in-flight GitHub call on deadline without another call', async () => {
    const { opts, gh } = setup();
    const controller = new AbortController(); opts.signal = controller.signal;
    gh.mockImplementation(async () => {
      controller.abort(new Error('deadline exceeded'));
      return new Promise<never>(() => undefined);
    });
    const status = await runCiRerunMaintenance(opts);
    expect(status.status).toBe('aborted');
    expect(gh).toHaveBeenCalledTimes(1);
    expect(readCiReruns(opts.journalPath, opts.now!()).counts.attempted).toBe(1);
  });
  it('reads an empty journal from the CLI without calling GitHub', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await cmdCiBaseline(['reruns', '--json'])).toBe(0);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ recent: [], lastHour: 0 });
    } finally { log.mockRestore(); }
  });
  it('records failure without retrying and tolerates malformed journal lines', async () => {
    const { opts, gh } = setup();
    gh.mockRejectedValue(new Error('unavailable'));
    expect((await runCiRerunMaintenance(opts)).repos['org/repo']?.failed).toBe(1);
    appendFileSync(opts.journalPath!, '\ninvalid\n{}\n');
    await runCiRerunMaintenance(opts);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(readCiReruns(opts.journalPath, opts.now!()).counts).toEqual({ attempted: 1, ok: 0, failed: 1 });
  });
  it('handles empty analysis and analysis errors', async () => {
    const { opts, report, gh } = setup(); report.groups = [];
    expect((await runCiRerunMaintenance(opts)).repos['org/repo']?.groups).toBe(0);
    opts.analyzer = async () => { throw new Error('analysis unavailable'); };
    expect((await runCiRerunMaintenance(opts)).repos['org/repo']?.errors).toEqual(['analysis unavailable']);
    expect(gh).not.toHaveBeenCalled();
  });
  it('marks only the repo whose pass threw with a scrubbed passError', async () => {
    const { opts, report } = setup();
    opts.repos.push('org/other');
    opts.analyzer = async (repo) => {
      if (repo === 'org/repo') throw new Error('analysis unavailable ghp_secretvalue123456');
      return { ...report, repo: 'org/other', groups: [] };
    };
    const status = await runCiRerunMaintenance(opts);
    // errors keeps the raw message for status.json readers; passError is the
    // scrubbed, capped marker the daemon's off-tick settle degrades on.
    expect(status.repos['org/repo']?.errors).toEqual(['analysis unavailable ghp_secretvalue123456']);
    expect(status.repos['org/repo']?.passError).toBe('analysis unavailable [REDACTED]');
    expect(status.repos['org/other']?.passError).toBeUndefined();
    expect(readCiRerunStatus(opts.statusPath)?.repos['org/repo']?.passError).toBe('analysis unavailable [REDACTED]');
  });
  it('carries the analyzer verdict evidence into per-repo status and status.json', async () => {
    const { opts, report } = setup();
    report.master.known = false;
    report.degradedReads.jobLogs = 4;
    (report.freshness as unknown[]).push(
      { pr: 1, head: 'a'.repeat(40), state: 'unknown' },
      { pr: 2, head: 'b'.repeat(40), state: 'fresh' },
    );
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']).toMatchObject({ prsFreshness: 2, prsUnknown: 1, masterKnown: 0 });
    expect(status.repos['org/repo']?.degradedReads).toEqual({ runsLists: 0, jobLogs: 4, masterRef: 0, failureLogs: 0 });
    expect(readCiRerunStatus(opts.statusPath)?.repos['org/repo']).toMatchObject({ prsFreshness: 2, prsUnknown: 1, masterKnown: 0 });
  });
  it('stamps the failing test on attempt rows and queues a recurring flake after three heads', async () => {
    const { opts, report } = setup();
    const heads = ['a'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)];
    for (const [i, head] of heads.entries()) {
      report.groups[0]!.runs[0]!.head = head;
      report.groups[0]!.runs[0]!.runId = 123 + i;
      const status = await runCiRerunMaintenance(opts);
      expect(status.repos['org/repo']?.recurringFlakes).toBe(i === 2 ? 1 : 0);
      expect(status.repos['org/repo']?.flakeFixesQueued).toBe(i === 2 ? 1 : 0);
    }
    const journal = readFileSync(opts.journalPath!, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const attempts = journal.filter((row: { outcome: string }) => row.outcome === 'attempt');
    expect(attempts).toHaveLength(3);
    expect(attempts.every((row: { test?: string }) => row.test === 'test/a.test.ts > a')).toBe(true);
    const queue = readFileSync(opts.queueFile!, 'utf8');
    expect(queue).toContain('- READY RQ-CIFLAKE-');
    expect(queue).toContain('test/a.test.ts > a');
    expect(queue).toContain('3 distinct heads');
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.recurringFlakes).toHaveLength(1);
    expect(read.recurringFlakes[0]).toMatchObject({ repo: 'org/repo', attempts: 3 });
    expect(read.recurringFlakes[0]!.heads).toEqual([...heads].sort());
  });
  it('retains every eligible test on a shared rerun without attributing the workflow verdict to a case', async () => {
    const { opts, report, gh } = setup();
    const first = report.groups[0]!;
    const second = { ...first, testId: 'test/b.test.ts > b' };
    report.groups.push(second, { ...second }, { ...first, testId: 'test/c.test.ts > c', classification: 'pr-caused' });
    opts.maxPerHour = 3;
    const heads = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
    for (const [i, head] of heads.entries()) {
      first.runs[0]!.head = head;
      first.runs[0]!.runId = 123 + i;
      await runCiRerunMaintenance(opts);
    }
    expect(gh).toHaveBeenCalledTimes(3);
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockImplementation(async args => {
      const index = Number(args[1]!.split('/').at(-1)) - 123;
      const stdout = JSON.stringify({
        id: 123 + index, status: 'completed', conclusion: 'failure',
        head_sha: heads[index], updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z',
      });
      return { ok: true, stdout, stderr: '' };
    });
    await runCiRerunMaintenance(opts);
    const read = readCiReruns(opts.journalPath, opts.now());
    expect(read.counts).toEqual({ attempted: 3, ok: 3, failed: 0 });
    expect(read.verdicts).toMatchObject({ fail: 3, pending: 0 });
    expect(read.recurringFlakes).toEqual([first, second].map(group => ({
      repo: 'org/repo', test: group.testId, heads, attempts: 3,
      verdicts: { pass: 0, fail: 0, inconclusive: 0 },
    })));
    const queue = readFileSync(opts.queueFile!, 'utf8');
    expect(queue).toContain(first.testId);
    expect(queue).toContain(second.testId);
  });
  it('reports recurring flakes without queueing them while authority or KILL blocks writes', async () => {
    const { opts, report } = setup();
    opts.autonomyEffective = () => false;
    for (const [i, head] of ['a'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)].entries()) {
      report.groups[0]!.runs[0]!.head = head;
      report.groups[0]!.runs[0]!.runId = 200 + i;
      const status = await runCiRerunMaintenance(opts);
      expect(status.repos['org/repo']?.recurringFlakes).toBe(i === 2 ? 1 : 0);
    }
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.queueBlocked).toBe('autonomy-off');
    expect(status.repos['org/repo']?.flakeFixesQueued).toBe(0);
    let queue = '';
    try { queue = readFileSync(opts.queueFile!, 'utf8'); } catch { /* absent */ }
    expect(queue).not.toContain('RQ-CIFLAKE-');
  });
  it.each([123, 456])('attributes a singleton verdict only if the other failure is on a different run (%s)', async otherRunId => {
    const { opts, gh, report } = setup();
    const [flake] = report.groups;
    report.groups.push({
      ...flake!,
      testId: 'test/b.test.ts > b',
      classification: 'pr-caused',
      action: 'pr-caused',
      runs: [{ ...flake!.runs[0]!, runId: otherRunId }],
    });
    await runCiRerunMaintenance(opts);
    expect(gh).toHaveBeenCalledExactlyOnceWith(['run', 'rerun', '123', '--failed', '--repo', 'org/repo']);

    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        id: 123, status: 'completed', conclusion: 'failure', head_sha: 'a'.repeat(40),
        updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z',
      }),
      stderr: '',
    });
    await runCiRerunMaintenance(opts);

    const read = readCiReruns(opts.journalPath, opts.now());
    expect(read.entries.find(row => row.outcome === 'attempt')?.test).toBe(flake!.testId);
    const verdict = read.entries.find(row => row.outcome === 'verdict');
    expect(verdict?.verdict).toBe('fail');
    expect(verdict?.test).toBe(otherRunId === 123 ? undefined : flake!.testId);
    expect(read.verdicts).toMatchObject({ fail: 1, pending: 0 });
  });
  it.each([
    { label: 'overlong IDs with a shared prefix', testIds: ['a', 'b'].map(suffix => `test/a.test.ts > ${'x'.repeat(400)}${suffix}`), shortId: undefined },
    { label: 'a redacted ID and an intact ID', testIds: [`test/b.test.ts > ghp_${'x'.repeat(36)}`], shortId: 'test/a.test.ts > a' },
  ])('withholds per-test verdicts for $label', async ({ testIds, shortId }) => {
    const { opts, gh, report } = setup();
    const flake = report.groups[0]!;
    report.groups = [...(shortId ? [flake] : []), ...testIds.map(testId => ({ ...flake, testId }))];
    await runCiRerunMaintenance(opts);

    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        id: 123, head_sha: flake.runs[0]!.head, status: 'completed', conclusion: 'success',
        run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z', updated_at: '2026-01-01T12:09:00Z',
      }),
      stderr: '',
    });
    await runCiRerunMaintenance(opts);

    const read = readCiReruns(opts.journalPath, opts.now());
    expect(read.entries.map(({ outcome, test, tests }) => ({ outcome, test, tests }))).toEqual([
      { outcome: 'attempt', test: shortId, tests: undefined },
      { outcome: 'ok', test: undefined, tests: undefined },
      { outcome: 'verdict', test: undefined, tests: undefined },
    ]);
    expect(read.verdicts).toMatchObject({ pass: 1, pending: 0 });
  });
  it.each([3, 5, undefined])('withholds a verdict from attempt %s when attempt 4 was requested', async (returnedAttempt) => {
    const { opts, gh, report } = setup();
    report.groups[0]!.runs[0]!.runAttempt = 3;
    await runCiRerunMaintenance(opts);
    expect(readCiReruns(opts.journalPath!, opts.now!()).recent.at(-1)).toMatchObject({
      outcome: 'ok', runAttempt: 3,
    });

    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    const payload = {
      id: 123, status: 'completed', head_sha: 'a'.repeat(40), conclusion: 'failure',
      updated_at: '2026-01-01T12:09:00Z', run_started_at: '2026-01-01T12:01:00Z',
    };
    gh.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({ ...payload, ...(returnedAttempt === undefined ? {} : { run_attempt: returnedAttempt }) }),
      stderr: '',
    });
    await runCiRerunMaintenance(opts);
    expect(gh).toHaveBeenLastCalledWith(['api', 'repos/org/repo/actions/runs/123/attempts/4']);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts).toMatchObject({ pending: 1, fail: 0 });

    gh.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({ ...payload, run_attempt: 4, conclusion: 'success' }),
      stderr: '',
    });
    await runCiRerunMaintenance(opts);
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toMatchObject({ pending: 0, pass: 1, fail: 0 });
    expect(read.recent.at(-1)).toMatchObject({ outcome: 'verdict', verdict: 'pass', runAttempt: 3 });
  });
  it('drops a journal row whose runAttempt cannot name the next attempt', async () => {
    const { opts } = setup();
    const row = {
      at: '2026-01-01T12:00:00Z', repo: 'org/repo', head: 'a'.repeat(40), runId: 123, pr: 1, outcome: 'ok',
    };
    appendFileSync(opts.journalPath!, `${JSON.stringify({ ...row, runAttempt: 0 })}\n${JSON.stringify({ ...row, runAttempt: 1.5 })}\n`);
    expect(readCiReruns(opts.journalPath!, opts.now!()).entries).toEqual([]);
    appendFileSync(opts.journalPath!, `${JSON.stringify({ ...row, runAttempt: 3 })}\n`);
    expect(readCiReruns(opts.journalPath!, opts.now!()).entries).toMatchObject([{ outcome: 'ok', runAttempt: 3 }]);
  });
  it('resolves a fired rerun to a pass verdict on a later pass and reports it once', async () => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    gh.mockImplementation(async (args: string[]) => args[0] === 'api'
      ? { ok: true, stdout: JSON.stringify({ id: 123, status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40), updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z' }), stderr: '' }
      : { ok: true, stdout: '', stderr: '' });
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.verdictsResolved).toBe(1);
    const verdictRows = readFileSync(opts.journalPath!, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter((row: { outcome?: string }) => row.outcome === 'verdict');
    expect(verdictRows).toHaveLength(1);
    expect(verdictRows[0]).toMatchObject({ repo: 'org/repo', head: 'a'.repeat(40), runId: 123, pr: 1, verdict: 'pass', test: 'test/a.test.ts > a' });
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toMatchObject({ pass: 1, fail: 0, inconclusive: 0, pending: 0 });
    expect(read.verdicts.resolutionRate).toBe(1);
    await runCiRerunMaintenance(opts);
    expect(gh.mock.calls.filter(call => call[0][0] === 'api')).toHaveLength(1);
  });
  it('maps run conclusions to fail and inconclusive and skips running or stale reads', async () => {
    const { opts, gh, report } = setup();
    report.groups[0]!.runs.push(
      { pr: 2, head: 'b'.repeat(40), runId: 124 },
      { pr: 3, head: 'c'.repeat(40), runId: 125 },
      { pr: 4, head: 'd'.repeat(40), runId: 126 },
    );
    await runCiRerunMaintenance(opts);
    expect(gh.mock.calls.filter(call => call[0][0] === 'run')).toHaveLength(4);
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    const payloads: Record<string, unknown> = {
      '123': { id: 123, status: 'completed', conclusion: 'failure', head_sha: 'a'.repeat(40), updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z' },
      '124': { id: 124, status: 'completed', conclusion: 'cancelled', head_sha: 'b'.repeat(40), updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z' },
      '125': { id: 125, status: 'in_progress', conclusion: null, head_sha: 'c'.repeat(40), updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z' },
      '126': { id: 126, status: 'completed', conclusion: 'success', head_sha: 'd'.repeat(40), updated_at: '2026-01-01T11:00:00Z', run_attempt: 2, run_started_at: '2026-01-01T11:00:00Z' },
    };
    gh.mockImplementation(async (args: string[]) => args[0] === 'api'
      ? { ok: true, stdout: JSON.stringify(payloads[args[1]!.split('/').pop()!] ?? {}), stderr: '' }
      : { ok: true, stdout: '', stderr: '' });
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.verdictsResolved).toBe(2);
    const read = readCiReruns(opts.journalPath!, opts.now!());
    expect(read.verdicts).toMatchObject({ pass: 0, fail: 1, inconclusive: 1, pending: 2 });
    expect(read.verdicts.resolutionRate).toBe(0);
  });
  it.each([
    { id: undefined },
    { id: 124 },
    { head_sha: undefined },
    { head_sha: 'b'.repeat(40) },
    { updated_at: undefined },
    { updated_at: 'invalid' },
    { updated_at: '2026-01-01T12:00:30Z' },
    { updated_at: '2026-01-01T12:10:01Z' },
    { run_started_at: '2026-01-01T12:10:01Z', updated_at: '2026-01-01T12:10:02Z' },
    { run_attempt: undefined },
    { run_attempt: 1 },
    { run_started_at: undefined },
    { run_started_at: 'invalid' },
    { run_started_at: '2026-01-01T11:58:59Z' },
    { conclusion: null },
  ])('keeps incomplete or mismatched verdict evidence pending (%j)', async override => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    const evidence = { id: 123, status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40), updated_at: '2026-01-01T12:09:00Z', run_attempt: 2, run_started_at: '2026-01-01T12:01:00Z' };
    gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({ ...evidence, ...override }), stderr: '' });
    await runCiRerunMaintenance(opts);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts).toEqual({
      pass: 0, fail: 0, inconclusive: 0, pending: 1, resolutionRate: null,
    });

    gh.mockResolvedValue({ ok: true, stdout: JSON.stringify({ ...evidence, updated_at: '2026-01-01T12:10:00Z' }), stderr: '' });
    await runCiRerunMaintenance(opts);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts).toMatchObject({ pass: 1, pending: 0 });
  });
  it('does not check reruns inside the settle window and never resolves failed calls', async () => {
    const { opts, gh } = setup();
    await runCiRerunMaintenance(opts);
    opts.now = () => Date.parse('2026-01-01T12:03:00Z');
    gh.mockClear();
    const status = await runCiRerunMaintenance(opts);
    expect(status.repos['org/repo']?.verdictsPending).toBe(1);
    expect(gh.mock.calls.filter(call => call[0][0] === 'api')).toHaveLength(0);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts.pending).toBe(1);
    const failing = setup();
    failing.gh.mockRejectedValue(new Error('unavailable'));
    await runCiRerunMaintenance(failing.opts);
    failing.opts.now = () => Date.parse('2026-01-01T12:10:00Z');
    failing.gh.mockResolvedValue({ ok: true, stdout: '', stderr: '' });
    const failedStatus = await runCiRerunMaintenance(failing.opts);
    expect(failedStatus.repos['org/repo']?.verdictsPending).toBe(0);
    expect(failing.gh.mock.calls.filter(call => call[0][0] === 'api')).toHaveLength(0);
  });
  it.each([false, true])('bounds verdict checks and reaches later reruns (oldest unresolved: %s)', async oldestUnresolved => {
    const { opts, gh, report } = setup();
    report.groups = [];
    const firedAt = '2026-01-01T11:00:00Z';
    const rows = Array.from({ length: 10 }, (_, i) => [
      { at: firedAt, repo: 'org/repo', head: String(i).padStart(40, '0'), runId: 100 + i, pr: i + 1, outcome: 'attempt' },
      { at: firedAt, repo: 'org/repo', head: String(i).padStart(40, '0'), runId: 100 + i, pr: i + 1, outcome: 'ok' },
    ]).flat();
    appendFileSync(opts.journalPath!, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    gh.mockImplementation(async (args: string[]) => {
      if (args[0] !== 'api') return { ok: true, stdout: '', stderr: '' };
      const id = Number(args[1]!.split('/').pop());
      const head = String(id - 100).padStart(40, '0');
      const status = oldestUnresolved && id < 108 ? 'in_progress' : 'completed';
      return { ok: true, stdout: JSON.stringify({ id, status, conclusion: 'success', head_sha: head, updated_at: '2026-01-01T11:30:00Z', run_attempt: 2, run_started_at: '2026-01-01T11:01:00Z' }), stderr: '' };
    });
    const first = await runCiRerunMaintenance(opts);
    expect(first.repos['org/repo']?.verdictsPending).toBe(10);
    expect(first.repos['org/repo']?.verdictsResolved).toBe(oldestUnresolved ? 0 : 8);
    expect(gh.mock.calls.filter(call => call[0][0] === 'api')).toHaveLength(8);
    gh.mockClear();
    const repo = oldestUnresolved ? 'Org/Repo' : 'org/repo';
    opts.repos = [repo];
    const second = await runCiRerunMaintenance(opts);
    expect(second.repos[repo]?.verdictsResolved).toBe(2);
    expect(gh.mock.calls.map(([args]) => Number(args[1]!.split('/').pop())))
      .toEqual(oldestUnresolved ? [108, 109, 100, 101, 102, 103, 104, 105] : [108, 109]);
    expect(readCiReruns(opts.journalPath!, opts.now!()).verdicts).toMatchObject({
      pass: oldestUnresolved ? 2 : 10, pending: oldestUnresolved ? 8 : 0, resolutionRate: 1,
    });
  });
});
