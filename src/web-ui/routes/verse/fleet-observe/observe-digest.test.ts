import { describe, expect, it } from 'vitest';
import { observeDigest, type ObserveDigestInput } from './observe-digest.js';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const session = (status: 'running' | 'claimed' | 'held', ageState: 'normal' | 'long' | 'stuck' = 'normal') =>
  ({ status, ageState, job: 'job-x' });
const gauge = (over: Partial<ObserveDigestInput['gauges'][number]> = {}) =>
  ({ usedPercent: 10, limitReached: false, resetsAt: null, tone: 'ok' as const, ...over });

const base: ObserveDigestInput = {
  generatedAt: new Date(NOW - 40_000).toISOString(),
  sessions: [], laneCount: 0, heldLaneCount: 0, mergeCount: 0, revertCount: 0,
  gauges: [], stuckCount: 0, heldIncidentCount: 0, ciIncidentCount: 0,
};

describe('observeDigest', () => {
  it('writes the full digest', () => {
    const resetsAt = new Date(NOW + 72 * 60_000).toISOString();
    const text = observeDigest({
      ...base,
      sessions: [...Array(9).fill(session('running')), session('claimed'), session('claimed'), session('held', 'stuck'), session('running', 'stuck')] as never,
      laneCount: 9, heldLaneCount: 3, mergeCount: 14, revertCount: 1,
      gauges: [gauge({ limitReached: true, resetsAt, usedPercent: 100, tone: 'danger' }), gauge({ limitReached: true, usedPercent: 100, tone: 'danger', resetsAt: new Date(NOW + 90 * 60_000).toISOString() }), gauge({ usedPercent: 80, tone: 'warn' }), gauge(), gauge(), gauge(), gauge()],
      stuckCount: 2, heldIncidentCount: 1, ciIncidentCount: 3,
    }, NOW);
    expect(text).toBe([
      'Phantom fleet · snapshot 40s old',
      'Sessions: 10 running · 2 claimed · 1 held · 2 stuck?',
      'Lanes: 6 active · 3 held',
      'Merged in the last hour: 14 (1 revert)',
      'Quota: 2 at limit · 1 near limit · 4 ok · first back in 1h 12m',
      'Incidents: 2 stuck · 1 held lane · 3 CI',
    ].join('\n'));
  });

  it('omits every empty line', () => {
    expect(observeDigest(base, NOW)).toBe('Phantom fleet · snapshot 40s old');
  });

  it('says so when the snapshot age is unknown', () => {
    expect(observeDigest({ ...base, generatedAt: null }, NOW)).toBe('Phantom fleet · snapshot age unknown');
    expect(observeDigest({ ...base, generatedAt: 'not a date' }, NOW)).toBe('Phantom fleet · snapshot age unknown');
  });

  it('marks a stale snapshot', () => {
    const text = observeDigest({ ...base, generatedAt: new Date(NOW - 5 * 60_000).toISOString() }, NOW);
    expect(text).toBe('Phantom fleet · snapshot 5m 00s old (stale)');
  });

  it('shows the revert part only when there are reverts', () => {
    expect(observeDigest({ ...base, mergeCount: 4 }, NOW)).toContain('Merged in the last hour: 4\n'.trimEnd());
    expect(observeDigest({ ...base, mergeCount: 4 }, NOW)).not.toContain('revert');
    expect(observeDigest({ ...base, mergeCount: 4, revertCount: 2 }, NOW)).toContain('Merged in the last hour: 4 (2 reverts)');
  });

  it('treats non-finite and negative counts as zero', () => {
    const text = observeDigest({ ...base, laneCount: NaN, heldLaneCount: -1, mergeCount: Infinity, revertCount: NaN, stuckCount: -3, heldIncidentCount: NaN, ciIncidentCount: Infinity }, NOW);
    expect(text).toBe('Phantom fleet · snapshot 40s old');
    expect(text).not.toMatch(/\b0\b/);
  });

  it('never prints a job id', () => {
    const text = observeDigest({ ...base, sessions: [{ ...session('running'), job: 'RQ-SECRET-JOB' }] as never, laneCount: 1 }, NOW);
    expect(text).toContain('1 running');
    expect(text).not.toContain('RQ-SECRET-JOB');
  });
});
