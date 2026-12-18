/** The value when it is a string, else null: the nullable read for untrusted JSON fields. */
export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
