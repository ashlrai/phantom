/**
 * Per-channel delivery receipts for outgoing Leader messages: where a message
 * WENT (desktop, iMessage via Dot, Slack, ...) and whether it failed. Append-only
 * jsonl in the owner runs dir's `leader/` folder, read bounded to the last
 * MAX_READ_LINES lines. A message with no record is "unknown", never "delivered".
 * Rows carry `at` (ISO-8601) so windowed folds can place them in time; rows
 * written before the stamp existed have no `at` and stay undated evidence.
 *
 * The bound is a window, not the whole ledger: every read reports the coverage
 * behind it (`DeliveryReceiptCoverage`) so a record the fold does not name is
 * unproven on a truncated or damaged tail, never confirmed absent.
 */
import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { scrubSecrets } from '../util/scrub.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';

export const MAX_READ_LINES = 500;
const MAX_READ_BYTES = 256 * 1024;
const MAX_REASON = 160;

export type ReceiptState = 'delivered' | 'pending' | 'failed';
export interface DeliveryReceipt { state: ReceiptState | 'unknown'; reason?: string }
export type MessageReceipts = Record<string, DeliveryReceipt>;

const dirOf = (runsDir: string) => join(runsDir, 'leader');
const fileOf = (runsDir: string) => join(dirOf(runsDir), 'delivery-receipts.jsonl');

/** Best effort: a receipt that cannot be written must never block the send. */
export function recordDelivery(runsDir: string, messageId: string, channel: string, state: ReceiptState, reason?: string): void {
  try {
    ensurePrivateDirectory(runsDir);
    ensurePrivateDirectory(dirOf(runsDir));
    const row = { messageId, channel, state, at: new Date().toISOString(), ...(reason ? { reason: scrubSecrets(reason).slice(0, MAX_REASON) } : {}) };
    appendFileSync(fileOf(runsDir), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch { /* receipts are advisory */ }
}

/**
 * Coverage of the bounded tail read behind every receipt fold. `truncated`
 * means older rows sit beyond the byte or line bound — a record the fold does
 * not name is then unproven, never confirmed absent. `skipped` counts lines
 * inside the window that are not JSON objects — damaged evidence no fold
 * could have used, so a "delivered" row torn by a crashed append reads as
 * missing rather than silently dropping the receipt. Both are 0 on a
 * verified-complete read, including a verified-absent journal.
 */
export interface DeliveryReceiptCoverage {
  truncated: boolean;
  skipped: number;
}

function tailLines(file: string): { lines: string[]; truncated: boolean } {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch { return { lines: [], truncated: false }; }
  try {
    const size = fstatSync(fd).size;
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const length = Math.min(size, MAX_READ_BYTES + 1);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    const byteCut = size > length;
    if (byteCut) lines.shift(); // first line is probably cut in half
    const kept = lines.filter(Boolean);
    // The line cap drops the oldest retained rows exactly like the byte cut
    // drops everything before the window — either bound leaves older
    // receipts unobserved, so both mark the read truncated.
    return { lines: kept.slice(-MAX_READ_LINES), truncated: byteCut || kept.length > MAX_READ_LINES };
  } catch { return { lines: [], truncated: false }; } finally { closeSync(fd); }
}

/** Parse the retained window once: non-JSON-object lines are damaged rows,
 * counted in `skipped`; object rows pass through for each fold's own
 * field-level filters, exactly as the per-line parses applied them. */
function receiptRows(lines: readonly string[]): { rows: Record<string, unknown>[]; skipped: number } {
  const rows: Record<string, unknown>[] = [];
  let skipped = 0;
  for (const line of lines) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { skipped += 1; continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) { skipped += 1; continue; }
    rows.push(row as Record<string, unknown>);
  }
  return { rows, skipped };
}

export interface DeliveryReceiptsRead {
  receipts: Record<string, MessageReceipts>;
  truncated: boolean;
  skipped: number;
}

/**
 * `readReceipts` plus the tail coverage behind it — the same fold with the
 * bounded-read qualifiers attached, so a caller can tell a proven-absent
 * record from one the window never reached or a damaged row never parsed.
 */
export function readReceiptsDetailed(runsDir: string, messageIds: readonly string[]): DeliveryReceiptsRead {
  const wanted = new Set(messageIds);
  const out: Record<string, MessageReceipts> = {};
  // No asked ids means no receipt could change the fold, so the journal is
  // never read and the coverage is vacuously complete — the same rule the
  // undelivered-reply caller applies before it even asks.
  if (!wanted.size) return { receipts: out, truncated: false, skipped: 0 };
  const tail = tailLines(fileOf(runsDir));
  const { rows, skipped } = receiptRows(tail.lines);
  for (const row of rows) {
    const { messageId, channel, state, reason } = row;
    if (typeof messageId !== 'string' || !wanted.has(messageId) || typeof channel !== 'string') continue;
    if (state !== 'delivered' && state !== 'pending' && state !== 'failed') continue;
    (out[messageId] ??= {})[channel] = { state, ...(typeof reason === 'string' ? { reason } : {}) };
  }
  return { receipts: out, truncated: tail.truncated, skipped };
}

/** Latest receipt per channel for each asked message id. Ids with no record are absent (= unknown). */
export function readReceipts(runsDir: string, messageIds: readonly string[]): Record<string, MessageReceipts> {
  return readReceiptsDetailed(runsDir, messageIds).receipts;
}

/**
 * The writer's channel vocabulary — OwnerChannel in
 * src/core/comms/leader-mailbox.ts, duplicated rather than imported so this
 * reader stays a leaf for every consumer's import closure (the same split
 * the improve backlog feed keeps). recordDelivery's channel parameter is
 * typed string, so a row outside this set is off-contract.
 */
const RECEIPT_CHANNELS = ['desktop', 'telegram', 'email', 'imessage', 'slack'] as const;
const RECEIPT_CHANNEL_SET: ReadonlySet<string> = new Set(RECEIPT_CHANNELS);
export type DeliveryReceiptChannel = typeof RECEIPT_CHANNELS[number];

/** Whether a channel label is inside the writer's receipt vocabulary — the
 * channels an outbound owner-thread send can leave a receipt for. */
export function isDeliveryReceiptChannel(channel: string): channel is DeliveryReceiptChannel {
  return RECEIPT_CHANNEL_SET.has(channel);
}

export interface LatestDeliveredRead {
  latest: Partial<Record<DeliveryReceiptChannel, string>>;
  truncated: boolean;
  skipped: number;
}

/**
 * Newest confirmed ('delivered') receipt time per channel across the
 * retained tail — the same bounded read `readReceipts` performs, folded by
 * channel instead of keyed by message id, for surfaces that need "when did
 * this channel last carry an outbound" without naming message ids. Only
 * `delivered` rows carrying a parseable `at` contribute: a pending or
 * failed attempt is not an outbound that landed, and a row written before
 * the stamp existed is undated evidence that can never claim a "last
 * outbound" time. A channel with no delivered row is absent — unknown
 * stays unknown, never a fabricated timestamp. An absent or unreadable
 * journal folds to {} — the same "nothing proven" answer, never a throw.
 *
 * `readLatestDeliveredAtDetailed` is the same fold plus the tail coverage
 * behind it: on a truncated or damaged tail a channel absent from `latest`
 * is unproven, never confirmed never-delivered.
 */
export function readLatestDeliveredAtDetailed(runsDir: string): LatestDeliveredRead {
  const latest = new Map<string, number>();
  const tail = tailLines(fileOf(runsDir));
  const { rows, skipped } = receiptRows(tail.lines);
  for (const row of rows) {
    const { channel, state, at } = row;
    if (typeof channel !== 'string' || !RECEIPT_CHANNEL_SET.has(channel) || state !== 'delivered') continue;
    if (typeof at !== 'string') continue;
    const ms = Date.parse(at);
    if (!Number.isFinite(ms)) continue;
    if ((latest.get(channel) ?? Number.NEGATIVE_INFINITY) < ms) latest.set(channel, ms);
  }
  const latestOut: Partial<Record<DeliveryReceiptChannel, string>> = {};
  for (const [channel, ms] of latest) {
    latestOut[channel as DeliveryReceiptChannel] = new Date(ms).toISOString();
  }
  return { latest: latestOut, truncated: tail.truncated, skipped };
}

export function readLatestDeliveredAt(runsDir: string): Partial<Record<DeliveryReceiptChannel, string>> {
  return readLatestDeliveredAtDetailed(runsDir).latest;
}
