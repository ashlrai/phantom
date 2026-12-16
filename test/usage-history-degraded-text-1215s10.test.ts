import { describe, expect, it } from 'vitest';
import { USAGE_HISTORY_SCHEMA, usageHistoryText, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-15T12:00:00.000Z');
const snapshot: UsageHistoryV1 = {
  schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: '2026-12-15T12:00:00.000Z',
  source_state: 'degraded',
  pools: [{
    pool: 'synthetic-pool', pace: 'unknown', reason: 'not enough readings', used_pct: null,
    observed_at: '2026-12-15T11:00:00.000Z', reset_at: '2026-12-16T12:00:00.000Z',
    window_start: null, points: [{ at: '2026-12-15T11:00:00.000Z', used_pct: 25 }],
    ideal: null, ideal_pct: null, resets: [],
    runway: { verdict: 'unknown', pace_per_hour: null, pace_6h_per_hour: null, runway_hours: null,
      hours_to_reset: null, hours_early: null, unspent_pct: null, target_pace_per_hour: null,
      advice: null, reason: 'not enough readings', sentence: 'Synthetic pool runway is unknown.' },
  }],
};

describe('usage history source health text', () => {
  it('leads with degraded evidence while retaining the pool and runway', () => {
    const lines = usageHistoryText(snapshot, now);
    expect(lines[0]).toBe('Usage history evidence is degraded; current usage and pace should not be treated as fully verified.');
    expect(lines).toContain('Synthetic pool runway is unknown.');
    expect(lines[4]).toContain('synthetic-pool: unknown, pace unknown, resets');
    expect(lines[4]).toContain('(in 1d 0h)');
    expect(lines[5]).toContain('1 reading this window ▃; not enough readings');
  });

  it('keeps healthy output free of the warning', () => {
    const lines = usageHistoryText({ ...snapshot, source_state: 'healthy' }, now);
    expect(lines[0]).toBe('Synthetic pool runway is unknown.');
    expect(lines.join('\n')).not.toContain('evidence is degraded');
  });

  it('keeps empty degraded and missing messages', () => {
    expect(usageHistoryText({ ...snapshot, pools: [] }, now)).toEqual(['Usage history unavailable (unknown).']);
    expect(usageHistoryText({ ...snapshot, source_state: 'missing', pools: [] }, now)).toEqual(['No readings yet.']);
  });
});
