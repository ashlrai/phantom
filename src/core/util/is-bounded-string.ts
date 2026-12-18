/**
 * String-shape guards for untrusted ledger and feed rows. These were copied
 * across the *-backlog folds under `boundedText`/`boundedString` and the
 * ledger modules under `noControlCharacters`; one implementation keeps the
 * printable-text contract identical everywhere.
 */

/** True when no char has code < 32 or === 127. */
export function hasNoControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** True for a non-empty string of at most `max` chars carrying no control characters. */
export function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max &&
    hasNoControlCharacters(value);
}
