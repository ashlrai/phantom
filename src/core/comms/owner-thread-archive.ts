import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER_THREAD_ID, isOwnerChannel, type OwnerChannel } from './leader-mailbox.js';
import { ownerThreadViewPredicate, type OwnerThreadReadFilter } from './owner-thread-view.js';
import type { OwnerThreadMessage } from './owner-thread.js';
import { scrubSecrets } from '../util/scrub.js';
import { readStableRegularFile } from '../util/stable-file-read.js';

const FILE_BYTES = 2 * 1_048_576;
const TOTAL_BYTES = 8 * 1_048_576;
type Archive = { file: string; firstSeq: number; lastSeq: number };

export function listOwnerThreadArchives(options: { runsDir: string }): Archive[] {
  const dir = join(options.runsDir, 'leader');
  let names: string[];
  try { names = readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const archives: Archive[] = [];
  for (const file of names) {
    const match = /^owner-thread-archive-(\d+)-(\d+)\.json$/.exec(file);
    if (!match) continue;
    const firstSeq = Number(match[1]); const lastSeq = Number(match[2]);
    if (!Number.isSafeInteger(firstSeq) || !Number.isSafeInteger(lastSeq) || firstSeq > lastSeq) continue;
    try { if (lstatSync(join(dir, file)).isFile()) archives.push({ file, firstSeq, lastSeq }); } catch { /* raced with removal */ }
  }
  return archives.sort((a, b) => a.firstSeq - b.firstSeq || a.lastSeq - b.lastSeq || a.file.localeCompare(b.file));
}

function validMessage(value: unknown, archive: Archive): value is OwnerThreadMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return Number.isSafeInteger(m.seq) && (m.seq as number) >= archive.firstSeq && (m.seq as number) <= archive.lastSeq &&
    typeof m.id === 'string' && typeof m.idempotencyKey === 'string' && typeof m.senderId === 'string' &&
    typeof m.channel === 'string' && isOwnerChannel(m.channel) && (m.direction === 'inbound' || m.direction === 'outbound') &&
    typeof m.at === 'string' && typeof m.text === 'string' &&
    (m.replyTo === undefined || typeof m.replyTo === 'string') && (m.channelRef === undefined || typeof m.channelRef === 'string') &&
    (m.fanout === undefined || (Array.isArray(m.fanout) && m.fanout.every(isOwnerChannel)));
}

// Overlapping archive ranges can carry the same message more than once. Copies
// of one canonical message are identical in every contract field, so the full
// record is the merge key: distinct records (even at the same seq) are kept,
// never blended. Unknown extra fields do not participate in identity.
function canonicalKey(message: OwnerThreadMessage): string {
  return JSON.stringify([
    message.seq, message.id, message.idempotencyKey, message.channel, message.senderId,
    message.direction, message.at, message.text, message.replyTo ?? null,
    message.fanout ?? null, message.channelRef ?? null,
  ]);
}

/**
 * One archive file's validated messages, or null when the file could not be
 * used — missing, unreadable, oversized, unparseable or failing the record
 * contract. Callers count a null as `skipped` and move on; the byte budget
 * is the caller's to spend (`remainingBytes` in, `bytesRead` out).
 */
function readArchiveMessages(dir: string, archive: Archive, remainingBytes: number): { messages: OwnerThreadMessage[]; bytesRead: number } | null {
  const result = readStableRegularFile(join(dir, archive.file), { anchorPath: dir, maxFileBytes: FILE_BYTES, remainingBytes });
  if (!result.ok) return null;
  try {
    const data: unknown = JSON.parse(result.text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const record = data as Record<string, unknown>;
    if (record.v !== 1 || record.threadId !== OWNER_THREAD_ID || !Array.isArray(record.messages) ||
        !record.messages.every(message => validMessage(message, archive))) return null;
    return { messages: record.messages as OwnerThreadMessage[], bytesRead: result.bytesRead };
  } catch { return null; }
}

/** How much of the discovered archive set a scan could prove it read. */
export interface OwnerThreadArchiveCoverage {
  /** Archive files discovery found under the thread directory. */
  archives: number;
  /** Files the read attempted but could not use — missing, unreadable, invalid or beyond the byte budget. `skipped > 0` makes every count over the scanned messages a floor over readable archives. */
  skipped: number;
}

/** Every unique valid archived message the read budget could prove, seq order, plus the coverage the scan established. */
export interface OwnerThreadArchiveScan {
  messages: OwnerThreadMessage[];
  coverage: OwnerThreadArchiveCoverage;
}

/**
 * The whole-archive fold the live thread's marks need: rotation preserves
 * every message but moves it out of the live window, so an unanswered
 * inbound that aged past the cap still awaits its reply here and a `replyTo`
 * citation recorded after rotation still resolves against these rows.
 * Archives iterate newest-first under the same byte budget the history page
 * spends; `coverage.skipped > 0` means an archive the scan could not use may
 * hold messages or citations the fold never saw, so every count over
 * `messages` is then a floor — `archives`/`skipped` say exactly how much was
 * proven. Throws only when discovery itself fails (an unreadable thread
 * directory), like `listOwnerThreadArchives`.
 */
export function scanOwnerThreadArchives(options: { runsDir: string }): OwnerThreadArchiveScan {
  const archives = listOwnerThreadArchives(options);
  const dir = join(options.runsDir, 'leader');
  let remainingBytes = TOTAL_BYTES;
  let skipped = 0;
  const seen = new Set<string>();
  const messages: OwnerThreadMessage[] = [];
  for (let i = archives.length - 1; i >= 0; i--) {
    const read = readArchiveMessages(dir, archives[i]!, remainingBytes);
    if (!read) { skipped++; continue; }
    remainingBytes -= read.bytesRead;
    for (const message of read.messages) {
      const key = canonicalKey(message);
      if (seen.has(key)) continue;
      seen.add(key);
      messages.push({ ...message, text: scrubSecrets(message.text) });
    }
  }
  messages.sort((a, b) => a.seq - b.seq);
  return { messages, coverage: { archives: archives.length, skipped } };
}

/**
 * The result of an archived-message lookup: `message` is the row found (null
 * on a miss) and `exhaustive` reports whether the answer is proven — true on
 * every hit, and on a miss only when the scan read every discovered archive.
 * A miss under `exhaustive: false` is a maybe (the row may sit in an archive
 * the budget could not use), never a proven absence.
 */
export interface OwnerThreadArchiveLookup {
  message: OwnerThreadMessage | null;
  exhaustive: boolean;
}

/**
 * Find one archived inbound message by idempotency key — the `replyTo`
 * resolution `sendOwnerReply` needs once the live window rotated the
 * question out. Archives scan newest-first and stop at the first match;
 * `exhaustive` is only meaningful on a miss.
 */
export function findArchivedOwnerInbound(options: { runsDir: string }, idempotencyKey: string): OwnerThreadArchiveLookup {
  const archives = listOwnerThreadArchives(options);
  const dir = join(options.runsDir, 'leader');
  let remainingBytes = TOTAL_BYTES;
  let skipped = 0;
  for (let i = archives.length - 1; i >= 0; i--) {
    const read = readArchiveMessages(dir, archives[i]!, remainingBytes);
    if (!read) { skipped++; continue; }
    remainingBytes -= read.bytesRead;
    for (let j = read.messages.length - 1; j >= 0; j--) {
      const message = read.messages[j]!;
      if (message.direction === 'inbound' && message.idempotencyKey === idempotencyKey) {
        return { message: { ...message, text: scrubSecrets(message.text) }, exhaustive: true };
      }
    }
  }
  return { message: null, exhaustive: skipped === 0 };
}

/**
 * The newest archived inbound message — the fallback `sendOwnerReply` target
 * when the live window holds none. Newest archive first, newest row inside
 * it first; archive ranges are disjoint seq windows in practice, so the
 * first inbound found is the newest archived one. Same `exhaustive`
 * contract as `findArchivedOwnerInbound`.
 */
export function latestArchivedOwnerInbound(options: { runsDir: string }): OwnerThreadArchiveLookup {
  const archives = listOwnerThreadArchives(options);
  const dir = join(options.runsDir, 'leader');
  let remainingBytes = TOTAL_BYTES;
  let skipped = 0;
  for (let i = archives.length - 1; i >= 0; i--) {
    const read = readArchiveMessages(dir, archives[i]!, remainingBytes);
    if (!read) { skipped++; continue; }
    remainingBytes -= read.bytesRead;
    for (let j = read.messages.length - 1; j >= 0; j--) {
      const message = read.messages[j]!;
      if (message.direction === 'inbound') {
        return { message: { ...message, text: scrubSecrets(message.text) }, exhaustive: true };
      }
    }
  }
  return { message: null, exhaustive: skipped === 0 };
}

/**
 * The newest archived inbound message on one channel from one sender that
 * carries a channel reference — the per-channel fallback the hourly
 * owner-live reply needs once rotation moves the live window's newest
 * inbound into the archives (Slack's DM ref is required for delivery and
 * Telegram's threading degrades without it). Same newest-first scan and
 * `exhaustive` contract as `latestArchivedOwnerInbound`; a hit is always
 * proven, a miss under `exhaustive: false` is a maybe.
 */
export function latestArchivedOwnerInboundFor(options: { runsDir: string }, channel: OwnerChannel, senderId: string): OwnerThreadArchiveLookup {
  const archives = listOwnerThreadArchives(options);
  const dir = join(options.runsDir, 'leader');
  let remainingBytes = TOTAL_BYTES;
  let skipped = 0;
  for (let i = archives.length - 1; i >= 0; i--) {
    const read = readArchiveMessages(dir, archives[i]!, remainingBytes);
    if (!read) { skipped++; continue; }
    remainingBytes -= read.bytesRead;
    for (let j = read.messages.length - 1; j >= 0; j--) {
      const message = read.messages[j]!;
      if (message.direction === 'inbound' && message.channel === channel &&
          message.senderId === senderId && message.channelRef) {
        return { message: { ...message, text: scrubSecrets(message.text) }, exhaustive: true };
      }
    }
  }
  return { message: null, exhaustive: skipped === 0 };
}

/**
 * The page `readOwnerThreadHistory` serves: seq paging (`before`, `limit`)
 * plus the same `channel`/`direction`/`since`/`beforeAt`/`contains` slice
 * `readOwnerThread` applies — one `OwnerThreadReadFilter` vocabulary, so
 * `phm fleet owner-history` and `fleet_owner_history` can slice archived
 * cross-channel history exactly the way `phm comms thread` slices the live
 * window. Filters match the stored scrubbed text; `archives` and `skipped`
 * describe discovery — every retained archive file found and every file the
 * read attempted but could not use — while `matched` reports how many
 * unique archived messages the slice kept inside the page's seq window
 * before the `limit` cap and `omitted` how many of those the cap left
 * out, the same honest-truncation pair the live read's `matched`/`omitted`
 * reports.
 */
export interface OwnerThreadHistoryPage extends OwnerThreadReadFilter {
  /** Keep only archived messages with seq below this sequence number. */
  before?: number;
  /** Cap on returned archived messages; the read itself clamps at 500. */
  limit?: number;
}

export function readOwnerThreadHistory(options: { runsDir: string }, page: OwnerThreadHistoryPage = {}) {
  // `awaiting`, `undelivered` and `mirrorPending` are thread-state marks,
  // not row properties: the awaiting fold needs citations from the live
  // window too (a reply recorded after rotation can still cite an archived
  // inbound), which this archive-only read cannot see, an archived reply's
  // sent-marks leave with the live state they were folded from, and a
  // `pendingMirror` key whose message rotated resolves `message: null` —
  // dropped unposted by the next thread write, never still owed. The
  // whole-thread reads own those marks; this page answers any of the
  // three slices honestly empty — never archived rows passed off as
  // still waiting, still unconfirmed or still owed a mirror.
  if (page.awaiting === true || page.undelivered === true || page.mirrorPending === true) {
    return { schema: 'comms.owner-thread-history.v1' as const, messages: [], archives: listOwnerThreadArchives(options).length, skipped: 0, matched: 0, omitted: 0 };
  }
  const inView = ownerThreadViewPredicate(page);
  const archives = listOwnerThreadArchives(options);
  const limit = Number.isSafeInteger(page.limit) && page.limit! > 0 ? Math.min(page.limit!, 500) : 50;
  let remainingBytes = TOTAL_BYTES; let skipped = 0;
  const seen = new Set<string>();
  const messages: OwnerThreadMessage[] = [];
  const dir = join(options.runsDir, 'leader');
  // Every archive inside the seq window is read even after the page fills:
  // `matched` counts the whole filtered archive set and `skipped` every
  // unreadable file, so a capped page never passes a truncated slice — or a
  // partially discovered history — off as the whole view. The byte budget
  // still bounds the scan; an archive it cannot afford counts as skipped.
  for (let i = archives.length - 1; i >= 0; i--) {
    const archive = archives[i]!;
    if (page.before !== undefined && archive.firstSeq >= page.before) continue;
    const read = readArchiveMessages(dir, archive, remainingBytes);
    if (!read) { skipped++; continue; }
    remainingBytes -= read.bytesRead;
    for (const message of read.messages) {
      if (page.before !== undefined && message.seq >= page.before) continue;
      if (!inView(message)) continue;
      const key = canonicalKey(message);
      if (seen.has(key)) continue;
      seen.add(key);
      messages.push({ ...message, text: scrubSecrets(message.text) });
    }
    messages.sort((a, b) => a.seq - b.seq);
    if (messages.length > limit) messages.splice(0, messages.length - limit);
  }
  // `seen` keeps the canonical key of every unique in-window message the
  // slice accepted — including ones the `limit` splice later dropped — so
  // its size is the filtered total before the cap, counted over the
  // archives actually read, and `omitted` the matched messages the splice
  // left out. A skipped archive contributes nothing countable, so
  // `skipped > 0` makes `matched` (and `omitted` with it) a floor over
  // readable archives, never a fabricated total.
  return { schema: 'comms.owner-thread-history.v1' as const, messages, archives: archives.length, skipped, matched: seen.size, omitted: seen.size - messages.length };
}
