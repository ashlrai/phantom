import { expect, it } from 'vitest';
import { incidentWhenText } from './incident-when.js';

const nowMs = Date.parse('2026-12-16T12:00:00.000Z');

it.each(['', 'garbage'])('omits the time for %j', (at) => {
  expect(incidentWhenText(at, nowMs)).toBeNull();
});

it.each([
  ['2026-12-16T11:55:00.000Z', '5m ago'],
  ['2026-12-14T12:00:00.000Z', '2d ago'],
  ['2026-12-16T12:10:00.000Z', '0s ago'],
])('formats %s as %s and keeps the original timestamp', (at, text) => {
  expect(incidentWhenText(at, nowMs)).toEqual({ text, title: at });
});
