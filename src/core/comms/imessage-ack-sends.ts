/**
 * Read-side view of the owner-ack send-outcome journal
 * (<imessageStateDir>/ack-sends.jsonl) — the post-attempt half of the iMessage
 * acknowledgement pair.
 *
 * `ingestIMessages` (imessage-inbox-bridge.ts) records every verified-Mason
 * intake ack in the sibling `acks.jsonl` BEFORE the send with
 * `delivery:'recorded-not-sent'`, then attempts the "Got it"/status-digest
 * text through `sendIMessageOutbox` and appends one
 * `{at, rowid, receipt, send}` row per attempted send here AFTER the outbox
 * resolves: 'sent' is the transport's own ok report — never proof the
 * message delivered — and 'failed' covers a refused or thrown send alike. A
 * same-channel repeat attempts no send and writes no row, and nothing ever
 * retries a failed attempt: the intake cursor has already moved past the
 * message, so a 'failed' row is a permanent gap — Mason was never sent the
 * acknowledgement and no pass will try again.
 *
 * Until now the only consumer was the improve backlog's recurrence fold
 * (imessage-ack-sends-backlog.ts), which turns REPEATED failures across days
 * into self-improvement work; a single recent failure — or the first signs
 * of a send path breaking — had no pending-work surface at all. This leaf
 * read is what the unified comms inbox's `imessage-ack-sends` source
 * projects: the same bounded-tail, on-contract-row honesty every sibling
 * journal read keeps.
 *
 * This is a leaf module — no transport, model, lock or queue imports — so
 * read-only observers never pull the ingest graph. Honesty rules:
 *  - Read-only. The file is read once through readPrivateFileTailCapped's
 *    anchored, size-capped, no-follow tail read; nothing is written and no
 *    lock is taken — the bridge's append-only writes keep each read
 *    consistent.
 *  - Absent file is 'missing' (the send-outcome writer has not recorded an
 *    attempt yet — verified-empty). An unreadable, oversized, non-regular or
 *    symlinked file is 'unavailable', never an empty journal passed off as
 *    fact; the counts stay unknown rather than 0.
 *  - `truncated` reports the tail bound cutting older bytes: when set, the
 *    first returned line may be a torn prefix and is dropped before parsing,
 *    and every count is a floor over the retained window, never a complete
 *    total.
 *  - Rows count only under the writer's contract — a parseable ISO `at`, a
 *    positive safe-integer `rowid`, a 64-hex `receipt` and the closed send
 *    vocabulary; `receipt` and `rowid` are validated then dropped, never
 *    retained or emitted (they are correlation keys, not inbox content). A
 *    non-blank line off the contract is counted in `invalidRows`, never
 *    guessed into a send outcome.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { imessageStateDir } from '../integrations/imessage.js';
import { readPrivateFileTailCapped } from '../verse/preferences.js';

/** The journal filename inside imessageStateDir — the bridge's ACK_SENDS_FILE. */
export const IMESSAGE_ACK_SENDS_FILE = 'ack-sends.jsonl';
/**
 * Bounded tail read for the fold. The journal is append-only with no
 * rotation — the same shape as the sibling comms journals — so the tail
 * bound is the read's own coverage choice. Two MiB holds on the order of
 * ten thousand acknowledgement rows, many multiples of the seven-day
 * freshness window the inbox applies, so ordinary operation never reaches
 * the bound; `truncated` keeps a genuine overflow honest as a floor.
 */
export const IMESSAGE_ACK_SENDS_TAIL_BYTES = 2 * 1024 * 1024;
/** The channel dedupeKey is a sha256 hex minted by the channel receiver. */
const RECEIPT_RE = /^[a-f0-9]{64}$/;
const SENDS = new Set(['sent', 'failed']);

/** One 'failed' send row's inbox-facing facts: a stable opaque id and the
 * receipt time. `key` hashes the raw on-contract line so the same journal
 * row re-derives the same id across reads without emitting `rowid` or
 * `receipt`. */
export interface ImessageAckSendFailure {
  key: string;
  /** Receipt time of the failed send attempt, epoch ms. */
  atMs: number;
}

/** The resolved ack-send journal read. Non-'ok' states carry no fields —
 * the pending total is reported by the caller, never guessed here. */
export type ImessageAckSendsRead =
  | {
      state: 'ok';
      /** 'failed' rows in the scanned tail, oldest→newest as journaled. */
      failed: ImessageAckSendFailure[];
      /** 'sent' on-contract rows in the same window — context denominator. */
      sent: number;
      /** Non-blank lines the writer's contract rejected — counted, never guessed. */
      invalidRows: number;
      /** The tail bound cut older bytes — every count is a floor. */
      truncated: boolean;
    }
  | { state: 'missing' | 'unavailable' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate one parsed journal line against the writer's record contract —
 * recordAckSend emits exactly `{at, rowid, receipt, send}`: a parseable ISO
 * `at`, a positive safe-integer `rowid`, a 64-hex receipt and the closed
 * send vocabulary. Anything else is not a journal row; extra fields are
 * ignored for forward compatibility. Returns the receipt time and outcome
 * on contract, null otherwise — `rowid`/`receipt` are checked then dropped.
 */
function parseAckSendRow(value: unknown): { atMs: number; send: 'sent' | 'failed' } | null {
  if (!isRecord(value)) return null;
  const at = value['at'];
  const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const rowid = value['rowid'];
  if (typeof rowid !== 'number' || !Number.isSafeInteger(rowid) || rowid <= 0) return null;
  const receipt = value['receipt'];
  if (typeof receipt !== 'string' || !RECEIPT_RE.test(receipt)) return null;
  const send = value['send'];
  if (typeof send !== 'string' || !SENDS.has(send)) return null;
  return { atMs, send: send as 'sent' | 'failed' };
}

/**
 * Read `<imessageStateDir(runsDir)>/ack-sends.jsonl` once through a bounded
 * tail. 'missing' is a verified-absent store; 'unavailable' covers every
 * read or shape failure — an unreadable store is never an empty journal
 * passed off as fact. Synchronous like the sibling leaf reads: the file is
 * small enough that a single capped tail read is the whole cost.
 */
export function readImessageAckSends(options: { runsDir?: string } = {}): ImessageAckSendsRead {
  const none = (state: 'missing' | 'unavailable'): ImessageAckSendsRead => ({ state });
  const dir = imessageStateDir(options.runsDir);
  const file = join(dir, IMESSAGE_ACK_SENDS_FILE);
  if (!existsSync(file)) return none('missing');
  const read = readPrivateFileTailCapped(file, IMESSAGE_ACK_SENDS_TAIL_BYTES);
  // existsSync already proved presence; every read failure — including a
  // file that vanished or turned non-regular mid-read — is honestly
  // unavailable, the same verdict the sibling leaf reads apply.
  if (read === null) return none('unavailable');
  const lines = read.text.split('\n');
  // A truncated tail can begin mid-record: the first line is a torn prefix
  // and is dropped before parsing, the same rule readLedgerTail applies.
  if (read.truncated && lines.length > 0) lines.shift();
  const failed: ImessageAckSendFailure[] = [];
  let sent = 0;
  let invalidRows = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { invalidRows += 1; continue; }
    const row = parseAckSendRow(value);
    if (row === null) { invalidRows += 1; continue; }
    if (row.send === 'failed') {
      failed.push({ key: createHash('sha256').update(trimmed).digest('hex').slice(0, 24), atMs: row.atMs });
    } else {
      sent += 1;
    }
  }
  return { state: 'ok', failed, sent, invalidRows, truncated: read.truncated };
}
