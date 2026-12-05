/**
 * Read side of the context-reply spool: the strict per-record parse, the
 * deterministic name binding, the private owner-only directory gate and the
 * bounded census (`readContextReplySpool`) and pending-record listing
 * (`listContextReplySpool`) every consumer shares — `agents bus status`'s
 * counts, the unified inbox's `context-replies` items and the drain/watch
 * sweeps' own scans. Split from `context-reply-spool.ts` so read-only
 * projections (the unified inbox is Tier-1 closure code) never pull the
 * reply-publication machinery (`context-result-bus`) into their import
 * graph; the write/delivery side re-exports this module's public surface
 * unchanged.
 */
import { createHash } from 'node:crypto';
import { lstatSync, opendirSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { assurePrivateStoragePath } from '../util/private-storage.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { MAX_BUS_ENVELOPE_BYTES, parseBusEnvelope, type BusEnvelope } from './bus-envelope.js';

export const SPOOL_MAX_RECORDS = 64;
/** Canonical wire JSON can be 64 KiB and string escaping at most doubles it. */
export const SPOOL_MAX_RECORD_BYTES = 2 * MAX_BUS_ENVELOPE_BYTES + 1024;
export const SPOOL_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const SPOOL_MAX_ENTRIES_SCAN = 2048;
export const RECORD_PATTERN = /^reply-[0-9a-f]{32}\.json$/;

export interface SpooledWorkerExit { status: 'returned'; exitCode: number }
export interface PendingContextReply { reply: BusEnvelope; preparedAt: number; workerExit: SpooledWorkerExit }

export function safeDirectoryStat(stat: Stats): boolean {
  return stat.isDirectory() && !stat.isSymbolicLink() &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()) &&
    (process.platform === 'win32' || (stat.mode & 0o777) === 0o700);
}
export function safeRecordStat(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()) &&
    (process.platform === 'win32' || (stat.mode & 0o022) === 0);
}

/** Deterministic, filesystem-safe record name; never interpolates the raw id. */
export function contextReplyRecordPath(spoolDir: string, replyId: string): string | null {
  if (typeof replyId !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(replyId)) return null;
  const hash = createHash('sha256').update(replyId, 'utf8').digest('hex').slice(0, 32);
  return join(spoolDir, `reply-${hash}.json`);
}

export function parseContextReplyRecord(text: string): PendingContextReply | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'preparedAt,version,wire,workerExit') return null;
  const record = value as { version: unknown; wire: unknown; preparedAt: unknown; workerExit: unknown };
  if (record.version !== 1 || typeof record.wire !== 'string' ||
    Buffer.byteLength(record.wire, 'utf8') > MAX_BUS_ENVELOPE_BYTES ||
    !Number.isSafeInteger(record.preparedAt) || (record.preparedAt as number) < 0) return null;
  const exit = record.workerExit;
  if (exit === null || typeof exit !== 'object' || Array.isArray(exit) ||
    Object.keys(exit).sort().join(',') !== 'exitCode,status' ||
    (exit as SpooledWorkerExit).status !== 'returned' ||
    !Number.isSafeInteger((exit as SpooledWorkerExit).exitCode) ||
    (exit as SpooledWorkerExit).exitCode < 0 || (exit as SpooledWorkerExit).exitCode > 255) return null;
  const checked = parseBusEnvelope(record.wire);
  // Only canonical wire bytes keep bus dedupe exact.
  if (!checked.ok || checked.json !== record.wire) return null;
  return { reply: checked.value, preparedAt: record.preparedAt as number, workerExit: exit as SpooledWorkerExit };
}

/** The fleet-relative directory every context-reply verb shares when
 * `--spool-dir` is omitted: one conventional private spool under the same
 * fleet root the bus store resolves (`BusInboxOptions.root`, default
 * `$ASHLR_HOME/fleet`), so `agents bus status`, `context-drain` and
 * `context-watch` all look at the same place a failed reply publication
 * landed. An explicit `--spool-dir` still wins and keeps its records
 * invisible to the shared reads — only this conventional location is
 * fleet-visible. */
export function defaultContextReplySpoolDir(root?: string): string {
  return join(root ?? join(ashlrHome(), 'fleet'), 'context-replies');
}

export interface ContextReplySpoolRead {
  status: 'ok' | 'missing' | 'unsafe' | 'unavailable';
  /** Directory entries inspected before the bounded scan stopped; 0 on a
   * verified-missing spool, null when the directory cannot be read. */
  scanned: number | null;
  /** Strictly parsed records still inside their reply TTL — deliverable
   * pending replies `context-drain`/`context-watch` would republish; 0 on a
   * verified-missing spool, null when the spool state is unknown. */
  pending: number | null;
  /** Strictly parsed records whose reply TTL already elapsed — the drain
   * refuses them 'expired' and they stay on disk; same null rule. */
  expired: number | null;
  /** Record-pattern files that failed the strict record parse or the
   * deterministic-name binding — corrupt, never delivered; same null rule. */
  corrupt: number | null;
  /** The bounded scan did not cover every directory entry, so every count
   * is a floor; null when the spool state is unknown. */
  truncated: boolean | null;
}

/** One record-pattern file's strict read: the safe-record stat, the bounded
 * stable read, the strict `parseContextReplyRecord` and the deterministic-name binding —
 * null on any failure, the same verdict delivery reaches for a corrupt
 * record. Every census and listing scan shares this so "what counts as a
 * valid record" can never disagree between them. */
function readSpoolRecord(dir: string, name: string): PendingContextReply | null {
  try {
    const path = join(dir, name);
    if (!safeRecordStat(lstatSync(path))) return null;
    const read = readStableRegularFile(path, {
      anchorPath: dir, maxFileBytes: SPOOL_MAX_RECORD_BYTES, remainingBytes: SPOOL_MAX_RECORD_BYTES,
    });
    if (!read.ok || read.text.includes('\ufffd')) return null;
    const record = parseContextReplyRecord(read.text);
    if (record === null) return null;
    // A parsed record is bound to its deterministic name; a mismatch is
    // tampering, the same verdict delivery reaches.
    const bound = contextReplyRecordPath(dir, record.reply.id);
    return bound !== null && basename(bound) === name ? record : null;
  } catch { return null; }
}

/** Bounded, read-only census of one spool directory: the same private,
 * owner-only directory gate `assertSpoolDirectory` enforces (never creating
 * it), the same `RECORD_PATTERN` name filter and the same strict `parseContextReplyRecord`
 * plus deterministic-name binding `deliverSpooledContextReply` applies, so a
 * record this counts is one a retry would actually attempt. Counts and the
 * scan bound only — never reply bodies, raw reply ids, record paths or
 * filesystem paths. A record whose `preparedAt` sits ahead of the read clock
 * counts as pending rather than expired: it is not provably past its TTL. */
export function readContextReplySpool(spoolDir: string, options: { now?: () => number } = {}): ContextReplySpoolRead {
  const refuse = (status: 'unsafe' | 'unavailable'): ContextReplySpoolRead =>
    ({ status, scanned: null, pending: null, expired: null, corrupt: null, truncated: null });
  if (!isAbsolute(spoolDir) || spoolDir.includes('\0')) return refuse('unsafe');
  let stat: Stats;
  try { stat = lstatSync(spoolDir); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing', scanned: 0, pending: 0, expired: 0, corrupt: 0, truncated: false }
      : refuse('unavailable');
  }
  if (!safeDirectoryStat(stat) ||
    !assurePrivateStoragePath(spoolDir, 'directory', 'inspect-existing', { anchorPath: dirname(spoolDir) }).ok) {
    return refuse('unsafe');
  }
  const now = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) return refuse('unavailable');
  let scanned = 0, pending = 0, expired = 0, corrupt = 0, truncated = false;
  try {
    const entries = opendirSync(spoolDir);
    try {
      for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
        if (scanned >= SPOOL_MAX_ENTRIES_SCAN) { truncated = true; break; }
        scanned += 1;
        if (!RECORD_PATTERN.test(entry.name)) continue;
        const record = readSpoolRecord(spoolDir, entry.name);
        if (record === null) { corrupt += 1; continue; }
        if (now - record.preparedAt >= record.reply.ttl) expired += 1; else pending += 1;
      }
    } finally { entries.closeSync(); }
  } catch { return refuse('unavailable'); }
  return { status: 'ok', scanned, pending, expired, corrupt, truncated };
}

/** One deliverable spool record the listing retains: the deterministic
 * record file name plus the strictly parsed, name-bound record — the exact
 * canonical wire envelope, preparation stamp and worker exit a retry would
 * republish. The name is hashed (`reply-<sha256[:32]>.json`), never a raw
 * reply id or a filesystem path. */
export interface ContextReplySpoolEntry {
  readonly name: string;
  readonly record: PendingContextReply;
}

export interface ContextReplySpoolListing {
  /** Same status vocabulary as `readContextReplySpool`. */
  status: 'ok' | 'missing' | 'unsafe' | 'unavailable';
  /** Directory entries inspected before the bounded scan stopped; same null
   * rule as the census — 0 on a verified-missing spool, null when unknown. */
  scanned: number | null;
  /** Strictly parsed, name-bound records still inside their reply TTL at the
   * read clock — the deliverable pending replies `context-drain`,
   * `context-deliver --retry` and `context-watch` would republish; counted
   * over every scanned record-pattern file, so it can exceed `entries.length`
   * when the retention cap below bites. 0 on a verified-missing spool, null
   * when the spool state is unknown. */
  pending: number | null;
  /** Strictly parsed records whose reply TTL already elapsed — the drain
   * refuses them 'expired' and they stay on disk; same null rule. */
  expired: number | null;
  /** Record-pattern files that failed the strict record parse or the
   * deterministic-name binding — corrupt, never listed or delivered; same
   * null rule. */
  corrupt: number | null;
  /** The bounded scan did not cover every directory entry, or more pending
   * records parsed than the listing retains — `pending` and `entries` are
   * then floors; null when the spool state is unknown. */
  truncated: boolean | null;
  /** The pending records' details in record-name order, capped at
   * `SPOOL_MAX_RECORDS` — the spool's own save-path capacity, so a larger
   * valid set is anomalous and reported through `truncated` rather than
   * accumulated without bound. Expired and corrupt records are counted,
   * never listed: they are residue no retry can deliver. Empty unless
   * `status` is 'ok'. */
  entries: readonly ContextReplySpoolEntry[];
}

/** The census plus the pending records' own details: the same private,
 * owner-only directory gate, `RECORD_PATTERN` filter, strict parse and
 * deterministic-name binding `readContextReplySpool` and
 * `deliverSpooledContextReply` apply, so every listed record is one a retry
 * would actually attempt. Retention is capped at the spool's record
 * capacity and the per-file parse stays streaming, so a directory full of
 * record-pattern files cannot accumulate unbounded parsed data. */
export function listContextReplySpool(spoolDir: string, options: { now?: () => number } = {}): ContextReplySpoolListing {
  const refuse = (status: 'unsafe' | 'unavailable'): ContextReplySpoolListing =>
    ({ status, scanned: null, pending: null, expired: null, corrupt: null, truncated: null, entries: [] });
  if (!isAbsolute(spoolDir) || spoolDir.includes('\0')) return refuse('unsafe');
  let stat: Stats;
  try { stat = lstatSync(spoolDir); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing', scanned: 0, pending: 0, expired: 0, corrupt: 0, truncated: false, entries: [] }
      : refuse('unavailable');
  }
  if (!safeDirectoryStat(stat) ||
    !assurePrivateStoragePath(spoolDir, 'directory', 'inspect-existing', { anchorPath: dirname(spoolDir) }).ok) {
    return refuse('unsafe');
  }
  const now = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) return refuse('unavailable');
  const retained: { name: string; record: PendingContextReply }[] = [];
  let scanned = 0, pending = 0, expired = 0, corrupt = 0, truncated = false;
  try {
    const entries = opendirSync(spoolDir);
    try {
      for (let entry = entries.readSync(); entry !== null; entry = entries.readSync()) {
        if (scanned >= SPOOL_MAX_ENTRIES_SCAN) { truncated = true; break; }
        scanned += 1;
        if (!RECORD_PATTERN.test(entry.name)) continue;
        const record = readSpoolRecord(spoolDir, entry.name);
        if (record === null) { corrupt += 1; continue; }
        if (now - record.preparedAt >= record.reply.ttl) { expired += 1; continue; }
        pending += 1;
        if (retained.length < SPOOL_MAX_RECORDS) retained.push({ name: entry.name, record });
        else truncated = true;
      }
    } finally { entries.closeSync(); }
  } catch { return refuse('unavailable'); }
  retained.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { status: 'ok', scanned, pending, expired, corrupt, truncated, entries: retained };
}
