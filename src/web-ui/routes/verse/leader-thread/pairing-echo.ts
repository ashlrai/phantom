/**
 * routes/verse/leader-thread/pairing-echo.ts — Phantom's own iMessage pairing
 * invitation, echoed back into MASON-INBOX.md by the iMessage tail, is not
 * something Mason said. The thread hides it at display time. The literal is a
 * copy of PAIR_TEXT in src/core/comms/owner-pair.ts (web-ui must not import
 * core/comms); pairing-echo.test.ts keeps the two in step.
 */
export const PAIRING_INVITE_TEXT = 'Phantom: reply YES to get fleet updates here.';

/** True only for the exact invite text (whitespace-normalised, case-sensitive) from iMessage or an unstated source. */
export function isPairingInviteEcho(body: string, source?: string): boolean {
  if (source !== undefined && source !== '' && source !== 'imessage') return false;
  return body.trim().replace(/\s+/g, ' ') === PAIRING_INVITE_TEXT;
}
