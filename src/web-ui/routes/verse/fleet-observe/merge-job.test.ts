import { expect, it } from 'vitest';
import { jobIdFromMergeTitle } from './merge-job.js';

it.each([
  ['bridge: RQ-PHX-X', 'RQ-PHX-X'],
  ['bridge(RQ-OTHER-JOB): RQ-SEC-4188-PAUSE-UNREADABLE', 'RQ-SEC-4188-PAUSE-UNREADABLE'],
  [`bridge: RQ-${'A'.repeat(80)}`, `RQ-${'A'.repeat(80)}`],
])('extracts the job after the colon in %s', (title, jobId) => {
  expect(jobIdFromMergeTitle(title)).toBe(jobId);
});

it.each([
  'chore(master): release 4.0.5',
  'Improve Observe',
  'Fix x (#14053)',
  'bridge: rq-PHX-X',
  '',
  null,
  undefined,
  `bridge: RQ-${'A'.repeat(81)}`,
  `bridge: RQ-${'A'.repeat(80)}-B`,
])('returns null for %s', (title) => {
  expect(jobIdFromMergeTitle(title)).toBeNull();
});
