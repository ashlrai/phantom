/** Shared MASON-INBOX entry-start patterns; planner-brief.ts and the inbox-acks CLI must split entries identically. */

/**
 * Channel-tagged line that opens an independent entry. Fractional seconds are required:
 * appendInboxEntry writes `new Date().toISOString()` (e.g. `2026-11-02T23:51:29.123Z`), so a
 * pattern without `(?:\.\d+)?` glues every desktop entry onto the previous one.
 */
export const INBOX_CHANNEL_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\s+\[src:[a-z0-9._-]{1,32}(?:\s+id:[A-Za-z0-9._:-]{1,64})?\]\s+\S/;
/** The Markdown heading shape MASON-INBOX.md producers write; it opens an entry. */
export const INBOX_HEADING = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} ET \(/;

/**
 * Phantom's own iMessage pairing invitation: a copy of PAIR_TEXT in
 * comms/owner-pair.ts, which sends it (test/imessage-pair-echo-skip-1076.test.ts
 * pins the two equal). The copy lives in this import-free leaf because
 * imessage-inbox-bridge.ts and mason-inbox.ts are in the Tier-1 runtime import
 * closure: importing owner-pair.ts would drag smol-toml, leader-network and the
 * iMessage bridge in, and a new module would grow the owner-blessed closure
 * snapshot. owner-pair.ts keeps the literal because the leader-thread
 * pairing-echo test reads it from that file's source.
 */
export const PAIR_TEXT = 'Phantom: reply YES to get fleet updates here.';

/**
 * True only for the exact pairing text (CRLF and surrounding whitespace
 * ignored). In a self-chat chat.db also stores the received copy of that text
 * under Mason's own handle, so the intake would otherwise receipt Phantom's
 * words as his order. Never a prefix match: Mason's own texts may start with
 * "Phantom".
 */
export function isOwnPairEcho(text: string): boolean {
  return text.replace(/\r\n/g, '\n').trim() === PAIR_TEXT;
}
