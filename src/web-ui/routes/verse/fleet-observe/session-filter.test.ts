import { expect, it } from 'vitest';
import type { ObserveSession } from './observe-model.js';
import { filterSessionsByLane, sessionFilterText } from './session-filter.js';

const make = (job: string, lane: string): ObserveSession => ({
  job, repo: 'a/b', lane, tier: 'work', status: 'running', ageSeconds: 60, ageState: 'normal', laneTokensLastHour: null, etaMinutes: null,
});
const sessions = [make('j1', 'alpha'), make('j2', 'beta'), make('j3', 'alpha')];

it('returns every session in order when no lane is set', () => {
  expect(filterSessionsByLane(sessions, null).map((s) => s.job)).toEqual(['j1', 'j2', 'j3']);
});

it('keeps only the lane and its order', () => {
  expect(filterSessionsByLane(sessions, 'alpha').map((s) => s.job)).toEqual(['j1', 'j3']);
});

it('returns nothing for an unknown lane', () => {
  expect(filterSessionsByLane(sessions, 'gamma')).toEqual([]);
});

it('words the filter status for null, partial and empty results', () => {
  expect(sessionFilterText(3, 3, null)).toBeNull();
  expect(sessionFilterText(3, 14, 'devin')).toBe('Showing 3 of 14 sessions · lane devin');
  expect(sessionFilterText(0, 14, 'devin')).toBe('No sessions on lane devin (14 in total)');
});
