/**
 * Read-only projection of the Slack transport's outbound send store
 * (`<stateRoot>/messages.json`) into evidence rows for `bindSlackReplies`.
 * Never throws, never writes, and never copies the digest or clientId.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { readPrivateFileCapped } from '../verse/preferences.js';
import { isSlackChannelId, isSlackTs } from './slack-network.js';
import type { SentReceipt } from './slack-reply-binding.js';
import { isSlackSendStoreKey } from './slack-reply-identity.js';

/** Same cap as MAX_REPLY_BYTES in slack-transport.ts (the transport's own store read). */
const MAX_STORE_BYTES = 1024 * 1024;
/** Same row limit the transport enforces on its store. */
const MAX_MESSAGES = 1024;

export interface SlackSendReceiptRead {
  state: 'ok' | 'missing' | 'degraded';
  receipts: SentReceipt[];
  /**
   * Damaged store rows the per-key parse skipped and counted — a verified
   * count, present only when at least one row was skipped. Absent on a
   * clean, 'missing' or structurally-damaged read (oversized, unparseable
   * or wrong-version store, row cap) where no per-row count exists: a
   * 'degraded' state with no `skipped` means coverage is unknown, never a
   * proven zero.
   */
  skipped?: number;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function storeAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
}

export function readSlackSendReceipts(options: { stateRoot?: string } = {}): SlackSendReceiptRead {
  try {
    const path = join(options.stateRoot ?? join(ashlrHome(), 'fleet', 'slack-transport'), 'messages.json');
    const read = readPrivateFileCapped(path, MAX_STORE_BYTES);
    // Only an absent store is missing; one that exists but cannot be read as a
    // private regular file (a directory, a symlink, an unreadable entry) is damaged evidence.
    if (read === null) return { state: storeAbsent(path) ? 'missing' : 'degraded', receipts: [] };
    if (read.truncated) return { state: 'degraded', receipts: [] };
    const data: unknown = JSON.parse(read.text);
    if (!record(data) || data.version !== 1 || !record(data.messages)) return { state: 'degraded', receipts: [] };
    const rows = Object.entries(data.messages);
    if (rows.length > MAX_MESSAGES) return { state: 'degraded', receipts: [] };
    const receipts: SentReceipt[] = [];
    let skipped = 0;
    for (const [key, row] of rows) {
      // The store key is the 64-hex identity the transport derived from the
      // envelope id; an invalid key is damaged evidence, not a keyless row.
      if (!isSlackSendStoreKey(key) || !record(row) || !isSlackChannelId(row.channel) || (row.state !== 'attempted' && row.state !== 'sent') ||
          (row.thread !== undefined && !isSlackTs(row.thread)) ||
          (row.ts !== undefined && !isSlackTs(row.ts)) || (row.state === 'sent' && row.ts === undefined)) {
        skipped += 1;
        continue;
      }
      receipts.push({
        key, channel: row.channel, state: row.state,
        ...(row.thread !== undefined ? { thread: row.thread as string } : {}),
        ...(row.ts !== undefined ? { ts: row.ts as string } : {}),
      });
    }
    return skipped > 0 ? { state: 'degraded', receipts, skipped } : { state: 'ok', receipts };
  } catch {
    return { state: 'degraded', receipts: [] };
  }
}
