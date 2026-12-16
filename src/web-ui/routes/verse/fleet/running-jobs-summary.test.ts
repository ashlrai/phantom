import { expect, it } from 'vitest';
import type { LiveJob } from '../../../../core/fleet/live-jobs.js';
import { orderRunningJobs, runningJobsSummary } from './running-jobs-summary.js';

const job = (id: string, lane: string, elapsed: LiveJob['elapsed'] = 60, status: LiveJob['status'] = 'moving') => ({ id, lane, elapsed, status });

it('counts jobs, stuck and lanes', () => {
  const jobs = [job('RQ-FAKE-1', 'claude'), job('RQ-FAKE-2', 'codex-personal'), job('RQ-FAKE-3', 'codex-personal', 5, 'stuck'), job('RQ-FAKE-4', 'claude'), job('RQ-FAKE-5', 'codex-personal')];
  expect(runningJobsSummary(jobs)).toBe('5 running · 1 stuck · codex-personal 3 · claude 2');
});
it('omits the stuck part when none are stuck and breaks lane ties by name', () => {
  expect(runningJobsSummary([job('RQ-FAKE-1', 'zai'), job('RQ-FAKE-2', 'agy')])).toBe('2 running · agy 1 · zai 1');
});
it('caps lanes at four', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map((l, i) => job(`RQ-FAKE-${i}`, l));
  expect(runningJobsSummary(jobs)).toBe('6 running · a 1 · b 1 · c 1 · d 1 · +2 more lanes');
});
it('returns an empty string for no jobs', () => { expect(runningJobsSummary([])).toBe(''); });
it('orders stuck first, then elapsed desc, unknown last, ties by id', () => {
  const jobs = [job('RQ-FAKE-A', 'x', 10), job('RQ-FAKE-B', 'x', 'unknown'), job('RQ-FAKE-C', 'x', 99), job('RQ-FAKE-E', 'x', 10), job('RQ-FAKE-D', 'x', 'unknown', 'stuck'), job('RQ-FAKE-F', 'x', 1, 'stuck')];
  expect(orderRunningJobs(jobs).map(j => j.id)).toEqual(['RQ-FAKE-F', 'RQ-FAKE-D', 'RQ-FAKE-C', 'RQ-FAKE-A', 'RQ-FAKE-E', 'RQ-FAKE-B']);
});
it('does not mutate its input', () => {
  const jobs = [job('RQ-FAKE-2', 'x', 1), job('RQ-FAKE-1', 'x', 2, 'stuck')];
  const copy = [...jobs];
  const out = orderRunningJobs(jobs);
  expect(jobs).toEqual(copy);
  expect(out).not.toBe(jobs);
});
