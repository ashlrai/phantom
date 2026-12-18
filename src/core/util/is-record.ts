/** True for a non-null, non-array object: the usual guard before reading untrusted JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The record itself when `value` is a non-null, non-array object, else null. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;
}

/**
 * `isRecord` plus a plain-prototype check: only `{}`-literal-shaped objects
 * pass, so class instances (null-prototype records included) with own
 * prototypes beyond `Object.prototype`/null are rejected.
 */
export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** True when `value`'s own enumerable keys are exactly `expected` — no missing, no extra. */
export function hasExactKeys(value: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.size && keys.every((key) => expected.has(key));
}
