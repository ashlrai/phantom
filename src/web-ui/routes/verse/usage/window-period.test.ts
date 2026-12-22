import { describe, expect, it } from 'vitest';
import { projectPeriod } from './window-period.js';

const END = '2026-12-14T00:00:00.000Z';

describe('projectPeriod', () => {
  it('reports the provider-given start of a fixed period', () => {
    expect(projectPeriod({ kind: 'fixed-period', at: END, startsAt: '2026-12-01T00:00:00Z' }, END))
      .toEqual({ startsAt: '2026-12-01T00:00:00.000Z', basis: 'reported' });
  });

  it('puts a weekly deadline seven days before its reset', () => {
    expect(projectPeriod({ kind: 'weekly-deadline', at: END }, END))
      .toEqual({ startsAt: '2026-12-07T00:00:00.000Z', basis: 'weekly' });
  });

  it('matches the reset by instant, not by spelling', () => {
    expect(projectPeriod({ kind: 'weekly-deadline', at: '2026-12-14T02:00:00+02:00' }, END)?.basis).toBe('weekly');
  });

  it('has no start when the provenance names a different reset than the window', () => {
    expect(projectPeriod({ kind: 'weekly-deadline', at: '2026-12-15T00:00:00Z' }, END)).toBeNull();
  });

  it('has no start without a readable reset', () => {
    const raw = { kind: 'weekly-deadline', at: END };
    expect(projectPeriod(raw, null)).toBeNull();
    expect(projectPeriod(raw, 'not a date')).toBeNull();
    expect(projectPeriod({ kind: 'weekly-deadline', at: 'soon' }, 'soon')).toBeNull();
    expect(projectPeriod({ kind: 'weekly-deadline' }, END)).toBeNull();
  });

  it('refuses a fixed period whose start is missing, unreadable or not before the reset', () => {
    expect(projectPeriod({ kind: 'fixed-period', at: END }, END)).toBeNull();
    expect(projectPeriod({ kind: 'fixed-period', at: END, startsAt: 'later' }, END)).toBeNull();
    expect(projectPeriod({ kind: 'fixed-period', at: END, startsAt: END }, END)).toBeNull();
    expect(projectPeriod({ kind: 'fixed-period', at: END, startsAt: '2026-12-20T00:00:00Z' }, END)).toBeNull();
  });

  it('draws nothing for other kinds or non-object provenance', () => {
    expect(projectPeriod({ kind: 'rolling', at: END }, END)).toBeNull();
    for (const raw of [null, undefined, 'weekly-deadline', 7, [], [{ kind: 'weekly-deadline', at: END }]]) {
      expect(projectPeriod(raw, END)).toBeNull();
    }
  });
});
