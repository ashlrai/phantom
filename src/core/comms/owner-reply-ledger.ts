/**
 * The PLAN-LOG reply ledger's pending-work read (`leader/owner-reply.json`),
 * split from owner-reply.ts so the unified inbox can consult it without
 * pulling the send machinery — plan-log reads, the owner-live gate, the
 * store lock — into the Tier-1 authority import closure. Only modules
 * already inside that closure are imported here; owner-reply.ts shares the
 * shape rule below for its own state check.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivateFileCapped } from '../verse/preferences.js';

export const OWNER_REPLY_LEDGER_FILE = 'owner-reply.json';
/** The reply-id key bound `sendOwnerPlanReply` enforces: once the ledger
 * holds this many keys every new plan- reply answers 'Reply state is
 * full' — the file never prunes, so 'sent' dedupe keys fill it
 * permanently. */
export const OWNER_REPLY_LEDGER_MAX_KEYS = 10_000;
// The same bound the send path applies: 1 MiB comfortably exceeds a full
// 10,000-key ledger while bounding parse and I/O cost.
const OWNER_REPLY_LEDGER_MAX_BYTES = 1024 * 1024;
const OWNER_REPLY_KEY = /^plan-[a-f0-9]{16}$/;

/** The ledger's own shape rule, shared by the send path and this read: every
 * key a `plan-<16 hex>` reply id, every value 'sent' or 'pending'. */
export function isOwnerReplyLedger(value: unknown): value is Record<string, 'sent' | 'pending'> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([key, state]) => OWNER_REPLY_KEY.test(key) && (state === 'sent' || state === 'pending'));
}

/** Honest store states for the reply ledger: 'missing' a verified-absent
 * file (no send was ever recorded, so nothing can be pending), 'ok' a
 * readable file whose every entry validated under the send path's own
 * rule, 'unavailable' a file that exists but cannot be read, parsed or
 * validated — a pending send it may hide stays unknown, never an empty
 * ledger passed off as fact. The ledger keeps no timestamps and no reply
 * text, so `pending` is the reply-id list alone; `keys` is the total
 * reply-id count — sent and pending — the same `Object.keys` measure the
 * send path's `OWNER_REPLY_LEDGER_MAX_KEYS` bound checks. */
export type OwnerReplyLedgerRead =
  | { status: 'missing' }
  | { status: 'ok'; pending: string[]; keys: number }
  | { status: 'unavailable' };

export function readOwnerReplyLedger(runsDir: string): OwnerReplyLedgerRead {
  const file = join(runsDir, 'leader', OWNER_REPLY_LEDGER_FILE);
  const read = readPrivateFileCapped(file, OWNER_REPLY_LEDGER_MAX_BYTES);
  if (read === null) return existsSync(file) ? { status: 'unavailable' } : { status: 'missing' };
  if (read.truncated) return { status: 'unavailable' };
  let raw: unknown;
  try { raw = JSON.parse(read.text); } catch { return { status: 'unavailable' }; }
  if (!isOwnerReplyLedger(raw)) return { status: 'unavailable' };
  const keys = Object.keys(raw);
  return { status: 'ok', pending: keys.filter(key => raw[key] === 'pending'), keys: keys.length };
}
