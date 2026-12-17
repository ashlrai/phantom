/** True for a finite number: the usual guard before trusting a JSON-decoded count or timestamp. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
