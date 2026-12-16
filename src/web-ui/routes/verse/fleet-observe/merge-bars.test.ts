import { expect, it } from 'vitest';
import { mergeBarHeights } from './merge-bars.js';

function days(...counts: Array<number | null>) {
  return counts.map((merged, index) => ({ date: `2026-12-0${index + 1}`, merged }));
}

it('scales known counts to the peak and labels each day', () => {
  expect(mergeBarHeights(days(40, 20, 0))).toEqual([
    { date: '2026-12-01', heightPx: 36, unknown: false, label: '2026-12-01: 40 merged' },
    { date: '2026-12-02', heightPx: 18, unknown: false, label: '2026-12-02: 20 merged' },
    { date: '2026-12-03', heightPx: 2, unknown: false, label: '2026-12-03: 0 merged' },
  ]);
});

it('fills the strip for a single positive day', () => {
  expect(mergeBarHeights(days(1))[0]?.heightPx).toBe(36);
});

it('handles zero counts and empty input', () => {
  expect(mergeBarHeights(days(0, 0)).map(({ heightPx }) => heightPx)).toEqual([2, 2]);
  expect(mergeBarHeights([])).toEqual([]);
});

it('marks missing and invalid counts unknown without affecting the known scale', () => {
  const invalidDays = days(null, NaN, -1, Infinity);
  const unknownBars = invalidDays.map(({ date }) => ({
    date, heightPx: 36, unknown: true, label: `${date}: merged count unknown`,
  }));
  expect(mergeBarHeights(invalidDays)).toEqual(unknownBars);
  expect(mergeBarHeights(days(null, NaN, -1, Infinity, 40, 20))).toEqual([
    ...unknownBars,
    { date: '2026-12-05', heightPx: 36, unknown: false, label: '2026-12-05: 40 merged' },
    { date: '2026-12-06', heightPx: 18, unknown: false, label: '2026-12-06: 20 merged' },
  ]);
});

it('keeps every height within the strip, even with a large peak or a small cap', () => {
  expect(mergeBarHeights(days(1000, 250, 0, null)).map(({ heightPx }) => heightPx)).toEqual([36, 9, 2, 36]);
  expect(mergeBarHeights(days(1000, 0, null), 1).map(({ heightPx }) => heightPx)).toEqual([1, 1, 1]);
});
