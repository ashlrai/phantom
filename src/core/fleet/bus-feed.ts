import { open } from 'node:fs/promises';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createBusHop } from './bus-hoplog.js';
import { readBusHopsDetailed } from './bus-hoplog-reader.js';
import { scrubSecrets } from '../util/scrub.js';

export const VERSE_FLEET_LIVE_BUS_PATH = '/api/verse/fleet/live/bus';
export type BusFeedSourceState = 'healthy' | 'missing' | 'degraded';
export interface BusFeedHop { id: string; from: string; to: string; inputTokens: number | null; outputTokens: number | null }
export type BusFeedEventKind = 'inbox' | 'orch' | 'incident' | 'lane-hold' | 'launch' | 'published' | 'blocked' | 'other';
/** Every `BusFeedEventKind`, for surfaces validating a `kind` filter value. */
export const BUS_FEED_EVENT_KINDS: ReadonlySet<BusFeedEventKind> = new Set<BusFeedEventKind>(
  ['inbox', 'orch', 'incident', 'lane-hold', 'launch', 'published', 'blocked', 'other']);
export interface BusFeedEvent { at: string; atIso?: string; kind: BusFeedEventKind; text: string }
export interface FleetBusFeedV1 {
  v: 1;
  hops: BusFeedHop[];
  /** Invalid complete rows plus an unfinished final row in the scanned tail; omitted history is unknown. */
  hopsDropped: number;
  /** The hop log contains no timestamps, so this is always null. */
  lastHopAt: string | null;
  events: BusFeedEvent[];
  /**
   * Parsed dispatch events the `limit` slice did not return, counted inside
   * the scanned tail window only — a byte-cut file (`eventsWindowed`) or a
   * torn final row (`sources.events: 'degraded'`) can hide more, so this is
   * the proven omitted count, never a total. Null when the events source
   * could not be read: unknown stays null, never a guessed 0.
   */
  eventsOmitted: number | null;
  /**
   * The events file exceeded the read window, so older events were never
   * observed and `eventsOmitted` covers only the scanned tail; their count
   * is unknowable from this read. Null when the source could not be read.
   */
  eventsWindowed: boolean | null;
  sources: { hops: BusFeedSourceState; events: BusFeedSourceState };
}
/** `eventsFile` overrides the default `<runsDir>/dispatch-events.log`, for callers that walk the candidate paths.
 * `kind` narrows the returned `events` to one `BusFeedEventKind` — the feed
 * classifies every dispatch-log row into a typed kind, so "only incidents" or
 * "only launches" is one filtered read instead of paging the mixed tail; the
 * hops pane is unaffected. An absent or unknown kind is the caller's argument
 * error upstream — here it simply matches nothing. */
export interface BusFeedOptions { runsDir?: string; hopsFile?: string; eventsFile?: string; limit?: number; kind?: BusFeedEventKind }
const MAX_READ_BYTES = 256 * 1024;
/** Parse complete newline-terminated rows, like the durable hop log reader.
 * An unfinished final row is excluded and counted as dropped. */
export function parseBusHops(text: string): { hops: BusFeedHop[]; dropped: number } {
  const hops: BusFeedHop[] = [];
  const lines = text.split('\n');
  const final = lines.pop()!;
  let dropped = final.length > 0 ? 1 : 0;
  for (const line of lines) {
    try {
      const row: unknown = JSON.parse(line);
      const hop = createBusHop(row, row);
      if (!hop) throw new Error('invalid row');
      hops.push(hop);
    } catch { dropped += 1; }
  }
  return { hops, dropped };
}

export function parseDispatchEvents(text: string): BusFeedEvent[] {
  const events: BusFeedEvent[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(\S+)(.*)$/.exec(line);
    if (!match) continue;
    const timestamp = match[1].replace(' ', 'T');
    const parsed = new Date(timestamp);
    const parts = [timestamp.slice(0, 4), timestamp.slice(5, 7), timestamp.slice(8, 10),
      timestamp.slice(11, 13), timestamp.slice(14, 16), timestamp.slice(17, 19)].map(Number);
    if (!Number.isFinite(parsed.getTime()) ||
      [parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate(), parsed.getHours(), parsed.getMinutes(), parsed.getSeconds()]
        .some((value, index) => value !== parts[index])) continue;
    const offset = -parsed.getTimezoneOffset();
    const pad = (value: number) => String(value).padStart(2, '0');
    const atIso = `${timestamp}${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
    const token = match[2];
    const kinds: Record<string, BusFeedEventKind> = { INBOX: 'inbox', INCIDENT: 'incident',
      LANE_HOLD: 'lane-hold', LANE_UNHOLD: 'lane-hold', LAUNCH: 'launch', PUBLISHED: 'published', PARKED: 'blocked' };
    const kind = token.startsWith('ORCH-') ? 'orch' : (Object.hasOwn(kinds, token) ? kinds[token] : 'other');
    // Some historical offsets contain seconds and cannot be represented by an ISO minute offset.
    events.push({ at: scrubSecrets(match[1]), ...(Date.parse(atIso) === parsed.getTime() ? { atIso } : {}),
      kind, text: scrubSecrets(token + match[3]).slice(0, 400) });
  }
  const known = events.filter((event) => event.kind !== 'other').length;
  let fillers = Math.max(0, 5 - known);
  return events.reverse().filter((event) => event.kind !== 'other' || fillers-- > 0).reverse();
}

interface FeedTail { state: BusFeedSourceState; text: string | null; byteTruncated: boolean }

/** The tail's post-read text rule both the async and sync tails share: a
 * non-empty window with no trailing newline dropped its final partial row
 * (degraded), and a window that opened mid-file drops its partial first
 * line. Keeping it in one place is what lets the sync events read and the
 * async feed read never disagree about coverage. */
function tailFinish(raw: string, offset: number): FeedTail {
  let text = raw;
  const partialFinalRow = text.length > 0 && !text.endsWith('\n');
  if (partialFinalRow) text = text.slice(0, text.lastIndexOf('\n') + 1);
  if (offset > 0) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : '';
  // `text: null` would mean the read failed; a successful tail always
  // returns the definitive complete rows of its window, even when the
  // window itself cut the file (`byteTruncated`) or dropped a torn row.
  return { state: partialFinalRow ? 'degraded' : 'healthy', text, byteTruncated: offset > 0 };
}

async function tail(file: () => string): Promise<FeedTail> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file(), 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a regular file');
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const offset = Math.max(0, stat.size - MAX_READ_BYTES - 1);
    const buffer = Buffer.alloc(stat.size - offset);
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, offset + bytes);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    return tailFinish(buffer.subarray(0, bytes).toString('utf8'), offset);
  } catch (error) {
    const missing = !handle && (error as NodeJS.ErrnoException).code === 'ENOENT';
    // A missing file is a verified-empty source; any other failure leaves
    // the tail unobserved (null text), so coverage stays unknown, never 0.
    return { state: missing ? 'missing' : 'degraded', text: missing ? '' : null, byteTruncated: false };
  } finally { await handle?.close().catch(() => undefined); }
}

/** The synchronous twin of `tail` — the same byte window, the same
 * `tailFinish` post-processing and the same missing/degraded verdicts, so
 * a synchronous caller (the bus health probe) observes exactly what the
 * async feed read would. `openSync` follows links like `open` does, so a
 * symlinked events file reads through identically on both paths. */
function tailSync(file: string): FeedTail {
  let fd: number;
  try { fd = openSync(file, 'r'); }
  catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { state: missing ? 'missing' : 'degraded', text: missing ? '' : null, byteTruncated: false };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('not a regular file');
    // Read one byte before the window: a '\n' proof byte means the window
    // opens on a line boundary and the first retained line is complete.
    const offset = Math.max(0, stat.size - MAX_READ_BYTES - 1);
    const buffer = Buffer.alloc(stat.size - offset);
    let bytes = 0;
    while (bytes < buffer.length) {
      const chunk = readSync(fd, buffer, bytes, buffer.length - bytes, offset + bytes);
      if (chunk <= 0) break;
      bytes += chunk;
    }
    return tailFinish(buffer.subarray(0, bytes).toString('utf8'), offset);
  } catch { return { state: 'degraded', text: null, byteTruncated: false }; }
  finally { closeSync(fd); }
}

/** The events slice and its coverage verdicts — the part of
 * `readFleetBusFeed` both the async feed and the sync events read share:
 * parse the definitive tail rows, keep the newest `limit`, and report the
 * proven omitted/windowed coverage (null when the tail was unobserved). */
function projectEvents(tailResult: FeedTail, limit: number, kind?: BusFeedEventKind): {
  events: BusFeedEvent[]; eventsOmitted: number | null; eventsWindowed: boolean | null; source: BusFeedSourceState;
} {
  const parsed = tailResult.text === null ? [] : parseDispatchEvents(tailResult.text)
    .filter((event) => kind === undefined || event.kind === kind);
  const shown = parsed.slice(-limit);
  const observed = tailResult.text !== null;
  return {
    events: shown,
    eventsOmitted: observed ? parsed.length - shown.length : null,
    eventsWindowed: observed ? tailResult.byteTruncated : null,
    source: tailResult.state,
  };
}

function feedLimit(limit: number | undefined): number {
  return Math.min(500, Math.max(1, Math.floor(Number.isNaN(limit) ? 100 : limit ?? 100)));
}

export async function readFleetBusFeed(opts: BusFeedOptions = {}): Promise<FleetBusFeedV1> {
  const limit = feedLimit(opts.limit);
  const hops = readBusHopsDetailed({ file: opts.hopsFile, maxBytes: MAX_READ_BYTES, maxRows: limit });
  const events = await tail(() => opts.eventsFile ?? join(opts.runsDir ?? join(homedir(), '.ashlr-runs'), 'dispatch-events.log'));
  const hopState: BusFeedSourceState = hops.status === 'missing' ? 'missing' :
    hops.status === 'unreadable' || hops.invalidRows > 0 || hops.partialFinalRow ||
    hops.byteTruncated || hops.rowTruncated ? 'degraded' : 'healthy';
  const projected = projectEvents(events, limit, opts.kind);
  return { v: 1, hops: hops.hops, hopsDropped: hops.invalidRows + Number(hops.partialFinalRow),
    lastHopAt: null, events: projected.events,
    eventsOmitted: projected.eventsOmitted,
    eventsWindowed: projected.eventsWindowed,
    sources: { hops: hopState, events: projected.source } };
}

/** The events half of `FleetBusFeedV1` — what a caller that never reads
 * hops (the dispatch→bus mirror lag probe) needs, with the same source
 * state and coverage fields the full feed reports. */
export interface FleetBusFeedEventsRead {
  events: BusFeedEvent[];
  /** Parsed dispatch events the `limit` slice did not return — the same
   * proven-in-window count `FleetBusFeedV1.eventsOmitted` carries; null
   * when the file could not be read. */
  eventsOmitted: number | null;
  /** The events file exceeded the read window; null when unobserved. */
  eventsWindowed: boolean | null;
  /** The events file's own source state: 'missing' a verified-absent file. */
  source: BusFeedSourceState;
}

/** The synchronous events-only feed read — `tailSync` plus the shared
 * `projectEvents` slice `readFleetBusFeed` applies, so a synchronous probe
 * observes the same events, omissions and windowing the async feed would.
 * `kind` narrows exactly like the async read's. */
export function readFleetBusFeedEventsSync(opts: { runsDir?: string; eventsFile?: string; limit?: number; kind?: BusFeedEventKind } = {}): FleetBusFeedEventsRead {
  const file = opts.eventsFile ?? join(opts.runsDir ?? join(homedir(), '.ashlr-runs'), 'dispatch-events.log');
  const projected = projectEvents(tailSync(file), feedLimit(opts.limit), opts.kind);
  return { events: projected.events, eventsOmitted: projected.eventsOmitted,
    eventsWindowed: projected.eventsWindowed, source: projected.source };
}
