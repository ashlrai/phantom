/**
 * M137: CommsRequest store — the protocol layer.
 *
 * Requests are persisted as newline-delimited JSON (JSONL) at
 * ~/.ashlr/comms/requests.jsonl. Appends are atomic (single writeSync of one
 * line). Reads see only the newest STORE_READ_BYTES tail of a larger file
 * (reported windowed); mutations load the whole store and rewrite it
 * compacted — every non-terminal row kept wherever it sits, resolved
 * history bounded to the read window — so a rewrite never drops live queue
 * state.
 *
 * Protocol invariant: only ONE question/approval may be 'sent' (awaiting
 * reply) at a time. Reports are informational: dispatch delivers them
 * regardless of any outstanding question (3.14), so they never wait behind
 * one. Requests that outlive their TTL are expired (see expireStaleRequests)
 * so one unanswered question cannot hold the question slot shut
 * indefinitely. postRequest always appends as 'pending'; dispatch decides
 * when to promote pending→sent. Answers arrive as numeric indices (1-based)
 * that map to the request's options array.
 *
 * Never throws. All I/O errors are caught and silently degrade.
 */

import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPrivateFileCapped, readPrivateFileTailCapped } from '../verse/preferences.js';
import type { AshlrConfig } from '../types.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CommsRequest {
  /** Unique request id (UUID v4). */
  id: string;
  /** Semantic kind — used to route resolved answers to handlers. e.g. 'merge-gate', 'test'. */
  kind: string;
  /** Request type — determines send behavior. Reports don't await a reply. */
  type: 'question' | 'approval' | 'report';
  /** Human-readable request text shown in the iMessage. */
  text: string;
  /** Numbered reply options (shown as "1. opt  2. opt  …"). Empty for reports. */
  options: string[];
  /** Optional arbitrary metadata for the handler. */
  meta?: Record<string, unknown>;
  /** Lifecycle status. */
  status: 'pending' | 'sent' | 'answered' | 'expired';
  /** 0-based index into options[]. Set when status='answered'. */
  answerIndex?: number;
  /** Raw text of the matched answer option. Convenience copy. */
  answerText?: string;
  /** ISO timestamp when the request was created. */
  createdAt: string;
  /** ISO timestamp when the iMessage was sent. */
  sentAt?: string;
  /** ISO timestamp when the reply was matched and resolved. */
  answeredAt?: string;
  /** ISO timestamp when the request aged out unsent or unanswered. */
  expiredAt?: string;
  /** Why it was expired, when not by plain TTL (e.g. a one-time migration). */
  expiredReason?: string;
  /** Consecutive failed send attempts; at the dispatch budget the request expires undelivered. */
  sendFailures?: number;
}

// ---------------------------------------------------------------------------
// Store path
// ---------------------------------------------------------------------------

function storeDir(): string {
  return join(homedir(), '.ashlr', 'comms');
}

function storePath(): string {
  return join(storeDir(), 'requests.jsonl');
}

function ensureDir(): void {
  try {
    mkdirSync(storeDir(), { recursive: true });
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Low-level JSONL I/O
// ---------------------------------------------------------------------------

/** Only the newest records are live queue state; oldest rows are resolved history. */
const STORE_READ_BYTES = 8 * 1024 * 1024;

/**
 * Ceiling for the whole-store read a mutation needs before it may rewrite.
 * A healthy store self-limits to ~STORE_READ_BYTES plus its live rows on
 * every rewrite, so exceeding this means the file is far past anything the
 * queue contract produces; the mutation then fails closed (no write) rather
 * than rewriting a prefix whose unseen tail could hold live rows.
 */
const STORE_FULL_READ_BYTES = 256 * 1024 * 1024;

function readStore(): { text: string; truncated: boolean } | null {
  try {
    return readPrivateFileTailCapped(storePath(), STORE_READ_BYTES);
  } catch {
    return null;
  }
}

function parseRequests(raw: string, truncated: boolean): { requests: CommsRequest[]; skipped: number } {
  let text = raw;
  if (truncated) {
    // The first retained line is torn mid-record — drop it. Live records
    // are the newest; a queue row aged out of the window can no longer be
    // sent anyway (TTL expiry is fail-closed).
    const firstBreak = text.indexOf('\n');
    text = firstBreak < 0 ? '' : text.slice(firstBreak + 1);
  }
  const results: CommsRequest[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row: unknown = JSON.parse(t);
      // A record is a JSON object. A scalar/null/array line parses but is
      // not a request — admitting it would crash the .status/.type reads
      // every consumer makes, so it counts as a damaged row like a line
      // that fails to parse at all.
      if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
        results.push(row as CommsRequest);
      } else {
        skipped += 1;
      }
    } catch {
      // skip malformed lines
      skipped += 1;
    }
  }
  return { requests: results, skipped };
}

function loadAll(): CommsRequest[] {
  try {
    const read = readStore();
    if (read === null) return [];
    return parseRequests(read.text, read.truncated).requests;
  } catch {
    return [];
  }
}

/**
 * The whole store for a mutation path. Reads are windowed (loadAll), but a
 * rewrite must account for every row it could drop: live queue state is
 * preserved wherever it sits, so the mutation reads the full file up to
 * STORE_FULL_READ_BYTES and parses from the first byte — no torn-line drop,
 * the head is intact. An oversized or unreadable store returns [] so the
 * mutation finds nothing and writes nothing: the file is preserved whole,
 * never truncated to a window the rewrite could not account for.
 */
function loadAllForWrite(): CommsRequest[] {
  try {
    // Cheap size gate first: an oversized store fails closed without
    // allocating the ceiling-sized read buffer on every cycle.
    if (lstatSync(storePath()).size > STORE_FULL_READ_BYTES) return [];
    const read = readPrivateFileCapped(storePath(), STORE_FULL_READ_BYTES);
    if (read === null || read.truncated) return [];
    return parseRequests(read.text, false).requests;
  } catch {
    return [];
  }
}

export type CommsRequestsRead = {
  /** 'missing': no store file exists (a verified-empty queue). 'available':
   * the file was read and parsed. 'unavailable': a store entry exists but
   * could not be read — never an empty list passed off as fact. */
  status: 'missing' | 'available' | 'unavailable';
  requests: CommsRequest[];
  /** `true` when the bounded tail read left older records unobserved — the
   * file held more than STORE_READ_BYTES, so `requests` and every count a
   * consumer derives cover only the newest window, never the whole store.
   * Absent means the returned requests are the store's complete contents at
   * read time (the same `windowed` flag `readInboxEntries` reports). */
  windowed?: true;
  /** Damaged retained rows the parse skipped and counted — lines that fail
   * `JSON.parse` or yield a non-object (a scalar/null/array is not a
   * request record). Present only when at least one row was skipped, so a
   * consumer can tell a clean read from one that dropped records; the
   * returned `requests` are then a proven floor, never the whole store.
   * Absent on 'missing'/'unavailable' reads and on a fully-clean parse. */
  skipped?: number;
};

/**
 * Honest read of the whole request store for projections that must tell an
 * absent queue apart from an unreadable one. Same bounded tail read and
 * torn-line rule as loadAll; never throws.
 */
export function readCommsRequests(): CommsRequestsRead {
  try {
    try {
      lstatSync(storePath());
    } catch {
      return { status: 'missing', requests: [] };
    }
    const read = readStore();
    if (read === null) return { status: 'unavailable', requests: [] };
    const parsed = parseRequests(read.text, read.truncated);
    return {
      status: 'available',
      requests: parsed.requests,
      ...(read.truncated ? { windowed: true as const } : {}),
      ...(parsed.skipped > 0 ? { skipped: parsed.skipped } : {}),
    };
  } catch {
    return { status: 'unavailable', requests: [] };
  }
}

/**
 * Statuses that mark resolved history — the only rows compaction may drop.
 * Every other status (pending, sent, and anything a newer writer invented)
 * is live queue state a rewrite keeps unconditionally: a row this build
 * does not recognize is preserved, never silently destroyed.
 */
const TERMINAL_REQUEST_STATUSES: ReadonlySet<string> = new Set(['answered', 'expired']);

function saveAll(requests: CommsRequest[]): void {
  try {
    ensureDir();
    const lines = requests.map((r) => JSON.stringify(r));
    // Compaction, walked newest→oldest: keep every non-terminal row — live
    // queue state is never expendable history — plus the newest terminal
    // rows that fit the read window, so the journal stays bounded without a
    // rewrite ever dropping work still owed an answer. Kept rows write back
    // in their original order: a row's position remains its creation order.
    let budget = STORE_READ_BYTES;
    const keep = new Array<boolean>(lines.length).fill(false);
    for (let i = lines.length - 1; i >= 0; i--) {
      const cost = Buffer.byteLength(lines[i], 'utf8') + 1;
      if (!TERMINAL_REQUEST_STATUSES.has(requests[i].status) || cost <= budget) {
        keep[i] = true;
        budget -= cost;
      }
    }
    const content = lines.filter((_, i) => keep[i]).join('\n') + '\n';
    writeFileSync(storePath(), content, 'utf8');
  } catch {
    // best-effort
  }
}

function atomicAppend(req: CommsRequest): void {
  try {
    ensureDir();
    appendFileSync(storePath(), JSON.stringify(req) + '\n', 'utf8');
  } catch {
    // best-effort
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Post a new request. Returns the assigned id. The request is appended
 * atomically as 'pending'. Does not send — dispatch handles sending.
 */
export function postRequest(req: {
  kind: string;
  type: 'question' | 'approval' | 'report';
  text: string;
  options: string[];
  meta?: Record<string, unknown>;
}): string {
  const id = randomUUID();
  const record: CommsRequest = {
    id,
    kind: req.kind,
    type: req.type,
    text: req.text,
    options: req.options,
    status: 'pending',
    createdAt: new Date().toISOString(),
    ...(req.meta !== undefined ? { meta: req.meta } : {}),
  };
  atomicAppend(record);
  return id;
}

export type RequestFilter = {
  status?: CommsRequest['status'] | CommsRequest['status'][];
  type?: CommsRequest['type'];
  kind?: string;
};

/** List requests, optionally filtered. */
export function listRequests(filter?: RequestFilter): CommsRequest[] {
  const all = loadAll();
  if (!filter) return all;

  return all.filter((r) => {
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (!statuses.includes(r.status)) return false;
    }
    if (filter.type !== undefined && r.type !== filter.type) return false;
    if (filter.kind !== undefined && r.kind !== filter.kind) return false;
    return true;
  });
}

/** Longest `--contains` needle the `phm comms requests` read accepts; the row text it matches is already bounded far shorter. */
export const COMMS_REQUESTS_CONTAINS_MAX = 512;

/** Default and maximum row counts for the `phm comms requests` ledger read. */
export const COMMS_REQUESTS_VIEW_LIMIT_DEFAULT = 50;
export const COMMS_REQUESTS_VIEW_LIMIT_MAX = 200;

/**
 * The filter set `phm comms requests` applies. `status`/`type` are
 * exact-match sets (absent = every value); `kind`/`id` are exact single
 * matches. `sinceMs`/`beforeMs` bound `createdAt` as the shared
 * [since, before) window every comms read uses — a record whose createdAt
 * does not parse never matches a bounded window, so unknown never counts
 * as in-range. `contains` is a case-insensitive substring (whitespace
 * collapsed on both sides) over the row's own text: the request text, its
 * kind, each option, the recorded answer and the expiry reason — never
 * the id or metadata.
 */
export type CommsRequestsQuery = {
  status?: CommsRequest['status'][];
  type?: CommsRequest['type'][];
  kind?: string;
  id?: string;
  sinceMs?: number;
  beforeMs?: number;
  contains?: string;
};

export type CommsRequestsView = {
  /** 'missing': no store file exists (a verified-empty ledger). 'available':
   * the file was read and parsed. 'unavailable': a store entry exists but
   * could not be read — never an empty list passed off as fact. */
  status: 'missing' | 'available' | 'unavailable';
  /** Rows matching every supplied filter, newest `createdAt` first, at most `limit`. */
  requests: CommsRequest[];
  /** Rows matching every supplied filter before the limit cut; null when the store could not be read. */
  matched: number | null;
  /** The applied row cap. */
  limit: number;
  /** `true` when the bounded tail read left older records unobserved — the
   * file held more than STORE_READ_BYTES, so `requests` and `matched` cover
   * only the newest window, a proven floor rather than the whole ledger.
   * Same passthrough `readCommsRequests`/`readCommsQueue` report; absent on
   * a complete read and on 'unavailable', where the window itself is
   * unknown. */
  windowed?: true;
  /** Damaged retained rows the store parse skipped and counted — present
   * only when at least one was dropped, so `requests` and `matched` are then
   * a proven floor rather than the whole ledger. Same passthrough
   * `readCommsRequests`/`readCommsQueue` report; absent on a clean parse and
   * on 'unavailable'. */
  skipped?: number;
};

/** The searchable text of one ledger row — the fields its rendered line carries. */
function requestSearchText(r: CommsRequest): string {
  const options = Array.isArray(r.options) ? r.options : [];
  return [r.text, r.kind, ...options, r.answerText, r.expiredReason]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/**
 * The filtered ledger read behind `phm comms requests`: the same honest
 * store tri-state as readCommsRequests, exact status/type/kind/id matches,
 * the shared [since, before) window on createdAt and the shared
 * whitespace-collapsed contains rule. Ordering is newest createdAt first;
 * a record whose createdAt does not parse sorts last rather than
 * masquerading as fresh. Never throws.
 */
export function readCommsRequestsView(query: CommsRequestsQuery | undefined, limit: number): CommsRequestsView {
  const read = readCommsRequests();
  if (read.status !== 'available') {
    return { status: read.status, requests: [], matched: read.status === 'missing' ? 0 : null, limit };
  }
  const needle = query?.contains === undefined ? undefined
    : query.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const bounded = query?.sinceMs !== undefined || query?.beforeMs !== undefined;
  const matched = read.requests.filter((r) => {
    if (r === null || typeof r !== 'object') return false;
    if (query?.status !== undefined && !query.status.includes(r.status)) return false;
    if (query?.type !== undefined && !query.type.includes(r.type)) return false;
    if (query?.kind !== undefined && r.kind !== query.kind) return false;
    if (query?.id !== undefined && r.id !== query.id) return false;
    if (bounded) {
      const at = Date.parse(r.createdAt);
      if (!Number.isFinite(at)) return false;
      if (query.sinceMs !== undefined && at < query.sinceMs) return false;
      if (query.beforeMs !== undefined && at >= query.beforeMs) return false;
    }
    if (needle !== undefined && needle !== '' && !requestSearchText(r).includes(needle)) return false;
    return true;
  });
  const keyed = matched.map((r, index) => ({ r, index, at: Date.parse(r.createdAt) }));
  keyed.sort((a, b) => {
    const ka = Number.isFinite(a.at) ? a.at : Number.NEGATIVE_INFINITY;
    const kb = Number.isFinite(b.at) ? b.at : Number.NEGATIVE_INFINITY;
    return kb - ka || a.index - b.index;
  });
  const ordered = keyed.map(({ r }) => r);
  return {
    status: 'available', requests: ordered.slice(0, limit), matched: ordered.length, limit,
    ...(read.windowed === true ? { windowed: true as const } : {}),
    ...(read.skipped !== undefined ? { skipped: read.skipped } : {}),
  };
}

/**
 * The live send-failure count a still-pending request carries, or 0.
 * `noteSendFailure` increments `sendFailures` on each rejected send of a
 * pending request and expires it once the count reaches the dispatch
 * budget, so a positive count on a `pending` row is the only state where
 * the transport is actively refusing delivery right now — a `sent`,
 * `answered` or `expired` row's count is resolved history (an expiry
 * already records it in `expiredReason`). A malformed value (non-number,
 * non-finite, non-positive) reads as 0: unknown stays unknown, never an
 * invented failure count. Every human surface that renders a pending
 * request reads this one rule so they cannot disagree.
 */
export function pendingSendFailures(r: CommsRequest): number {
  if (r === null || typeof r !== 'object' || r.status !== 'pending') return 0;
  const n = r.sendFailures;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Human one-line description of an applied view filter, e.g. `status=sent type=question since=2026-11-07T11:45:00.000Z`. */
export function describeCommsRequestsQuery(query: CommsRequestsQuery | undefined): string {
  if (query === undefined) return '';
  return [
    ...(query.status === undefined ? [] : [`status=${query.status.join(',')}`]),
    ...(query.type === undefined ? [] : [`type=${query.type.join(',')}`]),
    ...(query.kind === undefined ? [] : [`kind=${query.kind}`]),
    ...(query.id === undefined ? [] : [`id=${query.id}`]),
    ...(query.sinceMs === undefined ? [] : [`since=${new Date(query.sinceMs).toISOString()}`]),
    ...(query.beforeMs === undefined ? [] : [`before=${new Date(query.beforeMs).toISOString()}`]),
    ...(query.contains === undefined ? [] : [`contains=${query.contains}`]),
  ].join(' ');
}

/** One ledger row as the scannable block the read prints: headline fields, then only the detail lines that carry real information. */
export function commsRequestLines(r: CommsRequest): string[] {
  const lines: string[] = [];
  const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim() : '';
  const id = typeof r.id === 'string' ? r.id.slice(0, 8) : '?';
  const createdAt = typeof r.createdAt === 'string' ? r.createdAt : 'unknown';
  const kind = typeof r.kind === 'string' && r.kind !== '' ? r.kind : '?';
  const type = typeof r.type === 'string' ? r.type : '?';
  const status = typeof r.status === 'string' ? r.status : '?';
  lines.push(`${createdAt}  ${status}  ${type}  ${kind}  ${id}  ${text === '' ? '(no text)' : text}`);
  const options = Array.isArray(r.options) ? r.options.filter((o): o is string => typeof o === 'string') : [];
  if (options.length > 0) lines.push(`         options: ${options.map((o, i) => `${i + 1}. ${o}`).join('  ')}`);
  if (typeof r.sentAt === 'string') lines.push(`         sent ${r.sentAt}`);
  // A pending request the transport keeps rejecting carries the live
  // sendFailures count `noteSendFailure` records — it is still queued, but
  // not merely waiting: each rejection counts toward the expiry budget, so
  // the count lists here (and in the unified inbox) rather than staying
  // visible only in --json. Resolved rows' counts are history and stay off.
  const sendFailures = pendingSendFailures(r);
  if (sendFailures > 0) {
    lines.push(`         send failed ${sendFailures} ${sendFailures === 1 ? 'time' : 'times'} — still pending, expires at the send-failure budget`);
  }
  if (r.status === 'answered') {
    const answer = typeof r.answerText === 'string' && r.answerText !== ''
      ? `"${r.answerText}"${typeof r.answerIndex === 'number' && r.answerIndex >= 0 ? ` (option ${r.answerIndex + 1})` : ''}`
      : typeof r.answerIndex === 'number' && r.answerIndex >= 0 ? `option ${r.answerIndex + 1}` : '(recorded)';
    lines.push(`         answer: ${answer}${typeof r.answeredAt === 'string' ? ` at ${r.answeredAt}` : ''}`);
  }
  if (r.status === 'expired') {
    lines.push(`         expired${typeof r.expiredAt === 'string' ? ` ${r.expiredAt}` : ''}${typeof r.expiredReason === 'string' && r.expiredReason !== '' ? ` — ${r.expiredReason}` : ''}`);
  }
  return lines;
}

/**
 * The one human rendering of a `CommsRequestsView`: one scannable block per
 * request — headline fields, then the options/sent/send-failures/answer/
 * expired detail lines that carry real information — then the
 * `N requests matching …` summary and the store coverage lines, exactly the
 * lines `phm comms requests` prints and `--frame` wraps, so the fleet
 * spelling `ashlr fleet comms-requests` renders through this same helper
 * and the two surfaces can never disagree. An unreadable store answers its
 * own unavailable line — never an invented empty ledger.
 */
export function commsRequestsViewLines(view: CommsRequestsView, query: CommsRequestsQuery | undefined): string[] {
  if (view.status === 'unavailable') {
    return ['requests store unavailable — the ledger could not be read'];
  }
  const lines = view.requests.flatMap(commsRequestLines);
  const filter = describeCommsRequestsQuery(query);
  const match = filter === '' ? '' : ` matching ${filter}`;
  if (view.matched === null || view.matched === 0) {
    lines.push(filter === '' ? 'No requests.' : `No requests${match}.`);
  } else {
    const shown = view.requests.length;
    lines.push(`${view.matched} request${view.matched === 1 ? '' : 's'}${match}${shown < view.matched ? ` — showing newest ${shown}` : ''}`);
  }
  // The store read's own coverage lines, the same phrasing `phm comms status`
  // uses: a windowed read saw only the newest tail and a skipped-row read
  // dropped damaged records, so every count below is a proven floor, never
  // the whole ledger passed off as fact.
  if (view.windowed === true) {
    lines.push('  coverage:          newest store tail only — older request records unobserved');
  }
  if ((view.skipped ?? 0) > 0) {
    lines.push(`  coverage:          ${view.skipped} damaged request record${view.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
  }
  return lines;
}

/**
 * The JSON snapshot one comms-requests read or one watch sample prints —
 * the same object either way, so a streamed page and a single `--json`
 * read never disagree. `windowed`/`skipped` stay absent on a clean
 * complete read, matching readCommsQueue's optional passthrough.
 */
export function commsRequestsViewPayload(view: CommsRequestsView): Record<string, unknown> {
  return {
    schemaVersion: 1,
    status: view.status,
    matched: view.matched,
    limit: view.limit,
    truncated: view.matched !== null && view.matched > view.requests.length,
    ...(view.windowed === true ? { windowed: true } : {}),
    ...(view.skipped !== undefined ? { skipped: view.skipped } : {}),
    requests: view.requests,
  };
}

/** Mark a request as sent (in-flight, awaiting reply). */
export function markSent(id: string): void {
  try {
    const all = loadAllForWrite();
    let found = false;
    const updated = all.map((r) => {
      if (r.id !== id) return r;
      found = true;
      return { ...r, status: 'sent' as const, sentAt: new Date().toISOString() };
    });
    if (found) saveAll(updated);
  } catch {
    // best-effort
  }
}

/**
 * Resolve a request with a 0-based answer index (parsed from Mason's 1-based
 * numbered reply). Sets status='answered'. Best-effort.
 */
export function resolveRequest(id: string, answerIndex: number, answerText?: string): void {
  try {
    const all = loadAllForWrite();
    let found = false;
    const updated = all.map((r) => {
      if (r.id !== id) return r;
      found = true;
      return {
        ...r,
        status: 'answered' as const,
        answerIndex,
        answerText: answerText ?? r.options[answerIndex],
        answeredAt: new Date().toISOString(),
      };
    });
    if (found) saveAll(updated);
  } catch {
    // best-effort
  }
}

/** The outstanding pick every surface shares: the one currently-outstanding
 * request (status='sent', type question or approval). There should be at most
 * one at any time; the most recently sent wins if somehow multiple exist. */
function pickOutstanding(requests: CommsRequest[]): CommsRequest | undefined {
  const sent = requests.filter(
    (r) => r.status === 'sent' && (r.type === 'question' || r.type === 'approval'),
  );
  if (sent.length === 0) return undefined;
  // Return the one most recently sent (last sentAt wins)
  return sent.sort((a, b) =>
    (b.sentAt ?? b.createdAt) > (a.sentAt ?? a.createdAt) ? 1 : -1,
  )[0];
}

/**
 * Return the one currently-outstanding request (status='sent', type question
 * or approval). There should be at most one at any time; returns the most
 * recently sent if somehow multiple exist.
 */
export function outstanding(): CommsRequest | undefined {
  return pickOutstanding(loadAll());
}

export interface CommsQueueRead {
  /** The same store state `readCommsRequests` reports: 'unavailable' means the
   * store exists but could not be read, so every count below is null —
   * unknown stays unknown, never a fabricated zero; 'missing' is a
   * verified-absent store, an honest empty. */
  status: CommsRequestsRead['status'];
  /** Requests in 'pending' status; null when the store is unreadable. */
  pending: number | null;
  /** Requests in 'sent' status; null when the store is unreadable. */
  sent: number | null;
  /** The outstanding question/approval under `outstanding()`'s rule; null
   * when none is outstanding or the store is unreadable — read `status` to
   * tell an honest empty from unknown. */
  outstanding: CommsRequest | null;
  /** `true` when the bounded tail read left older records unobserved — the
   * pending/sent counts then cover only the newest window, a proven floor
   * rather than the whole queue. Absent on a complete read and on
   * 'unavailable', where the window itself is unknown. */
  windowed?: true;
  /** Damaged retained rows the store parse skipped and counted — present
   * only when at least one was dropped, so the pending/sent counts are then
   * a proven floor rather than the whole queue. Same passthrough
   * `readCommsRequests` reports; absent on a clean parse and on
   * 'unavailable'. */
  skipped?: number;
}

/**
 * The queue counts status surfaces report — `phm comms status`, the
 * `ashlr_comms` MCP tool, the Telegram status line and the visibility
 * snapshot's escalation count — derived from the honest `readCommsRequests`
 * read so an unreadable store reports unknown instead of the fabricated
 * zeros `listRequests`' silent degradation produces. Send-path callers keep
 * `listRequests`/`outstanding`, where an unreadable store must fail closed,
 * not fail loud. Never throws.
 */
export function readCommsQueue(): CommsQueueRead {
  const read = readCommsRequests();
  if (read.status === 'unavailable') {
    return { status: 'unavailable', pending: null, sent: null, outstanding: null };
  }
  const requests = read.requests;
  return {
    status: read.status,
    pending: requests.filter((r) => r.status === 'pending').length,
    sent: requests.filter((r) => r.status === 'sent').length,
    outstanding: pickOutstanding(requests) ?? null,
    ...(read.windowed === true ? { windowed: true as const } : {}),
    ...(read.skipped !== undefined ? { skipped: read.skipped } : {}),
  };
}

/** Default lifetime of a comms request before it is expired (hours). */
export const DEFAULT_REQUEST_TTL_HOURS = 48;

/** Request TTL in ms from cfg.comms.requestTtlHours; invalid values use the default. */
export function commsRequestTtlMs(cfg: AshlrConfig): number {
  const hours = cfg.comms?.requestTtlHours;
  const valid = typeof hours === 'number' && Number.isFinite(hours) && hours > 0;
  return (valid ? hours : DEFAULT_REQUEST_TTL_HOURS) * 3_600_000;
}

export interface ExpireResult {
  /** Outstanding questions/approvals that were never answered in time. */
  expiredSent: number;
  /** Pending requests that were never sent in time. */
  expiredPending: number;
}

/** The instant a request's TTL clock started — the same age rule expireStaleRequests applies. */
export function commsRequestAgeStartMs(r: CommsRequest): number {
  const iso = r.status === 'sent' ? (r.sentAt ?? r.createdAt) : r.createdAt;
  return Date.parse(iso);
}

/**
 * Expire requests older than `ttlMs`: an outstanding (sent) question or
 * approval nobody answered, and a pending request that was never sent.
 *
 * Without this, a single unanswered question blocks every later send forever
 * (only one request may be outstanding), and the pending queue grows without
 * bound — on a live machine one June question held 585 digests and briefings
 * back for three months. Expiry is fail-closed: an expired approval is never
 * treated as a yes, and a late reply or button tap on it resolves nothing
 * because only the current outstanding request can be answered.
 *
 * Records with an unparseable timestamp are left untouched. Best-effort;
 * never throws.
 */
export function expireStaleRequests(nowMs: number, ttlMs: number): ExpireResult {
  const result: ExpireResult = { expiredSent: 0, expiredPending: 0 };
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isFinite(nowMs)) return result;
  try {
    const all = loadAllForWrite();
    const expiredAt = new Date(nowMs).toISOString();
    const updated = all.map((r) => {
      const awaitingReply = r.status === 'sent' && (r.type === 'question' || r.type === 'approval');
      if (!awaitingReply && r.status !== 'pending') return r;
      const started = commsRequestAgeStartMs(r);
      if (!Number.isFinite(started) || nowMs - started < ttlMs) return r;
      if (awaitingReply) result.expiredSent += 1;
      else result.expiredPending += 1;
      return { ...r, status: 'expired' as const, expiredAt };
    });
    if (result.expiredSent + result.expiredPending > 0) saveAll(updated);
  } catch {
    // best-effort
  }
  return result;
}

/**
 * 3.14: expire every pending/sent request matching `pred`, stamping
 * `expiredReason`. Returns the expired records (as they were before expiry)
 * so callers can log exactly what went. Answered/expired rows are never
 * touched. Best-effort; never throws.
 */
export function expireRequestsWhere(
  pred: (r: CommsRequest) => boolean,
  nowMs: number,
  reason: string,
): CommsRequest[] {
  const expired: CommsRequest[] = [];
  try {
    const all = loadAllForWrite();
    const expiredAt = new Date(nowMs).toISOString();
    const updated = all.map((r) => {
      if (r.status !== 'pending' && r.status !== 'sent') return r;
      if (!pred(r)) return r;
      expired.push(r);
      return { ...r, status: 'expired' as const, expiredAt, expiredReason: reason };
    });
    if (expired.length > 0) saveAll(updated);
  } catch {
    // best-effort
  }
  return expired;
}

/**
 * 3.14: count a failed send of a pending request; once it has failed
 * `maxFailures` times it is expired (reason recorded) so one message the
 * transport keeps rejecting cannot hold every later report — or the
 * single question slot — back.
 * Returns true when this call expired it. Best-effort; never throws.
 */
export function noteSendFailure(id: string, nowMs: number, maxFailures: number): boolean {
  let expired = false;
  try {
    const all = loadAllForWrite();
    let found = false;
    const updated = all.map((r) => {
      if (r.id !== id || r.status !== 'pending') return r;
      found = true;
      const failures = (r.sendFailures ?? 0) + 1;
      if (failures >= maxFailures) {
        expired = true;
        return {
          ...r,
          sendFailures: failures,
          status: 'expired' as const,
          expiredAt: new Date(nowMs).toISOString(),
          expiredReason: `send failed ${failures} times`,
        };
      }
      return { ...r, sendFailures: failures };
    });
    if (found) saveAll(updated);
  } catch {
    // best-effort
  }
  return expired;
}

/**
 * 3.14: an informational request (a report) was delivered — record it as
 * sent and answered in ONE rewrite. Reports never await a reply, so they
 * never occupy the single outstanding-question slot.
 */
export function markReportDelivered(id: string, nowMs = Date.now()): void {
  try {
    const all = loadAllForWrite();
    const iso = new Date(nowMs).toISOString();
    let found = false;
    const updated = all.map((r) => {
      if (r.id !== id) return r;
      found = true;
      return {
        ...r,
        status: 'answered' as const,
        sentAt: iso,
        answeredAt: iso,
        answerIndex: -1,
        answerText: '(report delivered)',
      };
    });
    if (found) saveAll(updated);
  } catch {
    // best-effort
  }
}
