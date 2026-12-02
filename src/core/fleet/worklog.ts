import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactHomePaths, scrubSecrets } from '../util/scrub.js';
import { readFleetBusFeed, type BusFeedEvent, type FleetBusFeedV1 } from './bus-feed.js';
import { dispatchEventsCandidates } from './dispatch-events-path.js';
import { readEmptyJobs } from './empty-jobs.js';
import { readPlanLogReplies, replyTime } from './mason-outbox.js';
import { WORKLOG_KINDS, type WorklogEntry, type WorklogKind, type WorklogReport, type WorklogRow, type WorklogSources, type WorklogSource } from './worklog-types.js';

export { WORKLOG_KINDS, type WorklogKind, type WorklogEntry, type WorklogRow, type WorklogSources, type WorklogSource, type WorklogReport } from './worklog-types.js';

export interface WorklogExtra { rows?: WorklogRow[]; sources?: Partial<WorklogSources>; emptyReasons?: ReadonlyMap<string, string>; hours?: number }
const unknown = (reason: string): WorklogSource => ({ state: 'unknown', reason });
/** Ledger text repeats (one model name, one notice per tick): scrubbed lines are memoized, bounded. */
const plainMemo = new Map<string, string>();
const PLAIN_MEMO_MAX = 20_000;
const plain = (text: string, max = 160): string => {
  const key = `${max}\u0000${text}`;
  let out = plainMemo.get(key);
  if (out === undefined) {
    out = redactHomePaths(scrubSecrets(text)).replace(/\s+/g, ' ').trim().slice(0, max);
    if (plainMemo.size >= PLAIN_MEMO_MAX) plainMemo.clear();
    plainMemo.set(key, out);
  }
  return out;
};
const ROW_KIND: Record<WorklogEntry['kind'], WorklogKind> = { launch: 'launched', finished: 'finished', pr: 'finished', empty: 'empty', failed: 'incident', merged: 'merged', closed: 'finished' };
export function duration(seconds: number): string {
  const s = Math.round(seconds), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}
/** The one plain-words line for a ledger event. */
function words(entry: WorklogEntry, row: Row, title: string | null, reason: string | undefined): string {
  const pr = entry.url ? `#${entry.url.split('/').pop()}` : null;
  switch (entry.kind) {
    case 'launch': return `Launched${entry.model ? ` with ${entry.model}` : ''}`;
    case 'merged': return ['Merged', pr, title].filter(Boolean).join(' ') + (entry.openToMergeSeconds === null ? '' : ` in ${duration(entry.openToMergeSeconds)}`);
    case 'closed': return `Closed PR ${pr ?? ''} without merging`.replace('  ', ' ');
    case 'pr': return ['Opened PR', pr, title].filter(Boolean).join(' ');
    case 'finished': return 'Finished, no pull request recorded';
    case 'empty': return `Ended with no change: ${reason ?? 'reason unknown'}`;
    case 'failed': return `Failed with exit code ${String(row.exit_code)}`;
  }
}
const EVENT_LABELS: Partial<Record<BusFeedEvent['kind'], string>> = { incident: 'Incident', 'lane-hold': 'Lane hold', blocked: 'Parked' };
/** Incidents, lane holds and parked jobs from the dispatch events reader. Launches and publishes come from the ledger. */
export function eventRows(events: BusFeedEvent[]): WorklogRow[] {
  return events.flatMap(event => {
    // LANE_UNHOLD shares the lane-hold kind; it is the lane running again.
    const label = event.text.startsWith('LANE_UNHOLD') ? 'Lane released' : EVENT_LABELS[event.kind];
    if (!label || !event.atIso) return [];
    const rest = event.text.replace(/^\S+\s*/, '');
    const job = (event.kind === 'blocked' ? /^([A-Za-z0-9][A-Za-z0-9._-]{2,79})(?=\s|$)/ : /\bstopped ([A-Za-z0-9][A-Za-z0-9._-]{2,79}) by\b/).exec(rest)?.[1] ?? null;
    return [{ at: new Date(event.atIso).toISOString(), kind: 'incident' as const, job, lane: null, repo: null, text: plain(`${label}: ${rest || 'no detail recorded'}`), url: null, count: 1 }];
  });
}
/** Dated "Reply for Mason" lines from the leader plan log reader. */
export function leaderRows(replies: ReadonlyArray<{ at: string; text: string }>): WorklogRow[] {
  return replies.flatMap(reply => {
    const at = replyTime(reply.at);
    return Number.isFinite(at) ? [{ at: new Date(at).toISOString(), kind: 'leader' as const, job: null, lane: null, repo: null, text: plain(`Leader: ${reply.text}`), url: null, count: 1 }] : [];
  });
}
const str = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v : null;
type Row = Record<string, unknown>;
/**
 * jobs.jsonl field dialects: ts|timestamp|at|time|mergedAt|closedAt|recordedAt|updatedAt,
 * job|job_id|jobId|id, url|prUrl|pr_url|pr|html_url, event|type|kind and
 * phase|state|outcome|status|result|conclusion — the aliases dispatchd `_vc_*`
 * and the fleet metrics readers accept.
 */
const timestamp = (row: Row) => str(row.ts ?? row.timestamp ?? row.at ?? row.time ?? row.mergedAt ?? row.closedAt ?? row.recordedAt ?? row.updatedAt);
const jobId = (row: Row) => str(row.job ?? row.job_id ?? row.jobId ?? row.id);
const eventName = (row: Row) => str(row.event ?? row.type ?? row.kind);
const phaseName = (row: Row) => str(row.phase ?? row.state ?? row.outcome ?? row.status ?? row.result ?? row.conclusion);
function prUrl(row: Row): string | null {
  const value = str(row.url ?? row.prUrl ?? row.pr_url ?? row.pr ?? row.html_url);
  return value && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/i.test(value) ? value.replace(/\/$/, '') : null;
}
function eventKind(row: Row): WorklogEntry['kind'] | null {
  const event = eventName(row), phase = phaseName(row);
  if (event === 'launch') return 'launch';
  if (event === 'merged' || (event === 'outcome' && phase === 'MERGED')) return 'merged';
  if (event === 'outcome' && phase === 'CLOSED' && prUrl(row)) return 'closed';
  if (event === 'publish' && prUrl(row)) return 'pr';
  if (event !== 'finish') return null;
  if (typeof row.exit_code === 'number' && Number.isFinite(row.exit_code) && row.exit_code !== 0) return 'failed';
  if (prUrl(row)) return 'pr';
  return row.empty === true ? 'empty' : 'finished';
}

export const WORKLOG_DEFAULT_HOURS = 6;
/** Accepts `6` (--hours) and `6h` (the older --since form). */
export function worklogHours(value: string = String(WORKLOG_DEFAULT_HOURS)): number {
  const hours = Number(value.replace(/h$/, ''));
  if (!/^\d+(?:\.\d+)?h?$/.test(value) || hours <= 0 || !Number.isFinite(hours * 3600000)) throw new Error('Use a positive number of hours, for example 6.');
  return hours;
}

/**
 * Extend the existing jobs projection; a successful finish alone is not proof of a PR.
 * `extra` carries rows and source states from the other readers, so this stays pure.
 */
export function worklog(text: string, since: number, now: number, extra: WorklogExtra = {}): WorklogReport {
  return worklogOf(parseLedger(text), since, now, extra);
}

/** jobs.jsonl parsed once: its object rows, the lines that were not one, and whether any mentions "empty". */
export interface ParsedLedger {
  rows: Row[];
  /** Each row's recorded time (NaN when it has none), so a window read skips rows without parsing dates. */
  times: number[];
  malformed: number;
  mentionsEmpty: boolean;
  /** Launch rows by job, in ledger order, and the last publish row per PR URL (lowercased). */
  launches: Map<string, { row: Row; at: number }[]>;
  publications: Map<string, Row>;
}
export const emptyLedger = (): ParsedLedger => ({ rows: [], times: [], malformed: 0, mentionsEmpty: false, launches: new Map(), publications: new Map() });
export function parseLedger(text: string, into: ParsedLedger = emptyLedger()): ParsedLedger {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!into.mentionsEmpty && line.includes('"empty"')) into.mentionsEmpty = true;
    let row: Row;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      row = value as Row;
    } catch { into.malformed++; continue; }
    into.rows.push(row);
    const recordedAt = timestamp(row);
    const at = recordedAt ? Date.parse(recordedAt) : NaN;
    into.times.push(at);
    const id = jobId(row);
    if (id && eventName(row) === 'launch' && Number.isFinite(at)) {
      const list = into.launches.get(id);
      if (list) list.push({ row, at }); else into.launches.set(id, [{ row, at }]);
    }
    const url = prUrl(row);
    if (id && url && eventName(row) === 'publish') into.publications.set(url.toLowerCase(), row);
  }
  return into;
}

interface LedgerCache { path: string; dev: number; ino: number; size: number; mtimeMs: number; offset: number; parsed: ParsedLedger }
let ledgerCache: LedgerCache | null = null;

/**
 * jobs.jsonl, parsed incrementally. The ledger is append-only, so an unchanged
 * file (same inode, size and mtime) costs one stat, and a grown one parses only
 * the complete lines appended since the last read. A shrunk or replaced file
 * (rotation, truncation) is parsed again from the start. Every caller shares
 * the parsed rows and must not mutate them.
 */
export async function readLedger(path: string): Promise<ParsedLedger> {
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    let cache = ledgerCache;
    if (!cache || cache.path !== path || cache.dev !== stat.dev || cache.ino !== stat.ino || stat.size < cache.offset) {
      cache = { path, dev: stat.dev, ino: stat.ino, size: 0, mtimeMs: 0, offset: 0, parsed: emptyLedger() };
    } else if (cache.size === stat.size && cache.mtimeMs === stat.mtimeMs) {
      return cache.parsed;
    }
    if (stat.size > cache.offset) {
      const buffer = Buffer.alloc(stat.size - cache.offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, cache.offset);
      // Only complete lines: a writer mid-append leaves its partial last line for the next read.
      const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
      if (end > 0) {
        parseLedger(buffer.subarray(0, end).toString('utf8'), cache.parsed);
        cache.offset += end;
      }
    }
    cache.size = stat.size;
    cache.mtimeMs = stat.mtimeMs;
    ledgerCache = cache;
    return cache.parsed;
  } finally { await handle.close(); }
}

function worklogOf(ledger: ParsedLedger, since: number, now: number, extra: WorklogExtra): WorklogReport {
  const { rows, times, launches, publications } = ledger; let malformedLines = ledger.malformed;
  const entries: WorklogEntry[] = [];
  const texts = new Map<WorklogEntry, string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!, at = times[i]!;
    // Out-of-window rows are skipped before any per-row work.
    if (at < since || at > now) continue;
    const kind = eventKind(row);
    if (!kind) continue;
    const recordedAt = timestamp(row);
    if (!recordedAt || !Number.isFinite(at)) { malformedLines++; continue; }
    const url = prUrl(row);
    const publication = url ? publications.get(url.toLowerCase()) : undefined;
    const job = jobId(row) ?? (publication && Date.parse(timestamp(publication) ?? '') <= at ? jobId(publication) : null);
    // A retry launched while a PR waited to merge belongs to a later attempt.
    const publishedAt = publication ? Date.parse(timestamp(publication) ?? '') : NaN;
    const launchBefore = kind === 'merged' && publication && jobId(publication) === job && publishedAt <= at ? publishedAt : at;
    // The latest launch at or before launchBefore (the first one in ledger order on a tie).
    let launch: Row | undefined; let launchAt = -Infinity;
    for (const candidate of job ? launches.get(job) ?? [] : []) {
      if (candidate.at <= launchBefore && candidate.at > launchAt) { launch = candidate.row; launchAt = candidate.at; }
    }
    const repo = str(row.repo ?? launch?.repo) ?? (url ? new URL(url).pathname.split('/')[2] ?? null : null);
    const seconds = row.ttm_s;
    const title = str(row.title ?? publication?.title ?? launch?.title ?? launch?.goal), reason = job ? extra.emptyReasons?.get(job) : undefined;
    const why = str(row.reason ?? row.failure_class);
    const detail = kind === 'failed' ? plain(why ?? `exit code ${String(row.exit_code)}`, 80) : kind === 'empty' ? reason ?? null : null;
    const entry: WorklogEntry = { job, repo, lane: str(row.lane ?? launch?.lane), model: str(row.model ?? launch?.model), kind, at: recordedAt,
      mergedAt: kind === 'merged' ? recordedAt : null,
      openToMergeSeconds: kind === 'merged' && typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : null, url,
      goal: title && plain(title, 80), detail };
    entries.push(entry);
    texts.set(entry, plain(words(entry, row, title && plain(title, 60), reason)));
  }
  const entryTime = new Map(entries.map(entry => [entry, Date.parse(entry.at)]));
  entries.sort((a, b) => entryTime.get(b)! - entryTime.get(a)!);
  const seen = new Set<string>();
  const unique = entries.filter(entry => {
    if (!entry.url || !['merged', 'pr', 'closed'].includes(entry.kind)) return true;
    const key = `${entry.kind}:${entry.url.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  const all: WorklogRow[] = [
    ...unique.map(e => ({ at: new Date(e.at).toISOString(), kind: ROW_KIND[e.kind], job: e.job, lane: e.lane, repo: e.repo, text: texts.get(e)!, url: e.url, count: 1 })),
    ...(extra.rows ?? []).filter(row => Date.parse(row.at) >= since && Date.parse(row.at) <= now),
  ];
  // Total order, so the same events always serialize the same way whatever order the sources were read in.
  const keyed = new Map(all.map(row => [row, { at: Date.parse(row.at), key: `${WORKLOG_KINDS.indexOf(row.kind)} ${row.job ?? ''} ${row.text}` }]));
  all.sort((a, b) => {
    const x = keyed.get(a)!, y = keyed.get(b)!;
    return y.at - x.at || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);
  });
  const feed: WorklogRow[] = [];
  for (const row of all) {
    const last = feed.at(-1);
    // One job repeating a kind (retries, finish then PR) reads as one line; so does one repeated job-less notice.
    if (last && last.kind === row.kind && (row.job ? last.job === row.job : !last.job && last.text === row.text)) last.count += row.count;
    else feed.push({ ...row });
  }
  const ok: WorklogSource = { state: 'ok' };
  return { schema: 'worklog.v3', hours: extra.hours ?? null, rows: feed, sources: { jobs: ok, events: ok, leader: ok, ...extra.sources }, entries: unique, malformedLines };
}

/**
 * The dispatch-events tail is bounded (256 KB, 500 events). When its retained
 * window does not reach back to the report's start, older in-window events may
 * be unobserved — carry the feed's proven coverage onto the source instead of
 * passing a partial read as whole. Events are append-ordered, so the oldest
 * shown row's time bounds every omitted or unobserved older one; a boundary
 * at or after `since` proves nothing. The report's lower bound is inclusive
 * (`at >= since`), so the boundary must predate it strictly.
 */
function eventsCoverage(feed: FleetBusFeedV1, since: number): WorklogSource | null {
  const windowed = feed.eventsWindowed === true;
  const omitted = feed.eventsOmitted !== null && feed.eventsOmitted > 0 ? feed.eventsOmitted : 0;
  if (!windowed && omitted === 0) return null;
  const oldest = feed.events[0];
  const stamp = oldest?.atIso ?? oldest?.at;
  const ms = stamp === undefined ? NaN : Date.parse(stamp.includes('T') ? stamp : stamp.replace(' ', 'T'));
  if (Number.isFinite(ms) && ms < since) return null;
  return { state: 'ok', ...(windowed ? { windowed: true as const } : {}), ...(omitted > 0 ? { omitted } : {}) };
}

export interface ReadWorklogOptions { runsDir?: string; worktreesDir?: string; now?: number }
/** Read every source once. A source that fails is reported as unknown with a reason; the others still show. */
export async function readWorklog(hours = WORKLOG_DEFAULT_HOURS, opts: ReadWorklogOptions = {}): Promise<WorklogReport> {
  const runsDir = opts.runsDir ?? (process.env.ASHLR_RUNS_DIR?.trim() || join(homedir(), '.ashlr-runs'));
  const now = opts.now ?? Date.now();
  const sources: Partial<WorklogSources> = {};
  const rows: WorklogRow[] = [];
  let ledger: ParsedLedger = emptyLedger();
  try { ledger = await readLedger(join(runsDir, 'metrics', 'jobs.jsonl')); }
  catch (error) { sources.jobs = unknown((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'No jobs ledger has been written yet.' : 'The jobs ledger could not be read.'); }
  const since = now - hours * 3600000;
  try {
    let state = 'missing';
    let feed: FleetBusFeedV1 | null = null;
    // Queue log first, runs-root log second: the first one present wins and the two are never merged.
    for (const eventsFile of dispatchEventsCandidates(runsDir)) {
      const page = await readFleetBusFeed({ runsDir, eventsFile, limit: 500 });
      state = page.sources.events;
      if (state === 'missing') continue;
      rows.push(...eventRows(page.events));
      feed = page;
      break;
    }
    if (state !== 'healthy') sources.events = unknown(state === 'missing' ? 'No dispatch events log has been written yet.' : 'The dispatch events log could not be read in full.');
    else {
      const partial = feed === null ? null : eventsCoverage(feed, since);
      if (partial !== null) sources.events = partial;
    }
  } catch { sources.events = unknown('The dispatch events log could not be read.'); }
  try {
    const replies = await readPlanLogReplies({ limit: 1000, ...(opts.runsDir ? { file: join(runsDir, 'leader', 'PLAN-LOG.md') } : {}) });
    rows.push(...leaderRows(replies.entries));
    // The reader's own reason names a home path, so use fixed words here.
    if (replies.sourceState !== 'healthy') sources.leader = unknown(replies.sourceState === 'missing' ? 'No leader plan log has been written yet.' : 'The leader plan log could not be read.');
  } catch { sources.leader = unknown('The leader plan log could not be read.'); }
  const emptyReasons = new Map<string, string>();
  if (ledger.mentionsEmpty) {
    const empties = await readEmptyJobs(hours, runsDir, opts.worktreesDir, now).catch(() => null);
    for (const job of empties?.jobs ?? []) if (job.class !== 'other') emptyReasons.set(job.id, job.reason.charAt(0).toLowerCase() + job.reason.slice(1).replace(/\.$/, ''));
  }
  return worklogOf(ledger, since, now, { rows, sources, emptyReasons, hours });
}

/** One filter for rows and ledger entries, shared by the CLI and the API. */
export function filterWorklog<T extends { repo: string | null; lane: string | null; kind: string }>(items: T[], repo?: string, lane?: string, kind?: string): T[] {
  return items.filter(e => (!repo || (e.repo ?? 'unknown') === repo) && (!lane || (e.lane ?? 'unknown') === lane) && (!kind || e.kind === kind));
}
