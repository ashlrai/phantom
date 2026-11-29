/**
 * Owner pairing invitation text, as a dependency-free leaf. The iMessage inbox
 * bridge imports this instead of owner-pair.ts so the pairing bridge,
 * network-rewrite and confirm-route edges stay out of the Tier-1 closure.
 */
export const PAIR_TEXT = 'Phantom: reply YES to get fleet updates here.';

/**
 * True when `text` is Phantom's own pairing invitation coming back through
 * Mason's self-chat. Surrounding whitespace is trimmed and inner runs of
 * whitespace collapsed; the comparison is case-sensitive.
 */
export function isOwnerPairEcho(text: string): boolean {
  return text.trim().replace(/\s+/g, ' ') === PAIR_TEXT;
}
