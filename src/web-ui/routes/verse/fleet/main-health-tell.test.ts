import { expect, it } from 'vitest';
import type { RedAgeRow } from '../../../../core/fleet/main-red-age.js';
import { mainHealthTellPrefill } from './main-health-tell.js';

const row: RedAgeRow = {
  repo: 'fake-org/fake-repo',
  state: 'red',
  redSince: '2026-01-01T00:00:00Z',
  redMinutes: 12,
  attempts: 2,
  currentJob: 'RQ-FAKE-FIX',
};

it('includes the red time, plural attempts, and fix job', () => {
  expect(mainHealthTellPrefill(row))
    .toBe('Re main on fake-org/fake-repo: red 12 min, 2 attempts, fix job RQ-FAKE-FIX. ');
});

it('labels an unknown red time', () => {
  expect(mainHealthTellPrefill({ ...row, redMinutes: null }))
    .toBe('Re main on fake-org/fake-repo: red, time unknown, 2 attempts, fix job RQ-FAKE-FIX. ');
});

it('labels an unknown attempt count', () => {
  expect(mainHealthTellPrefill({ ...row, attempts: null }))
    .toBe('Re main on fake-org/fake-repo: red 12 min, attempts unknown, fix job RQ-FAKE-FIX. ');
});

it('uses singular for one attempt', () => {
  expect(mainHealthTellPrefill({ ...row, attempts: 1 }))
    .toBe('Re main on fake-org/fake-repo: red 12 min, 1 attempt, fix job RQ-FAKE-FIX. ');
});

it('omits the fix job when there is none', () => {
  expect(mainHealthTellPrefill({ ...row, currentJob: null }))
    .toBe('Re main on fake-org/fake-repo: red 12 min, 2 attempts. ');
});
