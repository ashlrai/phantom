/** True for non-null, non-array objects (the shape every JSON-object reader checks). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
