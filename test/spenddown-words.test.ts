import { describe, expect, it } from 'vitest';
import { dayAndHour, poolSentence, queuedText, slotsText, SPENDDOWN_SCHEMA } from '../src/core/fleet/spenddown-words.js';

type Row = Parameters<typeof poolSentence>[0];
const row = (over: Partial<Row> = {}): Row => ({
  label: 'Claude', state: 'on-pace', used_frac: 0.45, resets_in_h: 144, reset_at: null,
  projected_at_reset: null, blocked: null, ...over,
} as Row);

describe('poolSentence', () => {
  it('reads the documented example for an on-pace pool', () => {
    expect(poolSentence(row())).toBe('Claude: 45% used, 6 days left, on pace');
  });
  it('says unknown, not 0%, when there is no reading', () => {
    expect(poolSentence(row({ used_frac: null, state: 'under', blocked: 'sign-in' }))).toBe('Claude: unknown');
  });
  it('treats an idle pool as on pace', () => {
    expect(poolSentence(row({ state: 'idle', used_frac: 0 }))).toContain('0% used, 6 days left, on pace');
  });
  it('names the sign-in block ahead of any pace word', () => {
    expect(poolSentence(row({ blocked: 'sign-in', state: 'over' }))).toContain(', blocked: sign-in');
  });
  it('quantifies waste for a pool behind pace and stays honest when the projection is unknown', () => {
    expect(poolSentence(row({ state: 'under', projected_at_reset: 0.88 }))).toMatch(/behind: will leave 12% unused$/);
    expect(poolSentence(row({ state: 'under', projected_at_reset: null }))).toMatch(/behind: will leave some unused$/);
  });
  it('warns about running out early when ahead of pace', () => {
    expect(poolSentence(row({ state: 'over', used_frac: 0.9 }))).toBe('Claude: 90% used, 6 days left, ahead: will run out early');
  });
  it('says spent, with the reset day and hour only when the reset is known', () => {
    expect(poolSentence(row({ state: 'drained', used_frac: 1, reset_at: null }))).toMatch(/, spent$/);
    const known = poolSentence(row({ state: 'drained', used_frac: 1, reset_at: '2026-12-25T18:00:00Z' }));
    expect(known).toMatch(/, spent until [A-Z][a-z]{2} \d{1,2} (AM|PM)$/);
  });
  it('falls back to unknown pace for an unknown state', () => {
    expect(poolSentence(row({ state: 'unknown' }))).toMatch(/, unknown$/);
  });
  it('words the time left: unknown, under an hour, singular and plural hours, days', () => {
    const left = (hours: number | null) => poolSentence(row({ resets_in_h: hours }));
    expect(left(null)).toContain('reset time unknown');
    expect(left(0)).toContain('under an hour left');
    expect(left(0.9)).toContain('under an hour left');
    expect(left(1)).toContain(', 1 hour left');
    expect(left(5.4)).toContain(', 5 hours left');
    expect(left(47)).toContain(', 47 hours left');
    expect(left(48)).toContain(', 2 days left');
    expect(left(72)).toContain(', 3 days left');
  });
  it('rounds the used share to a whole percent', () => {
    expect(poolSentence(row({ used_frac: 0.456 }))).toContain('46% used');
  });
});

describe('dayAndHour', () => {
  it('prints a short weekday and a 12-hour clock with a plain space', () => {
    const text = dayAndHour('2026-12-25T18:00:00Z');
    expect(text).toMatch(/^[A-Z][a-z]{2} \d{1,2} (AM|PM)$/);
    expect(text).not.toMatch(/[\u00a0\u202f]/);
  });
});

describe('slotsText', () => {
  it('reads running of slots and queued', () => {
    expect(slotsText(2, 3, 5)).toBe('2 running of 3 slots, 5 queued');
  });
  it('never turns an unreported figure into zero', () => {
    expect(slotsText(null, 3, null)).toBe('running unknown, queue unknown');
    expect(slotsText(0, null, 0)).toBe('0 running, 0 queued');
  });
});

describe('queuedText', () => {
  it('distinguishes unknown from empty from hours', () => {
    expect(queuedText(null)).toBe('queued: unknown');
    expect(queuedText(0)).toBe('nothing queued');
    expect(queuedText(3.5)).toBe('3.5 h queued');
  });
});

it('keeps the wire schema name stable', () => {
  expect(SPENDDOWN_SCHEMA).toBe('pools.spenddown.v1');
});
