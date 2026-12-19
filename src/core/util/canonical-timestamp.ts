/**
 * Strict canonical ISO-8601 UTC timestamp guards: only strings produced by
 * `Date#toISOString()` pass — no alternate offsets, no missing milliseconds.
 */

/** Parse a strict canonical ISO-8601 UTC timestamp (`Date#toISOString()`), or null. */
export function canonicalTimestampMillis(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : null;
}

export function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}
