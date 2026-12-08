/** Bounded local transport only. Bodies are untrusted data, never dispatched. */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';
import { assurePrivateStoragePath } from '../util/private-storage.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from './local-store-lock.js';
import { validateBusEnvelope, type BusEnvelope } from './bus-envelope.js';

export const BUS_INBOX_MAX_BYTES = 1024 * 1024;
// Structural upper bound for consumers that page the byte-bounded store. Every
// validated receipt has at least these fields and at least one byte per token.
const MIN_RECEIPT_BYTES = Buffer.byteLength(JSON.stringify({ cursor: 1, receivedAt: 0,
  envelope: { id: 'a', from: 'a', to: 'a', priority: 'P0', ttl: 1, body: null } }));
export const BUS_INBOX_MAX_MESSAGES = Math.floor(BUS_INBOX_MAX_BYTES / MIN_RECEIPT_BYTES);
// Ordinary traffic leaves space for urgent replies; this is a share of the
// existing on-disk safety ceiling, not a second count limit. Live rows are
// never evicted, and existing stores above this threshold remain readable.
const ORDINARY_CAPACITY_SHARE = 0.9;
/** The serialized live-set size past which an ordinary (non-headroom)
 * `appendBusInbox` post answers 'full' — the writer's own capacity check,
 * exported so read-only capacity observers measure against the same bound
 * instead of restating the share. */
export const BUS_INBOX_ORDINARY_CAPACITY = Math.floor(BUS_INBOX_MAX_BYTES * ORDINARY_CAPACITY_SHARE);
export const BUS_INBOX_MAX_READ = 100;
export interface BusInboxOptions { root?: string; now?: () => number; reservedHeadroom?: boolean }
export interface BusInboxReadOptions extends BusInboxOptions { includeOriginalEnvelope?: boolean }
export interface BusInboxInspectOptions extends BusInboxOptions {
  /** Read-view tolerance: skip and count a damaged retained row instead of
   * failing the whole inspection — the same rule `scanBusInbox` applies.
   * Writers, claim lookups and transport polls keep the strict default. */
  tolerant?: boolean;
}
export interface BusInboxReceipt {
  cursor: number;
  receivedAt: number;
  envelope: BusEnvelope;
  originalEnvelope?: BusEnvelope;
}
export interface BusInboxInspection {
  source: 'missing' | 'available' | 'unavailable';
  retainedCount: number | null;
  retainedBytes: number | null;
  maxMessages: number;
  maxBytes: number;
  liveCount: number | null;
  expiredCount: number | null;
  /** Retained rows the read could not verify — the same damaged-row
   * coverage `scanBusInbox` counts. A strict read proves 0 by never
   * reporting `available` over damage, a tolerant read reports the real
   * count, a verified-missing store holds none, and an unreadable store
   * leaves the count unknown (null). `retainedCount` still names every
   * retained row entry — verified live, verified expired or damaged — so
   * `liveCount + expiredCount + skipped` accounts for all of them. */
  skipped: number | null;
}
type Failure = { status: 'invalid' | 'unavailable' | 'retryable' | 'full' | 'conflict' };
export type BusInboxPost = Failure | { status: 'posted' | 'duplicate'; id: string; cursor: number };
export type BusInboxPage = Failure | { status: 'ok'; messages: BusInboxReceipt[]; nextCursor: number; skipped?: number };
function rootPath(options: BusInboxOptions): string { return options.root ?? join(ashlrHome(), 'fleet'); }
function privatePath(path: string, kind: 'file' | 'directory', anchorPath: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (kind === 'file' ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (stat.mode & 0o777) !== (kind === 'file' ? 0o600 : 0o700))) throw new Error('Unavailable');
  if (!assurePrivateStoragePath(path, kind, 'inspect-existing', { anchorPath }).ok) throw new Error('Unavailable');
}
function missing(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw new Error('Unavailable'); }
}
/** Shared with sibling bus ledgers (bus-transport-file.ts): exact-private path
 * check that throws, and an ENOENT-only absence probe that throws otherwise. */
export { privatePath as assertPrivateBusPath, missing as busPathMissing };
/** Snapshot version 2 keeps a monotonic high-water cursor beside sparse rows.
 * Exported so capacity observers reconstruct the exact next-write envelope
 * shape; the writer stays the only place a version is chosen. */
export const BUS_INBOX_SNAPSHOT_VERSION = 2;
interface BusInboxStore {
  source: 'missing' | 'available';
  rows: BusInboxReceipt[];
  /** Greatest cursor ever assigned; 0 while nothing has been posted. */
  highWater: number;
  bytes: number | null;
  /** Rows dropped by a tolerant scan; strict loads throw instead. */
  skipped: number;
}
function checkedRow(row: BusInboxReceipt, ids: Set<string>): BusInboxReceipt {
  if (!row || Object.keys(row).sort().join() !== 'cursor,envelope,receivedAt' ||
    !Number.isSafeInteger(row.cursor) || row.cursor < 1 ||
    !Number.isSafeInteger(row.receivedAt) || row.receivedAt < 0) throw new Error('Unavailable');
  const checked = validateBusEnvelope(row.envelope);
  if (!checked.ok || ids.has(checked.value.id)) throw new Error('Unavailable');
  ids.add(checked.value.id);
  return { cursor: row.cursor, receivedAt: row.receivedAt, envelope: checked.value };
}
/** Thrown when concurrent appends keep replacing the snapshot under a reader. */
export class BusInboxChurnError extends Error {}
/** Every append locks, stages and renames inside bus-inbox/, which changes the
 * snapshot inode and the directory mtime that the stable reader pins. An
 * overlapping post is therefore an expected race, not damage: re-read a
 * bounded number of times, then report churn so callers retry rather than
 * treating a busy inbox as unavailable. */
const BUS_INBOX_READ_ATTEMPTS = 3;
function readSnapshotText(file: string, root: string): { text: string; bytesRead: number } {
  for (let attempt = 1; ; attempt++) {
    privatePath(file, 'file', root);
    const read = readStableRegularFile(file, { anchorPath: root, maxFileBytes: BUS_INBOX_MAX_BYTES, remainingBytes: BUS_INBOX_MAX_BYTES });
    if (read.ok) return read;
    if (read.reason !== 'changed-during-read') throw new Error('Unavailable');
    if (attempt >= BUS_INBOX_READ_ATTEMPTS) throw new BusInboxChurnError('Bus inbox changed during read');
  }
}
/** `tolerant` (read-only views) skips and counts a damaged row instead of
 * failing the whole store; writers stay strict so damage is never rewritten. */
function loadSnapshot(root: string, tolerant = false): BusInboxStore {
  const directory = join(root, 'bus-inbox'), file = join(directory, 'messages.json');
  const absent: BusInboxStore = { source: 'missing', rows: [], highWater: 0, bytes: null, skipped: 0 };
  if (missing(root)) return absent;
  privatePath(root, 'directory', root);
  if (missing(directory)) return absent;
  privatePath(directory, 'directory', root);
  if (missing(file)) return absent;
  const read = readSnapshotText(file, root);
  const snapshot: unknown = JSON.parse(read.text);
  const ids = new Set<string>();
  if (Array.isArray(snapshot)) {
    // Version 1 stored a bare receipt array whose dense ordinal cursors imply
    // the high-water mark. Reads migrate in memory only; the next append
    // rewrites version 2 atomically.
    if (snapshot.length > BUS_INBOX_MAX_MESSAGES) throw new Error('Unavailable');
    const rows = keep(snapshot.map((row: BusInboxReceipt, index) => () => {
      if (!row || row.cursor !== index + 1) throw new Error('Unavailable');
      return checkedRow(row, ids);
    }), tolerant);
    return { source: 'available', rows: rows.kept, highWater: snapshot.length, bytes: read.bytesRead, skipped: rows.skipped };
  }
  if (snapshot === null || typeof snapshot !== 'object' ||
    Object.keys(snapshot).sort().join() !== 'highWater,rows,version' ||
    (snapshot as { version: unknown }).version !== BUS_INBOX_SNAPSHOT_VERSION ||
    !Number.isSafeInteger((snapshot as { highWater: unknown }).highWater) ||
    (snapshot as { highWater: number }).highWater < 0) throw new Error('Unavailable');
  const { highWater, rows: stored } = snapshot as { highWater: number; rows: unknown };
  if (!Array.isArray(stored) || stored.length > BUS_INBOX_MAX_MESSAGES) throw new Error('Unavailable');
  let ceiling = 0;
  const rows = keep(stored.map((row: BusInboxReceipt) => () => {
    const receipt = checkedRow(row, ids);
    if (receipt.cursor <= ceiling || receipt.cursor > highWater) throw new Error('Unavailable');
    ceiling = receipt.cursor;
    return receipt;
  }), tolerant);
  return { source: 'available', rows: rows.kept, highWater, bytes: read.bytesRead, skipped: rows.skipped };
}
function keep(checks: (() => BusInboxReceipt)[], tolerant: boolean): { kept: BusInboxReceipt[]; skipped: number } {
  const kept: BusInboxReceipt[] = [];
  for (const check of checks) {
    try { kept.push(check()); } catch (error) { if (!tolerant) throw error; }
  }
  return { kept, skipped: checks.length - kept.length };
}

export interface BusInboxScan {
  source: 'missing' | 'available' | 'unavailable';
  rows: BusInboxReceipt[];
  skipped: number;
  /** Greatest cursor ever assigned — the store's own page bound, so a scan
   * consumer can validate a resume cursor against the same ceiling
   * `listBusInboxAfter` enforces even after pruning leaves cursors sparse.
   * 0 on a verified-missing store, null when the store could not be read. */
  highWater: number | null;
}
/** Read-only scan of every retained live receipt for views such as `phm messages`.
 * A malformed row is skipped and counted, never fatal; a damaged file header,
 * unsafe path or invalid clock still reads as unavailable. TTL is not rewritten. */
export function scanBusInbox(options: BusInboxOptions = {}): BusInboxScan {
  try {
    const now = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) return { source: 'unavailable', rows: [], skipped: 0, highWater: null };
    const snapshot = loadSnapshot(rootPath(options), true);
    const rows = snapshot.rows.filter(row => Math.max(0, now - row.receivedAt) < row.envelope.ttl);
    return { source: snapshot.source, rows, skipped: snapshot.skipped, highWater: snapshot.highWater };
  } catch { return { source: 'unavailable', rows: [], skipped: 0, highWater: null }; }
}

/** Observe retained capacity without creating or changing the store. Counts are
 * unknown for missing/unavailable stores; an invalid clock only hides TTL counts.
 * Strict by default — one damaged row makes the whole store `unavailable`, the
 * same fail-closed rule writers apply; `tolerant` reads skip and count damaged
 * rows in `skipped` instead, the read-view rule every sibling bus scan uses. */
export function inspectBusInbox(options: BusInboxInspectOptions = {}): BusInboxInspection {
  const unknown: BusInboxInspection = {
    source: 'unavailable', retainedCount: null, retainedBytes: null,
    maxMessages: BUS_INBOX_MAX_MESSAGES, maxBytes: BUS_INBOX_MAX_BYTES,
    liveCount: null, expiredCount: null, skipped: null,
  };
  try {
    const snapshot = loadSnapshot(rootPath(options), options.tolerant === true);
    if (snapshot.source === 'missing') return { ...unknown, source: 'missing', skipped: 0 };
    const result: BusInboxInspection = {
      ...unknown, source: 'available', retainedCount: snapshot.rows.length + snapshot.skipped,
      retainedBytes: snapshot.bytes, skipped: snapshot.skipped,
    };
    let now: number;
    try { now = (options.now ?? Date.now)(); } catch { return result; }
    if (!Number.isSafeInteger(now) || now < 0) return result;
    const liveCount = snapshot.rows.filter(row => Math.max(0, now - row.receivedAt) < row.envelope.ttl).length;
    return { ...result, liveCount, expiredCount: snapshot.rows.length - liveCount };
  } catch { return unknown; }
}
/** Atomic bounded snapshot: cursors never reset or reuse, and a live receipt is
 * never evicted for another. Under the writer lock, receipts proven expired at
 * the supplied clock are reclaimed before admission; retained receipts keep
 * their original cursor and receivedAt. Dedupe IDs are checked against the
 * pre-pruning snapshot, so an expired retained ID still returns duplicate or
 * conflict in that transaction; once a later append reclaims it, the ID is a
 * fresh post rather than an eternal exactly-once receipt. */
export function appendBusInbox(input: unknown, options: BusInboxOptions = {}): BusInboxPost {
  const checked = validateBusEnvelope(input);
  if (!checked.ok) return { status: 'invalid' };
  try {
    const root = rootPath(options), directory = join(root, 'bus-inbox');
    if (!options.root) { ensurePrivateDirectory(ashlrHome()); privatePath(ashlrHome(), 'directory', ashlrHome()); }
    ensurePrivateDirectory(root); privatePath(root, 'directory', root);
    ensurePrivateDirectory(directory); privatePath(directory, 'directory', root);
    const lockPath = join(directory, 'writer.lock');
    const lockOptions = { anchorPath: root, exactPrivateStorage: true };
    let acquired = acquireLocalStoreLockWithOutcome(lockPath, 0, lockOptions);
    if (acquired.state === 'unavailable' && missing(lockPath)) {
      acquired = acquireLocalStoreLockWithOutcome(lockPath, 0, lockOptions);
    }
    if (acquired.state !== 'acquired') return { status: acquired.state === 'contended' ? 'retryable' : 'unavailable' };
    try {
      const snapshot = loadSnapshot(root);
      const previous = snapshot.rows.find(row => row.envelope.id === checked.value.id);
      if (previous) return JSON.stringify(previous.envelope) === checked.json
        ? { status: 'duplicate', id: checked.value.id, cursor: previous.cursor } : { status: 'conflict' };
      const receivedAt = (options.now ?? Date.now)();
      if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) return { status: 'invalid' };
      const rows = snapshot.rows.filter(row => Math.max(0, receivedAt - row.receivedAt) < row.envelope.ttl);
      const cursor = snapshot.highWater + 1;
      if (!Number.isSafeInteger(cursor)) return { status: 'full' };
      rows.push({ cursor, receivedAt, envelope: checked.value });
      const json = JSON.stringify({ version: BUS_INBOX_SNAPSHOT_VERSION, highWater: cursor, rows });
      const capacity = options.reservedHeadroom ? BUS_INBOX_MAX_BYTES : BUS_INBOX_ORDINARY_CAPACITY;
      if (Buffer.byteLength(json) > capacity) return { status: 'full' };
      writePrivateFileAtomically(join(directory, '.pending'), join(directory, 'messages.json'), json, { anchorPath: root, label: 'Bus inbox' });
      return { status: 'posted', id: checked.value.id, cursor };
    } finally { releaseLocalStoreLock(acquired.lock); }
  } catch { return { status: 'unavailable' }; }
}
/** nextCursor advances over expired records, including an entirely expired page.
 * Scan is capped at 1 MiB / BUS_INBOX_MAX_MESSAGES retained records; output at 100 envelopes.
 * TTL is measured from the original receipt using the supplied clock.
 * Both times are nonnegative safe integers, so their nonnegative difference is
 * safe; avoid adding TTL to receivedAt, which could exceed MAX_SAFE_INTEGER.
 * A clock before receipt counts as zero elapsed and cannot inflate the wire TTL.
 */
export function listBusInboxAfter(after = 0, limit = 50, options: BusInboxReadOptions = {}): BusInboxPage {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > BUS_INBOX_MAX_READ) return { status: 'invalid' };
  try {
    const now = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) return { status: 'invalid' };
    const snapshot = loadSnapshot(rootPath(options)), messages: BusInboxReceipt[] = [];
    if (after > snapshot.highWater) return { status: 'invalid' };
    let nextCursor = after;
    for (const row of snapshot.rows) {
      if (row.cursor <= after) continue;
      nextCursor = row.cursor;
      const elapsed = Math.max(0, now - row.receivedAt);
      if (elapsed < row.envelope.ttl) {
        const receipt: BusInboxReceipt = { cursor: row.cursor, receivedAt: row.receivedAt,
          envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } };
        if (options.includeOriginalEnvelope) receipt.originalEnvelope = row.envelope;
        messages.push(receipt);
      }
      if (messages.length === limit) break;
    }
    // Reached the end of retained history: settle on the high-water mark so a
    // pruned or expired tail never makes consumers re-scan dead cursors.
    if (messages.length < limit) nextCursor = Math.max(nextCursor, snapshot.highWater);
    return { status: 'ok', messages, nextCursor };
  } catch (error) { return { status: error instanceof BusInboxChurnError ? 'retryable' : 'unavailable' }; }
}

/**
 * The strict whole-store sibling of {@link listBusInboxAfter}: every live
 * receipt in cursor order from ONE snapshot read, each envelope's `ttl`
 * rewritten to what remains exactly as the paged read does, and
 * `nextCursor` settled on the store high-water mark — the same end-of-history
 * cursor a drained page walk lands on. Read-only claim and work scans use it
 * to see the complete live set in a single parse instead of paging
 * `listBusInboxAfter` once per BUS_INBOX_MAX_READ live rows — the same rows
 * the page walk visited, in the same order, so a candidate set built from
 * either read is identical. The read stays strict for the same reason the
 * paged read is: writers, claim lookups and transport polls never run
 * against a store they cannot verify, so a damaged row fails the whole read
 * as `unavailable` rather than skipping it, and concurrent-append churn
 * still answers `retryable`. `messages` is bounded by the store's own row
 * cap, not the page limit, so callers must not assume the
 * BUS_INBOX_MAX_READ page size; `skipped` is absent because a strict read
 * proves zero damaged rows by never reporting `ok` over damage.
 */
export function listBusInboxLive(options: BusInboxReadOptions = {}): BusInboxPage {
  try {
    const now = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) return { status: 'invalid' };
    const snapshot = loadSnapshot(rootPath(options));
    const messages: BusInboxReceipt[] = [];
    for (const row of snapshot.rows) {
      const elapsed = Math.max(0, now - row.receivedAt);
      if (elapsed < row.envelope.ttl) {
        const receipt: BusInboxReceipt = { cursor: row.cursor, receivedAt: row.receivedAt,
          envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } };
        if (options.includeOriginalEnvelope) receipt.originalEnvelope = row.envelope;
        messages.push(receipt);
      }
    }
    return { status: 'ok', messages, nextCursor: snapshot.highWater };
  } catch (error) { return { status: error instanceof BusInboxChurnError ? 'retryable' : 'unavailable' }; }
}

/**
 * The tolerant sibling of {@link listBusInboxAfter} for read-only page views:
 * the same cursor page, TTL rewrite and `nextCursor` resume contract over the
 * retained store, except a damaged row is skipped and counted in `skipped`
 * instead of failing the whole page the way the strict read does. `skipped`
 * is the whole store's damaged-row count the scan proved — 0 on a clean scan —
 * and stays absent when the store itself is unreadable, so a page never
 * reports coverage it did not verify. Because `nextCursor` still lands on the
 * limit-th live receipt's cursor or the store high-water mark, a resume never
 * replays or skips a valid receipt across the holes a damaged row leaves.
 * Writers, claim lookups and transport polls stay on the strict read: a store
 * they cannot verify is never rewritten, claimed against or drained.
 */
export function scanBusInboxPage(after = 0, limit = 50, options: BusInboxReadOptions = {}): BusInboxPage {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > BUS_INBOX_MAX_READ) return { status: 'invalid' };
  try {
    const now = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) return { status: 'invalid' };
    const scan = scanBusInbox({ root: options.root, now: () => now });
    if (scan.source === 'unavailable') return { status: 'unavailable' };
    const highWater = scan.highWater ?? 0;
    if (after > highWater) return { status: 'invalid' };
    const messages: BusInboxReceipt[] = [];
    let nextCursor = after;
    for (const row of scan.rows) {
      if (row.cursor <= after) continue;
      nextCursor = row.cursor;
      const elapsed = Math.max(0, now - row.receivedAt);
      const receipt: BusInboxReceipt = { cursor: row.cursor, receivedAt: row.receivedAt,
        envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } };
      if (options.includeOriginalEnvelope) receipt.originalEnvelope = row.envelope;
      messages.push(receipt);
      if (messages.length === limit) break;
    }
    // Same end-of-history settle as the strict read: a pruned or expired tail
    // lands the resume cursor on the high-water mark, never on a dead cursor.
    if (messages.length < limit) nextCursor = Math.max(nextCursor, highWater);
    return { status: 'ok', messages, nextCursor, skipped: scan.skipped };
  } catch { return { status: 'unavailable' }; }
}

/**
 * One strict snapshot read locating a single retained receipt by envelope id —
 * the claim path's lookup: it reaches work anywhere in the store in a single
 * pass, where a bounded `listBusInboxAfter` walk stopped short of the newest
 * retained rows on a busy bus. The returned receipt carries its stored wire
 * TTL unrewritten (elapsed is the caller's concern, exactly as `scanBusInbox`
 * leaves TTL alone) and includes expired retained rows — the claim lifecycle
 * needs the receipt's original coordinates even after its TTL lapsed. A
 * missing store or absent id answers undefined; a damaged row or unreadable
 * snapshot throws, and concurrent-append churn throws BusInboxChurnError —
 * the same fail-closed contract the strict page reads apply, so a claim
 * never proceeds on a store it could not verify.
 */
export function findBusInboxReceipt(id: string, options: { root?: string } = {}): BusInboxReceipt | undefined {
  return loadSnapshot(rootPath(options)).rows.find(row => row.envelope.id === id);
}
