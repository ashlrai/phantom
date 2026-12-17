import { expect, it } from 'vitest';
import { snapshotFreshness, STALE_AFTER_MS } from './snapshot-freshness.js';

const NOW = Date.parse('2026-12-16T08:00:00.000Z');
const stamp = (ageMs: number) => new Date(NOW - ageMs).toISOString();

it.each([null, 'not a timestamp'])('reports unknown freshness for %s', (generatedAt) => {
  expect(snapshotFreshness(generatedAt, NOW)).toEqual({ state: 'unknown', ageMs: null, text: null });
});

it('treats a future snapshot as fresh with zero age', () => {
  expect(snapshotFreshness(stamp(-120_000), NOW)).toEqual({ state: 'fresh', ageMs: 0, text: null });
});

it('is fresh one millisecond before the threshold', () => {
  expect(snapshotFreshness(stamp(119_999), NOW)).toEqual({ state: 'fresh', ageMs: 119_999, text: null });
});

it('reports the warning at exactly two minutes', () => {
  expect(STALE_AFTER_MS).toBe(120_000);
  expect(snapshotFreshness(stamp(120_000), NOW)).toEqual({
    state: 'stale',
    ageMs: 120_000,
    text: 'Fleet snapshot is 2m 00s old. Lanes and sessions may have changed.',
  });
});

it('formats an age of several hours', () => {
  const ageMs = (7 * 60 + 15) * 60_000;
  expect(snapshotFreshness(stamp(ageMs), NOW)).toEqual({
    state: 'stale',
    ageMs,
    text: 'Fleet snapshot is 7h 15m old. Lanes and sessions may have changed.',
  });
});
