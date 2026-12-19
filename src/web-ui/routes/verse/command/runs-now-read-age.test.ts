import { expect, it } from 'vitest';
import { runsNowReadAge } from './runs-now-read-age.js';

const now = Date.parse('2026-01-01T12:00:00Z');
const generated = (ageMs: number) => new Date(now - ageMs).toISOString();

it('omits unparseable timestamps', () => {
  expect(runsNowReadAge('now', now, false)).toBeNull();
  expect(runsNowReadAge('now', now, true)).toBeNull();
});

it.each([
  [12_000, 'as of 12 sec ago', false],
  [60_000, 'as of 1 min ago', false],
  [61_000, 'as of 1 min ago', true],
  [7_200_000, 'as of 2 h ago', true],
  [259_200_000, 'as of 3 d ago', true],
  [-12_000, 'as of 0 sec ago', false],
] as const)('formats an age of %i ms', (age, text, stale) => {
  expect(runsNowReadAge(generated(age), now, false)).toEqual({ text, stale, failed: false });
});

it('reports a failed refresh even while the snapshot is fresh', () => {
  expect(runsNowReadAge(generated(12_000), now, true)).toEqual({
    text: 'last refresh failed · showing as of 12 sec ago', stale: false, failed: true,
  });
});
