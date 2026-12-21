/**
 * Two caught-error helpers that were copied file by file under a dozen names
 * (`message`, `errMsg`, `missing`, `isMissing`, `isAbsent`, `enoent`, ...).
 *
 * Import-free on purpose. Modules in the Tier-1 closure
 * (test/fixtures/authority/tier1-closure.json) still keep private copies,
 * because importing this file from one of them would grow that owner-reviewed
 * snapshot. `src/core/queue/schema.ts` exports the same `isEnoent` for the
 * queue modules for that reason.
 */

/** Message of a thrown value: `Error.message`, otherwise `String(value)`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * {@link errorMessage} for display: never throws (a hostile `toString` yields
 * 'unknown error') and caps the text at `max` characters with a trailing `…`.
 */
export function boundedErrorMessage(error: unknown, max = 200): string {
  let text: string;
  try {
    text = errorMessage(error);
  } catch {
    text = 'unknown error';
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** True when a thrown value carries `code: 'ENOENT'`. Null-safe. */
export function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}
