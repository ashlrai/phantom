import { expect, it } from 'vitest';
import { mergeJobId } from './merge-job.js';

it.each([
  ['bridge: RQ-PHX-HUMANSTEPANSWERC1474', 'RQ-PHX-HUMANSTEPANSWERC1474'],
  ['bridge(RQ-SEC-4188-PAUSE-UNREADABLE): RQ-SEC-4188-PAUSE-UNREADABLE', 'RQ-SEC-4188-PAUSE-UNREADABLE'],
  ['bridge(RQ-SCOPE): merged [RQ-FIRST], followed by RQ-SECOND', 'RQ-FIRST'],
  ['bridge: RQ-DEMO-1.', 'RQ-DEMO-1'],
  ['bridge: RQ-DEMO-1'.padEnd(300), 'RQ-DEMO-1'],
])('extracts the job from %s', (title, job) => {
  expect(mergeJobId(title)).toBe(job);
});

it.each([
  'fix(swarm): keep reading stored swarms',
  'test: unique it.each names',
  '',
  'bridge: RQ-DEMO-1'.padEnd(301, '.'),
  'Merged RQ-DEMO-1 in a bridge pull request',
  'Merged bridge: RQ-DEMO-1',
  'bridge(RQ-SCOPE): plain change',
])('returns null for %j', (title) => {
  expect(mergeJobId(title)).toBeNull();
});
