import { ApiError } from '../../../data/client.js';
import { VerseMutationLockedError } from '../verse-queries.js';

/** What the Hub really did with a posted interjection. */
export interface InterjectReceipt { at: string; duplicate: boolean; commandReply: string | null }

const REPLY_CAP = 300;

export function readInterjectReceipt(value: unknown): InterjectReceipt | null {
  if (typeof value !== 'object' || value === null) return null;
  const body = value as { ok?: unknown; at?: unknown; duplicate?: unknown; command?: unknown };
  if (body.ok !== true || typeof body.at !== 'string' || !Number.isFinite(Date.parse(body.at))) return null;
  const command = typeof body.command === 'object' && body.command !== null ? (body.command as { reply?: unknown }) : null;
  const reply = typeof command?.reply === 'string' ? command.reply.trim().slice(0, REPLY_CAP) : '';
  return { at: body.at, duplicate: body.duplicate === true, commandReply: reply === '' ? null : reply };
}

export function receiptLine(receipt: InterjectReceipt, landedText: string): string {
  if (receipt.commandReply) return receipt.commandReply;
  if (receipt.duplicate) return 'Already in the inbox. This message was sent before, so nothing new was added.';
  return landedText;
}

export function refusalLine(error: unknown): { text: string; retry: boolean } {
  if (error instanceof VerseMutationLockedError) return { text: 'Unlock actions with the mutation token first.', retry: false };
  // A DispatchDisabledError is an ApiError 404: it cannot be told apart from a missing route here, and the
  // existing dialog suite pins the 404 wording, so both read as the 404 line below.
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return { text: 'The mutation token was refused. Unlock actions again.', retry: false };
    if (error.code === 'INBOX_REFUSED') return { text: `The inbox refused this message${error.detail ? `: ${error.detail}` : '.'}`, retry: false };
    if (error.code === 'INBOX_RECEIPTS_UNREADABLE') return { text: 'The inbox receipt store could not be read, so nothing was written. Try again shortly.', retry: true };
    if (error.code === 'INBOX_UNAVAILABLE' || error.status === 503) return { text: 'The inbox is unavailable right now. Try again shortly.', retry: true };
    if (error.status === 404) return { text: 'This build has no fleet inbox route yet.', retry: false };
    if (error.status === 400) return { text: error.detail ?? 'The message was rejected.', retry: false };
  }
  return { text: 'The message could not be sent. Try again.', retry: true };
}
