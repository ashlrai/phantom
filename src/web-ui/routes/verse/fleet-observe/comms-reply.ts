import { commsSender } from './comms-sender.js';

const MAX_INPUT = 4096;
const MAX_QUOTE = 120;
// Strip the same header that commsSender recognizes.
const HEADER = /^\S+ -> \S+(?: \[P\d{1,3}\])?(?: |$)/;

export function commsReplyPrefill(text: string): string | null {
  if (typeof text !== 'string') return null;
  const bounded = text.slice(0, MAX_INPUT);
  const { from, mine } = commsSender(bounded);
  if (from === null || mine) return null;

  const body = bounded.replace(HEADER, '').trim().replace(/\s+/g, ' ');
  const quote = body.length > MAX_QUOTE ? `${body.slice(0, MAX_QUOTE)}...` : body;
  return quote ? `Re ${from}: "${quote}"\n\n` : `Re ${from}:\n\n`;
}

export function commsReplyLabel(text: string): string {
  const { from } = commsSender(text);
  return from === null ? 'Reply' : `Reply to ${from}`;
}
