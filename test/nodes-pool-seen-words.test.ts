import { describe, expect, it } from 'vitest';
import { seenWords } from '../src/core/fleet/nodes-pool-types.js';

const AS_OF = '2026-12-21T12:00:00.000Z';
const ago = (ms: number) => new Date(Date.parse(AS_OF) - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('seenWords', () => {
  it('says "just now" under a minute, including a clock slightly ahead of asOf', () => {
    expect(seenWords(ago(0), AS_OF)).toBe('seen just now');
    expect(seenWords(ago(29_000), AS_OF)).toBe('seen just now');
    expect(seenWords(ago(-5 * MIN), AS_OF)).toBe('seen just now');
  });

  it('counts minutes up to an hour, rounding to the nearest', () => {
    expect(seenWords(ago(30_000), AS_OF)).toBe('seen 1 min ago');
    expect(seenWords(ago(3 * MIN), AS_OF)).toBe('seen 3 min ago');
    expect(seenWords(ago(59 * MIN), AS_OF)).toBe('seen 59 min ago');
  });

  it('switches to hours at 60 minutes and to days at 48 hours', () => {
    expect(seenWords(ago(60 * MIN), AS_OF)).toBe('seen 1 h ago');
    expect(seenWords(ago(5 * HOUR), AS_OF)).toBe('seen 5 h ago');
    expect(seenWords(ago(47 * HOUR), AS_OF)).toBe('seen 47 h ago');
    expect(seenWords(ago(48 * HOUR), AS_OF)).toBe('seen 2 days ago');
    expect(seenWords(ago(10 * 24 * HOUR), AS_OF)).toBe('seen 10 days ago');
  });

  it('admits when the time cannot be read', () => {
    expect(seenWords('unknown', AS_OF)).toBe('seen time unknown');
    expect(seenWords(AS_OF, 'unknown')).toBe('seen time unknown');
    expect(seenWords('yesterday-ish', AS_OF)).toBe('seen time unknown');
    expect(seenWords('unknown', 'unknown')).toBe('seen time unknown');
  });
});
