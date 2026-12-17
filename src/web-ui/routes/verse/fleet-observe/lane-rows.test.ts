import { expect, it } from 'vitest';
import { laneRows, type LaneRow } from './lane-rows.js';
import type { ObserveLane } from './observe-model.js';

function lane(name: string, overrides: Partial<ObserveLane> = {}): ObserveLane {
  return { lane: name, running: 0, target: 2, queued: 0, held: false, heldReason: null, ...overrides };
}

it.each<[string, Partial<ObserveLane>, LaneRow]>([
  ['held with queued work', { held: true, heldReason: 'quota', queued: 5 },
    { lane: 'test', load: '0/2', queued: 5, state: 'held', stateText: 'held: quota', tone: 'danger' }],
  ['held at capacity without a reason', { held: true, running: 2 },
    { lane: 'test', load: '2/2', queued: 0, state: 'held', stateText: 'held: reason unknown', tone: 'danger' }],
  ['idle with queued work', { queued: 5 },
    { lane: 'test', load: '0/2', queued: 5, state: 'idle', stateText: 'idle, 5 queued', tone: 'warn' }],
  ['at capacity', { running: 2 },
    { lane: 'test', load: '2/2', queued: 0, state: 'full', stateText: 'full', tone: undefined }],
  ['over capacity', { running: 3, queued: 1 },
    { lane: 'test', load: '3/2', queued: 1, state: 'full', stateText: 'full', tone: undefined }],
  ['running below capacity with queued work', { running: 1, queued: 1 },
    { lane: 'test', load: '1/2', queued: 1, state: 'ok', stateText: 'ok', tone: undefined }],
  ['waiting without queued work', {},
    { lane: 'test', load: '0/2', queued: 0, state: 'ok', stateText: 'ok', tone: undefined }],
  ['queued with zero target', { target: 0, queued: 1 },
    { lane: 'test', load: '0/0', queued: 1, state: 'ok', stateText: 'ok', tone: undefined }],
  ['running with zero target', { target: 0, running: 1 },
    { lane: 'test', load: '1/0', queued: 0, state: 'ok', stateText: 'ok', tone: undefined }],
])('formats a lane that is %s', (_name, overrides, expected) => {
  expect(laneRows([lane('test', overrides)])).toStrictEqual([expected]);
});

it('skips switched-off lanes but keeps held lanes with zero counts', () => {
  expect(laneRows([
    lane('off', { target: 0 }),
    lane('held', { target: 0, held: true }),
  ]).map((row) => row.lane)).toEqual(['held']);
});

it('sorts held first, then idle, then by running count and lane name', () => {
  const rows = laneRows([
    lane('beta-full', { running: 2 }),
    lane('beta-idle', { queued: 2 }),
    lane('alpha-ok', { running: 2, target: 3 }),
    lane('beta-held', { held: true }),
    lane('busy-ok', { running: 10, target: 11 }),
    lane('alpha-idle', { queued: 1 }),
    lane('busy-held', { held: true, running: 1 }),
  ]);

  expect(rows.map((row) => row.lane)).toEqual([
    'busy-held', 'beta-held', 'alpha-idle', 'beta-idle', 'busy-ok', 'alpha-ok', 'beta-full',
  ]);
});
