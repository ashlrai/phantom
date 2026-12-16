import { expect, it } from 'vitest';
import { laneStarve, laneStarveText, starvedLaneCount } from './lane-starve.js';

const waiting = { running: 0, target: 3, queued: 6, held: false };

it('reports queued work and every free slot on an idle lane', () => {
  const starve = laneStarve(waiting);
  expect(starve).toEqual({ kind: 'starved', queued: 6, free: 3 });
  expect(laneStarveText(starve)).toBe('6 queued · 3 free slots idle');
});

it('uses singular slot text when a lane has one free slot', () => {
  const starve = laneStarve({ ...waiting, running: 2, queued: 1 });
  expect(laneStarveText(starve)).toBe('1 queued · 1 free slot idle');
});

it('reports queued work on a lane with no slots', () => {
  const starve = laneStarve({ ...waiting, target: 0, queued: 3 });
  expect(starve).toEqual({ kind: 'no-slots', queued: 3 });
  expect(laneStarveText(starve)).toBe('3 queued · no slots');
});

it.each([
  ['held', { held: true }],
  ['empty queue', { queued: 0 }],
  ['full', { running: 3, queued: 9 }],
  ['NaN running count', { running: NaN }],
  ['infinite target', { target: Infinity }],
  ['negative running count', { running: -1 }],
  ['negative target', { target: -1 }],
  ['negative queue count', { queued: -1 }],
] as const)('returns no warning for a lane with %s', (_name, overrides) => {
  const starve = laneStarve({ ...waiting, ...overrides });
  expect(starve).toBeNull();
  expect(laneStarveText(starve)).toBeNull();
});

it('counts only lanes with free slots and queued work', () => {
  expect(starvedLaneCount([
    waiting,
    { ...waiting, running: 2 },
    { ...waiting, running: 3 },
    { ...waiting, held: true },
    { ...waiting, target: 0 },
    { ...waiting, queued: 0 },
  ])).toBe(2);
});
