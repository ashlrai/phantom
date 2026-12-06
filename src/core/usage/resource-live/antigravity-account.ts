import { createHash } from 'node:crypto';

/** Private operator setting shared by the collector and fallback reader. */
export const ANTIGRAVITY_ACCOUNT_ENV = 'PHM_ANTIGRAVITY_ULTRA_ACCOUNT';
export const ANTIGRAVITY_RECEIPT_MAX_AGE_MS = 10 * 60_000;
export const ANTIGRAVITY_RECEIPT_WINDOW_MS = 5 * 60 * 60_000;

/** Compare a configured/email identity without copying it into quota receipts. */
export function antigravityAccountBinding(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return null;
  return createHash('sha256').update('phantom:antigravity:google-ai-ultra:personal\0').update(email).digest('hex');
}
