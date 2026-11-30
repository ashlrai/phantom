/**
 * Texts Phantom itself sends to the owner's own handles.
 *
 * In a self-chat Messages stores the sent text again as a received row
 * (is_from_me = 0) from the verified owner handle, so the inbox bridge would
 * receipt Phantom's own words as if Mason typed them. The bridge skips exact
 * matches (imessage-inbox-bridge.ts, `selfEcho`).
 *
 * Leaf module on purpose: owner-pair.ts pulls the web confirm route and the
 * network rewrite, which must stay out of the inbox bridge's import closure.
 * test/imessage-pair-text-inbox-skip.test.ts keeps this list in sync with
 * PAIR_TEXT in owner-pair.ts.
 */
export const PHANTOM_OWN_TEXTS: readonly string[] = ['Phantom: reply YES to get fleet updates here.'];

/** Exact, case-sensitive match after trimming; no prefix or substring match. */
export function isPhantomOwnText(text: string): boolean {
  return PHANTOM_OWN_TEXTS.includes(text.trim());
}
