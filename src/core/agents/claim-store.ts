/**
 * One coordination table for resource, message, team, and board leases.
 * Claims coordinate work. They grant no execution authority.
 * Queued path scans stay a read-only observation merged by claimBoard().
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import type { ClaimTarget } from '../teams/protocol.js';
import { assurePrivateStoragePath } from '../util/private-storage.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { writePrivateFileAtomically } from '../util/private-file-write.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';
import { WORK_STATUSES, canonClaimPath, claimKeysOverlap, parseClaimKey } from './bus-v2-schema.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../fleet/local-store-lock.js';

export const COORDINATION_MAX_ROWS = 1024;
/** The statuses registry's own row bound — half the shared table budget, so
 * live claims always keep the majority of rows and bytes. Statuses are
 * best-effort per-jobId history, not leases: when they outgrow this share
 * the newest `updatedAt` rows survive and the oldest drop first, under both
 * this cap and the byte share the claims leave. Without the bound a chatty
 * job history grew the table past the shared 1024-row/512KB budget, after
 * which every coordination write — claim acquire/renew/release, board and
 * team leases, message claims — answered 'full' or 'unavailable' forever. */
export const COORDINATION_STATUS_MAX_ROWS = 512;
const MAX_BYTES = 512 * 1024;
/**
 * Bounded wait every coordination mutation gives a live writer-lock holder
 * before answering `unavailable`. The critical section is one bounded
 * read-mutate-atomic-write, so an ordinary multi-writer burst — several
 * agents claiming, releasing or posting statuses at once — queues briefly
 * for the current holder instead of failing the write on first contention,
 * the same transient-hiccup coverage the v1 claim journal and the identity
 * registry already give lock contention. Only a holder still verified live
 * past the whole window answers `unavailable`, so a real outage is never
 * waited into a guessed write and `claim-next` walks and bounded waits ride
 * out momentary collisions rather than dying on the first one.
 */
const COORDINATION_LOCK_WAIT_MS = 2_000;
const TEAM_MAX_LEASE_MS = 24 * 60 * 60 * 1000;

interface CoordinationStoreTestHooks {
  /** Test-only override that may shrink, never widen, the bounded writer wait. */
  lockWaitMs?: number;
}

let coordinationStoreTestHooks: CoordinationStoreTestHooks | undefined;

export function setCoordinationStoreTestHooksForTests(hooks?: CoordinationStoreTestHooks): void {
  if (hooks?.lockWaitMs !== undefined && (!Number.isSafeInteger(hooks.lockWaitMs) || hooks.lockWaitMs < 0 || hooks.lockWaitMs > COORDINATION_LOCK_WAIT_MS)) {
    throw new RangeError(`lockWaitMs must be an integer between 0 and ${COORDINATION_LOCK_WAIT_MS}`);
  }
  coordinationStoreTestHooks = hooks;
}

function coordinationLockWaitMs(): number {
  return coordinationStoreTestHooks?.lockWaitMs ?? COORDINATION_LOCK_WAIT_MS;
}
const RESOURCE_MAX_LEASE_MS = 3_600_000;
const LABEL = /^[\x21-\x7e]{1,256}$/;

export const COORDINATION_ORIGINS = ['resource', 'message', 'team', 'board'] as const;
export type CoordinationOrigin = (typeof COORDINATION_ORIGINS)[number];
export type CoordinationState = 'live' | 'released' | 'completed';

interface StoredClaim {
  origin: CoordinationOrigin;
  key: string;
  owner: string;
  token: string;
  leaseMs: number;
  leaseUntil: number;
  state: CoordinationState;
  sourceId: string;
  repo: string | null;
  branch: string | null;
  path: string | null;
  /** Set when a work claim is acquired. Older rows omit it. */
  started?: string | null;
}

interface StoredStatus {
  jobId: string;
  owner: string;
  provider: string;
  repo: string;
  claimKeys: string[];
  status: string;
  updatedAt: number;
}

interface StoreFile { version: 1; claims: StoredClaim[]; statuses: StoredStatus[] }

export interface CoordinationView {
  origin: CoordinationOrigin | 'queue';
  key: string;
  owner: string;
  leaseUntil: number;
  sourceId: string;
  live: boolean;
  repo: string | null;
  branch: string | null;
  path: string | null;
  started: string | null;
}

export interface WorkStatusView {
  jobId: string;
  owner: string;
  provider: string;
  repo: string;
  claimKeys: string[];
  status: string;
  updatedAt: number;
}

export interface CoordinationHolder { owner: string; key: string; leaseUntil: number }
export type CoordinationResult =
  | { status: 'acquired' | 'renewed' | 'released' | 'completed'; token?: string; leaseUntil?: number }
  | { status: 'conflict'; holder: CoordinationHolder }
  | { status: 'mismatched-token' | 'stale' | 'expired' | 'lost' | 'invalid' | 'unavailable' | 'full' };

export interface CoordinationAcquire {
  root?: string;
  origin: CoordinationOrigin;
  key: string;
  owner: string;
  leaseMs: number;
  leaseUntil: number;
  sourceId: string;
  teamTarget?: ClaimTarget;
  now?: number;
  started?: string | null;
}

const empty = (): StoreFile => ({ version: 1, claims: [], statuses: [] });
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

export function coordinationRoot(root?: string): string {
  return root ?? join(ashlrHome(), 'fleet');
}

interface OverlapRow {
  origin: CoordinationOrigin | 'queue';
  key: string;
  repo: string | null;
  branch: string | null;
  path: string | null;
  live: boolean;
}

function teamTargetOf(row: { repo: string | null; branch: string | null; path: string | null }): ClaimTarget | null {
  if (!row.repo) return null;
  return { repo: row.repo, ...(row.branch ? { branch: row.branch } : {}), ...(row.path ? { path: row.path } : {}) };
}

function live(row: StoredClaim, now: number): boolean {
  return row.state === 'live' && now < row.leaseUntil;
}

/** The same canonical repo-relative form `claimKeysOverlap` compares under —
 * `.`/empty segments dropped so `a/./b` and `a//b` scope like `a/b`. */
function normPath(path: string): string {
  return canonClaimPath(path);
}

function pathsOverlap(teamPath: string, glob: string): boolean {
  const left = normPath(teamPath);
  const right = normPath(glob);
  // A team path canonicalizing to nothing is the repo root: claimsOverlap's
  // `pa === ''` rule scopes it across the whole repo, so it overlaps every
  // path glob — returning false here let a live team lease on `.`/`/` slip
  // past every `path:` conflict.
  if (!left) return true;
  // A bus glob canonicalizing to nothing names only the root entry `.`,
  // which no concrete team prefix covers.
  if (!right) return false;
  // `..` segments cannot be resolved against the bus side — claim keys
  // reject them — so coverage is unprovable; err toward a conflict, never
  // a miss.
  if (left.split('/').includes('..') || right.split('/').includes('..')) return true;
  // `globMatches` wildcards are `*`/`?` only — `[`, `{` and friends are
  // literal characters, so a team path like `src/[id]` is still a concrete
  // prefix claim and must keep its `/**` subtree coverage below. With no
  // wildcards on either side the bus glob names exactly one path — the same
  // exact-glob rule `claimKeysOverlap` applies between two bus claims — so
  // the pair overlaps only when that literal path is the team path itself
  // or beneath it. A team path strictly deeper than the bus literal guards
  // a subtree the bus claim never reaches (two bus claims on `src/core` and
  // `src/core/agents/x` never conflict either), so it is disjoint, not a
  // conflict.
  const wild = (value: string) => /[*?]/.test(value);
  if (!wild(left) && !wild(right)) return left === right || right.startsWith(`${left}/`);
  const sampleRepo = 'o/n';
  const leftKey = `path:${sampleRepo}:${left}`;
  const rightKey = `path:${sampleRepo}:${right}`;
  // A team path claim keys cannot express — control characters or a glob
  // over the 256-char bound — has unprovable coverage: err toward conflict.
  if (!parseClaimKey(leftKey)) return true;
  // A team path is a prefix claim — `claimsOverlap` covers the path itself
  // and everything beneath it — whether or not it carries `*`/`?` filename
  // characters. The pair overlaps when the bus glob matches the bare path
  // or any path under it, so the subtree joins the intersection as
  // `left/**`. Checking only the bare globs let a bus glob covering the
  // subtree slip past a live team claim.
  return claimKeysOverlap(leftKey, rightKey) || claimKeysOverlap(`${leftKey}/**`, rightKey);
}

function teamHitsKey(target: ClaimTarget, key: string): boolean {
  const parsed = parseClaimKey(key);
  if (!parsed || parsed.kind === 'queue') return false;
  if (parsed.repo !== target.repo.toLowerCase()) return false;
  if (!target.path) return parsed.kind === 'repo' || parsed.kind === 'path' || parsed.kind === 'pr';
  if (parsed.kind === 'repo') return true;
  if (parsed.kind === 'path') return pathsOverlap(target.path, parsed.glob);
  return false;
}

/**
 * Team-vs-team overlap under the same scope rule the table applies
 * team-vs-bus. A team path is a prefix claim that also reads `*`/`?` as glob
 * wildcards — the reading `pathsOverlap` gives the team side against bus
 * `path:` globs — so `src/*` conflicts with `src/foo/bar` exactly as it
 * conflicts with `path:<repo>:src/foo/bar`. The literal prefix check runs
 * first: it is the deterministic answer for wildcard-free paths and for
 * prefix-related spellings, and its verdict is kept verbatim. Only when it
 * clears and a wildcard remains does the glob scope check run — each side's
 * scope is its glob matches plus each match's subtree, `path:<repo>:<path>`
 * and `path:<repo>:<path>/**` under a sample repo, so the pair conflicts
 * when any of the four glob intersections is non-empty. `..` segments make
 * claim keys unparseable — coverage is unprovable — and an unparseable scope
 * errs toward conflict, never toward a miss.
 */
export function teamTargetsOverlap(a: ClaimTarget, b: ClaimTarget): boolean {
  if (a.repo.toLowerCase() !== b.repo.toLowerCase()) return false;
  if (a.branch && b.branch && a.branch !== b.branch) return false;
  if (!a.path || !b.path) return true;
  const pa = normPath(a.path);
  const pb = normPath(b.path);
  if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`) || pa === '' || pb === '') return true;
  // `..` segments make claim keys unparseable — coverage is unprovable — so
  // the pair errs toward conflict before the wildcard-free fast path can
  // call it disjoint, the same order `pathsOverlap` applies team-vs-bus.
  if (pa.split('/').includes('..') || pb.split('/').includes('..')) return true;
  if (!/[*?]/.test(pa) && !/[*?]/.test(pb)) return false;
  const sampleRepo = 'o/n';
  const ka = `path:${sampleRepo}:${pa}`;
  const kb = `path:${sampleRepo}:${pb}`;
  if (!parseClaimKey(ka) || !parseClaimKey(kb)) return true;
  return claimKeysOverlap(ka, kb) ||
    claimKeysOverlap(ka, `${kb}/**`) ||
    claimKeysOverlap(`${ka}/**`, kb) ||
    claimKeysOverlap(`${ka}/**`, `${kb}/**`);
}

function overlapRows(a: OverlapRow, b: OverlapRow): boolean {
  if (!a.live || !b.live) return false;
  if (a.origin === 'team' && b.origin === 'team') {
    const left = teamTargetOf(a);
    const right = teamTargetOf(b);
    return Boolean(left && right && teamTargetsOverlap(left, right));
  }
  if (a.origin === 'team') {
    const target = teamTargetOf(a);
    return Boolean(target && (teamHitsKey(target, b.key) || a.key === b.key));
  }
  if (b.origin === 'team') {
    const target = teamTargetOf(b);
    return Boolean(target && (teamHitsKey(target, a.key) || a.key === b.key));
  }
  return a.key === b.key || claimKeysOverlap(a.key, b.key);
}

function overlaps(a: StoredClaim, b: StoredClaim, now: number): boolean {
  const shape = (row: StoredClaim): OverlapRow => ({
    origin: row.origin, key: row.key, repo: row.repo, branch: row.branch, path: row.path,
    live: live(row, now),
  });
  return overlapRows(shape(a), shape(b));
}

function validLease(origin: CoordinationOrigin, leaseMs: number): boolean {
  const max = origin === 'team' || origin === 'board' ? TEAM_MAX_LEASE_MS : RESOURCE_MAX_LEASE_MS;
  return integer(leaseMs) && leaseMs >= 1 && leaseMs <= max;
}

function validAcquire(input: CoordinationAcquire, now: number): boolean {
  if (!COORDINATION_ORIGINS.includes(input.origin)) return false;
  if (!LABEL.test(input.key) || !LABEL.test(input.owner) || !LABEL.test(input.sourceId)) return false;
  if (!validLease(input.origin, input.leaseMs) || !integer(input.leaseUntil) || input.leaseUntil <= now) return false;
  if (input.leaseUntil - now > input.leaseMs) return false;
  if (input.origin === 'resource' || input.origin === 'message') return parseClaimKey(input.key) !== undefined;
  if (input.origin === 'team') {
    return Boolean(input.teamTarget && /^[\w.-]+\/[\w.-]+$/.test(input.teamTarget.repo) && input.key.startsWith('team:'));
  }
  return input.key.startsWith('board:') || parseClaimKey(input.key)?.kind === 'queue';
}

function tokensMatch(stored: string, presented: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(stored) || !/^[a-f0-9]{64}$/.test(presented)) return false;
  return timingSafeEqual(Buffer.from(stored), Buffer.from(presented));
}

type TokenAddressed =
  | { status: 'ok'; row: StoredClaim; index: number }
  | { status: 'lost' | 'expired' | 'mismatched-token' };

/**
 * Resolve the one live row a fencing token names among the claims sharing an
 * origin and key. The same owner may hold several live rows on one key — the
 * team-claim exemption in acquireCoordination admits them — so store order
 * cannot pick the lease: only the token can. The token selects the row before
 * liveness in every case, so a presented token no live-state row holds
 * answers 'mismatched-token' whether the rows it might have named are live or
 * lapsed — the verdict never depends on how many same-key rows the store
 * keeps, and a wrong token learns nothing about any row's lease state. A
 * token that does select a row answers 'expired' when that row's lease has
 * lapsed, 'ok' while it is live.
 */
function claimForToken(data: StoreFile, origin: CoordinationOrigin, key: string, token: string, now: number): TokenAddressed {
  const candidates = data.claims
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.origin === origin && item.key === key && item.state === 'live');
  if (candidates.length === 0) return { status: 'lost' };
  const held = candidates.find(({ item }) => tokensMatch(item.token, token));
  if (!held) return { status: 'mismatched-token' };
  const row = held.item;
  if (!live(row, now)) return { status: 'expired' };
  return { status: 'ok', row, index: held.index };
}

function privateDirectory(path: string, anchor: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) ||
    !assurePrivateStoragePath(path, 'directory', 'inspect-existing', { anchorPath: anchor }).ok) {
    throw new Error('Unavailable');
  }
}

function directoryFor(root: string): string {
  if (!isAbsolute(root) || root.includes('\0')) throw new Error('Unavailable');
  ensurePrivateDirectory(root);
  const directory = join(root, 'coordination');
  try {
    mkdirSync(directory, { mode: 0o700 });
    // Windows mkdir inherits a DACL; mode 0700 alone does not make it private.
    // Secure only a directory we created. Existing paths remain inspection-only.
    if (!assurePrivateStoragePath(directory, 'directory', 'secure-created', { anchorPath: root }).ok) {
      throw new Error('Unavailable');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  privateDirectory(directory, root);
  return directory;
}

function claimOk(row: unknown): row is StoredClaim {
  if (!row || typeof row !== 'object') return false;
  const value = row as StoredClaim;
  return COORDINATION_ORIGINS.includes(value.origin) &&
    (['live', 'released', 'completed'] as const).includes(value.state) &&
    LABEL.test(value.key) && LABEL.test(value.owner) && /^[a-f0-9]{64}$/.test(value.token) &&
    LABEL.test(value.sourceId) && validLease(value.origin, value.leaseMs) && integer(value.leaseUntil) &&
    (value.repo === null || typeof value.repo === 'string') &&
    (value.branch === null || typeof value.branch === 'string') &&
    (value.path === null || typeof value.path === 'string') &&
    (value.started === undefined || value.started === null || (typeof value.started === 'string' && Number.isFinite(Date.parse(value.started))));
}

function statusOk(row: unknown): row is StoredStatus {
  if (!row || typeof row !== 'object') return false;
  const value = row as StoredStatus;
  return LABEL.test(value.jobId) && LABEL.test(value.owner) && LABEL.test(value.provider) &&
    /^[\w.-]+\/[\w.-]+$/.test(value.repo) && Array.isArray(value.claimKeys) && value.claimKeys.length <= 16 &&
    value.claimKeys.every(key => typeof key === 'string' && parseClaimKey(key) !== undefined) &&
    (WORK_STATUSES as readonly string[]).includes(value.status) && integer(value.updatedAt);
}

function readStore(root: string): { directory: string; file: string; data: StoreFile } {
  const directory = directoryFor(root);
  const file = join(directory, 'claims.json');
  let data = empty();
  try { lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { directory, file, data };
    throw error;
  }
  const read = readStableRegularFile(file, { anchorPath: root, maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
  if (!read.ok) throw new Error('Unavailable');
  const parsed = JSON.parse(read.text) as StoreFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.claims) || !Array.isArray(parsed.statuses) ||
    parsed.claims.length > COORDINATION_MAX_ROWS || parsed.statuses.length > COORDINATION_MAX_ROWS ||
    parsed.claims.some(row => !claimOk(row)) || parsed.statuses.some(row => !statusOk(row))) {
    throw new Error('Unavailable');
  }
  data = parsed;
  return { directory, file, data };
}

/**
 * Trim the statuses registry to its own share of the store. Newest
 * `updatedAt` wins, with store position breaking ties so later-appended rows
 * survive same-millisecond writes, and a row is kept only while both the
 * dedicated row cap and the byte share the serialized claims leave have
 * room, so statuses yield to live claims under either pressure. Survivors
 * keep their original store order. Runs only on the over-cap/over-byte
 * path, never on a healthy write.
 */
function boundStatuses(data: StoreFile): void {
  const rows = data.statuses;
  if (rows.length === 0) return;
  const claimsBytes = Buffer.byteLength(JSON.stringify({ version: 1, claims: data.claims, statuses: [] }));
  const budget = MAX_BYTES - claimsBytes;
  const kept = new Set<StoredStatus>();
  let bytes = 0;
  // Newest updatedAt first; a store-position tiebreak keeps later-appended rows
  // ahead of earlier ones when timestamps tie, so same-millisecond writes
  // still evict oldest-first.
  const ordered = rows.map((row, index) => ({ row, index }))
    .sort((a, b) => b.row.updatedAt - a.row.updatedAt || b.index - a.index);
  for (const { row } of ordered) {
    if (kept.size >= COORDINATION_STATUS_MAX_ROWS) break;
    const cost = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + cost > budget) continue;
    kept.add(row);
    bytes += cost;
  }
  data.statuses = rows.filter(row => kept.has(row));
}

function persist(root: string, directory: string, file: string, data: StoreFile, now: number): void {
  data.claims = data.claims.filter(row => live(row, now));
  let json = JSON.stringify(data);
  if (data.statuses.length > COORDINATION_STATUS_MAX_ROWS || Buffer.byteLength(json) > MAX_BYTES) {
    boundStatuses(data);
    json = JSON.stringify(data);
  }
  if (data.claims.length > COORDINATION_MAX_ROWS || data.statuses.length > COORDINATION_MAX_ROWS ||
    Buffer.byteLength(json) > MAX_BYTES) throw new Error('Full');
  const pending = join(directory, '.pending');
  writePrivateFileAtomically(pending, file, json, { anchorPath: root, label: 'Coordination claims' });
}

function withStore<T>(root: string | undefined, now: number, work: (data: StoreFile) => T): T | CoordinationResult {
  const resolved = coordinationRoot(root);
  let lock: ReturnType<typeof acquireLocalStoreLockWithOutcome> | undefined;
  try {
    const opened = readStore(resolved);
    lock = acquireLocalStoreLockWithOutcome(join(opened.directory, 'writer.lock'), coordinationLockWaitMs(), { anchorPath: resolved, exactPrivateStorage: true });
    if (lock.state !== 'acquired') return { status: lock.state === 'contended' ? 'unavailable' : 'unavailable' };
    const fresh = readStore(resolved);
    const result = work(fresh.data);
    persist(resolved, fresh.directory, fresh.file, fresh.data, now);
    return result;
  } catch (error) {
    if (error instanceof Error && error.message === 'Full') return { status: 'full' };
    return { status: 'unavailable' };
  } finally {
    if (lock?.state === 'acquired') releaseLocalStoreLock(lock.lock);
  }
}

function view(row: StoredClaim, now: number): CoordinationView {
  return {
    origin: row.origin, key: row.key, owner: row.owner, leaseUntil: row.leaseUntil, sourceId: row.sourceId,
    live: live(row, now), repo: row.repo, branch: row.branch, path: row.path,
    started: typeof row.started === 'string' ? row.started : null,
  };
}

function peekStore(root: string): StoreFile | 'missing' {
  const file = join(root, 'coordination', 'claims.json');
  try { lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  const read = readStableRegularFile(file, { anchorPath: root, maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
  if (!read.ok) throw new Error('Unavailable');
  const parsed = JSON.parse(read.text) as StoreFile;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.claims) || !Array.isArray(parsed.statuses) ||
    parsed.claims.length > COORDINATION_MAX_ROWS || parsed.statuses.length > COORDINATION_MAX_ROWS ||
    parsed.claims.some(row => !claimOk(row)) || parsed.statuses.some(row => !statusOk(row))) {
    throw new Error('Unavailable');
  }
  return parsed;
}

export function listCoordination(root?: string, now = Date.now()): {
  source: 'missing' | 'available' | 'unavailable';
  claims: CoordinationView[];
  statuses: WorkStatusView[];
} {
  try {
    const peeked = peekStore(coordinationRoot(root));
    if (peeked === 'missing') return { source: 'missing', claims: [], statuses: [] };
    return {
      source: 'available',
      claims: peeked.claims.map(row => view(row, now)),
      statuses: peeked.statuses.map(row => ({ ...row, claimKeys: [...row.claimKeys] })),
    };
  } catch {
    return { source: 'unavailable', claims: [], statuses: [] };
  }
}

/**
 * Read-only: would acquiring `key` conflict with this coordination row? Applies
 * the same overlap rule acquireCoordination uses, including team targets, over
 * already-listed rows. `row.live` is the view's own lease state; queue
 * observations are never live and never block. Claim tokens never leave the store.
 */
export function coordinationRowBlocks(row: CoordinationView, key: string): boolean {
  return overlapRows(
    { origin: row.origin, key: row.key, repo: row.repo, branch: row.branch, path: row.path, live: row.live },
    { origin: 'resource', key, repo: null, branch: null, path: null, live: true });
}

export function coordinationSummary(root?: string, now = Date.now()): {
  source: 'missing' | 'available' | 'unavailable';
  liveClaims: number | null;
  statuses: number | null;
} {
  const listed = listCoordination(root, now);
  if (listed.source !== 'available') return { source: listed.source, liveClaims: null, statuses: null };
  return { source: 'available', liveClaims: listed.claims.filter(row => row.live).length, statuses: listed.statuses.length };
}

/** Read-only queue prompt paths, shown beside leases. They are not leases. */
export function observeQueuedPaths(claims: ReadonlyMap<string, readonly string[]>, repo = 'local/queue'): CoordinationView[] {
  const rows: CoordinationView[] = [];
  for (const [path, jobs] of claims) {
    const key = `path:${repo}:${normPath(path)}`;
    if (!parseClaimKey(key)) continue;
    rows.push({
      origin: 'queue', key, owner: jobs.join(','), leaseUntil: 0, sourceId: `queued:${normPath(path)}`,
      live: false, repo, branch: null, path: normPath(path), started: null,
    });
  }
  return rows;
}

export function claimBoard(input: { root?: string; queued?: ReadonlyMap<string, readonly string[]>; repo?: string; now?: number } = {}): {
  source: 'missing' | 'available' | 'unavailable';
  claims: CoordinationView[];
  observations: CoordinationView[];
  statuses: WorkStatusView[];
} {
  const listed = listCoordination(input.root, input.now);
  return {
    source: listed.source,
    claims: listed.claims.filter(row => row.live),
    observations: input.queued ? observeQueuedPaths(input.queued, input.repo) : [],
    statuses: listed.statuses,
  };
}

export function acquireCoordination(input: CoordinationAcquire): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!validAcquire(input, now)) return { status: 'invalid' };
  const target = input.teamTarget;
  const drafted: StoredClaim = {
    origin: input.origin, key: input.key, owner: input.owner, token: randomBytes(32).toString('hex'),
    leaseMs: input.leaseMs, leaseUntil: input.leaseUntil, state: 'live', sourceId: input.sourceId,
    repo: target?.repo ?? null, branch: target?.branch ?? null, path: target?.path ?? null,
    started: input.started ?? null,
  };
  const outcome = withStore(input.root, now, data => {
    // A team lease is the soft coordination class: the same owner's other
    // claims never block it and it never blocks the same owner's claims.
    // The exemption must see the team row on either side — scoping it to
    // `drafted.origin === 'team'` alone made the pair's outcome depend on
    // which claim landed first, so a resource claim was refused by a live
    // team lease its own owner held while the reverse order acquired both.
    const conflict = data.claims.find(row => overlaps(row, drafted, now) &&
      !(row.origin === drafted.origin && row.sourceId === drafted.sourceId) &&
      !(row.owner === drafted.owner && (drafted.origin === 'team' || row.origin === 'team')));
    if (conflict) return { status: 'conflict' as const, holder: { owner: conflict.owner, key: conflict.key, leaseUntil: conflict.leaseUntil } };
    const index = data.claims.findIndex(row => row.origin === drafted.origin && row.sourceId === drafted.sourceId);
    const held = index >= 0 ? data.claims[index] : undefined;
    // A source id names one operation, so only its owner may retry it into a new
    // row; the same id presented by a different owner is a conflict, never a
    // silent takeover that kills the holder's fencing token. Board leases are
    // entity upserts — a task handoff deliberately moves itemId to a new owner —
    // so that origin keeps last-writer-wins. An expired row is dead weight either
    // way and stays replaceable, as the seat-handoff fencing tests rely on.
    if (held && drafted.origin !== 'board' && held.owner !== drafted.owner && live(held, now)) {
      return { status: 'conflict' as const, holder: { owner: held.owner, key: held.key, leaseUntil: held.leaseUntil } };
    }
    if (index >= 0) data.claims[index] = drafted;
    else data.claims.push(drafted);
    return { status: 'acquired' as const, token: drafted.token, leaseUntil: drafted.leaseUntil };
  });
  return outcome as CoordinationResult;
}

/**
 * Renew one live lease addressed by claim key and fencing token. `origin`
 * names the claim class the caller owns — the row lookup never crosses it,
 * so a v2 `resource` verb aimed at a `queue:` key held by a `message` claim
 * or a `board` lease answers `lost` instead of mutating a row whose owning
 * journal would drift out of agreement.
 */
export function renewCoordination(input: {
  root?: string; origin: CoordinationOrigin; key: string; token: string; leaseUntil: number; now?: number;
}): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!LABEL.test(input.key) || !integer(input.leaseUntil) || input.leaseUntil <= now) return { status: 'invalid' };
  const outcome = withStore(input.root, now, data => {
    const held = claimForToken(data, input.origin, input.key, input.token, now);
    if (held.status !== 'ok') return { status: held.status };
    const row = held.row;
    if (input.leaseUntil - now > row.leaseMs) return { status: 'invalid' as const };
    row.leaseUntil = input.leaseUntil;
    return { status: 'renewed' as const, leaseUntil: row.leaseUntil };
  });
  return outcome as CoordinationResult;
}

/**
 * Settle one live lease addressed by claim key and fencing token. `origin`
 * scopes the row lookup to the caller's own claim class — the same rule
 * `renewCoordination` applies — so settling a `queue:` key never splices a
 * `message` journal partner or a `board` lease the caller does not own.
 */
export function settleCoordination(input: {
  root?: string; origin: CoordinationOrigin; key: string; token: string; outcome: 'released' | 'completed'; now?: number;
}): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!LABEL.test(input.key) || (input.outcome !== 'released' && input.outcome !== 'completed')) return { status: 'invalid' };
  const outcome = withStore(input.root, now, data => {
    const held = claimForToken(data, input.origin, input.key, input.token, now);
    if (held.status !== 'ok') return { status: held.status };
    data.claims.splice(held.index, 1);
    return { status: input.outcome };
  });
  return outcome as CoordinationResult;
}

export function releaseCoordinationBySource(input: {
  root?: string; origin: CoordinationOrigin; sourceId: string; owner: string; leaseUntil?: number; now?: number;
}): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!LABEL.test(input.sourceId) || !LABEL.test(input.owner) ||
    (input.leaseUntil !== undefined && !integer(input.leaseUntil))) return { status: 'invalid' };
  const outcome = withStore(input.root, now, data => {
    const index = data.claims.findIndex(row => row.origin === input.origin && row.sourceId === input.sourceId);
    const row = index >= 0 ? data.claims[index] : undefined;
    if (!row) return { status: 'lost' as const };
    if (row.owner !== input.owner || (input.leaseUntil !== undefined && row.leaseUntil !== input.leaseUntil)) {
      return { status: 'stale' as const };
    }
    if (!live(row, now)) return { status: 'expired' as const };
    data.claims.splice(index, 1);
    return { status: 'released' as const };
  });
  return outcome as CoordinationResult;
}

export function boardClaimKey(itemId: string): string {
  const queue = `queue:${itemId}`;
  return parseClaimKey(queue) ? queue : `board:${itemId}`;
}

export function upsertBoardLease(input: {
  root?: string; sourceId: string; owner: string; leaseUntil: number; now?: number;
}): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!LABEL.test(input.sourceId) || !LABEL.test(input.owner) || !integer(input.leaseUntil) || input.leaseUntil <= now) {
    return { status: 'invalid' };
  }
  const leaseMs = Math.min(TEAM_MAX_LEASE_MS, input.leaseUntil - now);
  return acquireCoordination({
    root: input.root, origin: 'board', key: boardClaimKey(input.sourceId), owner: input.owner,
    leaseMs, leaseUntil: now + leaseMs, sourceId: input.sourceId, now,
  });
}

export function clearBoardLease(sourceId: string, owner: string, root?: string, now = Date.now()): CoordinationResult {
  const result = releaseCoordinationBySource({ root, origin: 'board', sourceId, owner, now });
  return result.status === 'lost' ? { status: 'released' } : result;
}

/**
 * Drop one live lease when the caller is the owner. A different holder is a
 * conflict. The token stays in the store. `origin` scopes the lookup to the
 * caller's own claim class, so an owner label that also names a `message` or
 * `board` row's holder can never splice a lease whose owning journal would
 * drift out of agreement.
 */
export function releaseLiveClaimByOwner(input: { root?: string; origin: CoordinationOrigin; key: string; owner: string; now?: number }): CoordinationResult {
  const now = input.now ?? Date.now();
  if (!LABEL.test(input.key) || !LABEL.test(input.owner)) return { status: 'invalid' };
  const outcome = withStore(input.root, now, data => {
    const index = data.claims.findIndex(row => row.origin === input.origin && row.key === input.key && live(row, now));
    const row = index >= 0 ? data.claims[index] : undefined;
    if (!row) return { status: 'lost' as const };
    if (row.owner !== input.owner) {
      return { status: 'conflict' as const, holder: { owner: row.owner, key: row.key, leaseUntil: row.leaseUntil } };
    }
    data.claims.splice(index, 1);
    return { status: 'released' as const };
  });
  return outcome as CoordinationResult;
}

export function setWorkStatus(input: {
  root?: string; jobId: string; owner: string; provider: string; repo: string;
  claimKeys: string[]; status: string; updatedAt?: number;
}): CoordinationResult {
  const now = input.updatedAt ?? Date.now();
  const row: StoredStatus = {
    jobId: input.jobId, owner: input.owner, provider: input.provider, repo: input.repo,
    claimKeys: input.claimKeys, status: input.status, updatedAt: now,
  };
  if (!statusOk(row)) return { status: 'invalid' };
  const outcome = withStore(input.root, now, data => {
    const index = data.statuses.findIndex(item => item.jobId === row.jobId);
    if (index >= 0) data.statuses[index] = row;
    else data.statuses.push(row);
    return { status: 'acquired' as const };
  });
  return outcome as CoordinationResult;
}

export function teamClaimKey(target: ClaimTarget): string {
  return `team:${target.repo.toLowerCase()}:${target.branch ?? ''}:${target.path ?? ''}`;
}
