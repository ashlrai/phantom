import { open, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { inboxChannelSlug } from './inbox-channel-slug.js';
import { readInboxEntries } from './mason-inbox.js';
import { readQueuedLanes } from './order-queued-lanes.js';

export interface OrderTraceJob {
  id: string;
  lane: string | null;
  state: 'queued' | 'launched' | 'published' | 'merged';
  url: string | null;
  /** ISO time of the newest `outcome` row with `empty: true` for this job;
   * set only on jobs that are neither merged nor published. */
  endedEmptyAt?: string;
}
export interface OrderTraceV1 {
  v: 1;
  generatedAt: string;
  sources: Record<'inbox' | 'prompts' | 'publishes' | 'queue', 'healthy' | 'missing' | 'degraded'>;
  /** Present (true) only when the inbox read covered just the bounded 256 KiB
   * tail of MASON-INBOX.md — `sources.inbox` then reports 'degraded' because
   * orders built from entries older than the window were never observed, the
   * same truncated-coverage rule the comms request queue applies. Absent on a
   * read that saw the whole file, on a missing store and on a degraded read —
   * `sources.inbox` already names those, and the unseen count stays unknown
   * rather than an invented 0. Consumers that can still use the observed
   * orders treat this as "may be incomplete", never as "could not be read". */
  inboxTailTruncated?: true;
  orders: Array<{
    at: string; source: string;
    /** The `[src:]` channel slug the inbox entry recorded — present on
     * channel-line entries, absent on legacy `## (Mason, source)` headings
     * whose channel survives only as the display `source`. `orderChannelSet`
     * derives that entry's slug through the writer's own `inboxChannelSlug`
     * map, so a recorded-less order still answers channel questions. */
    channel?: string;
    alsoChannels?: string[];
    requestId?: string; key: string; jobs: OrderTraceJob[];
  }>;
}

/** Every channel slug an order was seen on: its recorded `[src:]` channel —
 * or, on entries that predate channel lines, the slug the entry's own
 * display `source` maps to under `inboxChannelSlug`, the same derivation the
 * inbox writer applies when it mints a `[src:]` tag — plus each `[also:]`
 * attribution. A prompt's channel hint or a `--channel` filter matches when
 * its slug is in this set; an order seen on two channels stays whole under
 * either name. */
export function orderChannelSet(order: OrderTraceV1['orders'][number]): string[] {
  return [...new Set([order.channel ?? inboxChannelSlug(order.source), ...(order.alsoChannels ?? [])])];
}
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
export function parseOrderCitations(body: string): string[] {
  const keys = new Set<string>();
  for (const phrase of body.matchAll(/\bServ(?:e|es|ing)\s+Mason['’]s\s+([^.!?]+)/gi)) {
    let date: string | undefined;
    for (const match of phrase[1]!.matchAll(/\b(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+)?([0-2]\d:[0-5]\d)\b/gi)) {
      if (match[1]) {
        const month = months.findIndex(m => m.toLowerCase() === match[1]!.toLowerCase()) + 1;
        const day = Number(match[2]);
        date = day >= 1 && day <= 31 ? `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : undefined;
      }
      if (date && Number(match[3]!.slice(0, 2)) < 24) keys.add(`${date} ${match[3]}`);
    }
  }
  return [...keys];
}
export function orderKey(entryAt: string): string | null {
  const match = /^\d{4}-(\d{2}-\d{2}) ([0-2]\d:[0-5]\d)(?: ET)?$/.exec(entryAt);
  if (!match || Number(match[1]!.slice(0, 2)) < 1 || Number(match[1]!.slice(0, 2)) > 12 ||
      Number(match[1]!.slice(3)) < 1 || Number(match[1]!.slice(3)) > 31 || Number(match[2]!.slice(0, 2)) > 23) return null;
  return `${match[1]} ${match[2]}`;
}

const zone = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
});

function zoneOffsetMs(utcMs: number): number {
  const p = Object.fromEntries(zone.formatToParts(new Date(utcMs)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - Math.floor(utcMs / 60000) * 60000;
}

/** Parse "YYYY-MM-DD HH:MM[ ET]" as America/New_York wall time; null when unparsable. */
export function parseOrderAt(at: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) ([0-2]\d):([0-5]\d)(?: ET)?$/.exec(at);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  if (new Date(wall).getUTCMonth() !== mo - 1) return null;
  // Two passes settle the offset across DST boundaries.
  const first = wall - zoneOffsetMs(wall);
  return wall - zoneOffsetMs(first);
}
const cache = new Map<string, { mtime: number; keys: string[]; channel: string | null }>();
const ORDER_CHANNELS = ['slack', 'desktop', 'telegram', 'email', 'imessage'];
function orderChannelHint(body: string): string | null {
  const match = body.match(/\b(slack|desktop|telegram|email|imessage)\b/i);
  const channel = match?.[1]?.toLowerCase() ?? null;
  return channel !== null && ORDER_CHANNELS.includes(channel) ? channel : null;
}
/** jobs.jsonl field dialects, the same sets dispatchd `_vc_pick` accepts:
 * ids job|job_id|jobId|id, events event|type|kind, phases
 * outcome|state|status plus producer aliases, timestamps
 * ts|timestamp|at|time|mergedAt|closedAt|recordedAt|updatedAt, and PR links
 * url|pr_url|prUrl|pr|html_url. */
const pickStr = (row: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
};
const JOB_LEDGER_KEYS = ['job', 'job_id', 'jobId', 'id'] as const;
const EVENT_LEDGER_KEYS = ['event', 'type', 'kind'] as const;
const PHASE_LEDGER_KEYS = ['state', 'outcome', 'status', 'phase', 'result', 'conclusion'] as const;
const TS_LEDGER_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;
const URL_LEDGER_KEYS = ['url', 'pr_url', 'prUrl', 'pr', 'html_url'] as const;

/** Explicit merge evidence in a metrics/jobs.jsonl row. Producers write a
 * MERGED phase on `state`/`outcome`/`status` and the producer aliases
 * `phase`/`result`/`conclusion` (metrics-outcomes reconciler, dispatchd
 * outcome rows), `event`/`type`/`kind` = 'merged', or a parseable
 * `merged_at`/`mergedAt` timestamp. Substrings ('unmerged', 'not_merged',
 * 'merge_failed', 'MERGED_PENDING') and unparseable timestamps are not
 * evidence. */
function hasMergeEvidence(row: Record<string, unknown>): boolean {
  const phase = (pickStr(row, PHASE_LEDGER_KEYS) ?? '').toUpperCase();
  if (phase === 'MERGED') return true;
  if ((pickStr(row, EVENT_LEDGER_KEYS) ?? '').toLowerCase() === 'merged') return true;
  for (const key of ['merged_at', 'mergedAt'] as const) {
    const value = row[key];
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))) return true;
  }
  return false;
}
function sourceError(error: unknown): 'missing' | 'degraded' {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded';
}
async function boundedText(path: string, bytes: number): Promise<string> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await file.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}
export async function readOrderTrace(opts: { runsDir?: string; now?: () => number; maxBodies?: number } = {}): Promise<OrderTraceV1> {
  const root = opts.runsDir ?? join(homedir(), '.ashlr-runs');
  const [inbox, queued] = await Promise.all([
    readInboxEntries({ runsDir: root, limit: Number.MAX_SAFE_INTEGER }),
    readQueuedLanes(root),
  ]);
  const result: OrderTraceV1 = {
    v: 1, generatedAt: new Date((opts.now ?? Date.now)()).toISOString(),
    // A tail-truncated inbox read is degraded coverage, not a failed read:
    // orders from the observed window still list while `inboxTailTruncated`
    // lets consumers that can use partial data say "may be incomplete".
    sources: { inbox: inbox.tailTruncated === true ? 'degraded' : inbox.sourceState, prompts: 'healthy', publishes: 'healthy', queue: queued.state },
    ...(inbox.tailTruncated === true ? { inboxTailTruncated: true as const } : {}),
    orders: inbox.entries.flatMap(entry => {
      const key = orderKey(entry.at);
      return key ? [{ at: entry.at, source: entry.source, ...(entry.channel !== undefined ? { channel: entry.channel } : {}), ...(entry.alsoChannels ? { alsoChannels: entry.alsoChannels } : {}), ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}), key, jobs: [] }] : [];
    }),
  };
  const files: Array<{ path: string; id: string; mtime: number }> = [];
  let directories = 0;
  for (const [dir, pattern] of [[root, /^(RQ-[\w-]+)\.prompt$/], [join(root, 'queue', 'prompts'), /^(RQ-[\w-]+)\.md$/]] as const) {
    try {
      const names = await readdir(dir);
      directories++;
      for (const name of names) {
        const match = pattern.exec(name);
        if (!match) continue;
        try {
          const path = join(dir, name);
          const info = await stat(path);
          if (info.isFile()) files.push({ path, id: match[1]!, mtime: info.mtimeMs });
        } catch { result.sources.prompts = 'degraded'; }
      }
    } catch (error) {
      if (sourceError(error) === 'degraded') result.sources.prompts = 'degraded';
    }
  }
  if ((!directories || !files.length) && result.sources.prompts === 'healthy') result.sources.prompts = 'missing';
  const publishes = new Map<string, { url: string; ts: number }>();
  const merges = new Map<string, string | null>();
  const empties = new Map<string, number>();
  try {
    const text = await readFile(join(root, 'metrics', 'jobs.jsonl'), 'utf8');
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const id = pickStr(row, JOB_LEDGER_KEYS);
        const merged = id !== null && id.startsWith('RQ-') && hasMergeEvidence(row);
        if (merged) {
          const url = pickStr(row, URL_LEDGER_KEYS);
          merges.set(id, url ?? merges.get(id) ?? null);
        }
        const event = pickStr(row, EVENT_LEDGER_KEYS);
        const normalized = event === 'published' ? 'publish' : event;
        const tsText = pickStr(row, TS_LEDGER_KEYS);
        if (normalized === 'outcome' && row.empty === true && id !== null && id.startsWith('RQ-') && tsText !== null) {
          // Same `+hhmm` offset tolerance as empty-job-ledger.ts.
          const emptyTs = Date.parse(tsText.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
          if (Number.isFinite(emptyTs) && emptyTs >= (empties.get(id) ?? -Infinity)) empties.set(id, emptyTs);
        }
        if (normalized !== 'publish') {
          const lifecycle = ['enqueue', 'enqueued', 'queued', 'launch', 'checkout_complete', 'finish', 'ci_start', 'ci_complete', 'outcome'];
          const invalidEmpty = normalized === 'outcome' && row.empty === true &&
            (id === null || !id.startsWith('RQ-') || tsText === null ||
             !Number.isFinite(Date.parse(tsText.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))));
          if ((!lifecycle.includes(normalized ?? '') || invalidEmpty) && !merged) result.sources.publishes = 'degraded';
          continue;
        }
        const job = pickStr(row, JOB_LEDGER_KEYS);
        const url = pickStr(row, URL_LEDGER_KEYS);
        if (job === null || url === null || tsText === null ||
            !Number.isFinite(Date.parse(tsText))) {
          result.sources.publishes = 'degraded';
          continue;
        }
        const ts = Date.parse(tsText);
        if (ts >= (publishes.get(job)?.ts ?? -Infinity)) publishes.set(job, { url, ts });
      } catch { result.sources.publishes = 'degraded'; }
    }
  } catch (error) { result.sources.publishes = sourceError(error); }
  const limit = Number.isFinite(opts.maxBodies) ? Math.max(0, Math.min(600, Math.floor(opts.maxBodies!))) : 600;
  files.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  if (files.length > limit) result.sources.prompts = 'degraded';
  const active = new Set(files.slice(0, limit).map(file => file.path));
  for (const path of cache.keys()) if (!active.has(path)) cache.delete(path);
  for (const file of files.slice(0, limit)) {
    try {
      let cached = cache.get(file.path);
      if (!cached || cached.mtime !== file.mtime) {
        const body = await boundedText(file.path, 16 * 1024);
        cached = { mtime: file.mtime, keys: parseOrderCitations(body), channel: orderChannelHint(body) };
        cache.set(file.path, cached);
      }
      let launched = false;
      let lane: string | null = null;
      try {
        const marker = await boundedText(join(root, `${file.id}.launch`), 4096);
        launched = true;
        lane = /^launched\s+RQ-[\w-]+\s+(\S+)/m.exec(marker)?.[1] ?? null;
      } catch (error) { if (sourceError(error) === 'degraded') result.sources.prompts = 'degraded'; }
      const publish = publishes.get(file.id);
      const state: OrderTraceJob['state'] = merges.has(file.id) ? 'merged' : publish ? 'published' : launched ? 'launched' : 'queued';
      // A still-queued job has no launch marker; queue/ready.tsv is the only
      // artifact naming its routed lane. The marker stays authoritative for
      // launched, published and merged jobs.
      const emptyMs = state === 'merged' || state === 'published' ? undefined : empties.get(file.id);
      const endedEmpty = emptyMs === undefined ? undefined : new Date(emptyMs).toISOString();
      if (state === 'queued' && lane === null) lane = queued.lanes.get(file.id) ?? null;
      for (const order of result.orders) {
        if (!cached.keys.includes(order.key) || order.jobs.some(job => job.id === file.id)) continue;
        // A channel-hinted prompt covers only orders seen on that channel —
        // decided on the order's channel set, never the display `source`:
        // channel-line sources carry the entry id (`slack (slack-abc…)`),
        // so a source-string compare could never match and every hinted
        // prompt silently failed to cover the orders it named.
        if (cached.channel !== null && !orderChannelSet(order).includes(cached.channel)) continue;
        order.jobs.push({ id: file.id, lane, state, url: publish?.url ?? merges.get(file.id) ?? null, ...(endedEmpty !== undefined ? { endedEmptyAt: endedEmpty } : {}) });
      }
    } catch { result.sources.prompts = 'degraded'; }
  }
  return result;
}
