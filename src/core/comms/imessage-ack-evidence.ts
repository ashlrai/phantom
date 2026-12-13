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
