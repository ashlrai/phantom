import { describe, expect, it } from 'vitest';
import { seenWords } from '../src/core/fleet/nodes-pool-types.js';

const NOW = '2026-12-19T12:00:00.000Z';
const ago = (ms: number): string => new Date(Date.parse(NOW) - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('seenWords', () => {
  it.each([
    [0, 'seen just now'],
    [29 * 1000, 'seen just now'],
    [31 * 1000, 'seen 1 min ago'],
    [3 * MIN, 'seen 3 min ago'],
    [59 * MIN, 'seen 59 min ago'],
    [60 * MIN, 'seen 1 h ago'],
    [5 * HOUR, 'seen 5 h ago'],
    [47 * HOUR, 'seen 47 h ago'],
    [48 * HOUR, 'seen 2 days ago'],
    [10 * 24 * HOUR, 'seen 10 days ago'],
  ])('reads an age of %i ms as "%s"', (age, words) => {
    expect(seenWords(ago(age), NOW)).toBe(words);
  });

  it('never reports a future last-seen time as negative', () => {
    expect(seenWords(ago(-10 * MIN), NOW)).toBe('seen just now');
  });

  it.each([
    ['unknown', NOW],
    [ago(MIN), 'unknown'],
    ['unknown', 'unknown'],
    ['garbage', NOW],
    [ago(MIN), 'garbage'],
  ])('says the time is unknown for (%s, %s)', (lastSeen, asOf) => {
    expect(seenWords(lastSeen, asOf)).toBe('seen time unknown');
  });
});
