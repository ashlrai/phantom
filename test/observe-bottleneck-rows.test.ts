import { describe, expect, it } from 'vitest';
import { bottleneckChange, bottleneckRowText } from '../src/web-ui/routes/verse/fleet-observe/bottleneck-rows.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const H = 3_600_000;
const item = (o: Partial<Parameters<typeof bottleneckRowText>[0]> = {}) => ({
  id: 'b', metric: 'p50 merge wait', value: 14, unit: 'min', owner: 'eng-ops', before: 22, after: 14, verifiedAt: ago(3 * H), ...o,
});

describe('bottleneckChange', () => {
  it('down, up, flat', () => {
    expect(bottleneckChange({ before: 22, after: 14 })).toEqual({ direction: 'down', percent: -36 });
    expect(bottleneckChange({ before: 10, after: 11.2 })).toEqual({ direction: 'up', percent: 12 });
    expect(bottleneckChange({ before: 5, after: 5 })).toEqual({ direction: 'flat', percent: 0 });
  });
  it('before 0 has no percent', () => {
    expect(bottleneckChange({ before: 0, after: 3 })).toEqual({ direction: 'up', percent: null });
  });
  it('unknown or non-finite sides', () => {
    for (const [before, after] of [[null, 3], [3, null], [NaN, 3], [3, Infinity], [null, null]] as const)
      expect(bottleneckChange({ before, after })).toEqual({ direction: 'unknown', percent: null });
  });
});

describe('bottleneckRowText', () => {
  it('renders the headline example', () => {
    expect(bottleneckRowText(item(), NOW)).toBe('p50 merge wait: 14 min. Owner eng-ops. 22 → 14 min (−36%), verified 3h ago');
  });
  it('up and flat', () => {
    expect(bottleneckRowText(item({ before: 10, after: 12 }), NOW)).toContain('10 → 12 min (+20%)');
    expect(bottleneckRowText(item({ before: 7, after: 7 }), NOW)).toContain('7 → 7 min (no change)');
  });
  it('before 0 shows no percent', () => {
    expect(bottleneckRowText(item({ before: 0, after: 4 }), NOW)).toContain('0 → 4 min, verified');
  });
  it('one side unknown', () => {
    const t = bottleneckRowText(item({ before: null }), NOW);
    expect(t).toContain('before unknown, after 14 min');
    expect(t).not.toContain('%');
  });
  it('value null', () => {
    expect(bottleneckRowText(item({ value: null }), NOW)).toContain('p50 merge wait: unknown min.');
  });
  it('never prints null, NaN or Infinity', () => {
    const t = bottleneckRowText(item({ value: NaN, before: Infinity, after: -Infinity, verifiedAt: 'junk' }), NOW);
    expect(t).not.toMatch(/null|NaN|Infinity/);
  });
  it('verifiedAt future, unparseable, null', () => {
    expect(bottleneckRowText(item({ verifiedAt: ago(-2 * H) }), NOW)).toMatch(/, verified time unknown$/);
    expect(bottleneckRowText(item({ verifiedAt: 'nope' }), NOW)).toMatch(/, verified time unknown$/);
    expect(bottleneckRowText(item({ verifiedAt: null }), NOW)).toMatch(/\(−36%\)$/);
  });
});
