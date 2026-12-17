import { describe, expect, it } from 'vitest';
import { quotaSummary, type QuotaSummaryGauge } from './quota-summary.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const g = (over: Partial<QuotaSummaryGauge> = {}): QuotaSummaryGauge =>
  ({ usedPercent: 10, limitReached: false, resetsAt: null, tone: 'ok', ...over });
const full = (resetsAt: string | null): QuotaSummaryGauge => g({ usedPercent: 100, limitReached: true, resetsAt, tone: 'danger' });

describe('quotaSummary', () => {
  it('gives null text for an empty list', () => {
    expect(quotaSummary([], NOW)).toEqual({ text: null, atLimit: 0, near: 0, ok: 0, unknown: 0 });
  });

  it('summarises all-ok gauges', () => {
    const s = quotaSummary([g(), g({ usedPercent: 50 })], NOW);
    expect(s.text).toBe('2 ok');
    expect(s.ok).toBe(2);
  });

  it('counts a mixed list in order', () => {
    const s = quotaSummary([
      full('2026-12-16T13:12:00Z'), full('2026-12-16T15:00:00Z'),
      g({ usedPercent: 80, tone: 'warn' }),
      g(), g(), g(), g(),
      g({ usedPercent: null }),
    ], NOW);
    expect(s).toMatchObject({ atLimit: 2, near: 1, ok: 4, unknown: 1 });
    expect(s.text).toBe('2 at limit · 1 near limit · 4 ok · 1 unknown · first back in 1h 12m');
  });

  it('takes the earliest reset among at-limit gauges only', () => {
    const s = quotaSummary([
      full('2026-12-16T14:00:00Z'),
      g({ usedPercent: 95, tone: 'danger', resetsAt: '2026-12-16T12:05:00Z' }),
    ], NOW);
    expect(s.text).toBe('1 at limit · 1 near limit · first back in 2h 00m');
  });

  it('says reset time unknown for unparsable or past resets', () => {
    expect(quotaSummary([full('not-a-date')], NOW).text).toBe('1 at limit · reset time unknown');
    expect(quotaSummary([full('2026-12-16T11:00:00Z'), full(null)], NOW).text).toBe('2 at limit · reset time unknown');
  });

  it('counts NaN usedPercent as unknown', () => {
    const s = quotaSummary([g({ usedPercent: NaN }), g({ usedPercent: Infinity })], NOW);
    expect(s).toMatchObject({ unknown: 2, ok: 0, near: 0 });
    expect(s.text).toBe('2 unknown');
  });
});
