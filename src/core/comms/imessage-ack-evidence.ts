import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { imessageStateDir } from '../integrations/imessage.js';

const TAIL_BYTES = 256 * 1024;
type SourceState = 'ok' | 'missing' | 'unreadable';
interface AckRow {
  timestamp: string;
  rowid: number;
  status: 'accepted' | 'duplicate';
  /** This pre-attempt journal contains no independently correlated delivery proof. */
  delivery: 'unknown';
}
export interface AckEvidence {
  sourceState: SourceState;
  rows: AckRow[];
  malformedRows: number;
  deliveryProof: false;
  rowid?: number;
  match?: 'matched' | 'no-match' | 'unknown';
  /**
   * Valid ack rows the scanned tail held before the `limit` slice — the
   * same honest-truncation count the fleet inbox-acks read's `matched`
   * reports, so a capped page never passes a truncated slice off as the
   * whole recent window. Null when the journal could not be read (unknown);
   * a verified-absent journal is a real 0 — nothing recorded, nothing cut.
   */
  matched: number | null;
  /** Tail rows beyond the shown `rows` page; null with `matched`. */
  omitted: number | null;
  /**
   * The journal exceeded the 256 KiB tail window, so older records may sit
   * unscanned above it — coverage is the recent window, never claimed
   * complete, and the unseen count itself stays unknown rather than 0.
   * False on a verified-absent or fully-read file; null when the source
   * state is unknown.
   */
  tailTruncated: boolean | null;
}

/** Read at most 256 KiB, discarding a partial leading line and rejecting a torn final line. */
export async function readImessageAckEvidence(limit: number, runsDir?: string, rowid?: number): Promise<AckEvidence> {
  const empty = (sourceState: SourceState): AckEvidence => ({ sourceState, rows: [], malformedRows: 0, deliveryProof: false,
    // A verified-absent journal is a proven empty window — matched 0,
    // nothing omitted, no tail to cut; an unreadable one leaves every
    // count unknown rather than an invented 0.
    matched: sourceState === 'missing' ? 0 : null,
    omitted: sourceState === 'missing' ? 0 : null,
    tailTruncated: sourceState === 'missing' ? false : null,
    ...(rowid === undefined ? {} : { rowid, match: sourceState === 'ok' ? 'no-match' : 'unknown' }) });
  let file;
  try {
    file = await open(join(imessageStateDir(runsDir), 'acks.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return empty((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable');
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return empty('unreadable');
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const start = Math.max(0, info.size - TAIL_BYTES - 1);
    const bytes = Buffer.alloc(info.size - start);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, start + offset);
      if (!result.bytesRead) return empty('unreadable');
      offset += result.bytesRead;
    }
    let text = bytes.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline < 0 ? '' : text.slice(newline + 1);
    }
    const report = empty('ok');
    const lines = text.split('\n');
    const final = lines.pop()!;
    if (final.length) report.malformedRows++;
    for (const line of lines) {
      try {
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        const row = value as Record<string, unknown>;
        if (typeof row.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.at)
          || !Number.isFinite(Date.parse(row.at)) || new Date(row.at).toISOString() !== row.at
          || typeof row.rowid !== 'number' || !Number.isSafeInteger(row.rowid) || row.rowid <= 0
          || (row.status !== 'accepted' && row.status !== 'duplicate')) throw new Error();
        if (rowid === undefined || row.rowid === rowid) {
          report.rows.push({ timestamp: row.at, rowid: row.rowid, status: row.status,
            // Legacy labels describe the record before an attempt, not its outcome.
            // Never promote unverified delivery/proof fields supplied in this journal.
            delivery: 'unknown' });
        }
      } catch { report.malformedRows++; }
    }
    // Coverage mirrors the fleet inbox-acks read: `matched` counts every
    // valid row the scanned window held (rowid filter applied) before the
    // `limit` slice, `omitted` is what the slice hid, and `tailTruncated`
    // marks a journal larger than the 256 KiB tail whose older records were
    // never observed — unknown stays unknown, never an invented count.
    const matched = report.rows.length;
    report.matched = matched;
    report.rows = report.rows.slice(-limit);
    report.omitted = matched - report.rows.length;
    report.tailTruncated = start > 0;
    if (rowid !== undefined && report.rows.length) report.match = 'matched';
    return report;
  } catch { return empty('unreadable'); } finally { await file.close().catch(() => {}); }
}

/** Post-attempt send journal written alongside the intake acknowledgement journal. */
export const IMESSAGE_ACK_SENDS_FILE = 'ack-sends.jsonl';
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const IMESSAGE_ACK_SENDS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
export const IMESSAGE_ACK_SENDS_FUTURE_SKEW_MS = 60_000;
const RECEIPT_RE = /^[a-f0-9]{64}$/;

/** One validated journal row. */
export interface ImessageAckSendRow {
  atMs: number;
  utcDay: string;
  /** chat.db ROWID of the receipted message — counted, never emitted. */
  rowid: number;
  /** The channel dedupeKey — counted, never emitted. */
  receipt: string;
  send: 'sent' | 'failed';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: validate one parsed journal line against the writer's record
 * contract — recordAckSend emits exactly {at, rowid, receipt, send}: a
 * parseable ISO `at`, a positive safe-integer `rowid`, a 64-hex receipt
 * and the closed send vocabulary. Anything else is not a journal row;
 * extra fields are ignored for forward compatibility.
 */
export function parseImessageAckSendJournalEntry(value: unknown): ImessageAckSendRow | null {
  if (!isRecord(value)) return null;
  const at = value['at'];
  const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const rowid = value['rowid'];
  if (typeof rowid !== 'number' || !Number.isSafeInteger(rowid) || rowid <= 0) return null;
  const receipt = value['receipt'];
  if (typeof receipt !== 'string' || !RECEIPT_RE.test(receipt)) return null;
  const send = value['send'];
  if (send !== 'sent' && send !== 'failed') return null;
  return { atMs, utcDay: new Date(atMs).toISOString().slice(0, 10), rowid, receipt, send };
}

/**
 * Pure: parse one journal file's text into validated rows plus the count
 * of lines that were not on-contract records — malformed JSON and
 * off-contract rows are counted, never guessed.
 */
export function parseImessageAckSendJournal(text: string): { rows: ImessageAckSendRow[]; invalidRows: number } {
  const rows: ImessageAckSendRow[] = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseImessageAckSendJournalEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}
