import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OWNER_THREAD_ID, isOwnerChannel } from './leader-mailbox.js';
import { ownerThreadViewPredicate, type OwnerThreadMessage, type OwnerThreadReadFilter } from './owner-thread.js';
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
  // `awaiting` and `undelivered` are live-window marks: archived messages are
  // outside both windows by contract (`awaitingReplyMessages` and
  // `undeliveredReplyItems` read live state only — an archived reply's
  // sent-marks leave with it), so either slice of history is honestly empty
  // — never archived rows passed off as still waiting or still unconfirmed.
  if (page.awaiting === true || page.undelivered === true) {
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
    const result = readStableRegularFile(join(dir, archive.file), { anchorPath: dir, maxFileBytes: FILE_BYTES, remainingBytes });
    if (!result.ok) { skipped++; continue; }
    remainingBytes -= result.bytesRead;
    try {
      const data: unknown = JSON.parse(result.text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid archive');
      const record = data as Record<string, unknown>;
      if (record.v !== 1 || record.threadId !== OWNER_THREAD_ID || !Array.isArray(record.messages) ||
          !record.messages.every(message => validMessage(message, archive))) throw new Error('invalid archive');
      for (const message of record.messages as OwnerThreadMessage[]) {
        if (page.before !== undefined && message.seq >= page.before) continue;
        if (!inView(message)) continue;
        const key = canonicalKey(message);
        if (seen.has(key)) continue;
        seen.add(key);
        messages.push({ ...message, text: scrubSecrets(message.text) });
      }
      messages.sort((a, b) => a.seq - b.seq);
      if (messages.length > limit) messages.splice(0, messages.length - limit);
    } catch { skipped++; }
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
