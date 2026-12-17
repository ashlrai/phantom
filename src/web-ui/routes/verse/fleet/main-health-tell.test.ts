import { expect, it } from 'vitest';
import type { RedAgeRow } from '../../../../core/fleet/main-red-age.js';
import { mainRedNeedsTell, mainRedTellPrefill } from './main-health-tell.js';

const row: RedAgeRow = {
  repo: 'o/one', state: 'red', redSince: '2026-11-02T10:00:00Z', redMinutes: 120, attempts: 2, currentJob: 'RQ-1',
};

it.each([
  ['red', true],
  ['green', false],
  ['unknown', false],
  ['pending', false],
])('offers Tell the leaders for state %s only when red', (state, expected) => {
  expect(mainRedNeedsTell({ ...row, state })).toBe(expected);
});

it('includes red time, attempt count and the current fix job', () => {
  expect(mainRedTellPrefill(row)).toBe('Re main on o/one: red 120 min, 2 attempts, fix job RQ-1. ');
});

it('handles unknown red time and attempts and omits the missing fix job', () => {
  expect(mainRedTellPrefill({ ...row, redMinutes: null, attempts: null, currentJob: null }))
    .toBe('Re main on o/one: red, attempts unknown. ');
});

it('uses the singular for one attempt', () => {
  expect(mainRedTellPrefill({ ...row, attempts: 1 })).toBe('Re main on o/one: red 120 min, 1 attempt, fix job RQ-1. ');
});

it('collapses whitespace and clamps each ID to 120 characters', () => {
  const repoSuffix = 'x'.repeat(114);
  const jobSuffix = 'x'.repeat(115);
  expect(mainRedTellPrefill({ ...row, repo: `  o/one\t\n${repoSuffix}cut`, currentJob: `  RQ-1\n\t${jobSuffix}cut` }))
    .toBe(`Re main on o/one ${repoSuffix}: red 120 min, 2 attempts, fix job RQ-1 ${jobSuffix}. `);
});
