/**
 * ISO-8601 timestamp and day-key helpers for ledger rows, receipts and
 * journal records. Two contracts on purpose: `canonicalTimestamp` is the
 * strict writer check (a parseable string that round-trips through
 * `toISOString` byte-exact), while `isIsoTimestamp` is the loose reader
 * check (any short string `Date.parse` accepts). These were copied across
 * ledger modules with small divergences; one implementation keeps the
 * verdicts identical everywhere.
 */

/** True for the canonical `toISOString()` spelling: parses and round-trips byte-exact. */
export function canonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/** The timestamp when {@link canonicalTimestamp} holds, else null. */
export function asCanonicalTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? value : null;
}

/** True for a short string `Date.parse` accepts: the loose reader check, not a shape check. */
export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
}

/** `ms` rendered as a canonical ISO timestamp. */
export function isoTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

/** The `YYYY-MM-DD` UTC day containing `ms`. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The `YYYY-MM-DD` local-timezone day containing `ms`. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Epoch ms for a non-blank string `Date.parse` accepts, else null. */
export function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Epoch ms for a short string `Date.parse` accepts, else null. */
export function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
