import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { scrubSecrets } from '../util/scrub.js';
import { readPrivateFileTailCapped } from '../verse/preferences.js';
import { INBOX_CHANNEL_LINE, isOwnPairEcho } from './inbox-channel-line.js';
import type { RecentInboxEntry } from './cross-channel-dedupe.js';
import { inboxChannelSlug } from './inbox-channel-slug.js';
import { INBOX_ATTACH_MAX_CHARS, INBOX_ATTACH_SUMMARY_CHARS, inboxAttachmentRelPath, parseInboxAttachmentPointer, summariseForInbox, writeInboxAttachment } from './inbox-attachment.js';

export interface InboxEntry {
  id?: string;
  attachment?: string;
  channel?: string;
  alsoChannels?: string[];
  /** Leader-network request id when the heading carries `[leader-network:<64hex>]`; absent otherwise. */
  requestId?: string;
  at: string;
  source: string;
  priority: string | null;
  text: string;
}

export interface InboxAppendOptions {
  runsDir?: string;
  now?: () => Date;
  source?: string;
  /** Plan only: run every check and report the entry shape without writing. */
  dryRun?: boolean;
}

export type InboxAppendResult =
  | { ok: true; at: string; bytes: number; id: string; attachment?: string }
  | { ok: false; reason: 'empty' | 'flag-only' | 'too-long' | 'secret-shaped' | 'write-failed' | 'inbox-permission-denied' };

export const INBOX_MAX_CHARS = 6000;
const MAX_READ_BYTES = 256 * 1024;
const DEFAULT_SOURCE = 'Phantom desktop';

function safeSource(source: string | undefined): string {
  return source && /^[A-Za-z0-9 ._-]{1,40}$/.test(source) && scrubSecrets(source) === source
    ? source : DEFAULT_SOURCE;
}

function localTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

function normaliseText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

export function isFlagOnlyInboxText(text: string): boolean {
  const clean = normaliseText(text);
  return !clean || clean.split(/\s+/).every(token => /^--?[A-Za-z0-9][A-Za-z0-9-]*(?:=[^\s]+)?$/.test(token));
}

export function formatInboxEntry(text: string, source: string, when: Date): string {
  const at = localTimestamp(when);
  return `\n## ${at} ET (Mason, ${safeSource(source)}) PRIORITY P0\n${normaliseText(text)}\n`;
}

/** Prevent continuation text from opening another inbox entry. */
export function escapeInboxContinuation(line: string): string {
  return /^## /.test(line) || /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\s+\[src:([a-z0-9._-]{1,32})(?:\s+id:([A-Za-z0-9._:-]{1,64}))?\]\s+(.+)$/.test(line)
    ? ` ${line}` : line;
}

/**
 * Channel-line form: the first line carries the time, channel and a stable id
 * (so inbox-ack can reply on that channel); later lines escape entry delimiters and
 * reach the planner as one raw entry.
 */
function formatChannelEntry(text: string, source: string, when: Date, idText = text): { entry: string; id: string } {
  const iso = when.toISOString();
  const channel = inboxChannelSlug(source);
  const id = `${channel === 'desktop' ? 'desk' : channel}-${createHash('sha256').update(iso + idText).digest('hex').slice(0, 16)}`;
  const [first = '', ...rest] = text.split('\n');
  return { entry: `\n${[`${iso} [src:${channel} id:${id}] ${first}`, ...rest.map(escapeInboxContinuation)].join('\n')}\n`, id };
}

export function parseInbox(markdown: string, limit = 20): InboxEntry[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const entries: InboxEntry[] = [];
  let heading: string | undefined;
  let body: string[] = [];
  let channelEntry: Omit<InboxEntry, 'text'> | undefined;
  const finish = (): void => {
    if (channelEntry) {
      const text = body.join('\n').trim().slice(0, INBOX_MAX_CHARS);
      const attachment = parseInboxAttachmentPointer(text, channelEntry.id);
      entries.push({ ...channelEntry, text, ...(attachment ? { attachment } : {}) });
      return;
    }
    if (heading === undefined) return;
    const match = /^## (.+?) ET \([^,\n]+, (.+?)\) PRIORITY (\S+)(?:.*)$/.exec(heading);
    const dated = match ? null : /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?: ET)?/.exec(heading);
    const source = dated ? /\(([^)]*)\)/.exec(heading.slice(dated[0].length))?.[1]?.trim().slice(0, 80) : undefined;
    const priority = dated ? /\bPRIORITY\s*:?\s+(\w+)/.exec(heading)?.[1] : undefined;
    const requestId = /\[leader-network:([0-9a-f]{64})\]/.exec(heading)?.[1];
    entries.push({
      at: match?.[1] ?? dated?.[1] ?? heading,
      source: match?.[2] ?? (source || 'unknown'),
      priority: match?.[3] ?? priority ?? null,
      ...(requestId !== undefined ? { requestId } : {}),
      text: body.join('\n').trim().slice(0, INBOX_MAX_CHARS),
    });
  };
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const channel = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\s+\[src:([a-z0-9._-]{1,32})(?:\s+id:([A-Za-z0-9._:-]{1,64}))?\]\s+(.+)$/.exec(line);
    const date = channel ? new Date(channel[1]!) : undefined;
    if (channel && date && Number.isFinite(date.getTime())) {
      finish();
      heading = undefined;
      const also = parseInboxAlsoTag(channel[4]!, channel[2]!);
      channelEntry = {
        at: localTimestamp(date),
        channel: channel[2]!,
        ...(channel[3] ? { id: channel[3] } : {}),
        source: `${channel[2]}${channel[3] ? ` (${channel[3]})` : ''}`.slice(0, 80),
        priority: null,
        ...(also ? { alsoChannels: also.channels } : {}),
      };
      body = [also ? also.text : channel[4]!];
    } else if (line.startsWith('## ') && (!channelEntry || /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?: ET)?(?:\s|$)/.test(line))) {
      // Ordinary headings remain body text; a dated legacy record is still a
      // boundary when old and current writers share the same inbox. Appended
      // message bodies escape such headings before they reach this parser.
      finish();
      channelEntry = undefined;
      heading = line;
      body = [];
    } else if (heading !== undefined || channelEntry) {
      body.push(line);
    }
  }
  finish();
  return entries.reverse().slice(0, Math.floor(limit));
}

/** Read-only check of the existing owner inbox, including mode bits when run as root. */
export async function inboxWriteHealth(runsDir?: string): Promise<'missing' | 'permission-denied' | null> {
  const file = join(runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'leader', 'MASON-INBOX.md');
  const failure = await probeInboxWrite(file);
  return failure === 'write-failed' ? 'permission-denied' : failure;
}

async function probeInboxWrite(file: string): Promise<'missing' | 'permission-denied' | 'write-failed' | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!(await stat(file)).isFile()) return 'write-failed';
    // r+ does not create a missing file or write any content.
    handle = await open(file, 'r+');
    const info = await handle.stat();
    if (!info.isFile()) return 'write-failed';
    return (info.mode & 0o200) !== 0 ? null : 'permission-denied';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    return code === 'EACCES' || code === 'EPERM' ? 'permission-denied' : 'write-failed';
  } finally { await handle?.close().catch(() => undefined); }
}

export async function appendInboxEntry(text: string, opts: InboxAppendOptions = {}): Promise<InboxAppendResult> {
  const clean = normaliseText(text);
  if (!clean) return { ok: false, reason: 'empty' };
  if (isFlagOnlyInboxText(clean)) return { ok: false, reason: 'flag-only' };
  // Long messages become attachments, but only within a bound on what is stored.
  if (clean.length > INBOX_ATTACH_MAX_CHARS || text.length > INBOX_ATTACH_MAX_CHARS) return { ok: false, reason: 'too-long' };
  const long = clean.length > INBOX_MAX_CHARS;
  // The attachment holds the raw text, so the raw form is screened as well.
  if (scrubSecrets(clean) !== clean || (long && scrubSecrets(text) !== text)) return { ok: false, reason: 'secret-shaped' };

  try {
    const runsDir = opts.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
    const source = safeSource(opts.source);
    const now = (opts.now ?? (() => new Date()))();
    const at = localTimestamp(now);
    const eventTimestamp = now.toISOString().slice(0, 19).replace('T', ' ');
    // The id is derived from the complete text so dedupe and ack see the same id as for an inline entry.
    const { id } = formatChannelEntry(clean, source, now);
    const attachment = long ? inboxAttachmentRelPath(id) : undefined;
    const { entry } = formatChannelEntry(long ? summariseForInbox(clean, INBOX_ATTACH_SUMMARY_CHARS, id, text.length) : clean, source, now, clean);
    const result = { ok: true as const, at, id, bytes: Buffer.byteLength(entry, 'utf8'), ...(attachment ? { attachment } : {}) };
    if (opts.dryRun === true) return result;
    const leaderDir = join(runsDir, 'leader');
    const file = join(leaderDir, 'MASON-INBOX.md');
    const failure = await probeInboxWrite(file);
    if (failure === 'write-failed') return { ok: false, reason: failure };
    if (failure === 'permission-denied') return { ok: false, reason: 'inbox-permission-denied' };
    // Exclusive create first: a collision fails the append rather than overwriting or pointing at foreign content.
    if (attachment) await writeInboxAttachment(runsDir, id, text);
    await mkdir(leaderDir, { recursive: true });
    try {
      await appendFile(file, entry, { encoding: 'utf8', flag: 'a' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, reason: code === 'EACCES' || code === 'EPERM' ? 'inbox-permission-denied' : 'write-failed' };
    }
    // The inbox owns acceptance; the dispatch event is only observational.
    await appendFile(join(runsDir, 'dispatch-events.log'), `${eventTimestamp} INBOX new entry from ${source}\n`, { encoding: 'utf8', flag: 'a' }).catch(() => undefined);
    return result;
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
}

export interface InboxEntriesRead {
  sourceState: 'healthy' | 'missing' | 'degraded';
  entries: InboxEntry[];
  /** Present (true) only when MASON-INBOX.md exceeded the bounded 256 KiB
   * tail read and older entries were never observed — the same
   * `tailTruncated` signal `readInboxAcks` reports for this store. Absent
   * on a healthy read means the whole file fit the window; a missing or
   * degraded read carries no claim — `sourceState` already reports the
   * failure and the unseen count stays unknown rather than an invented 0. */
  tailTruncated?: true;
  /** Present together with `omitted` only when the `limit` slice dropped
   * parsed rows: the entries the observed window produced before the
   * slice — a floor while `tailTruncated`, since older entries were never
   * parsed. Absent means the shown page is the whole observed window. */
  matched?: number;
  /** Parsed entries the `limit` slice left out: `matched - entries.length`. */
  omitted?: number;
}

export async function readInboxEntries(opts: { runsDir?: string; limit?: number } = {}): Promise<InboxEntriesRead> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const runsDir = opts.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
    handle = await open(join(runsDir, 'leader', 'MASON-INBOX.md'), 'r');
    const info = await handle.stat();
    // Windows opens a directory and reports it zero-sized, so no read would
    // run to raise EISDIR: only a regular file is a readable inbox.
    if (!info.isFile()) return { sourceState: 'degraded', entries: [] };
    const { size } = info;
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const offset = Math.max(0, size - MAX_READ_BYTES - 1);
    const buffer = Buffer.alloc(size - offset);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, offset + bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    let markdown = buffer.subarray(0, bytesRead).toString('utf8');
    // An offset inside a line cannot identify a complete heading or body.
    if (offset > 0) {
      const firstNewline = markdown.indexOf('\n');
      markdown = firstNewline < 0 ? '' : markdown.slice(firstNewline + 1);
    }
    // Parse the whole observed window, then apply the caller's limit the
    // same way parseInbox does — the pre-slice count is the coverage the
    // matched/omitted pair reports when the slice actually drops rows.
    const parsed = parseInbox(markdown, Number.MAX_SAFE_INTEGER)
      .filter((entry) => !(entry.channel === 'imessage' && isOwnPairEcho(entry.text)));
    const limit = opts.limit === undefined ? 20 : opts.limit;
    const entries = !Number.isFinite(limit) || limit <= 0 ? [] : parsed.slice(0, Math.floor(limit));
    const omitted = parsed.length - entries.length;
    return { sourceState: 'healthy', entries,
      ...(offset > 0 ? { tailTruncated: true as const } : {}),
      ...(omitted > 0 ? { matched: parsed.length, omitted } : {}) };
  } catch (error) {
    const missing = !handle && (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { sourceState: missing ? 'missing' : 'degraded', entries: [] };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Read the attribution prefix, retaining valid routes even when another token is bad. */
export function parseInboxAlsoTag(text: string, primary: string): { text: string; channels: string[] } | null {
  if (!text.startsWith('[also:')) return null;
  const end = text.indexOf(']');
  if (end < 0) return null;
  const channels = text.slice(6, end).split(',').filter(token =>
    /^[a-z0-9._-]{1,32}$/.test(token) && token !== primary);
  return { text: text.slice(end + 1).replace(/^ /, ''), channels };
}

const INBOX_HEADING_START = /^## /;
const ALSO_TAG = /^\[also:([a-z0-9._,-]{1,200})\] ?/;
const CHANNEL_LINE_WITH_ID = /^(\d{4}-\d{2}-\d{2}T\S+)\s+\[src:([a-z0-9._-]{1,32}) id:([A-Za-z0-9._:-]{1,64})\] (.*)$/;

/**
 * Cross-channel dedupe: a duplicate from another surface is attributed on the
 * existing entry's first line as `[src:phone id:X] [also:telegram] text`. The
 * `[src:…]` tag keeps its single-channel shape (the planner brief and ack parsers
 * match it), and the entry id (a hash of the original time and text) is unchanged.
 * Sync read-modify-write so no await separates the read from the write.
 */
export function addInboxSource(entryId: string, channel: string, opts: { runsDir?: string } = {}): boolean {
  if (!/^[a-z0-9._-]{1,32}$/.test(channel) || !/^[A-Za-z0-9._:-]{1,64}$/.test(entryId)) return false;
  try {
    const file = join(opts.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'leader', 'MASON-INBOX.md');
    const lines = readFileSync(file, 'utf8').split('\n');
    const at = lines.findIndex((line) => CHANNEL_LINE_WITH_ID.exec(line)?.[3] === entryId);
    if (at < 0) return false;
    const [, iso, src, , rest] = CHANNEL_LINE_WITH_ID.exec(lines[at]!)!;
    const also = ALSO_TAG.exec(rest!);
    const known = [src!, ...(also?.[1]?.split(',') ?? [])];
    if (known.includes(channel)) return true;
    lines[at] = `${iso} [src:${src} id:${entryId}] [also:${[...known.slice(1), channel].join(',')}] ${also ? rest!.slice(also[0].length) : rest}`;
    writeFileSync(file, lines.join('\n'), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** The recent channel-line read's honest coverage — the same
 * `sourceState`/`tailTruncated` pair `readInboxEntries` reports for this
 * file, so a partial or unreadable window is named rather than passed off
 * as the complete recent set. */
export interface RecentChannelEntriesRead {
  /** 'healthy': the bounded tail was read and parsed. 'missing': no inbox
   * file exists — a verified-empty recent window. 'degraded': the file or
   * a parent could not be read — `entries` is then empty but is NOT a
   * proven empty, so callers must not treat it as "no entries". */
  sourceState: 'healthy' | 'missing' | 'degraded';
  entries: RecentInboxEntry[];
  /** `true` when MASON-INBOX.md exceeded the bounded tail read — channel
   * entries older than the window were never observed, so `entries` covers
   * only the recent slice (a floor over the since-window), never all of
   * it. Absent on a complete read and on missing/degraded, where
   * `sourceState` already reports the coverage. */
  tailTruncated?: true;
}

/** Channel-line entries from the last `sinceMs` before `nowMs`, with all attributed sources. senderId is left for the caller to prove. `untilMs`, when given, is the exclusive recorded-time ceiling — entries at or after it never list, so a caller can read one `[since, until)` window instead of everything up to now. The file is read through the same bounded tail window `readInboxEntries` uses — never the whole file — and the read reports `sourceState`/`tailTruncated`, so a merge or thread view built on it knows when its coverage is partial. */
export function readRecentChannelEntries(runsDir: string, nowMs: number, sinceMs: number, untilMs?: number): RecentChannelEntriesRead {
  const file = join(runsDir, 'leader', 'MASON-INBOX.md');
  // The bounded tail helper answers null for a missing file and an
  // unreadable one alike; lstat first so a verified-absent inbox is
  // 'missing' while every other failure stays 'degraded' — unknown is
  // never reported as a proven-empty window.
  try { lstatSync(file); } catch (error) {
    return { sourceState: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded', entries: [] };
  }
  const read = readPrivateFileTailCapped(file, MAX_READ_BYTES);
  if (read === null) return { sourceState: 'degraded', entries: [] };
  let markdown = read.text.replace(/\r\n/g, '\n');
  // The tail cut can land mid-line: the first retained line may be torn, so
  // it is dropped — the same rule readInboxEntries and every JSONL tail
  // reader applies — rather than risk a partial channel line parsing as a
  // shorter entry than the real one.
  if (read.truncated) {
    const firstBreak = markdown.indexOf('\n');
    markdown = firstBreak < 0 ? '' : markdown.slice(firstBreak + 1);
  }
  const out: RecentInboxEntry[] = [];
  let current: { entry: RecentInboxEntry; body: string[] } | undefined;
  const flush = (): void => { if (current) out.push({ ...current.entry, text: current.body.join('\n').trim() }); current = undefined; };
  for (const line of markdown.split('\n')) {
    const m = CHANNEL_LINE_WITH_ID.exec(line);
    if (m) {
      flush();
      const receivedAt = Date.parse(m[1]!);
      if (!Number.isFinite(receivedAt) || nowMs - receivedAt >= sinceMs || (untilMs !== undefined && receivedAt >= untilMs)) continue;
      const also = ALSO_TAG.exec(m[4]!);
      current = {
        entry: { id: m[3]!, text: '', receivedAt, channels: [m[2]!, ...(also?.[1]?.split(',') ?? [])] },
        body: [also ? m[4]!.slice(also[0].length) : m[4]!],
      };
    } else if (INBOX_HEADING_START.test(line) || INBOX_CHANNEL_LINE.test(line)) flush();
    else current?.body.push(line);
  }
  flush();
  return { sourceState: 'healthy', entries: out,
    ...(read.truncated ? { tailTruncated: true as const } : {}) };
}
