import { expect, it } from 'vitest';
import { formatRelative } from '../autonomy/format.js';
import { lastActiveText, sortByLastActive } from './roster-activity.js';

const nowMs = Date.parse('2026-01-10T12:00:00.000Z');

it.each([null, '', 'garbage'])('shows never seen for %j', (lastActivity) => {
  expect(lastActiveText(lastActivity, nowMs)).toBe('never seen');
});

it('uses the shared relative time format', () => {
  const lastActivity = new Date(nowMs - 4 * 60_000).toISOString();
  expect(lastActiveText(lastActivity, nowMs)).toBe(formatRelative(lastActivity, nowMs));
});

it('shows just now for a future timestamp', () => {
  const lastActivity = new Date(nowMs + 60_000).toISOString();
  expect(lastActiveText(lastActivity, nowMs)).toBe('just now');
});

it('sorts newest first and preserves the order of ties and unknowns without mutating the input', () => {
  const rows = Object.freeze([
    { id: 'missing', lastActivity: null },
    { id: 'older', lastActivity: '2026-01-10T11:55:00.000Z' },
    { id: 'invalid', lastActivity: 'garbage' },
    { id: 'newer', lastActivity: '2026-01-10T11:56:00.000Z' },
    { id: 'tie', lastActivity: '2026-01-10T10:56:00.000-01:00' },
  ]);

  const sorted = sortByLastActive(rows);

  expect(sorted).not.toBe(rows);
  expect(sorted.map(({ id }) => id)).toEqual(['newer', 'tie', 'older', 'missing', 'invalid']);
  expect(rows.map(({ id }) => id)).toEqual(['missing', 'older', 'invalid', 'newer', 'tie']);
});
