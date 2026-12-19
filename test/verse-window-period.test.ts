import { describe, expect, it } from 'vitest';
import { projectPeriod } from '../src/web-ui/routes/verse/usage/window-period.js';

const RESET = '2026-12-20T00:00:00.000Z';
const WEEK = 7 * 86_400_000;

describe('projectPeriod', () => {
  it('starts a weekly-deadline window seven days before its reset', () => {
    expect(projectPeriod({ kind: 'weekly-deadline', at: RESET }, RESET)).toEqual({
      startsAt: new Date(Date.parse(RESET) - WEEK).toISOString(),
      basis: 'weekly',
    });
  });

  it('keeps a provider-reported fixed period start, normalised to ISO', () => {
    expect(projectPeriod({ kind: 'fixed-period', at: RESET, startsAt: '2026-12-01T00:00:00Z' }, RESET))
      .toEqual({ startsAt: '2026-12-01T00:00:00.000Z', basis: 'reported' });
  });

  it('matches the reset by instant, not by string spelling', () => {
    expect(projectPeriod({ kind: 'weekly-deadline', at: '2026-12-20T02:00:00+02:00' }, RESET)?.basis).toBe('weekly');
  });

  it.each([
    ['a provenance naming a different reset', { kind: 'weekly-deadline', at: '2026-12-21T00:00:00.000Z' }],
    ['an unqualified kind', { kind: 'rolling', at: RESET }],
    ['a missing kind', { at: RESET }],
    ['a missing at', { kind: 'weekly-deadline' }],
    ['an empty at', { kind: 'weekly-deadline', at: '' }],
    ['an unparseable at', { kind: 'weekly-deadline', at: 'soon' }],
    ['a fixed period with no start', { kind: 'fixed-period', at: RESET }],
    ['a fixed period with an unreadable start', { kind: 'fixed-period', at: RESET, startsAt: 'yesterday' }],
    ['a fixed period starting at the reset', { kind: 'fixed-period', at: RESET, startsAt: RESET }],
    ['a fixed period starting after the reset', { kind: 'fixed-period', at: RESET, startsAt: '2026-12-25T00:00:00Z' }],
  ])('has no known start for %s', (_name, raw) => {
    expect(projectPeriod(raw, RESET)).toBeNull();
  });

  it.each([null, undefined, 'weekly-deadline', 7, [], [{ kind: 'weekly-deadline', at: RESET }]])(
    'has no known start for a non-object provenance (%j)', raw => {
      expect(projectPeriod(raw, RESET)).toBeNull();
    });

  it('has no known start when the window has no readable reset', () => {
    const raw = { kind: 'weekly-deadline', at: RESET };
    expect(projectPeriod(raw, null)).toBeNull();
    expect(projectPeriod(raw, 'not a date')).toBeNull();
  });
});
