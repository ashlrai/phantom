/** Local coordination only: labels and tokens confer no execution authority. */
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { assurePrivateStoragePath } from '../util/private-storage.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';
import { BusInboxChurnError, findBusInboxReceipt, scanBusInbox, type BusInboxReceipt } from './bus-inbox.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from './local-store-lock.js';
import { acquireCoordination, renewCoordination, settleCoordination } from '../agents/claim-store.js';

export const CLAIM_MAX_ROWS = 1024, CLAIM_MAX_BYTES = 512 * 1024, CLAIM_MAX_LEASE_MS = 3_600_000;
type Action = 'acquire' | 'renew' | 'release' | 'complete';
export interface BusClaimRequest { action: Action; id: string; owner?: string; leaseMs?: number; token?: string; root?: string }
interface Row {
  id: string; cursor: number; receivedAt: number; ttl: number; token: string; owner: string;
  leaseMs: number; leaseUntil: number; completedAt: number | null;
}
export interface BusClaimResult { status: string; token?: string; leaseUntil?: number; skipped?: number }
const label = (s: unknown): s is string => typeof s === 'string' && /^[\x21-\x7e]{1,128}(?![\s\S])/.test(s);
const token = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(s);
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export function validBusClaimRequest(r: BusClaimRequest): boolean {
  return ['acquire', 'renew', 'release', 'complete'].includes(r.action) && label(r.id) &&
    (r.root === undefined || (typeof r.root === 'string' && isAbsolute(r.root) && !r.root.includes('\0'))) &&
    (r.action === 'acquire' ? label(r.owner) && integer(r.leaseMs) && r.leaseMs > 0 &&
      r.leaseMs <= CLAIM_MAX_LEASE_MS && r.token === undefined
      : token(r.token) && r.owner === undefined && r.leaseMs === undefined);
}
function privatePath(path: string, kind: 'file' | 'directory', root: string): void {
  const s = lstatSync(path);
  if (s.isSymbolicLink() || (kind === 'file' ? !s.isFile() || s.nlink !== 1 : !s.isDirectory()) ||
    (typeof process.getuid === 'function' && s.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (s.mode & 0o7777) !== (kind === 'file' ? 0o600 : 0o700)) ||
    !assurePrivateStoragePath(path, kind, 'inspect-existing', { anchorPath: root }).ok) throw new Error('Unavailable');
}
function load(file: string, root: string): Row[] {
  try { privatePath(file, 'file', root); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
  const read = readStableRegularFile(file, { anchorPath: root, maxFileBytes: CLAIM_MAX_BYTES, remainingBytes: CLAIM_MAX_BYTES });
  if (!read.ok) throw new Error('Unavailable');
  const rows: Row[] = JSON.parse(read.text);
  if (!Array.isArray(rows) || rows.length > CLAIM_MAX_ROWS) throw new Error('Unavailable');
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || Object.keys(r).sort().join() !== 'completedAt,cursor,id,leaseMs,leaseUntil,owner,receivedAt,token,ttl' ||
      !label(r.id) || !label(r.owner) || !token(r.token) || !integer(r.cursor) || r.cursor < 1 ||
      !integer(r.receivedAt) || !integer(r.ttl) || r.ttl < 1 || !integer(r.leaseMs) || r.leaseMs < 1 ||
      r.leaseMs > CLAIM_MAX_LEASE_MS || !integer(r.leaseUntil) || r.leaseUntil < r.receivedAt ||
      r.leaseUntil - r.receivedAt > r.ttl ||
      (r.completedAt !== null && (!integer(r.completedAt) || r.completedAt < r.receivedAt || r.completedAt >= r.leaseUntil))) throw new Error('Unavailable');
    const key = JSON.stringify([r.id, r.cursor, r.receivedAt]);
    if (seen.has(key)) throw new Error('Unavailable');
    seen.add(key);
  }
  return rows;
}
/** Public claim view: the fencing token and lease internals never leave the module. */
export interface BusWorkClaimView {
  id: string; cursor: number; receivedAt: number; owner: string;
  leaseUntil: number; completedAt: number | null;
}
export interface BusWorkClaimsInspection {
  source: 'missing' | 'available' | 'unavailable';
  claims: BusWorkClaimView[];
}
/**
 * Read-only snapshot of the claims table for observers such as the unified
 * comms inbox. Creates nothing and mutates nothing: an absent file is
 * 'missing', a validated table 'available', anything else 'unavailable'.
 */
export function inspectBusWorkClaims(root?: string): BusWorkClaimsInspection {
  const resolved = root ?? join(ashlrHome(), 'fleet');
  const file = join(resolved, 'bus-work-claims', 'claims.json');
  try { lstatSync(file); }
  catch (error) {
    return { source: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable', claims: [] };
  }
  try {
    const claims = load(file, resolved).map(({ id, cursor, receivedAt, owner, leaseUntil, completedAt }) =>
      ({ id, cursor, receivedAt, owner, leaseUntil, completedAt }));
    return { source: 'available', claims };
  } catch { return { source: 'unavailable', claims: [] }; }
}
/** The lifecycle state one journal row reports against a read clock. */
export type BusWorkClaimState = 'live' | 'completed' | 'expired';
/**
 * The lifecycle state one journal row reports against the read clock: a
 * `completedAt` tombstone is `completed` whatever the lease clock says (a
 * completion always precedes the lease it settled); otherwise a lease
 * still in the future is `live` and a lapsed one `expired`. The receipt
 * TTL bounds `leaseUntil`, so a TTL-dead row can never read `live`.
 */
export function busWorkClaimState(claim: BusWorkClaimView, now: number): BusWorkClaimState {
  if (claim.completedAt !== null) return 'completed';
  return claim.leaseUntil > now ? 'live' : 'expired';
}
function receipt(id: string, root: string): BusInboxReceipt | undefined {
  // One strict snapshot read reaches the receipt anywhere in the retained
  // store, expired rows included with their original TTL — the bounded page
  // walk this replaced stopped after ~1100 rows, so on a busy bus a claim,
  // renewal, release or completion on newer retained mail answered
  // 'unavailable' for work the store still held.
  return findBusInboxReceipt(id, { root });
}
/** One strict inbox read failed inside a claim mutation. The tolerant
 * `scanBusInbox` probe names the retained damaged-row count when it can prove
 * one — the strict receipt read stays the claim gate, so `skipped` reports
 * coverage rather than claiming the well was clean; it stays absent when the
 * probe cannot read the store, because coverage is then unknown. */
function inboxClaimFailure(error: unknown, root: string): BusClaimResult {
  const status = error instanceof BusInboxChurnError ? 'retryable' : 'unavailable';
  const scan = scanBusInbox({ root });
  return scan.source === 'unavailable' ? { status } : { status, skipped: scan.skipped };
}
export function mutateBusWorkClaim(request: BusClaimRequest): BusClaimResult {
  if (!validBusClaimRequest(request)) return { status: 'invalid' };
  try {
    const root = request.root ?? join(ashlrHome(), 'fleet');
    // The inbox must already exist; invalid/missing messages never create a root.
    let first: BusInboxReceipt | undefined;
    try { first = receipt(request.id, root); }
    catch (error) { return inboxClaimFailure(error, root); }
    if (!first) return { status: 'missing' };
    const directory = join(root, 'bus-work-claims'), file = join(directory, 'claims.json');
    privatePath(root, 'directory', root);
    try { mkdirSync(directory, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    privatePath(directory, 'directory', root);
    const lock = acquireLocalStoreLockWithOutcome(join(directory, 'writer.lock'), 0, { anchorPath: root, exactPrivateStorage: true });
    if (lock.state !== 'acquired') return { status: lock.state === 'contended' ? 'retryable' : 'unavailable' };
    try {
      const rows = load(file, root);
      let current: BusInboxReceipt | undefined;
      try { current = receipt(request.id, root); }
      catch (error) { return inboxClaimFailure(error, root); }
      const now = Date.now();
      if (!current) return { status: 'lost' };
      const { cursor, receivedAt, envelope } = current;
      if (!integer(now) || now < receivedAt) return { status: 'invalid' };
      const remaining = envelope.ttl - (now - receivedAt);
      const row = rows.find(r => r.id === request.id && r.cursor === cursor && r.receivedAt === receivedAt);
      if (row && row.ttl !== envelope.ttl) return { status: 'lost' };
      if (remaining <= 0) return { status: 'expired' };
      // Drop other receipts whose TTL has already lapsed before the capacity
      // check. A table full of dead rows must still admit a live id; the sweep
      // below persists that. A clock before receipt keeps the row.
      for (let i = rows.length - 1; i >= 0; i--) {
        const candidate = rows[i]!;
        if (candidate !== row && !(now < candidate.receivedAt || now - candidate.receivedAt < candidate.ttl)) {
          rows.splice(i, 1);
        }
      }
      if (row?.completedAt !== null && row?.completedAt !== undefined) return { status: 'completed' };
      let result: BusClaimResult;
      const claimKey = `queue:${request.id}`;
      if (request.action === 'acquire') {
        if (row && row.leaseUntil > now) return { status: 'conflict' };
        const leaseMs = request.leaseMs!, leaseUntil = now + Math.min(leaseMs, remaining);
        if (!Number.isSafeInteger(leaseUntil)) return { status: 'invalid' };
        if ((row ? rows.length : rows.length + 1) > CLAIM_MAX_ROWS) return { status: 'full' };
        const gate = acquireCoordination({
          root, origin: 'message', key: claimKey, owner: request.owner!, leaseMs, leaseUntil,
          sourceId: `${request.id}:${cursor}:${receivedAt}`, now,
        });
        if (gate.status !== 'acquired' || !gate.token || gate.leaseUntil === undefined) {
          return { status: gate.status === 'conflict' || gate.status === 'full' ? gate.status : 'unavailable' };
        }
        const next: Row = { id: request.id, cursor, receivedAt, ttl: envelope.ttl, token: gate.token,
          owner: request.owner!, leaseMs, leaseUntil: gate.leaseUntil, completedAt: null };
        if (row) rows[rows.indexOf(row)] = next; else rows.push(next);
        result = { status: 'acquired', token: next.token, leaseUntil: next.leaseUntil };
      } else {
        if (!row) return { status: 'lost' };
        if (row.token !== request.token) return { status: 'mismatched-token' };
        if (row.leaseUntil <= now) return { status: 'expired' };
        if (request.action === 'renew') {
          const leaseUntil = now + Math.min(row.leaseMs, remaining);
          const gate = renewCoordination({ root, origin: 'message', key: claimKey, token: request.token!, leaseUntil, now });
          if (gate.status !== 'renewed' || gate.leaseUntil === undefined) {
            return { status: gate.status === 'mismatched-token' || gate.status === 'expired' || gate.status === 'lost' ? gate.status : 'unavailable' };
          }
          row.leaseUntil = gate.leaseUntil;
        }
        if (request.action === 'release' || request.action === 'complete') {
          const outcome = request.action === 'release' ? 'released' : 'completed';
          const gate = settleCoordination({ root, origin: 'message', key: claimKey, token: request.token!, outcome, now });
          if (gate.status !== outcome) {
            return { status: gate.status === 'mismatched-token' || gate.status === 'expired' || gate.status === 'lost' ? gate.status : 'unavailable' };
          }
          if (request.action === 'release') rows.splice(rows.indexOf(row), 1);
          else row.completedAt = now;
        }
        result = { status: request.action === 'renew' ? 'renewed' : request.action === 'release' ? 'released' : 'completed', leaseUntil: row.leaseUntil };
      }
      // Rows only matter while their receipt can still be live; past its TTL every
      // action answers 'expired' before consulting the row. Without this sweep,
      // completed and lapsed rows accumulate until the next new ID reports 'full'
      // forever. A clock before receipt keeps the row, as the inbox keeps it live.
      const retained = rows.filter(r => now < r.receivedAt || now - r.receivedAt < r.ttl);
      const json = JSON.stringify(retained);
      if (retained.length > CLAIM_MAX_ROWS || Buffer.byteLength(json) > CLAIM_MAX_BYTES) return { status: 'full' };
      const pending = join(directory, '.pending');
      // With the writer lock held, a leftover stage belongs to a vanished writer.
      // Canonical state was validated above; an incomplete stage is never promoted.
      try { privatePath(pending, 'file', root); unlinkSync(pending); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      writePrivateFileAtomically(pending, file, json, { anchorPath: root, label: 'Bus claims' });
      return result;
    } finally { releaseLocalStoreLock(lock.lock); }
  } catch (error) { return { status: error instanceof BusInboxChurnError ? 'retryable' : 'unavailable' }; }
}

/**
 * Owner-authorized release of one journaled claim — the administrative settle
 * a seat handoff needs when the claim's owner is draining. mutateBusWorkClaim's
 * release demands the fencing token only the holder kept; a handoff knows the
 * owner label and the lease coordinates the coordination row's sourceId
 * `<id>:<cursor>:<receivedAt>` carries, so this variant authorizes on the
 * stored row's owner under the same writer lock and runs the same
 * coordination settle + journal splice + dead-row sweep, keeping the two
 * stores in agreement the way a bare releaseCoordinationBySource cannot —
 * that path drops only the coordination row and leaves this journal lease
 * live, which blocks re-acquire and reports claim drift forever. The token
 * never leaves the module.
 *
 * The input names the exact receipt coordinates, never "whatever row is
 * live": a re-delivered message's newer claim is untouched. 'released'
 * settled the journal row and its coordination partner — a missing or dead
 * partner is spliced anyway because that orphan is exactly the drift this
 * release clears. 'lost' means no journal row for that owner at those
 * coordinates; 'expired' the lease lapsed; 'completed' was already settled.
 * 'mismatched-token' means a live coordination row under the same queue key
 * belongs to a different lease — genuine disagreement, refused rather than
 * spliced over. 'invalid', 'unavailable', 'retryable' and 'full' are honest
 * failures the caller must not treat as settled.
 */
export function releaseBusWorkClaimForOwner(input: {
  id: string; cursor: number; receivedAt: number; owner: string; root?: string; now?: number;
}): BusClaimResult {
  if (!label(input.id) || !label(input.owner) || !integer(input.cursor) || input.cursor < 1 ||
    !integer(input.receivedAt) ||
    (input.root !== undefined && (typeof input.root !== 'string' || !isAbsolute(input.root) || input.root.includes('\0')))) {
    return { status: 'invalid' };
  }
  const now = input.now ?? Date.now();
  if (!integer(now)) return { status: 'invalid' };
  try {
    const root = input.root ?? join(ashlrHome(), 'fleet');
    const directory = join(root, 'bus-work-claims'), file = join(directory, 'claims.json');
    privatePath(root, 'directory', root);
    try { mkdirSync(directory, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    privatePath(directory, 'directory', root);
    const lock = acquireLocalStoreLockWithOutcome(join(directory, 'writer.lock'), 0, { anchorPath: root, exactPrivateStorage: true });
    if (lock.state !== 'acquired') return { status: lock.state === 'contended' ? 'retryable' : 'unavailable' };
    try {
      const rows = load(file, root);
      const row = rows.find(r => r.id === input.id && r.cursor === input.cursor &&
        r.receivedAt === input.receivedAt && r.owner === input.owner);
      if (!row) return { status: 'lost' };
      if (row.completedAt !== null) return { status: 'completed' };
      if (row.leaseUntil <= now) return { status: 'expired' };
      const gate = settleCoordination({ root, origin: 'message', key: `queue:${input.id}`, token: row.token, outcome: 'released', now });
      if (gate.status !== 'released' && gate.status !== 'lost' && gate.status !== 'expired') {
        return { status: gate.status === 'mismatched-token' ? gate.status : 'unavailable' };
      }
      rows.splice(rows.indexOf(row), 1);
      const retained = rows.filter(r => now < r.receivedAt || now - r.receivedAt < r.ttl);
      const json = JSON.stringify(retained);
      if (retained.length > CLAIM_MAX_ROWS || Buffer.byteLength(json) > CLAIM_MAX_BYTES) return { status: 'full' };
      const pending = join(directory, '.pending');
      // With the writer lock held, a leftover stage belongs to a vanished writer.
      // Canonical state was validated above; an incomplete stage is never promoted.
      try { privatePath(pending, 'file', root); unlinkSync(pending); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      writePrivateFileAtomically(pending, file, json, { anchorPath: root, label: 'Bus claims' });
      return { status: 'released' };
    } finally { releaseLocalStoreLock(lock.lock); }
  } catch (error) { return { status: error instanceof BusInboxChurnError ? 'retryable' : 'unavailable' }; }
}
