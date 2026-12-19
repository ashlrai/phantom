/** Public contract of tickStaleness, the tick age every fleet card and the Operations deck show. */
import { describe, expect, it } from 'vitest';
import { tickStaleness } from './tick-staleness.js';

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();
const unknown = { level: 'unknown', ageSeconds: null, text: 'tick unknown' };

describe('tickStaleness', () => {
  it('reads a tick under five minutes old as fresh', () => {
    expect(tickStaleness(ago(0), NOW)).toEqual({ level: 'fresh', ageSeconds: 0, text: 'tick 0 s ago' });
    expect(tickStaleness(ago(40), NOW)).toEqual({ level: 'fresh', ageSeconds: 40, text: 'tick 40 s ago' });
    expect(tickStaleness(ago(299), NOW)).toEqual({ level: 'fresh', ageSeconds: 299, text: 'tick 4 min ago' });
  });

  it('turns late at five minutes and stale at twenty', () => {
    expect(tickStaleness(ago(300), NOW)).toEqual({ level: 'late', ageSeconds: 300, text: 'tick 5 min ago' });
    expect(tickStaleness(ago(1199), NOW)).toEqual({ level: 'late', ageSeconds: 1199, text: 'tick 19 min ago' });
    expect(tickStaleness(ago(1200), NOW)).toEqual({ level: 'stale', ageSeconds: 1200, text: 'tick 20 min ago' });
  });

  it('keeps counting a long-stale tick in hours and days', () => {
    expect(tickStaleness(ago(3 * 3600 + 120), NOW).text).toBe('tick 3 h 2 min ago');
    expect(tickStaleness(ago(2 * 86_400), NOW)).toEqual({ level: 'stale', ageSeconds: 172_800, text: 'tick 2 d ago' });
  });

  it('never lets the level and the words disagree at a sub-second boundary', () => {
    // 299.5 s rounds to 300: the row says "5 min" and is late, not "4 min" and late.
    expect(tickStaleness(ago(299.5), NOW)).toEqual({ level: 'late', ageSeconds: 300, text: 'tick 5 min ago' });
    expect(tickStaleness(ago(299.4), NOW)).toEqual({ level: 'fresh', ageSeconds: 299, text: 'tick 4 min ago' });
  });

  it('treats up to a minute of clock skew as a tick that just happened', () => {
    expect(tickStaleness(ago(-30), NOW)).toEqual({ level: 'fresh', ageSeconds: 0, text: 'tick 0 s ago' });
    expect(tickStaleness(ago(-60), NOW)).toEqual({ level: 'fresh', ageSeconds: 0, text: 'tick 0 s ago' });
  });

  it('refuses to guess an age for a tick further in the future', () => {
    expect(tickStaleness(ago(-61), NOW)).toEqual(unknown);
    expect(tickStaleness(ago(-86_400), NOW)).toEqual(unknown);
  });

  it('reports a missing or unreadable tick as unknown', () => {
    expect(tickStaleness(null, NOW)).toEqual(unknown);
    expect(tickStaleness('', NOW)).toEqual(unknown);
    expect(tickStaleness('not a date', NOW)).toEqual(unknown);
  });

  it('reports unknown, not stale, when the clock itself is unreadable', () => {
    expect(tickStaleness(ago(10), Number.NaN)).toEqual(unknown);
    expect(tickStaleness(ago(10), Number.POSITIVE_INFINITY)).toEqual(unknown);
  });
});
