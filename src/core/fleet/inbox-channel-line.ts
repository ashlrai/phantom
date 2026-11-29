/** Shared MASON-INBOX entry-start patterns; planner-brief.ts and the inbox-acks CLI must split entries identically. */

/**
 * Channel-tagged line that opens an independent entry. Fractional seconds are required:
 * appendInboxEntry writes `new Date().toISOString()` (e.g. `2026-11-02T23:51:29.123Z`), so a
 * pattern without `(?:\.\d+)?` glues every desktop entry onto the previous one.
 */
export const INBOX_CHANNEL_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\s+\[src:[a-z0-9._-]{1,32}(?:\s+id:[A-Za-z0-9._:-]{1,64})?\]\s+\S/;
/** The Markdown heading shape MASON-INBOX.md producers write; it opens an entry. */
export const INBOX_HEADING = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2} ET \(/;

/** The pairing invite `owner pair imessage` texts to the Mac's own account (mirrors PAIR_TEXT in comms/owner-pair.ts; kept here import-free). */
export const OWN_PAIR_INVITE_TEXT = 'Phantom: reply YES to get fleet updates here.';

/** True only for Phantom's own invite echoing back through chat.db; a YES or any longer message containing the sentence is not. */
export function isOwnPairInvite(text: string): boolean {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim() === OWN_PAIR_INVITE_TEXT;
}
