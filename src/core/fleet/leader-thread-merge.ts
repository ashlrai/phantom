/**
 * One Leader conversation from three journals: what Mason sent (MASON-INBOX,
 * both entry forms), the Leader's answers (MASON-OUTBOX) and the "Reply for
 * Mason" paragraphs in the PLAN-LOG. `mergeLeaderThread` is pure text in, list
 * out; `readLeaderThread` is the read-only file reader behind `phm leader
 * thread --since/--before` and GET /api/verse/leader/thread/merged. Nothing is written.
 *
 * Rules: a reply in both the outbox and the plan log shows once; an entry with
 * no readable date stays, with `at: null` ("time unknown"), sorted last; bare
 * flag lines such as "--help" are skipped, never shown as messages.
 *
 * `since` keeps entries at or after its cutoff and `before` keeps entries
 * strictly before its own — together they read one `[since, before)` window,
 * the same bound pair every other comms read applies. An entry with no
 * readable date cannot be placed inside or outside the window, so like
 * `since` the `before` ceiling never drops it. `from`, `channel` and
 * `contains` then keep only the entries matching that sender side, recorded
 * channel and text needle — the same view filters `phm comms thread` and
 * `phm mason thread` apply.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inboxChannelSlug } from './inbox-channel-slug.js';
import { defaultRunsDir } from './landed-closes-read.js';
import { isFlagOnlyInboxText } from './mason-inbox.js';
import { parseOutbox, parsePlanLog, planLogPath, replyTime } from './mason-outbox.js';

export type ThreadFrom = 'mason' | 'leader' | 'teammate' | 'unknown';
export type ThreadSource = 'inbox' | 'outbox' | 'plan-log';

/** The sender sides a `--from` filter can name — the closed `from` vocabulary
 * every merged entry already carries. */
export const LEADER_THREAD_FROM = ['mason', 'leader', 'teammate', 'unknown'] as const;
export function isLeaderThreadFrom(value: string): value is ThreadFrom {
  return (LEADER_THREAD_FROM as readonly string[]).includes(value);
}

/** The channel token `--channel` accepts: the same lowercase label grammar
 * the `[src:]` tag, `inboxChannelSlug` and the reply journal names all
 * satisfy. */
const LEADER_THREAD_CHANNEL = /^[a-z0-9._-]{1,32}$/;

/** The `--contains` needle bound every comms read shares. */
export const LEADER_THREAD_CONTAINS_MAX = 512;

export interface LeaderThreadEntry {
  /** ISO instant, or null when no date could be read ("time unknown"). */
  at: string | null;
  from: ThreadFrom;
  /** Where it was sent from (phone, desktop, bus…); for the Leader's replies, the journal they came from. */
  channel: string;
  text: string;
  source: ThreadSource;
  /** PR numbers named in the text ("#7873", "PR 7873", github .../pull/7873), ascending, no repeats. */
  refs: number[];
}

const PR_REF = /(?:\bPRs?\s*#?|#|\/pull\/)(\d{1,6})\b/gi;
/** PR numbers found in free text, ascending and unique. */
export function prRefs(text: string): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(PR_REF)) found.add(Number(m[1]));
  return [...found].sort((a, b) => a - b);
}

export interface LeaderThreadTexts { inbox: string; outbox: string; planLog: string }
export interface LeaderThreadOptions {
  nowMs?: number;
  sinceHours?: number;
  /** ISO instant; entries older than this are dropped. */
  sinceAt?: string;
  beforeHours?: number;
  /** ISO instant; entries at or after this are dropped (exclusive ceiling). */
  beforeAt?: string;
  /** Keep only the newest n entries. */
  limit?: number;
  /** Keep only entries whose own `from` classification strictly equals the value. */
  from?: ThreadFrom;
  /** Keep only entries recorded on this channel — an inbox entry's `[src:]`/`(who, where)` channel or a reply's journal name (`outbox`/`plan-log`). */
  channel?: string;
  /** Keep only entries whose text carries the needle as a case-insensitive substring, whitespace collapsed on both sides. */
  contains?: string;
}

const CHANNEL_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\s+\[src:([a-z0-9._-]{1,32})(?:\s+id:[A-Za-z0-9._:-]{1,64})?\]\s+(.+)$/;
const DATED_HEADING = /^## (\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/;

function instant(at: string): number | null {
  const ms = at ? replyTime(at) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function fromWho(who: string): ThreadFrom {
  const name = who.trim().toLowerCase();
  if (!name) return 'unknown';
  if (name === 'mason') return 'mason';
  return /\bleader\b/.test(name) ? 'leader' : 'teammate';
}

/** Both inbox forms, oldest first. A heading with no readable date is kept with a null time. */
function inboxEntries(markdown: string): LeaderThreadEntry[] {
  const out: LeaderThreadEntry[] = [];
  let open: { head: Omit<LeaderThreadEntry, 'text' | 'refs'>; body: string[]; channelForm: boolean } | null = null;
  const close = (): void => {
    if (!open) return;
    const text = open.body.filter(line => !isFlagOnlyInboxText(line) || !line.trim()).join('\n').trim();
    if (text && !isFlagOnlyInboxText(text)) out.push({ ...open.head, text, refs: prRefs(text) });
    open = null;
  };
  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const channel = CHANNEL_LINE.exec(line);
    const channelMs = channel ? Date.parse(channel[1]!) : NaN;
    if (channel && Number.isFinite(channelMs)) {
      close();
      open = { head: { at: new Date(channelMs).toISOString(), from: 'mason', channel: channel[2]!, source: 'inbox' }, body: [channel[3]!], channelForm: true };
    } else if (line.startsWith('## ') && (!open?.channelForm || DATED_HEADING.test(line))) {
      close();
      const dated = DATED_HEADING.exec(line);
      const paren = /\(([^)]*)\)/.exec(line)?.[1] ?? '';
      const comma = paren.indexOf(',');
      const who = comma < 0 ? paren : paren.slice(0, comma);
      const where = comma < 0 ? '' : paren.slice(comma + 1).trim();
      const ms = dated ? instant(dated[2] ? `${dated[1]} ${dated[2]}` : dated[1]!) : null;
      open = { head: { at: iso(ms), from: fromWho(who), channel: where ? inboxChannelSlug(where) : 'unknown', source: 'inbox' }, body: [], channelForm: false };
    } else if (open) {
      open.body.push(line);
    }
  }
  close();
  return out;
}

const norm = (text: string): string => text.replace(/^["“]|["”]$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The merge result plus the count before the `limit` slice. `matched` =
 * `entries.length` + the entries the slice left out. */
export interface LeaderThreadView {
  entries: LeaderThreadEntry[];
  matched: number;
}

/** The merged, filtered and time-sorted entries before any `limit` slice —
 * the whole observed window, kept whole so a bounded read can count what
 * the slice dropped. `mergeLeaderThread` and `readLeaderThread` share it. */
function mergeLeaderThreadWindow(texts: LeaderThreadTexts, opts: LeaderThreadOptions): LeaderThreadEntry[] {
  const replies: LeaderThreadEntry[] = [];
  const seen = new Map<string, number>();
  const add = (source: ThreadSource, at: string, text: string): void => {
    if (!text.trim() || isFlagOnlyInboxText(text)) return;
    const when = iso(instant(at));
    // The outbox keeps a heading's leftover "ET" as a last line; it is not part of the reply.
    const clean = text.replace(/\n(?:ET|EST|EDT|UTC)\s*$/, '');
    const key = norm(clean);
    const twin = [...seen].find(([other]) => other === key || (Math.min(other.length, key.length) >= 12 && (other.includes(key) || key.includes(other))))?.[1];
    if (twin !== undefined) {
      // Same reply in both journals: keep one, and let it borrow a date the first copy lacked.
      const kept = replies[twin]!;
      if (kept.at === null) kept.at = when;
      return;
    }
    seen.set(key, replies.length);
    replies.push({ at: when, from: 'leader', channel: source, text: clean.trim(), source, refs: prRefs(clean) });
  };
  for (const entry of parseOutbox(texts.outbox, Number.MAX_SAFE_INTEGER)) add('outbox', entry.at, entry.text);
  for (const entry of parsePlanLog(texts.planLog)) add('plan-log', entry.at, entry.text);
  const all = [...inboxEntries(texts.inbox), ...replies].map((entry, order) => ({ entry, order, ms: entry.at === null ? null : Date.parse(entry.at) }));
  const byHours = opts.sinceHours !== undefined && Number.isFinite(opts.sinceHours) ? (opts.nowMs ?? Date.now()) - opts.sinceHours * 3_600_000 : null;
  const byTime = opts.sinceAt !== undefined && Number.isFinite(Date.parse(opts.sinceAt)) ? Date.parse(opts.sinceAt) : null;
  const sinceMs = byHours === null ? byTime : byTime === null ? byHours : Math.max(byHours, byTime);
  const beforeByHours = opts.beforeHours !== undefined && Number.isFinite(opts.beforeHours) ? (opts.nowMs ?? Date.now()) - opts.beforeHours * 3_600_000 : null;
  const beforeByTime = opts.beforeAt !== undefined && Number.isFinite(Date.parse(opts.beforeAt)) ? Date.parse(opts.beforeAt) : null;
  const beforeMs = beforeByHours === null ? beforeByTime : beforeByTime === null ? beforeByHours : Math.min(beforeByHours, beforeByTime);
  // The same --contains rule `phm comms thread` and `phm mason thread` apply:
  // a case-insensitive substring with whitespace collapsed on both sides.
  const needle = opts.contains === undefined ? undefined
    : opts.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  return all
    .filter(row =>
      (sinceMs === null || row.ms === null || row.ms >= sinceMs) &&
      (beforeMs === null || row.ms === null || row.ms < beforeMs) &&
      (opts.from === undefined || row.entry.from === opts.from) &&
      (opts.channel === undefined || row.entry.channel === opts.channel) &&
      (needle === undefined || needle === '' || row.entry.text.toLowerCase().replace(/\s+/g, ' ').includes(needle)))
    .sort((a, b) => (a.ms === null ? 1 : 0) - (b.ms === null ? 1 : 0) || (a.ms ?? 0) - (b.ms ?? 0) || a.order - b.order)
    .map(row => row.entry);
}

/** Keep the newest `limit` entries (newest last); no usable limit keeps the whole window. */
function applyLeaderThreadLimit(sorted: LeaderThreadEntry[], limit: number | undefined): LeaderThreadEntry[] {
  return limit !== undefined && limit >= 0 && Number.isFinite(limit)
    ? sorted.slice(Math.max(0, sorted.length - Math.floor(limit))) : sorted;
}

/** Pure: filtered thread plus the pre-slice count. */
export function mergeLeaderThreadView(texts: LeaderThreadTexts, opts: LeaderThreadOptions = {}): LeaderThreadView {
  const sorted = mergeLeaderThreadWindow(texts, opts);
  return { entries: applyLeaderThreadLimit(sorted, opts.limit), matched: sorted.length };
}

/** Pure: the three journal texts as one thread, oldest first, newest last; unknown times last. */
export function mergeLeaderThread(texts: LeaderThreadTexts, opts: LeaderThreadOptions = {}): LeaderThreadEntry[] {
  return mergeLeaderThreadView(texts, opts).entries;
}

/** One `--since`/`--before` value: hours above 0 (at most a year) or a time Date can read; null = unusable. */
function parseWhen(raw: string | undefined): { hours?: number; at?: string } | null {
  if (raw === undefined) return {};
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const hours = Number(raw);
    if (!(hours > 0 && hours <= 24 * 365)) return null;
    return { hours };
  }
  const ms = /\d{4}-\d{2}-\d{2}/.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) return null;
  return { at: new Date(ms).toISOString() };
}

/** `--since`/`--before` are hours (a number) or a time Date can read; `--limit` is a whole number of newest messages. Null = unusable. */
export function parseThreadWindow(
  since: string | undefined,
  limit: string | undefined,
  before?: string,
): { sinceHours?: number; sinceAt?: string; beforeHours?: number; beforeAt?: string; limit?: number } | null {
  const lower = parseWhen(since);
  const upper = parseWhen(before);
  if (lower === null || upper === null) return null;
  const out: { sinceHours?: number; sinceAt?: string; beforeHours?: number; beforeAt?: string; limit?: number } = {};
  if (lower.hours !== undefined) out.sinceHours = lower.hours;
  if (lower.at !== undefined) out.sinceAt = lower.at;
  if (upper.hours !== undefined) out.beforeHours = upper.hours;
  if (upper.at !== undefined) out.beforeAt = upper.at;
  if (limit !== undefined) {
    if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1) return null;
    out.limit = Number(limit);
  }
  return out;
}

/** The `from`/`channel`/`contains` view slice the CLI and the merged API share.
 * Raw spellings in, validated options out; null when any present value fails
 * its rule — a bad `from` is outside the closed vocabulary, a bad `channel`
 * is outside the lowercase label grammar, and `contains` is the same
 * bounded free text every comms read accepts (a flag-looking or blank value
 * is a missing needle, not a search). */
export function parseThreadFilters(raw: {
  from?: string | undefined;
  channel?: string | undefined;
  contains?: string | undefined;
}): Pick<LeaderThreadOptions, 'from' | 'channel' | 'contains'> | null {
  const out: Pick<LeaderThreadOptions, 'from' | 'channel' | 'contains'> = {};
  if (raw.from !== undefined) {
    if (!isLeaderThreadFrom(raw.from)) return null;
    out.from = raw.from;
  }
  if (raw.channel !== undefined) {
    if (!LEADER_THREAD_CHANNEL.test(raw.channel)) return null;
    out.channel = raw.channel;
  }
  if (raw.contains !== undefined) {
    if (raw.contains.startsWith('--') || raw.contains.trim() === '' || raw.contains.length > LEADER_THREAD_CONTAINS_MAX) return null;
    out.contains = raw.contains;
  }
  return out;
}

export interface LeaderThreadRead {
  schema: 'leader.thread.v1';
  generatedAt: string;
  /** Each journal: read, absent, or unreadable (unknown, never silently empty). */
  sources: Record<'inbox' | 'outbox' | 'planLog', 'healthy' | 'missing' | 'unknown'>;
  /** Journals whose file exceeded the bounded 256 KiB tail read — older
   * entries in the named journals were never observed, so `thread` and
   * `matched` cover only the recent window of those journals, never the
   * whole conversation. Absent when no journal provably exceeded the
   * window; an unreadable journal's truncation state stays unknown under
   * `sources`, never an invented claim. */
  windowed?: ('inbox' | 'outbox' | 'planLog')[];
  thread: LeaderThreadEntry[];
  /** Present together with `omitted` only when the `limit` slice dropped
   * entries: the merged entries the window and view filters produced
   * before the slice — a floor while `windowed` names a truncated
   * journal, since older entries were never parsed. Absent means the
   * shown page is the whole filtered view. */
  matched?: number;
  /** Merged entries the `limit` slice left out: `matched - thread.length`. */
  omitted?: number;
}

const TAIL_BYTES = 256 * 1024;

async function readJournal(path: string): Promise<{ text: string; state: 'healthy' | 'missing' | 'unknown'; truncated: boolean }> {
  try {
    const buffer = await readFile(path);
    // Read one byte before the tail window: a '\n' proof byte means the
    // window opens on a line boundary and the first retained line is
    // complete. `truncated` is proven only on a healthy read: the file fit
    // `readFile` but exceeded the tail window, so older entries were never
    // observed. A missing or unreadable journal carries no claim — `sources`
    // already reports that state and the unseen count stays unknown, never a 0.
    const start = Math.max(0, buffer.length - TAIL_BYTES - 1);
    const truncated = start > 0;
    const text = buffer.subarray(start).toString('utf8');
    // A cut tail must not start mid-line.
    return { text: truncated ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text, state: 'healthy', truncated };
  } catch (error) {
    return { text: '', state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown', truncated: false };
  }
}

/** Read the three journals (the fleet home is ASHLR_RUNS_DIR, else ~/.ashlr-runs) and merge them. Read-only. */
export async function readLeaderThread(opts: LeaderThreadOptions & { runsDir?: string } = {}): Promise<LeaderThreadRead> {
  const dir = join(opts.runsDir ?? defaultRunsDir(), 'leader');
  const [inbox, outbox, planLog] = await Promise.all([
    readJournal(join(dir, 'MASON-INBOX.md')),
    readJournal(join(dir, 'MASON-OUTBOX.md')),
    readJournal(opts.runsDir ? join(dir, 'PLAN-LOG.md') : planLogPath()),
  ]);
  const nowMs = opts.nowMs ?? Date.now();
  const windowed = (['inbox', 'outbox', 'planLog'] as const)
    .filter(name => ({ inbox, outbox, planLog } as const)[name].truncated);
  const sorted = mergeLeaderThreadWindow(
    { inbox: inbox.text, outbox: outbox.text, planLog: planLog.text }, { ...opts, nowMs });
  const thread = applyLeaderThreadLimit(sorted, opts.limit);
  const omitted = sorted.length - thread.length;
  return {
    schema: 'leader.thread.v1', generatedAt: new Date(nowMs).toISOString(),
    sources: { inbox: inbox.state, outbox: outbox.state, planLog: planLog.state },
    ...(windowed.length > 0 ? { windowed } : {}),
    thread,
    ...(omitted > 0 ? { matched: sorted.length, omitted } : {}),
  };
}

/** A plain line per message: time, who, channel, then the text. The one
 * renderer `phm leader thread` and `ashlr fleet leader-thread` share, so the
 * two spellings can never disagree about a row. */
export function leaderThreadLine(entry: LeaderThreadEntry): string {
  const when = entry.at === null ? 'time unknown    ' : entry.at.slice(0, 16).replace('T', ' ');
  const who = entry.from === 'mason' ? 'Owner' : entry.from === 'leader' ? 'Leader' : entry.from === 'teammate' ? 'Teammate' : 'Unknown';
  const refs = entry.refs.length > 0 ? `  [${entry.refs.map(n => `#${n}`).join(' ')}]` : '';
  return `${when} ${who} (${entry.channel})\n  ${entry.text.replace(/\s+/g, ' ').trim()}${refs}`;
}

/** The same lines the plain read prints: one entry per `leaderThreadLine`
 * call (its own newline inside), unreadable-source notes, and coverage
 * notes only when the read hides something. The frame flattens each to one row. */
export function leaderThreadLines(read: LeaderThreadRead, raw: string | undefined, beforeRaw: string | undefined, viewFiltered = false): string[] {
  const lines: string[] = [];
  if (read.thread.length === 0) {
    if (viewFiltered) lines.push('No messages matching the filters.');
    else if (raw !== undefined && beforeRaw !== undefined) lines.push('No messages in the window.');
    else if (raw !== undefined) lines.push(`No messages since ${raw}.`);
    else if (beforeRaw !== undefined) lines.push(`No messages before ${beforeRaw}.`);
    else lines.push('No messages yet.');
  }
  for (const entry of read.thread) lines.push(leaderThreadLine(entry));
  for (const [name, state] of Object.entries(read.sources)) if (state === 'unknown') lines.push(`(${name} could not be read)`);
  // Coverage is stated only when it hides something: journal tails the
  // 256 KiB bound cut, or entries the --limit slice dropped — a fully
  // shown window adds nothing a reader can act on.
  if (read.windowed !== undefined && read.windowed.length > 0) {
    lines.push(`(windowed: ${read.windowed.join(', ')} journal${read.windowed.length === 1 ? '' : 's'} tail-truncated — older entries may be unobserved)`);
  }
  if (read.matched !== undefined && read.omitted !== undefined) {
    lines.push(`matched=${read.matched} omitted=${read.omitted}`);
  }
  return lines;
}
