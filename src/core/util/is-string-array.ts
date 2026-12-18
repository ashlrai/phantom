/** True for an array whose entries are all strings: the usual guard before trusting a JSON-decoded list. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
