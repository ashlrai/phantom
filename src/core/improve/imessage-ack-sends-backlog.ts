/**
 * <runs>/imessage/ack-sends.jsonl owner-ack send-outcome journal →
 * self-improvement backlog items.
 *
 * Every verified-Mason iMessage intake that earns an acknowledgement —
 * 'accepted', or a 'duplicate' joining another channel's entry — sends
 * the shared ack text ("Got it: …", or the owner status digest for a
 * status ask) through sendIMessageOutbox to the verified self handle,
 * and the bridge appends one {at, rowid, receipt, send} row per
 * attempted send to this append-only file under imessageStateDir():
 *
 *   { at: <ISO-8601>, rowid: <chat.db ROWID>, receipt: <dedupeKey>,
 *     send: 'sent' | 'failed' }
 *
 * 'sent' is the transport's own ok report — never proof the message
 * delivered; 'failed' covers a refused or thrown send alike. A
 * same-channel repeat attempts no send and writes no row. The sibling
 * acks.jsonl records each ack BEFORE the attempt with
 * delivery:'recorded-not-sent'; this journal is the post-attempt half
 * that was missing — until now the sendIMessageOutbox result was
 * discarded at the call site, so an owner-ack path that kept failing
 * left no per-attempt evidence anywhere but the shared last-send.json
 * (latest attempt only, overwritten by every other iMessage send).
 *
 * imessageAckSendsBacklogItems carries the journal into
 * discoverBacklog:
 *
 *  - 'failed-send' rows recurring inside the window: the iMessage send
 *    path keeps refusing or erroring on owner acks. Each failed row is
 *    one attempted send whose outbox call did not report ok — the
 *    receipt stays durable in acks.jsonl and the inbox, but Mason was
 *    never told. The cell states the in-window 'sent' count honestly:
 *    zero sent rows means the transport may be failing every attempt,
 *    while some sent rows point at a content- or timing-specific
 *    failure.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process or
 *    network is touched. A missing or unreadable file yields no items;
 *    a malformed line is skipped, never guessed.
 *  - Rows count only under the writer's contract: a parseable ISO `at`,
 *    a positive safe-integer `rowid`, a 64-hex `receipt` (the channel
 *    dedupeKey) and the closed send vocabulary. `receipt` and `rowid`
 *    are counted, never emitted.
 *  - The journal carries no repository column — it describes this
 *    install's comms machinery — so like the leader-replies and
 *    teammate-inbox feeds, items emit only when the backlog's repo
 *    name is the fleet's own; another repository inherits nothing.
 *  - Recurring means recorded across days: the failed cell emits at
 *    IMESSAGE_ACK_SENDS_MIN_ROWS rows across IMESSAGE_ACK_SENDS_MIN_DAYS
 *    distinct UTC days — the sibling folds' transient-failure bar.
 *  - Truncation is stated, never hidden: when the bounded tail cut
 *    older bytes the counts are a lower bound.
 *  - Dedup is downstream. The item id hashes the cell identity (kind +
 *    repository — never the counts or timestamps), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, and the brief names the writer, its
 *    caller and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { imessageStateDir } from '../integrations/imessage.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the cell space is a single kind. */
export const IMESSAGE_ACK_SENDS_BACKLOG_MAX_ITEMS = 2;
const IMESSAGE_ACK_SENDS_ITEM_HARD_MAX = 10;
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const IMESSAGE_ACK_SENDS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
const IMESSAGE_ACK_SENDS_FUTURE_SKEW_MS = 60_000;
/** Adverse rows the failed cell needs inside the window before its recurrence counts. */
export const IMESSAGE_ACK_SENDS_MIN_ROWS = 3;
/** Distinct UTC days those rows must span — recurring means recorded across days. */
export const IMESSAGE_ACK_SENDS_MIN_DAYS = 2;
/**
 * Bounded tail read for the fold. The journal is append-only with no
 * rotation — the same shape as the sibling comms journals — so the tail
 * bound is the fold's own coverage choice, matching teammate-inbox's.
 */
export const ACK_SENDS_TAIL_BYTES = 8 * 1024 * 1024;
/** The fleet's own repository label: the journal describes this install's comms, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The journal filename inside imessageStateDir — the bridge's ACK_SENDS_FILE. */
const JOURNAL_FILE = 'ack-sends.jsonl';
/** The channel dedupeKey is a sha256 hex minted by the channel receiver. */
const RECEIPT_RE = /^[a-f0-9]{64}$/;

const SENDS = new Set(['sent', 'failed']);
type AckSend = 'sent' | 'failed';

export interface ImessageAckSendsItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet install only. */
  repo: string;
  /** Journal override (default: join(imessageStateDir(runsDir), 'ack-sends.jsonl')). */
  journalPath?: string;
  /** Runs dir for the journal default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default IMESSAGE_ACK_SENDS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated journal row. */
export interface ImessageAckSendRow {
  atMs: number;
  utcDay: string;
  /** chat.db ROWID of the receipted message — counted, never emitted. */
  rowid: number;
  /** The channel dedupeKey — counted, never emitted. */
  receipt: string;
  send: AckSend;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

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
  if (typeof send !== 'string' || !SENDS.has(send)) return null;
  return { atMs, utcDay: utcDayOf(atMs), rowid, receipt, send: send as AckSend };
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

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

export interface ImessageAckSendsFold {
  /** In-window on-contract rows — the share/context denominator. */
  rows: number;
  /** In-window 'failed' rows — attempted sends whose outbox call did not report ok. */
  failedRows: number;
  /** Distinct UTC days the failed rows span. */
  failedDays: Set<string>;
  /** In-window 'sent' rows — sends the transport reported ok. Context only. */
  sentRows: number;
  firstFailedMs: number | null;
  lastFailedMs: number | null;
  /** Non-blank lines the writer's contract rejected. */
  invalidRows: number;
  /** Parsed rows outside the window. */
  outsideWindow: number;
}

/**
 * Pure: fold journal text into the failed-send evidence. Rows outside
 * the window and malformed lines never join a cell; 'sent' rows are the
 * transport-reported-ok path and count only as context.
 */
export function foldImessageAckSendRows(
  text: string,
  opts: { nowMs: number; windowMs?: number },
): ImessageAckSendsFold {
  const parsed = parseImessageAckSendJournal(text);
  const fold: ImessageAckSendsFold = {
    rows: 0, failedRows: 0, failedDays: new Set(),
    sentRows: 0,
    firstFailedMs: null, lastFailedMs: null,
    invalidRows: parsed.invalidRows, outsideWindow: 0,
  };
  const windowMs = opts.windowMs ?? IMESSAGE_ACK_SENDS_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + IMESSAGE_ACK_SENDS_FUTURE_SKEW_MS;

  for (const row of parsed.rows) {
    if (row.atMs < windowStart || row.atMs > until) { fold.outsideWindow += 1; continue; }
    fold.rows += 1;
    if (row.send === 'failed') {
      fold.failedRows += 1;
      fold.failedDays.add(row.utcDay);
      fold.firstFailedMs = fold.firstFailedMs === null ? row.atMs : Math.min(fold.firstFailedMs, row.atMs);
      fold.lastFailedMs = fold.lastFailedMs === null ? row.atMs : Math.max(fold.lastFailedMs, row.atMs);
    } else {
      fold.sentRows += 1;
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

export interface ImessageAckSendCell {
  kind: 'failed-send';
  /** In-window failed send rows. */
  rows: number;
  /** Sorted distinct UTC days. */
  days: string[];
  /** In-window on-contract rows overall — the context denominator. */
  records: number;
  /** In-window 'sent' rows — sends the transport reported ok. */
  sentContext: number;
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  lowerBound: boolean;
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

/**
 * Pure: the recurring cells — the failed-send cell at the row/day bars.
 */
export function imessageAckSendCells(fold: ImessageAckSendsFold, lowerBound = false): ImessageAckSendCell[] {
  const cells: ImessageAckSendCell[] = [];
  if (fold.failedRows >= IMESSAGE_ACK_SENDS_MIN_ROWS && fold.failedDays.size >= IMESSAGE_ACK_SENDS_MIN_DAYS) {
    cells.push({
      kind: 'failed-send',
      rows: fold.failedRows,
      days: [...fold.failedDays].sort(),
      records: fold.rows,
      sentContext: fold.sentRows,
      firstSeen: isoOrNull(fold.firstFailedMs),
      lastSeen: isoOrNull(fold.lastFailedMs),
      lowerBound,
    });
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/imessage/ack-sends.jsonl — imessageStateDir() in src/core/integrations/imessage.ts resolves <runs dir>/imessage (ASHLR_RUNS_DIR wins, then ~/.ashlr-runs). The verified-Mason branch of ingestIMessages in src/core/comms/imessage-inbox-bridge.ts appends one {at, rowid, receipt, send} row per attempted owner-ack send: recordAckSend runs after sendIMessageOutbox resolves, \'sent\' when the outbox reports ok and \'failed\' on a refused or thrown send — a same-channel duplicate attempts no send and writes no row. The sibling acks.jsonl records each ack BEFORE the attempt with delivery:\'recorded-not-sent\'; this journal is the post-attempt outcome. Until this feed the send result was discarded at the call site — the only failure trace was the shared last-send.json (latest attempt only) and the ack journal\'s honest recorded-not-sent — so a send path that kept failing never became work.';

const REPRO = 'Reproduce the fold by reading <runs dir>/imessage/ack-sends.jsonl directly, keeping on-contract rows ({at, rowid, receipt, send} with a parseable ISO at, a positive safe-integer rowid, a 64-hex receipt and the closed send vocabulary) whose `at` lands inside the window, and counting \'failed\' rows across distinct UTC days. The writer and its send gate are src/core/comms/imessage-inbox-bridge.ts (the acknowledge callback inside createChannelReceiver); the outbox and its self-only gate are src/core/comms/imessage-outbox.ts; the iMessage transport, its osascript call, error codes and last-send.json are src/core/integrations/imessage.ts.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a transient transport or host incident the later rows recovered from, comms.enabled was switched off or the verified-handle gate stopped matching (both designed holds that send nothing), or owner acks are delivering on the default branch now — report no-change and name the evidence.';

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, 4).join(', ');
  return days.length > 4 ? `${shown} (+${days.length - 4} more)` : shown;
};

const seenText = (cell: ImessageAckSendCell): string => {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
};

const boundText = (cell: ImessageAckSendCell): string =>
  cell.lowerBound ? ' A bounded tail cut older bytes, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const WINDOW_DAYS = Math.round(IMESSAGE_ACK_SENDS_WINDOW_MS / 86_400_000);

function failedSendPrompt(cell: ImessageAckSendCell): string {
  const sentBit = cell.sentContext === 0
    ? ' No attempted send recorded \'sent\' inside the window — the transport may be failing every ack, not just some.'
    : ` ${cell.sentContext} other in-window row(s) recorded 'sent', so the transport works for some sends — a content- or timing-specific failure is plausible.`;
  return [
    `Phantom's iMessage owner acknowledgements keep failing to send — ${cell.rows} 'failed' send row(s) across ${cell.days.length} UTC day(s) (${daysText(cell.days)}) inside the ${WINDOW_DAYS}-day window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'failed' row is one attempted owner-ack send whose sendIMessageOutbox call did not report ok — the receipt stays durable in acks.jsonl and MASON-INBOX.md, but Mason was never sent the "Got it" (or the status digest).${sentBit}${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `Find why owner-ack sends keep failing: read the newest rows' timing against the intake cadence (\`ashlr imessage poll\`, the teammate-message tick) and check src/core/integrations/imessage.ts's sendIMessage path — AppleScript/Automation permission (-1743 and friends in last-send.json's errorCode), the Messages transport itself, the verified-handle gate, or comms.enabled being off. \`ashlr imessage doctor\` reports the transport's readiness. The ack send path, its journal contract and its callers are this repository's own; the macOS permission prompt and Mason's account are owner-only — name them rather than working around them.`,
    '',
    `If the window has rolled forward, the failures were a transient transport incident the later rows recovered from, comms was intentionally paused, or acks are delivering now — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

const TITLES: Record<ImessageAckSendCell['kind'], string> = {
  'failed-send': 'iMessage owner acknowledgements keep failing to send',
};

const AREAS: Record<ImessageAckSendCell['kind'], string> = {
  'failed-send': 'imessage-ack-sends-failed',
};

function imessageAckSendItem(cell: ImessageAckSendCell, repo: string): CloudBacklogItem {
  const id = `imessage-ack-sends-${cell.kind}-${createHash('sha256').update(`ack-sends:${repo.trim().toLowerCase()}:${cell.kind}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: TITLES[cell.kind].slice(0, MAX_TITLE_CHARS),
    prompt: failedSendPrompt(cell),
    area: AREAS[cell.kind],
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the owner-ack send journal's recurring failed-send
 * evidence. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function imessageAckSendsBacklogItems(opts: ImessageAckSendsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    // The journal describes this install's comms machinery and carries
    // no repository column — like the leader-replies and teammate-inbox
    // feeds, only the fleet's own repository inherits the items.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(opts.homeDir ?? homedir(), '.ashlr-runs');
    const journalPath = opts.journalPath ?? join(imessageStateDir(runsDir), JOURNAL_FILE);
    // A missing journal is the clean empty state — the send-outcome
    // writer ships with this fold, so no rows yet means no attempted
    // sends recorded, not blindness. An unreadable one yields no items,
    // same as the sibling journal folds.
    const read = await readLedgerTail(journalPath, ACK_SENDS_TAIL_BYTES);
    if (read.state !== 'read') return [];
    const fold = foldImessageAckSendRows(read.text, { nowMs });
    const cells = imessageAckSendCells(fold, read.truncated);
    const limit = Math.max(1, Math.min(opts.limit ?? IMESSAGE_ACK_SENDS_BACKLOG_MAX_ITEMS, IMESSAGE_ACK_SENDS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => imessageAckSendItem(cell, repo));
  } catch {
    return [];
  }
}
