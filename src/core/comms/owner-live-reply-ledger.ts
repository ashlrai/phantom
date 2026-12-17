/**
 * Read-only projection of the owner-live reply dedupe/delivery ledger
 * (`<runsDir>/leader/owner-live-reply.json`), split from owner-live-reply.ts
 * the way owner-reply-ledger.ts splits the plan-reply ledger: the send
 * path's lock, transports and per-channel policy checks stay out of this
 * closure, so status surfaces can consult the ledger without pulling send
 * machinery in. The shape rule below is the send path's own — its readState
 * parses through `parseOwnerLiveReplyState` too — so a file the sender
 * treats as unknown history can never read as a clean ledger here.
 *
 * The ledger holds reply-text hashes and per-channel delivery receipts
 * only: never message text, owner ids or handles. A `delivered[hash]`
 * entry is a channel name (one of the `channels` the caller passes — the
 * PHONE_CHANNELS set) or a `sha256:` destination fingerprint, the same
 * pair sendLeaderReplyToPhone writes. A file that exists but cannot be
 * read, parsed or validated is 'unavailable': the coverage it may hide
 * stays unknown, never an empty ledger passed off as fact.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readPrivateFileCapped } from '../verse/preferences.js';

export const OWNER_LIVE_REPLY_LEDGER_FILE = 'owner-live-reply.json';
/** The bound the send path applies: 1 MiB comfortably exceeds a full
 * 50-hash ledger while bounding parse and I/O cost. */
export const OWNER_LIVE_REPLY_LEDGER_MAX_BYTES = 1024 * 1024;
/** The bounded hash tail the ledger keeps — the send path's own KEEP_HASHES. */
export const OWNER_LIVE_REPLY_KEEP_HASHES = 50;

/** The ledger's own shape: lastSentAt, the bounded reply-hash list, the
 * per-hash delivery receipts and the optional clock-recovery marker. */
export interface OwnerLiveReplyState {
  lastSentAt: number;
  hashes: string[];
  delivered: Record<string, string[]>;
  recoveryAt?: number;
}

/**
 * The send path's validation, shared by its readState and this read: a
 * finite lastSentAt, an all-string hash list kept to the last
 * OWNER_LIVE_REPLY_KEEP_HASHES entries, an optional finite recoveryAt,
 * and delivered receipts keyed only by tracked hashes whose every entry
 * is a channel name from `channels` or a `sha256:` destination
 * fingerprint. Anything else is not this ledger's shape.
 */
export function parseOwnerLiveReplyState(value: unknown, channels: readonly string[]): OwnerLiveReplyState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.lastSentAt !== 'number' || !Number.isFinite(o.lastSentAt) || !Array.isArray(o.hashes)) return null;
  if (o.recoveryAt !== undefined && (typeof o.recoveryAt !== 'number' || !Number.isFinite(o.recoveryAt))) return null;
  if (!o.hashes.every(h => typeof h === 'string')) return null;
  const hashes = (o.hashes as string[]).slice(-OWNER_LIVE_REPLY_KEEP_HASHES);
  if (o.delivered !== undefined && (typeof o.delivered !== 'object' || o.delivered === null || Array.isArray(o.delivered))) return null;
  const evidence = (o.delivered ?? {}) as Record<string, unknown>;
  const delivered: Record<string, string[]> = {};
  for (const [hash, entries] of Object.entries(evidence)) {
    if (!Array.isArray(entries) || !entries.every(c => typeof c === 'string' &&
      (channels.includes(c) || /^sha256:[0-9a-f]{64}$/.test(c)))) return null;
    if (hashes.includes(hash)) delivered[hash] = entries;
  }
  return { lastSentAt: o.lastSentAt, hashes, delivered, ...(o.recoveryAt === undefined ? {} : { recoveryAt: o.recoveryAt as number }) };
}

/** Honest store states for the reply ledger: 'missing' a verified-absent
 * file (no reply was ever recorded, so nothing can be pending), 'ok' a
 * readable file whose every entry validated under the send path's own
 * rule, 'unavailable' a file that exists but cannot be read, parsed or
 * validated — a pending delivery it may hide stays unknown, never an
 * empty ledger passed off as fact. The ledger keeps hashes and channel
 * receipts only, so `state` is the whole projection. */
export type OwnerLiveReplyLedgerRead =
  | { status: 'missing' }
  | { status: 'ok'; state: OwnerLiveReplyState }
  | { status: 'unavailable' };

export function readOwnerLiveReplyLedger(runsDir: string, channels: readonly string[]): OwnerLiveReplyLedgerRead {
  const file = join(runsDir, 'leader', OWNER_LIVE_REPLY_LEDGER_FILE);
  const read = readPrivateFileCapped(file, OWNER_LIVE_REPLY_LEDGER_MAX_BYTES);
  if (read === null) return existsSync(file) ? { status: 'unavailable' } : { status: 'missing' };
  if (read.truncated) return { status: 'unavailable' };
  let raw: unknown;
  try { raw = JSON.parse(read.text); } catch { return { status: 'unavailable' }; }
  const state = parseOwnerLiveReplyState(raw, channels);
  return state === null ? { status: 'unavailable' } : { status: 'ok', state };
}

/** The destination fingerprint a channel's receipts carry — sha256 over
 * [channel, ownerId], the same value the send path ledgers. Single-sourced
 * here so the writer and every coverage read can never disagree. */
export function ownerLiveReplyDestinationHash(channel: string, ownerId: string): string {
  return `sha256:${createHash('sha256').update(JSON.stringify([channel, ownerId])).digest('hex')}`;
}

/**
 * Whether a reply hash's receipt list covers `channel` for `ownerId` —
 * the send path's own pending rule inverted: the channel name itself or
 * its destination fingerprint appearing in the receipts means a send or
 * duplicate was confirmed there. An absent ownerId can only be covered by
 * the channel-name receipt, exactly as the sender's `!ownerId` clause
 * leaves it.
 */
export function ownerLiveReplyReceiptCovers(receipts: readonly string[], channel: string, ownerId: string | undefined): boolean {
  return receipts.includes(channel)
    || (ownerId !== undefined && ownerId !== '' && receipts.includes(ownerLiveReplyDestinationHash(channel, ownerId)));
}
