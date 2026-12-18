/**
 * routes/verse/voice/palette-handoff.ts — voice command mode (⌃⌥⇧V): the
 * dictated words become the ⌘K query, so the existing palette model (fuzzy
 * match over the command catalog, chats, seats, projects) picks the command
 * and the operator confirms with ↩. Nothing runs by voice alone.
 *
 * Instant commands (core/commands/instant.ts) run first: when the words name
 * a common fleet command exactly ("pause fleet", "what's blocked"), the query
 * becomes that command's catalog name so it is the palette's top match. That
 * only fills the query — ↩ still decides, and a state-changing command still
 * asks first. Anything else is handed over as spoken.
 *
 * Tiny on purpose: CommandPalette imports it, and it must not pull the voice
 * UI into the palette chunk.
 */
import { matchInstantCommand } from '../../../../core/commands/instant.js';
import { openVerseOverlay } from '../verse-ui-store.js';

export const PALETTE_QUERY_EVENT = 'ashlr:palette-query';
const QUERY_MAX = 200;

let pending: string | null = null;

/** The palette query for spoken text: an instant command's name, else the words as spoken. */
export function paletteQueryFor(text: string): string {
  const spoken = text.trim().replace(/[.!?]+$/, '').slice(0, QUERY_MAX);
  if (!spoken) return '';
  return matchInstantCommand(spoken)?.name ?? spoken;
}

/** Open ⌘K with `text` as its query (or replace the query if it is open). */
export function handOffToPalette(text: string): void {
  const query = paletteQueryFor(text);
  if (!query) return;
  pending = query;
  openVerseOverlay('palette');
  try {
    window.dispatchEvent(new CustomEvent(PALETTE_QUERY_EVENT, { detail: query }));
  } catch {
    /* no window */
  }
}

/** The palette's initial query, once. */
export function takePaletteQuery(): string | null {
  const query = pending;
  pending = null;
  return query;
}
