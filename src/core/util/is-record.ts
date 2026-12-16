/** True for a non-null, non-array object, narrowed to `Record<string, unknown>`. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
