/** Host-only advisory coordination. A lease never authorizes execution or spawns work. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { acquireLocalStoreLock, ownsLocalStoreLock, releaseLocalStoreLock } from './local-store-lock.js';
import { scrubSecrets } from '../util/scrub.js';
import { fsyncDirectory } from '../util/durability.js';
import { assurePrivateStoragePath, type PrivateStorageMode } from '../util/private-storage.js';
import { reapExpiredClaims } from './claim-lease-reap.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 20_000;
export const FLEET_CLAIM_TTL_MS = 60 * 60_000;
const MAX_TTL_MS = 7 * 24 * FLEET_CLAIM_TTL_MS;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
export interface FleetCoordinationOptions {
  path?: string;
  now?: number;
  reap?: boolean;
  /** Include retained, published return history only with reap:false. Compaction may remove it. */
  includeExpiredReturns?: boolean;
}
export interface FleetClaim { id: string; repo: string; task: string; agent: string; claimedAt: number; expiresAt: number }
export interface FleetMessage { id: string; from: string; to: string; body: string; at: number; expiresAt: number }
export interface FleetAssignment { id: string; repo: string; task: string; to: string; at: number; expiresAt: number; executionAuthorized: false }
export interface FleetBoard {
  schema: 'fleet.coordination.v1'; state: 'known' | 'unknown'; claims: FleetClaim[];
  messages: FleetMessage[]; proposals: FleetAssignment[]; expiredClaims: number | null;
}
interface OwnedClaim extends FleetClaim { leaseHash: string }
type Event =
  | { version: 1; kind: 'claim' | 'handoff'; at: number; claim: OwnedClaim }
  | { version: 1; kind: 'release' | 'reap'; at: number; id: string }
  | { version: 1; kind: 'reap'; at: number; id: string; owner: string; state: 'RELEASED'; reason: 'lease-expired' }
  | { version: 1; kind: 'return'; at: number; id: string; agent: string; leaseHash: string; message: FleetMessage; claim?: OwnedClaim }
  | { version: 1; kind: 'post'; at: number; message: FleetMessage }
  | { version: 1; kind: 'assign'; at: number; proposal: FleetAssignment };
interface State {
  claims: Map<string, OwnedClaim>; messages: FleetMessage[]; proposals: FleetAssignment[];
  /** Original ownership retained only until expiry or a successor claims the work. */
  returnClaims: Map<string, OwnedClaim>;
  /** Latest durable result intent, including posted receipts; keyed by claim id. */
  pendingReturns: Map<string, Event & { kind: 'return' }>;
}
export type FleetCoordinationResult<T> = { ok: true; value: T } | { ok: false; error: 'invalid-input' | 'unavailable' | 'duplicate' | 'not-owner' | 'not-found' };
export function fleetCoordinationPath(): string {
  return resolve(process.env['PHANTOM_FLEET_LEDGER_PATH'] ?? join(process.env['ASHLR_HOME'] ?? join(homedir(), '.ashlr'), 'fleet', 'coordination.jsonl'));
}
function hash(lease: string): string { return createHash('sha256').update(lease).digest('hex'); }
function text(value: unknown, max = 1000): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}
function ident(value: unknown): value is string { return typeof value === 'string' && ID.test(value); }
function timestamp(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function exact(value: Record<string, unknown>, keys: string[]): boolean { return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)); }
function claimShape(value: unknown): value is OwnedClaim {
  return object(value) && exact(value, ['id', 'repo', 'task', 'agent', 'claimedAt', 'expiresAt', 'leaseHash']) && ident(value.id)
    && typeof value.repo === 'string' && REPO.test(value.repo) && text(value.task) && ident(value.agent)
    && timestamp(value.claimedAt) && timestamp(value.expiresAt) && value.expiresAt > value.claimedAt
    && typeof value.leaseHash === 'string' && /^[a-f0-9]{64}$/.test(value.leaseHash);
}
function messageShape(value: unknown): value is FleetMessage {
  return object(value) && exact(value, ['id', 'from', 'to', 'body', 'at', 'expiresAt']) && ident(value.id) && ident(value.from)
    && ident(value.to) && text(value.body, 4000) && timestamp(value.at) && timestamp(value.expiresAt) && value.expiresAt > value.at;
}
function assignmentShape(value: unknown): value is FleetAssignment {
  return object(value) && exact(value, ['id', 'repo', 'task', 'to', 'at', 'expiresAt', 'executionAuthorized']) && ident(value.id)
    && typeof value.repo === 'string' && REPO.test(value.repo) && text(value.task) && ident(value.to)
    && timestamp(value.at) && timestamp(value.expiresAt) && value.expiresAt > value.at && value.executionAuthorized === false;
}
function parseEvent(value: unknown): Event {
  if (!object(value) || value.version !== 1 || !timestamp(value.at)) throw new Error('Invalid ledger');
  if ((value.kind === 'claim' || value.kind === 'handoff') && exact(value, ['version', 'kind', 'at', 'claim']) && claimShape(value.claim)) return value as unknown as Event;
  if ((value.kind === 'release' || value.kind === 'reap') && exact(value, ['version', 'kind', 'at', 'id']) && ident(value.id)) return value as unknown as Event;
  if (value.kind === 'reap' && exact(value, ['version', 'kind', 'at', 'id', 'owner', 'state', 'reason'])
    && ident(value.id) && ident(value.owner) && value.state === 'RELEASED' && value.reason === 'lease-expired') return value as unknown as Event;
  if (value.kind === 'return' && exact(value, ['version', 'kind', 'at', 'id', 'agent', 'leaseHash', 'message', ...(value.claim === undefined ? [] : ['claim'])])
    && ident(value.id) && ident(value.agent) && typeof value.leaseHash === 'string' && /^[a-f0-9]{64}$/.test(value.leaseHash)
    && messageShape(value.message) && (value.claim === undefined || (claimShape(value.claim)
      && value.claim.id === value.id && value.claim.agent === value.agent && value.claim.leaseHash === value.leaseHash))) return value as unknown as Event;
  if (value.kind === 'post' && exact(value, ['version', 'kind', 'at', 'message']) && messageShape(value.message)) return value as unknown as Event;
  if (value.kind === 'assign' && exact(value, ['version', 'kind', 'at', 'proposal']) && assignmentShape(value.proposal)) return value as unknown as Event;
  throw new Error('Invalid ledger');
}
function privateFile(fd: number, path: string, windowsMode: PrivateStorageMode): Stats {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error('Unsafe ledger');
  // Windows reports mode 0o666 for every ordinary file, so the POSIX group/other
  // mask cannot tell a private ledger from a public one. Keep that mask on
  // POSIX. On Windows the private-storage ACL helper is the privacy check:
  // secure-created applies the DACL when this process creates the file, and
  // inspect-existing requires that same DACL on every later open.
  if (process.platform === 'win32') {
    // An empty file holds no ledger bytes, so a reader does not need its DACL.
    // A writer must not append to that inode: a handle opened before the
    // private DACL keeps its original access.
    if (stat.size === 0 && windowsMode === 'inspect-existing') return stat;
    const absolute = resolve(path);
    if (!assurePrivateStoragePath(absolute, 'file', windowsMode, { anchorPath: dirname(absolute) }).ok) throw new Error('Unsafe ledger');
    return fstatSync(fd);
  }
  if ((typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0) throw new Error('Unsafe ledger');
  return stat;
}
function readEvents(path: string, allowMissing = false): { events: Event[]; stat: Stats | null } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = privateFile(fd, path, 'inspect-existing');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!n) throw new Error('Short ledger'); offset += n; }
    const after = privateFile(fd, path, 'inspect-existing');
    const named = lstatSync(path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || named.ino !== before.ino || named.dev !== before.dev || named.isSymbolicLink()) throw new Error('Changing ledger');
    const raw = bytes.toString('utf8');
    if (raw && !raw.endsWith('\n')) throw new Error('Torn ledger');
    const lines = raw ? raw.slice(0, -1).split('\n') : [];
    if (lines.length > MAX_ROWS) throw new Error('Ledger limit');
    return { events: lines.map(line => parseEvent(JSON.parse(line))), stat: before };
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], stat: null };
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
function replay(events: Event[]): State {
  const state: State = { claims: new Map(), messages: [], proposals: [], pendingReturns: new Map(), returnClaims: new Map() };
  for (const event of events) {
    if (event.kind === 'claim' || event.kind === 'handoff') {
      for (const [id, original] of state.returnClaims) {
        if (workKey(original.repo, original.task) === workKey(event.claim.repo, event.claim.task)) state.returnClaims.delete(id);
      }
      state.claims.set(event.claim.id, event.claim);
    }
    else if (event.kind === 'release' || event.kind === 'reap') state.claims.delete(event.id);
    else if (event.kind === 'return') {
      const original = event.claim ?? state.claims.get(event.id);
      if (original) state.returnClaims.set(event.id, original);
      state.claims.delete(event.id); state.pendingReturns.set(event.id, event);
    }
    else if (event.kind === 'post') state.messages.push(event.message);
    else if (event.kind === 'assign') state.proposals.push(event.proposal);
  }
  return state;
}
function stateEvents(state: State): Event[] {
  return [
    ...[...state.claims.values()].map((claim): Event => ({ version: 1, kind: 'claim', at: claim.claimedAt, claim })),
    ...[...state.pendingReturns.values()].map(pending => {
      // Keep the owner proof after posting and compaction. A superseding claim
      // removes correction authority without erasing the old receipt.
      const { claim: _claim, ...intent } = pending;
      const claim = state.returnClaims.get(pending.id);
      return { ...intent, ...(claim ? { claim } : {}) };
    }),
    ...state.messages.map((message): Event => ({ version: 1, kind: 'post', at: message.at, message })),
    ...state.proposals.map((proposal): Event => ({ version: 1, kind: 'assign', at: proposal.at, proposal })),
  ];
}
function encodeEvents(events: Event[]): Buffer {
  return Buffer.from(events.map(event => JSON.stringify(event) + '\n').join(''));
}
function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('Short ledger write');
    offset += written;
  }
}
function requireUnchangedLedger(path: string, expected: Stats): void {
  const named = lstatSync(path);
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1 || named.dev !== expected.dev || named.ino !== expected.ino
    || named.size !== expected.size || named.mtimeMs !== expected.mtimeMs || named.mode !== expected.mode || named.uid !== expected.uid) throw new Error('Changing ledger');
}
/** Replace only validated history, under the same lock used by every appender. */
function compactLedger(path: string, expected: Stats, events: Event[], lock: NonNullable<ReturnType<typeof acquireLocalStoreLock>>): void {
  const bytes = encodeEvents(events);
  if (events.length > MAX_ROWS || bytes.length > MAX_BYTES) throw new Error('Live ledger limit');
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    created = true;
    const opened = privateFile(fd, temporary, 'secure-created');
    writeAll(fd, bytes);
    fsyncSync(fd);
    const named = lstatSync(temporary);
    if (named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino || privateFile(fd, temporary, 'inspect-existing').size !== bytes.length) throw new Error('Changing compacted ledger');
    closeSync(fd); fd = undefined;
    requireUnchangedLedger(path, expected);
    if (!ownsLocalStoreLock(lock)) throw new Error('Lost ledger lock');
    renameSync(temporary, path);
    created = false;
    fsyncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (created) unlinkSync(temporary);
  }
}
function cleanClaim(claim: OwnedClaim): FleetClaim {
  return { id: scrubSecrets(claim.id), repo: scrubSecrets(claim.repo), task: scrubSecrets(claim.task), agent: scrubSecrets(claim.agent), claimedAt: claim.claimedAt, expiresAt: claim.expiresAt };
}
/** Keep journal receipt identities distinct while exposing one current result
 * under the existing claim identity used by return projections and notices. */
function boardMessages(state: State, now: number, includeExpiredReturns = false): FleetMessage[] {
  const posted = new Set(state.messages.map(m => m.id));
  const latest = new Map([...state.pendingReturns.keys()].map(id => [`return-${id}`, '']));
  // If the newest intent is unposted, retain the last published correction.
  for (const message of state.messages) {
    const base = latest.has(message.id) ? message.id : message.id.slice(0, message.id.lastIndexOf('.'));
    if (latest.has(base)) latest.set(base, message.id);
  }
  for (const pending of state.pendingReturns.values()) {
    if (posted.has(pending.message.id)) latest.set(`return-${pending.id}`, pending.message.id);
  }
  return state.messages.flatMap(m => {
    const base = latest.has(m.id) ? m.id : m.id.slice(0, m.id.lastIndexOf('.'));
    const selected = latest.get(base);
    if (selected && selected !== m.id) return [];
    // History is evidence, never a live message. Require the durable return
    // intent and its selected published receipt; a return-like id alone is insufficient.
    if (m.expiresAt <= now && !(includeExpiredReturns && selected === m.id)) return [];
    return [{ ...m, id: scrubSecrets(selected ? base : m.id), from: scrubSecrets(m.from),
      to: scrubSecrets(m.to), body: scrubSecrets(m.body) }];
  });
}
export function readFleetBoard(options: FleetCoordinationOptions = {}): FleetBoard {
  const now = options.now ?? Date.now();
  try {
    const ledger = readEvents(options.path ?? fleetCoordinationPath(), true);
    // A verified-absent ledger is a known-empty board: replay of zero events,
    // and the write path creates the file on the first event, so no file means
    // no claims, messages or proposals. 'unknown' stays for a ledger that
    // exists but cannot be read safely — corrupt, torn, oversized or unsafe.
    if (ledger.stat === null) return { schema: 'fleet.coordination.v1', state: 'known', claims: [], messages: [], proposals: [], expiredClaims: 0 };
    let state = replay(ledger.events);
    const claims = [...state.claims.values()];
    // The board command records expiry. A caller that only projects evidence
    // (bridge check) passes reap: false so a read does not append a ledger row.
    if (options.reap !== false && claims.some(claim => claim.expiresAt <= now)) {
      const reaped = mutate({ ...options, now }, current => ({ ok: true, value: { event: null, value: current } }));
      if (!reaped.ok) throw new Error('Expiry release unavailable');
      state = reaped.value;
    }
    return { schema: 'fleet.coordination.v1', state: 'known', claims: [...state.claims.values()].filter(c => c.expiresAt > now).map(cleanClaim),
      messages: boardMessages(state, now, options.reap === false && options.includeExpiredReturns === true),
      proposals: state.proposals.filter(p => p.expiresAt > now).map(p => ({ ...p, id: scrubSecrets(p.id), repo: scrubSecrets(p.repo), task: scrubSecrets(p.task), to: scrubSecrets(p.to) })),
      expiredClaims: claims.filter(c => c.expiresAt <= now).length };
  } catch { return { schema: 'fleet.coordination.v1', state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null }; }
}
/** Make the ledger directory private before any ledger file is created in it.
 * The anchor is the directory itself, so the walk does not cross Temp. */
function assureWindowsLedgerDirectory(directory: string): void {
  const seen = assurePrivateStoragePath(directory, 'directory', 'inspect-existing', { anchorPath: directory });
  if (seen.ok) return;
  if (!assurePrivateStoragePath(directory, 'directory', 'secure-created', { anchorPath: directory }).ok) throw new Error('Unsafe ledger');
}

/** Publish bytes as a new file. An existing empty ledger is replaced, so a
 * handle opened on that empty inode never sees the new bytes. */
function replaceLedgerFile(path: string, bytes: Buffer, lock: NonNullable<ReturnType<typeof acquireLocalStoreLock>>): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    created = true;
    const opened = privateFile(fd, temporary, 'secure-created');
    writeAll(fd, bytes);
    fsyncSync(fd);
    const named = lstatSync(temporary);
    if (named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino || privateFile(fd, temporary, 'inspect-existing').size !== bytes.length) throw new Error('Changing ledger');
    closeSync(fd); fd = undefined;
    if (!ownsLocalStoreLock(lock)) throw new Error('Lost ledger lock');
    renameSync(temporary, path);
    created = false;
    fsyncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (created) unlinkSync(temporary);
  }
}

function mutate<T>(options: FleetCoordinationOptions, operation: (state: State, now: number) => FleetCoordinationResult<{ event: Event | null; value: T }>): FleetCoordinationResult<T> {
  const path = resolve(options.path ?? fleetCoordinationPath());
  const now = options.now ?? Date.now();
  let lock: ReturnType<typeof acquireLocalStoreLock> = null;
  let fd: number | undefined;
  try {
    if (!timestamp(now) || now > Number.MAX_SAFE_INTEGER - MAX_TTL_MS) return { ok: false, error: 'invalid-input' };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') assureWindowsLedgerDirectory(dirname(path));
    lock = acquireLocalStoreLock(`${path}.lock`, 2000);
    if (!lock) return { ok: false, error: 'unavailable' };
    const ledger = readEvents(path, true);
    const state = replay(ledger.events);
    const reaped: Event[] = [];
    const { keep, released } = reapExpiredClaims([...state.claims.values()], now, 0);
    state.claims = new Map(keep.map(claim => [claim.id, claim]));
    for (const claim of released) reaped.push({ version: 1, kind: 'reap', at: now, id: claim.id,
      owner: claim.owner, state: claim.state, reason: claim.reason });
    state.messages = state.messages.filter(message => message.expiresAt > now);
    state.proposals = state.proposals.filter(proposal => proposal.expiresAt > now);
    for (const pending of state.pendingReturns.values()) if (pending.message.expiresAt <= now) state.pendingReturns.delete(pending.id);
    const result = operation(state, now);
    if (!result.ok) return result;
    const pending = [...reaped, ...(result.value.event ? [result.value.event] : [])];
    if (pending.length === 0) return { ok: true, value: result.value.value };
    const bytes = encodeEvents(pending);
    if (!ownsLocalStoreLock(lock)) return { ok: false, error: 'unavailable' };
    if (ledger.stat && (ledger.events.length + pending.length >= MAX_ROWS * 0.8 || ledger.stat.size + bytes.length >= MAX_BYTES * 0.8)) {
      // Replay the mutation too: releases and handoffs can free capacity even
      // when all remaining history was live. Expired data never survives compaction.
      compactLedger(path, ledger.stat, [...stateEvents(replay([...stateEvents(state), ...pending])),
        ...(result.value.event === null ? reaped : [])], lock);
      return { ok: true, value: result.value.value };
    }
    if (ledger.events.length + pending.length > MAX_ROWS) return { ok: false, error: 'unavailable' };
    if (process.platform === 'win32' && (!ledger.stat || ledger.stat.size === 0)) {
      replaceLedgerFile(path, bytes, lock!);
      return { ok: true, value: result.value.value };
    }
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const stat = privateFile(fd, path, 'inspect-existing');
    if (ledger.stat) {
      requireUnchangedLedger(path, ledger.stat);
      if (stat.ino !== ledger.stat.ino || stat.dev !== ledger.stat.dev) throw new Error('Changing ledger');
    } else if (stat.size !== 0) throw new Error('Changing ledger');
    if (stat.size + bytes.length > MAX_BYTES) return { ok: false, error: 'unavailable' };
    writeAll(fd, bytes);
    fsyncSync(fd);
    fsyncDirectory(dirname(path));
    return { ok: true, value: result.value.value };
  } catch { return { ok: false, error: 'unavailable' }; }
  finally { if (fd !== undefined) closeSync(fd); if (lock) releaseLocalStoreLock(lock); }
}
function ttlValid(ttl: number): boolean { return Number.isSafeInteger(ttl) && ttl > 0 && ttl <= MAX_TTL_MS; }
function workValid(repo: string, task: string, agent: string, ttl: number): boolean { return REPO.test(repo) && text(task) && ident(agent) && ttlValid(ttl); }
function workKey(repo: string, task: string): string { return `${repo.toLowerCase()}\n${task.trim().replace(/\s+/g, ' ').toLowerCase()}`; }
export function claimFleetWork(input: { repo: string; task: string; agent: string; ttlMs?: number }, options: FleetCoordinationOptions = {}): FleetCoordinationResult<{ claim: FleetClaim; lease: string }> {
  const ttl = input.ttlMs ?? FLEET_CLAIM_TTL_MS;
  if (!workValid(input.repo, input.task, input.agent, ttl)) return { ok: false, error: 'invalid-input' };
  return mutate(options, (state, now) => {
    if ([...state.claims.values()].some(c => workKey(c.repo, c.task) === workKey(input.repo, input.task))) return { ok: false, error: 'duplicate' };
    const lease = randomUUID();
    const claim: OwnedClaim = { id: randomUUID(), repo: input.repo, task: input.task.trim(), agent: input.agent, claimedAt: now, expiresAt: now + ttl, leaseHash: hash(lease) };
    return { ok: true, value: { event: { version: 1, kind: 'claim', at: now, claim }, value: { claim: cleanClaim(claim), lease } } };
  });
}
export function releaseFleetClaim(input: { id: string; agent: string; lease: string }, options: FleetCoordinationOptions = {}): FleetCoordinationResult<{ released: string }> {
  if (!ident(input.id) || !ident(input.agent) || !text(input.lease, 128)) return { ok: false, error: 'invalid-input' };
  return mutate(options, (state, now) => {
    const claim = state.claims.get(input.id);
    if (!claim) return { ok: false, error: 'not-found' };
    if (claim.agent !== input.agent || claim.leaseHash !== hash(input.lease)) return { ok: false, error: 'not-owner' };
    return { ok: true, value: { event: { version: 1, kind: 'release', at: now, id: claim.id }, value: { released: claim.id } } };
  });
}
/** Owner-validated release plus result intent as one durable 'return'
 * record. 'intended' callers then publish the receipt (retriable). A retry
 * without the live claim resolves the stored intent — the recorded
 * agent+leaseHash proves ownership — and reposts the exact receipt once.
 * A typed PR correction additionally needs original, unexpired, unsuperseded
 * ownership; replacement message fields never supply correction metadata.
 * The intent never lands in `messages`, so a failed publish leaves no
 * half-visible result. */
export function concludeFleetClaim(input: {
  id: string; agent: string; lease: string;
  message?: { id: string; from: string; to: string; body: string; ttlMs?: number };
  correction?: { pr: number; head: string; ttlMs?: number };
}, options: FleetCoordinationOptions = {}): FleetCoordinationResult<{ outcome: 'intended' | 'resolved' | 'existing'; message: FleetMessage }> {
  const intent = input.message;
  const correction = input.correction;
  const ttl = correction?.ttlMs ?? intent?.ttlMs ?? FLEET_CLAIM_TTL_MS;
  if (!ident(input.id) || !ident(input.agent) || !text(input.lease, 128)
    || (correction !== undefined && (!Number.isSafeInteger(correction.pr) || correction.pr <= 0
      || typeof correction.head !== 'string' || !/^[a-fA-F0-9]{7,40}$/.test(correction.head) || !ttlValid(ttl)))
    || (intent !== undefined && (!ident(intent.id) || !ident(intent.from) || !ident(intent.to) || !text(intent.body, 4000) || !ttlValid(ttl))))
    return { ok: false, error: 'invalid-input' };
  return mutate<{ outcome: 'intended' | 'resolved' | 'existing'; message: FleetMessage }>(options, (state, now) => {
    const claim = state.claims.get(input.id);
    if (!claim) {
      const pending = state.pendingReturns.get(input.id);
      if (!pending) return { ok: false, error: 'not-found' };
      if (pending.agent !== input.agent || pending.leaseHash !== hash(input.lease)) return { ok: false, error: 'not-owner' };
      const original = state.returnClaims.get(input.id);
      const previous = /: pr #([1-9]\d*) head ([a-fA-F0-9]{7,40})$/.exec(pending.message.body);
      if (correction && previous && correction.head !== previous[2]) {
        if (!original || original.expiresAt <= now) return { ok: false, error: 'not-owner' };
        if (correction.pr !== Number(previous[1])) return { ok: false, error: 'invalid-input' };
        const body = `RESULT VERIFIED ${original.repo} claim ${original.id} task "${original.task}": pr #${correction.pr} head ${correction.head}`;
        const folded = Array.from(body, c => {
          const code = c.charCodeAt(0);
          return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : c;
        }).join('');
        const id = `return-${input.id}.${hash(folded).slice(0, 24)}`;
        if (!ident(id) || !text(folded, 4000)) return { ok: false, error: 'invalid-input' };
        // A previously published head is a retry, never a rollback.
        const prior = state.messages.find(m => m.id === id || (m.id === `return-${input.id}` && m.body === folded));
        if (!prior) {
          const message: FleetMessage = { id, from: pending.agent, to: pending.message.to, body: folded, at: now,
            // A correction must not expire before its predecessor and revive it.
            expiresAt: Math.max(now + ttl, pending.message.expiresAt) };
          return { ok: true, value: { event: { ...pending, at: now, message, claim: original }, value: { outcome: 'intended', message } } };
        }
      }
      const posted = state.messages.find(message => message.id === pending.message.id);
      if (posted) return { ok: true, value: { event: null, value: { outcome: 'existing', message: posted } } };
      return { ok: true, value: { event: { version: 1, kind: 'post', at: now, message: pending.message }, value: { outcome: 'resolved', message: pending.message } } };
    }
    if (claim.agent !== input.agent || claim.leaseHash !== hash(input.lease)) return { ok: false, error: 'not-owner' };
    if (!intent) return { ok: false, error: 'invalid-input' };
    if (state.messages.some(message => message.id === intent.id)) return { ok: false, error: 'duplicate' };
    const message: FleetMessage = { id: intent.id, from: intent.from, to: intent.to, body: intent.body, at: now, expiresAt: now + ttl };
    return { ok: true, value: { event: { version: 1, kind: 'return', at: now, id: claim.id, agent: claim.agent, leaseHash: claim.leaseHash, message, claim }, value: { outcome: 'intended', message } } };
  });
}
export function handoffFleetClaim(input: { id: string; agent: string; lease: string; to: string; ttlMs?: number }, options: FleetCoordinationOptions = {}): FleetCoordinationResult<{ claim: FleetClaim; lease: string }> {
  const ttl = input.ttlMs ?? FLEET_CLAIM_TTL_MS;
  if (!ident(input.id) || !ident(input.agent) || !ident(input.to) || !text(input.lease, 128) || !ttlValid(ttl)) return { ok: false, error: 'invalid-input' };
  return mutate(options, (state, now) => {
    const old = state.claims.get(input.id);
    if (!old) return { ok: false, error: 'not-found' };
    if (old.agent !== input.agent || old.leaseHash !== hash(input.lease)) return { ok: false, error: 'not-owner' };
    const lease = randomUUID();
    const claim = { ...old, agent: input.to, claimedAt: now, expiresAt: now + ttl, leaseHash: hash(lease) };
    return { ok: true, value: { event: { version: 1, kind: 'handoff', at: now, claim }, value: { claim: cleanClaim(claim), lease } } };
  });
}
export function postFleetMessage(input: { from: string; to: string; body: string; ttlMs?: number; id?: string }, options: FleetCoordinationOptions = {}): FleetCoordinationResult<FleetMessage> {
  const ttl = input.ttlMs ?? FLEET_CLAIM_TTL_MS;
  if (!ident(input.from) || !ident(input.to) || !text(input.body, 4000) || !ttlValid(ttl) || (input.id !== undefined && !ident(input.id))) return { ok: false, error: 'invalid-input' };
  return mutate(options, (state, now) => {
    if (state.messages.some(m => m.id === input.id || (m.expiresAt > now && m.from === input.from && m.to === input.to && m.body === input.body))) return { ok: false, error: 'duplicate' };
    const message = { id: input.id ?? randomUUID(), from: input.from, to: input.to, body: input.body, at: now, expiresAt: now + ttl };
    return { ok: true, value: { event: { version: 1, kind: 'post', at: now, message }, value: message } };
  });
}
export function proposeFleetAssignment(input: { repo: string; task: string; to: string; ttlMs?: number }, options: FleetCoordinationOptions = {}): FleetCoordinationResult<FleetAssignment> {
  const ttl = input.ttlMs ?? FLEET_CLAIM_TTL_MS;
  if (!workValid(input.repo, input.task, input.to, ttl)) return { ok: false, error: 'invalid-input' };
  return mutate(options, (state, now) => {
    if (state.proposals.some(p => p.expiresAt > now && workKey(p.repo, p.task) === workKey(input.repo, input.task))) return { ok: false, error: 'duplicate' };
    const proposal: FleetAssignment = { id: randomUUID(), repo: input.repo, task: input.task, to: input.to, at: now, expiresAt: now + ttl, executionAuthorized: false };
    return { ok: true, value: { event: { version: 1, kind: 'assign', at: now, proposal }, value: proposal } };
  });
}
/** One durable RESULT intent whose receipt publish never landed — the
 * `released-unposted` class `returnFleetClaim` reports once. The claim is
 * already released, so nothing on the board read names it: only this
 * projection can surface the orphaned intent before its expiry deletes it.
 * Lease material (`leaseHash`, the retained owner claim) never leaves the
 * store — a consumer needing the retry passes the owner-held lease itself. */
export interface FleetPendingReturn {
  /** Claim id the concluded return intent belongs to (scrubbed). */
  id: string;
  /** Returning agent label (scrubbed). */
  agent: string;
  /** When the durable intent was recorded. */
  at: number;
  /** The receipt awaiting publish — scrubbed fields, original expiry kept. */
  message: FleetMessage;
}
/** The ledger's whole pending surface in one atomic read: live messages,
 * live assignment proposals and unpublished return intents. `state` is
 * tri-state like every other store read here — `missing` is a
 * verified-absent ledger (never used), `known` a parsed one, `unknown` any
 * refusal; unknown never reports an invented empty backlog. */
export interface FleetCoordinationPending {
  schema: 'fleet.coordination.v1';
  state: 'missing' | 'known' | 'unknown';
  messages: FleetMessage[];
  proposals: FleetAssignment[];
  returns: FleetPendingReturn[];
}
/**
 * Fleet-wide pending read for surfaces that must see every pending class at
 * once (the unified comms inbox). Pure read: it replays the ledger exactly
 * like `readFleetBoard` but never takes the mutation path, so it cannot
 * append an expiry row the way a default board read does — callers that
 * want reaping still go through `readFleetBoard`. Messages reuse
 * `boardMessages` so receipt selection and scrubbing can never disagree
 * with the board; proposals and return intents get the same expiry filter
 * and field scrubbing the board applies. A return intent whose receipt
 * already expired is a dead intent (the next mutation drops it), so only
 * unexpired intents list.
 */
export function readFleetCoordinationPending(options: FleetCoordinationOptions = {}): FleetCoordinationPending {
  const now = options.now ?? Date.now();
  try {
    const { events, stat } = readEvents(options.path ?? fleetCoordinationPath(), true);
    if (stat === null) return { schema: 'fleet.coordination.v1', state: 'missing', messages: [], proposals: [], returns: [] };
    const state = replay(events);
    return {
      schema: 'fleet.coordination.v1', state: 'known',
      messages: boardMessages(state, now, false),
      proposals: state.proposals.filter(p => p.expiresAt > now).map(p => ({ ...p, id: scrubSecrets(p.id), repo: scrubSecrets(p.repo), task: scrubSecrets(p.task), to: scrubSecrets(p.to) })),
      returns: [...state.pendingReturns.values()].filter(p => p.message.expiresAt > now).map(p => ({
        id: scrubSecrets(p.id), agent: scrubSecrets(p.agent), at: p.at,
        message: { id: scrubSecrets(p.message.id), from: scrubSecrets(p.message.from), to: scrubSecrets(p.message.to),
          body: scrubSecrets(p.message.body), at: p.message.at, expiresAt: p.message.expiresAt },
      })),
    };
  } catch { return { schema: 'fleet.coordination.v1', state: 'unknown', messages: [], proposals: [], returns: [] }; }
}
