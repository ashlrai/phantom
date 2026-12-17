/** True for a string with non-whitespace content: the usual guard before trusting a JSON-decoded id or name. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
