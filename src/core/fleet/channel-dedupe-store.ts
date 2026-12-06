/** Successful receipts only. The sink append and receipt commit are separate:
 * a crash between them can append again on retry; this is not exactly-once. */
import type { ReceiverChannel } from './channel-envelope.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLocalStoreLockWithOutcome, ownsLocalStoreLock, releaseLocalStoreLock } from './local-store-lock.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';

export const CHANNEL_RECEIPT_LIMIT = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
export interface ChannelReceipt {
  at: number;
  key: string;
  /** Original source. `envelopeDigest` is a hash-only binding of the exact raw
   * body, channel, verified sender and thread; a retry may rebuild the mirrored
   * envelope only when its own tuple hashes to it. Absent on legacy receipts,
   * which therefore never recover (source and body must never be guessed). */
  mirror?: { channel: ReceiverChannel; pending: boolean; envelopeDigest?: string };
}
export interface ChannelDedupeStore {
  /** Serialize lookup, awaited sink persistence, and commit across all users.
   * Commit must persist before resolving. Exceptions fail the receive explicitly. */
  transaction<T>(work: (receipts: Map<string, ChannelReceipt>, commit: () => void | Promise<void>) => Promise<T>): Promise<T>;
}

/** One decoded receipt row: the store hash it sits under plus its receipt. */
export interface ChannelReceiptEntry {
  readonly hash: string;
  readonly receipt: ChannelReceipt;
}
export type ChannelReceiptsRead =
  | { status: 'ok'; receipts: ChannelReceiptEntry[] }
  | { status: 'missing' }
  | { status: 'unavailable' };

/** Decode the receipts document under the store's row contract; null when the
 * text is not a valid receipts array — the same verdict the transaction's
 * 'Invalid channel …' throws reach, so a read surface and a receive can never
 * disagree about whether the store is usable. */
function decodeChannelReceipts(text: string): Map<string, ChannelReceipt> | null {
  let rows: unknown;
  try { rows = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(rows) || rows.length > CHANNEL_RECEIPT_LIMIT) return null;
  const receipts = new Map<string, ChannelReceipt>();
  for (const row of rows) {
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4) || typeof row[0] !== 'string' || typeof row[2] !== 'string' || !/^[a-f0-9]{64}$/.test(row[0]) ||
        !/^[a-f0-9]{64}$/.test(row[2]) || !Number.isSafeInteger(row[1]) || row[1] < 0 ||
        receipts.has(row[0])) return null;
    const mirror = row[3];
    if (row.length === 4 && (!mirror || typeof mirror !== 'object' ||
        !['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli', 'slack'].includes(mirror.channel) ||
        typeof mirror.pending !== 'boolean' ||
        !(Object.keys(mirror).sort().join() === 'channel,pending' ||
          (Object.keys(mirror).sort().join() === 'channel,envelopeDigest,pending' &&
            typeof mirror.envelopeDigest === 'string' && /^[a-f0-9]{64}$/.test(mirror.envelopeDigest))))) {
      return null;
    }
    receipts.set(row[0], { at: row[1], key: row[2], ...(mirror ? { mirror } : {}) });
  }
  return receipts;
}

/** Read-only projection of the receipt store for status surfaces. Takes no
 * lock and never writes: a verified-absent file is 'missing', and a file the
 * transaction would refuse — unreadable, oversized or contract-breaking — is
 * 'unavailable', the same verdict `receive` reaches as 'dedupe-store-unavailable'. */
export function readChannelReceipts(runsDir = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs')): ChannelReceiptsRead {
  const parent = resolve(runsDir, 'channel-receipts');
  const file = join(parent, 'receipts.json');
  try { lstatSync(file); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { status: 'missing' } : { status: 'unavailable' };
  }
  const read = readStableRegularFile(file, { anchorPath: parent, maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
  if (!read.ok) return { status: 'unavailable' };
  const receipts = decodeChannelReceipts(read.text);
  if (receipts === null) return { status: 'unavailable' };
  return { status: 'ok', receipts: [...receipts].map(([hash, receipt]) => ({ hash, receipt })) };
}

export function createLocalChannelDedupeStore(runsDir = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs')): ChannelDedupeStore {
  const parent = resolve(runsDir, 'channel-receipts');
  const file = join(parent, 'receipts.json');
  return {
    async transaction(work) {
      const deadline = Date.now() + 2_000;
      let acquired = acquireLocalStoreLockWithOutcome(join(parent, 'receipts.lock'), 0);
      while (acquired.state === 'contended' && Date.now() < deadline) {
        // Never block the event loop while another receiver awaits its sink.
        await delay(10);
        acquired = acquireLocalStoreLockWithOutcome(join(parent, 'receipts.lock'), 0);
      }
      if (acquired.state !== 'acquired') throw new Error('Channel receipt lock unavailable');
      const { lock } = acquired;
      try {
        let receipts = new Map<string, ChannelReceipt>();
        let exists = true;
        try { lstatSync(file); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          exists = false;
        }
        if (exists) {
          const read = readStableRegularFile(file, { anchorPath: parent, maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
          if (!read.ok) throw new Error('Channel receipts unreadable');
          const decoded = decodeChannelReceipts(read.text);
          if (decoded === null) throw new Error('Invalid channel receipts');
          receipts = decoded;
        }
        return await work(receipts, () => {
          if (!ownsLocalStoreLock(lock) || receipts.size > CHANNEL_RECEIPT_LIMIT) throw new Error('Channel receipt commit unavailable');
          const text = JSON.stringify([...receipts].map(([hash, receipt]) => [hash, receipt.at, receipt.key, ...(receipt.mirror ? [receipt.mirror] : [])]));
          if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('Channel receipts too large');
          writePrivateFileAtomically(join(parent, `.${randomUUID()}.tmp`), file, text,
            { anchorPath: parent, label: 'Channel receipts' });
        });
      } finally { releaseLocalStoreLock(lock); }
    },
  };
}
