/**
 * The MASON-INBOX.md channel-ack read `phm fleet inbox-acks` reports and the
 * unified inbox's `inbox-acks` source projects — one implementation so the
 * two surfaces can never disagree about which recorded entries still owe an
 * ack. Read-only: bounded tails only, no writes, no sends, no locks.
 *
 * An entry owes an ack while no `queue/inbox-acks.jsonl` row records one
 * (`acked` or `skipped`) and no dated leader reply in MASON-OUTBOX.md or
 * PLAN-LOG.md lands after it — the same states `fleet inbox-acks` prints:
 * `acked`, `skipped`, `pending`, `no-channel`. Only the bounded tail of each
 * journal is read, so coverage is the recent window, never claimed complete:
 * a reply journal that exceeds its tail bound degrades `replies` and sets
 * `repliesWindowed`, because an answering reply may sit above the window.
 */
import { open } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inboxAckEntry } from './inbox-ack.js';
import { answeringReplyTimed, inboxEntryMs, noChannelReason, type AckReplyTimed } from './inbox-ack-match.js';
import { readOutboxEntries, replyTime } from './mason-outbox.js';
import { INBOX_CHANNEL_LINE, INBOX_HEADING } from './inbox-channel-line.js';

/** Same bounded tail `phm fleet inbox-acks` reads: 256 KiB of MASON-INBOX.md. */
export const INBOX_ACKS_TAIL_BYTES = 256 * 1024;
/** Largest entry window one read scans — the CLI's own `--limit` bound. */
export const INBOX_ACKS_LIMIT_MAX = 200;
/** Reply journals read deep enough that an entry's answering reply is still in view. */
const REPLIES_LIMIT = 5000;

export type InboxAckRowState = 'acked' | 'skipped' | 'pending' | 'no-channel';

/** The row states a `--state` filter selects — the same vocabulary the rows print and the unified inbox's inbox-acks source projects (`pending` is the owed set it lists). */
export const INBOX_ACK_ROW_STATES: readonly InboxAckRowState[] = ['acked', 'skipped', 'pending', 'no-channel'];

export interface InboxAckReportRow {
  /** The whole raw entry (heading line plus body) — what `--flush` re-acks. */
  raw: string;
  entryId: string;
  channel: string | null;
  /** Entry text after the `[src:… id:…]` marker, or the raw entry when unmarked. */
  text: string;
  state: InboxAckRowState;
  reason?: string;
  /** `plan-log <at>` when a dated leader reply is the ack evidence. */
  ackedBy?: string;
}

export interface InboxAcksRead {
  /** MASON-INBOX.md tail state: 'missing' verified-absent, 'unavailable' unreadable. */
  inbox: 'healthy' | 'missing' | 'unavailable';
  /** Ack-ledger state: 'missing' verified-absent (no ack was ever recorded). */
  ledger: 'healthy' | 'missing' | 'unavailable';
  /** Reply-journal state as `readOutboxEntries` reports it, degraded to
   * 'degraded' when `repliesWindowed` marks a journal whose tail bound cut
   * older replies; 'degraded' means an answering reply may sit in an
   * unread part, so 'pending' rows are an upper bound, never a proven
   * owed set. */
  replies: 'healthy' | 'missing' | 'degraded';
  /**
   * A reply journal (MASON-OUTBOX.md or PLAN-LOG.md) exceeded its tail
   * bound, so an answering reply may sit unscanned above the window —
   * `replies` then reports 'degraded' for the same reason an unreadable
   * journal does, and this flag keeps the windowed-vs-unreadable
   * distinction. False when both journals read inside their bounds or
   * are verified absent; null when the reply journals were never read
   * (the inbox tail itself was not healthy) — unknown stays unknown.
   */
  repliesWindowed: boolean | null;
  /** Oldest→newest rows over the last `limit` entries of the bounded tail. */
  entries: InboxAckReportRow[];
  malformedLedgerRows: number;
  /**
   * Entries the bounded tail held before the `limit` slice — the same
   * honest-truncation count the bus reads' `matched` reports, so a capped
   * page never passes a truncated slice off as the whole recent window.
   * Null when the inbox tail is unreadable (unknown); a verified-absent
   * inbox is a real 0 — nothing was recorded, nothing was cut.
   */
  matched: number | null;
  /** Tail entries beyond the shown `entries` page; null with `matched`. */
  omitted: number | null;
  /**
   * The inbox file exceeded the 256 KiB tail window, so older entries may
   * sit unscanned above it — coverage is the recent window, never claimed
   * complete, and the unseen count itself stays unknown rather than 0.
   * Null when the tail state is unknown.
   */
  tailTruncated: boolean | null;
}

export interface InboxAcksReadOptions {
  runsDir?: string;
  /** Entries scanned from the tail's end; clamped to 1..INBOX_ACKS_LIMIT_MAX, default the max. */
  limit?: number;
  /** Keep only rows whose computed state strictly equals the value — the
   * same exact-match rule every bus read's classification filter applies.
   * Because a row's state resolves from the ack ledger and reply journals,
   * the fold runs over the whole tail before the limit slice, so `matched`
   * and `omitted` count the state-filtered set — never the unfiltered
   * window an unfiltered read would report. Absent keeps every state, the
   * prior behavior. */
  state?: InboxAckRowState;
}

/** Bounded, read-only tail; never expose a partial first line. State-honest:
 * absent is 'missing', any read failure 'unavailable' — never an empty
 * inbox passed off as fact. `truncated` reports the file exceeding the
 * tail window (older entries may sit unscanned above it): false on a
 * verified-absent or fully-read file, null when the state itself is
 * unknown — the unseen count stays unknown, never an invented 0. */
async function readInboxTail(path: string): Promise<{ state: 'healthy' | 'missing' | 'unavailable'; text: string; truncated: boolean | null }> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable',
      text: '', truncated: (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null };
  }
  try {
    const { size } = await handle.stat();
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const offset = Math.max(0, size - INBOX_ACKS_TAIL_BYTES - 1);
    const buffer = Buffer.alloc(size - offset);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, offset + bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline < 0 ? '' : text.slice(firstNewline + 1);
    }
    return { state: 'healthy', text, truncated: offset > 0 };
  } catch {
    return { state: 'unavailable', text: '', truncated: null };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Whole entries (heading line plus body), oldest first, split like planner-brief.ts. */
function splitInboxAckEntries(text: string): string[] {
  const entries: Array<{ heading: string; body: string[] }> = [];
  const lines = text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  for (const line of lines) {
    if (INBOX_HEADING.test(line) || (INBOX_CHANNEL_LINE.test(line) && Number.isFinite(Date.parse(line.split(/\s/, 1)[0]!)))) entries.push({ heading: line, body: [] });
    else if (entries.length) entries[entries.length - 1]!.body.push(line);
  }
  return entries.map(e => [e.heading, ...e.body].join('\n'));
}

/** The recorded ack decisions: first valid row per id wins, same as the ledger readers. */
function readInboxAckLedger(runsDir: string): { state: 'healthy' | 'missing' | 'unavailable'; done: Map<string, { status: string; reason?: string }>; malformed: number } {
  const done = new Map<string, { status: string; reason?: string }>();
  let malformed = 0;
  let text = '';
  try {
    text = readFileSync(join(runsDir, 'queue', 'inbox-acks.jsonl'), 'utf8');
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable', done, malformed };
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { entryId?: unknown; status?: unknown; reason?: unknown };
      if (typeof row.entryId !== 'string' || typeof row.status !== 'string') { malformed++; continue; }
      if ((row.status === 'acked' || row.status === 'skipped') && !done.has(row.entryId)) {
        done.set(row.entryId, { status: row.status, ...(typeof row.reason === 'string' ? { reason: row.reason } : {}) });
      }
    } catch { malformed++; }
  }
  return { state: 'healthy', done, malformed };
}

/** The per-entry state fold `report` applies — ledger row first, then the
 * channel route, then the answering-reply check; reply instants are resolved
 * once for the whole window. */
function reportInboxAckRows(raws: readonly string[], done: ReadonlyMap<string, { status: string; reason?: string }>,
  replies: readonly AckReplyTimed[]): InboxAckReportRow[] {
  return raws.map((raw): InboxAckReportRow => {
    const entry = inboxAckEntry(raw, '');
    const hit = done.get(entry.entryId);
    const base = { raw, entryId: entry.entryId, channel: entry.channel, text: entry.text || raw };
    if (hit?.status === 'acked') return { ...base, state: 'acked' };
    if (hit?.status === 'skipped') return { ...base, state: 'skipped', ...(hit.reason ? { reason: hit.reason } : {}) };
    if (!entry.channel) return { ...base, state: 'no-channel', reason: noChannelReason(/^## .*? ET \(([^)]+)\)/.exec(raw)?.[1] ?? null) };
    const reply = answeringReplyTimed(inboxEntryMs(raw), replies);
    if (reply) return { ...base, state: 'acked', ackedBy: `plan-log ${reply.at}` };
    return { ...base, state: 'pending', reason: replies.length ? 'no leader reply after this entry yet' : 'no leader reply found in PLAN-LOG yet' };
  });
}

/**
 * One bounded ack-state read over the newest `limit` MASON-INBOX.md entries:
 * the inbox tail, the ack ledger and both reply journals. Never throws —
 * each store reports its own state so a caller can keep unknown unknown.
 */
export async function readInboxAcks(opts: InboxAcksReadOptions = {}): Promise<InboxAcksRead> {
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const limit = Number.isSafeInteger(opts.limit) && opts.limit! >= 1
    ? Math.min(opts.limit!, INBOX_ACKS_LIMIT_MAX) : INBOX_ACKS_LIMIT_MAX;
  const tail = await readInboxTail(join(runsDir, 'leader', 'MASON-INBOX.md'));
  // The ledger is read even when the inbox tail is not: `fleet inbox-acks`
  // reports its malformed-row count either way, so the two surfaces stay
  // identical on a missing or unreadable inbox.
  const ledger = readInboxAckLedger(runsDir);
  if (tail.state !== 'healthy') {
    // A verified-absent inbox is a proven empty window — matched 0, nothing
    // omitted, no tail to cut; an unreadable one leaves every count unknown.
    const absent = tail.state === 'missing';
    return { inbox: tail.state, ledger: ledger.state, replies: 'missing', repliesWindowed: null, entries: [], malformedLedgerRows: ledger.malformed,
      matched: absent ? 0 : null, omitted: absent ? 0 : null, tailTruncated: absent ? false : null };
  }
  const all = splitInboxAckEntries(tail.text);
  const repliesRead = await readOutboxEntries({ runsDir, limit: REPLIES_LIMIT });
  const replies: AckReplyTimed[] = repliesRead.entries.map(reply => ({ ...reply, ms: replyTime(reply.at) }));
  // A `state` filter narrows by each row's own computed classification, so
  // the fold must resolve every tail entry before the limit slice — slicing
  // first could push the newest matching rows out behind newer rows of other
  // states. Without it the slice stays exactly the prior newest-limit window
  // and the fold runs only over the shown rows.
  let entries: InboxAckReportRow[];
  let matched: number;
  if (opts.state === undefined) {
    const raws = all.slice(-limit);
    entries = reportInboxAckRows(raws, ledger.done, replies);
    matched = all.length;
  } else {
    const filtered = reportInboxAckRows(all, ledger.done, replies).filter(row => row.state === opts.state);
    matched = filtered.length;
    entries = filtered.slice(-limit);
  }
  const repliesWindowed = repliesRead.windowed === true;
  return {
    inbox: 'healthy',
    ledger: ledger.state,
    // A windowed reply journal is an unread part like any other: an
    // answering reply may sit above the tail bound, so 'pending' stays an
    // upper bound and the state degrades exactly as a failed read does.
    replies: repliesRead.sourceState === 'degraded' || repliesWindowed ? 'degraded' : repliesRead.sourceState,
    repliesWindowed,
    entries,
    malformedLedgerRows: ledger.malformed,
    matched,
    omitted: matched - entries.length,
    tailTruncated: tail.truncated,
  };
}
