import { describe, expect, it } from 'vitest';
import {
  antigravityGroupsSchema,
  antigravityPollState,
  antigravityQuota,
  formatAntigravityQuota,
} from '../src/core/usage/resource-live/antigravity-quota.js';
import { IDLE_POLL_MS } from '../src/core/usage/resource-live/cadence.js';
import type { PollState, ResourceLiveReading } from '../src/core/usage/resource-live/types.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

function reading(over: Partial<ResourceLiveReading> = {}): ResourceLiveReading {
  return {
    id: 'agy', label: 'Antigravity', lane: 'agy', class: 'included', verified: true, confidence: 'high',
    used: null, limit: null, unit: null, used_pct: null, remaining: null, reset_at: null, expires_at: null,
    source: 'antigravity-cli-status', source_tier: null, observed_at: iso(NOW - 60_000), stale_after: iso(NOW + HOUR),
    execution_context: 'gui-resident',
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining: 0.25, reset_at: iso(NOW + 5 * HOUR) }] }],
    ...over,
  } as ResourceLiveReading;
}
const poll: PollState = {
  last_polled_at: iso(NOW), next_poll_at: iso(NOW + 60_000), interval_s: 60, active: false, fingerprint: null,
};

describe('antigravityQuota', () => {
  it('reports a current verified GUI reading with its remaining fractions', () => {
    const q = antigravityQuota(reading(), NOW);
    expect(q.groups?.[0]?.buckets[0]?.remaining).toBe(0.25);
    expect(q.reset_at).toBeNull();
    expect(q.reason).toBeNull();
  });

  it('nulls the remaining of a bucket whose window already reset', () => {
    const q = antigravityQuota(reading({ groups: [{ name: 'G', buckets: [{ id: 'a', window: 'weekly', remaining: 0, reset_at: iso(NOW - 1) }] }] }), NOW);
    expect(q.groups?.[0]?.buckets[0]?.remaining).toBeNull();
    expect(q.reason).toBeNull();
  });

  it.each([
    ['stale', { stale_after: iso(NOW - 1) }],
    ['observed in the future', { observed_at: iso(NOW + 1000) }],
    ['unverified', { verified: false }],
    ['ssh context', { execution_context: 'ssh' as const }],
    ['wrong source', { source: 'other' }],
  ])('treats a %s reading as unknown rather than quota', (_name, over) => {
    const q = antigravityQuota(reading(over), NOW);
    expect(q.groups).toBeNull();
    expect(q.reset_at).toBeNull();
  });

  it('falls back to a fixed reason when there is no reading at all', () => {
    expect(antigravityQuota(undefined, NOW)).toMatchObject({ execution_context: 'unknown', groups: null, reason: 'source-returned-nothing' });
  });

  it('is exhausted only when every group has an exhausted bucket, until the earliest group reset', () => {
    const early = iso(NOW + 2 * HOUR), late = iso(NOW + 9 * HOUR);
    const both = antigravityQuota(reading({ groups: [
      { name: 'A', buckets: [{ id: 'a1', window: 'weekly', remaining: 0, reset_at: early }, { id: 'a2', window: 'weekly', remaining: 0, reset_at: iso(NOW + 3 * HOUR) }] },
      { name: 'B', buckets: [{ id: 'b1', window: 'weekly', remaining: 0, reset_at: late }] },
    ] }), NOW);
    // Group A frees at its LAST exhausted bucket (3h); the pool frees at the earliest group (3h, not 9h).
    expect(both.reset_at).toBe(iso(NOW + 3 * HOUR));
    expect(both.reason).toBe('quota_exhausted_until_reset');

    const partial = antigravityQuota(reading({ groups: [
      { name: 'A', buckets: [{ id: 'a1', window: 'weekly', remaining: 0, reset_at: early }] },
      { name: 'B', buckets: [{ id: 'b1', window: 'weekly', remaining: 0.5, reset_at: late }] },
    ] }), NOW);
    expect(partial.reset_at).toBeNull();
    expect(partial.reason).toBeNull();
  });
});

describe('formatAntigravityQuota', () => {
  it('prints percentages per bucket and the reset time', () => {
    const lines = formatAntigravityQuota(antigravityQuota(reading(), NOW));
    expect(lines[0]).toBe('Antigravity (gui-resident): official CLI quota');
    expect(lines[1]).toBe(`  Gemini Models · gemini-weekly: 25% remaining · resets ${iso(NOW + 5 * HOUR)}`);
  });
  it('says unknown with the reason when there are no groups', () => {
    expect(formatAntigravityQuota(antigravityQuota(reading({ verified: false, reason: 'identity_mismatch' }), NOW)))
      .toEqual(['Antigravity (gui-resident): unknown (identity_mismatch)']);
  });
});

describe('antigravityPollState', () => {
  it('leaves non-Antigravity polling untouched', () => {
    expect(antigravityPollState(reading({ execution_context: undefined }), undefined, poll, NOW)).toBe(poll);
  });
  it('wakes two minutes before a reset sooner than the idle interval and tracks sorted future resets only', () => {
    const state = antigravityPollState(reading({ groups: [{ name: 'G', buckets: [
      { id: 'a', window: 'w', remaining: 0.5, reset_at: iso(NOW + 5 * HOUR) },
      { id: 'b', window: 'w', remaining: 0.5, reset_at: iso(NOW + 8 * 60_000) },
      { id: 'c', window: 'w', remaining: 0.5, reset_at: iso(NOW - 1000) },
    ] }] }), undefined, poll, NOW);
    expect(state.reset_checks).toEqual([iso(NOW + 8 * 60_000), iso(NOW + 5 * HOUR)]);
    expect(state.interval_s).toBe((6 * 60_000) / 1000);
    expect(state.next_poll_at).toBe(iso(NOW + 6 * 60_000));
  });
  it('caps a verified reading at the idle interval and an unverified one at five minutes', () => {
    const far = [{ name: 'G', buckets: [{ id: 'a', window: 'w', remaining: 1, reset_at: iso(NOW + 48 * HOUR) }] }];
    expect(antigravityPollState(reading({ groups: far }), undefined, poll, NOW).interval_s).toBe(IDLE_POLL_MS / 1000);
    expect(antigravityPollState(reading({ groups: far, verified: false }), { ...poll, reset_checks: [iso(NOW + 48 * HOUR)] }, poll, NOW).interval_s).toBe(300);
  });
  it('keeps prior reset checks through a transient error but drops them on identity mismatch', () => {
    const prior = { ...poll, reset_checks: [iso(NOW + HOUR)] };
    expect(antigravityPollState(reading({ verified: false, groups: undefined, reason: 'source-error' }), prior, poll, NOW).reset_checks).toEqual([iso(NOW + HOUR)]);
    expect(antigravityPollState(reading({ verified: false, groups: undefined, reason: 'identity_mismatch' }), prior, poll, NOW).reset_checks).toEqual([]);
  });
});

describe('antigravityGroupsSchema', () => {
  const ok = [{ name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining: 0, reset_at: '2026-12-01T23:15:35Z' }] }];
  it('normalises reset times to UTC ISO strings', () => {
    expect(antigravityGroupsSchema.parse(ok)[0]!.buckets[0]!.reset_at).toBe('2026-12-01T23:15:35.000Z');
    const offset = structuredClone(ok); offset[0]!.buckets[0]!.reset_at = '2026-12-01T18:15:35-05:00';
    expect(antigravityGroupsSchema.parse(offset)[0]!.buckets[0]!.reset_at).toBe('2026-12-01T23:15:35.000Z');
  });
  it.each([
    ['fraction above 1', (g: typeof ok) => { g[0]!.buckets[0]!.remaining = 1.2; }],
    ['negative fraction', (g: typeof ok) => { g[0]!.buckets[0]!.remaining = -0.1; }],
    ['control characters in a name', (g: typeof ok) => { g[0]!.name = 'bad\nname'; }],
    ['path-like bucket id', (g: typeof ok) => { g[0]!.buckets[0]!.id = '../x'; }],
    ['reset without a timezone', (g: typeof ok) => { g[0]!.buckets[0]!.reset_at = '2026-12-01T23:15:35'; }],
    ['empty bucket list', (g: typeof ok) => { g[0]!.buckets = []; }],
  ])('rejects %s', (_n, mutate) => {
    const bad = structuredClone(ok); mutate(bad);
    expect(antigravityGroupsSchema.safeParse(bad).success).toBe(false);
  });
});
