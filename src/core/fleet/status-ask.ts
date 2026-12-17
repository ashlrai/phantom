/** Exact, short owner/operator asks shared across fleet surfaces (browser-safe, zero imports).
 * Normalization: trim, ≤40 chars (for short asks), case-insensitive, curly apostrophes folded, trailing ?.! dropped. */

const SHORT_ASK_MAX_LENGTH = 40;

const STATUS_ASK_RE = /^(?:\/status(?:@\w+)?|status|phantom status|fleet status|glance|what(?:'s| is|s) up|what(?:'s| is) happening|what(?:'s| is) running|what(?:'s|s) the status|how(?:'s| is|s) (?:the fleet|it going)|how are (?:we|things))$/;
const RECHECK_ASK_RE = /^(?:\/recheck|recheck|phantom recheck|fleet recheck|recheck runtime|recheck live state|can you reach live state)$/;
const ORDERS_ASK_RE = /^(?:\/orders|orders|my orders|phantom orders|fleet orders|order state)$/;
const REVIEW_ASK_RE = /^(?:review|review pick|unowned review)$/;
const OWNERS_ASK_RE = /^(?:owners?|who owns|who owns the bridge|bridge owners?|who(?:'s| is) the owner)$/;
const BRIDGE_ASK_RE = /^(?:bridge|bridge check|bridge status|can you reach the runtime|runtime reachable)$/;

/** Normalize an ask string for exact-match checks: lowercase, curly apostrophes folded, trailing ?.! stripped. */
export function normalizeShortAsk(trimmed: string): string {
  return trimmed.toLowerCase().replace(/’/g, "'").replace(/[?.!]+$/, '').trim();
}

function matchesShortAsk(text: string, pattern: RegExp): boolean {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed.length > SHORT_ASK_MAX_LENGTH) return false;
  return pattern.test(normalizeShortAsk(trimmed));
}

export function isStatusAsk(text: string): boolean {
  return matchesShortAsk(text, STATUS_ASK_RE);
}

/** Exact, short owner "recheck" asks answered in-thread with the read-only fleet recheck verdict. */
export function isRecheckAsk(text: string): boolean {
  return matchesShortAsk(text, RECHECK_ASK_RE);
}

/** Exact, short owner "orders" asks answered in-thread with the per-order reply. */
export function isOrdersAsk(text: string): boolean {
  return matchesShortAsk(text, ORDERS_ASK_RE);
}

/** Exact, short owner "review" asks answered in-thread with the live unowned review pick. */
export function isReviewAsk(text: string): boolean {
  return matchesShortAsk(text, REVIEW_ASK_RE);
}

/** Exact, short owner "owners" asks answered in-thread with sanitized surface ownership evidence. */
export function isOwnersAsk(text: string): boolean {
  return matchesShortAsk(text, OWNERS_ASK_RE);
}

/** Exact short bridge asks; ownership questions retain their owners routing. */
export function isBridgeAsk(text: string): boolean {
  return matchesShortAsk(text, BRIDGE_ASK_RE);
}
