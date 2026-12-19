import type { RepeatRow } from './launch-repeats.js';

/** Prefill for the Tell-the-fleet dialog from a relaunched-with-no-merge row. Only the row's counts line, never `title` (it can carry paths) or tokens. */
export function launchRepeatTellPrefill(row: RepeatRow): string {
  const prefix = `${row.job}: `;
  const body = row.line.startsWith(prefix) ? row.line.slice(prefix.length) : row.line;
  const rest = body.replace(/\s+/g, ' ').trim().slice(0, 160).trim() || 'details unknown';
  return `Re job ${row.job}: relaunched with no merge (${rest}). `;
}
