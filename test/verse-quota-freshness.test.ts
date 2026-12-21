/**
 * currentQuotaReading (core/verse/quota-freshness.ts) decides whether Verse may
 * show a seat's quota as current: the resources bar, the seat picker, the
 * subscription view and the account refresh all call it. It is display-only,
 * so every doubt must read as "not current", never as a stale number shown
 * as live.
 */
import { describe, expect, it } from 'vitest';
import { currentQuotaReading } from '../src/core/verse/quota-freshness.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const MIN = 60_000;

describe('currentQuotaReading', () => {
  it('is current from observation until expiry, exclusive of the expiry instant', () => {
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW)).toBe(true);
    expect(currentQuotaReading(at(0), at(5 * MIN), NOW)).toBe(true);
    expect(currentQuotaReading(at(-5 * MIN), at(0), NOW)).toBe(false);
    expect(currentQuotaReading(at(-10 * MIN), at(-1), NOW)).toBe(false);
  });

  it('refuses a reading observed in the future or one that expires before it was taken', () => {
    expect(currentQuotaReading(at(1), at(5 * MIN), NOW)).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), at(-5 * MIN), NOW)).toBe(false);
  });

  it('accepts only canonical ISO instants for every timestamp', () => {
    expect(currentQuotaReading('2026-12-21T11:55:00Z', at(5 * MIN), NOW)).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), '2026-12-21T12:05:00+00:00', NOW)).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), 'tomorrow', NOW)).toBe(false);
    expect(currentQuotaReading(NOW - 5 * MIN, at(5 * MIN), NOW)).toBe(false);
    expect(currentQuotaReading(undefined, at(5 * MIN), NOW)).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), null, NOW)).toBe(false);
  });

  it('refuses a clock it cannot trust', () => {
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), Number.NaN)).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), Number.POSITIVE_INFINITY)).toBe(false);
    expect(currentQuotaReading('1970-01-01T00:00:00.000Z', '1970-01-01T00:01:00.000Z', -1)).toBe(false);
  });

  it('goes stale once any window has reset, since its usage number no longer applies', () => {
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, [at(60 * MIN), null])).toBe(true);
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, [at(60 * MIN), at(0)])).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, [at(-1)])).toBe(false);
  });

  it('treats an unreadable reset as a reason to doubt, not as "no reset"', () => {
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, [undefined])).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, ['soon'])).toBe(false);
    expect(currentQuotaReading(at(-5 * MIN), at(5 * MIN), NOW, [NOW + MIN])).toBe(false);
  });
});
