/**
 * role-lease-store.ts — the persisted caller for the pure heartbeat lease
 * in role-lease.ts: the lease map under ~/.ashlr/routing/role-leases.json,
 * store-locked read-modify-write transitions, and the live resolveRole
 * assembly `phm role` commands run before deciding.
 *
 * The pure module stays pure: claim/heartbeat/release/decide are state
 * transitions over a RoleLease value; THIS module owns the two things its
 * header leaves to the caller — persistence (one JSON document, atomic
 * private writes beside capacity.json) and the clock (the caller's nowMs).
 * Every mutation runs inside acquireLocalStoreLock so two agents on one
 * install cannot interleave a read-modify-write; a lock that cannot be
 * taken within the wait reports 'lock-unavailable' rather than racing.
 *
 * Honesty rules:
 *  - The file is {v:1, leases:{leader,planner,reviewer}} with each slot a
 *    RoleLease or null. A missing file is three vacant slots; a file that
 *    cannot be read or parsed reads as vacant too — the lease's own TTL
 *    and epoch fencing bound the damage (a stale holder's next heartbeat
 *    fails and it stands down), and the next successful write replaces
 *    the corrupt document with valid state. Writes never emit a lease
 *    that fails validation; invalid entries are dropped, never persisted.
 *  - The transition helpers perform ONLY the lease transition — slot
 *    eligibility is the caller's job (decideLeadership against a live
 *    resolveRole). The CLI refuses to persist a claim the decision layer
 *    would not have made.
 *  - Nothing here is an authority grant: holding a lease coordinates who
 *    acts as a capability slot on this install; it authenticates nobody.
 */
import { dirname, join } from 'node:path';

import { acquireLocalStoreLock, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import { ensurePrivateDirectory, readPrivateFileCapped, writePrivateFileAtomic } from '../verse/preferences.js';
import { loadBudgetPolicy, readCapacitySnapshot, routingDir } from './budget-store.js';
import { learnedSeatRouteEvidence } from './learned-seat-evidence.js';
import {
  claimLease,
  DEFAULT_LEASE_TTL_MS,
  heartbeatLease,
  leaseState,
  releaseLease,
  type ClaimResult,
  type HeartbeatResult,
  type LeaseHolder,
  type LeaseState,
  type RoleLease,
} from './role-lease.js';
import { resolveRole, ROLE_SLOTS, type RoleResolution, type RoleSlot } from './role-slots.js';

export const ROLE_LEASES_FILE = 'role-leases.json';
/** The document holds at most three small leases; anything larger is not ours. */
const MAX_LEASES_BYTES = 64 * 1024;
/** Default store-lock wait for one read-modify-write cycle. */
const DEFAULT_LOCK_WAIT_MS = 2_000;

export function roleLeasesPath(file?: string): string {
  return file ?? join(routingDir(), ROLE_LEASES_FILE);
}

// ---------------------------------------------------------------------------
// Document shape + tolerant read
// ---------------------------------------------------------------------------

type LeaseMap = Partial<Record<RoleSlot, RoleLease>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function validHolder(value: unknown): value is LeaseHolder {
  return isRecord(value) && nonempty(value['agentId']) && nonempty(value['seatId']);
}

/** A persisted RoleLease under the writer's own contract, or null. */
function parseLease(role: RoleSlot, value: unknown): RoleLease | null {
  if (!isRecord(value) || value['role'] !== role) return null;
  const epoch = value['epoch'];
  const acquiredAtMs = value['acquiredAtMs'];
  const heartbeatAtMs = value['heartbeatAtMs'];
  const ttlMs = value['ttlMs'];
  const holder = value['holder'];
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return null;
  if (typeof acquiredAtMs !== 'number' || !Number.isFinite(acquiredAtMs)) return null;
  if (typeof heartbeatAtMs !== 'number' || !Number.isFinite(heartbeatAtMs)) return null;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  if (holder !== null && !validHolder(holder)) return null;
  return {
    role,
    epoch,
    holder: holder === null ? null : { agentId: holder.agentId, seatId: holder.seatId },
    acquiredAtMs,
    heartbeatAtMs,
    ttlMs,
  };
}

/**
 * The persisted lease map. Absent, unreadable, oversized or malformed
 * documents read as three vacant slots — never a throw, never a guess at
 * holder identity. Entries that fail the RoleLease contract are dropped
 * individually so one damaged slot does not vacate the others.
 */
export function readRoleLeases(file?: string): LeaseMap {
  const path = roleLeasesPath(file);
  const read = readPrivateFileCapped(path, MAX_LEASES_BYTES);
  if (!read || read.truncated) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(read.text) as unknown;
  } catch {
    return {};
  }
  if (!isRecord(raw) || raw['v'] !== 1 || !isRecord(raw['leases'])) return {};
  const out: LeaseMap = {};
  for (const role of ROLE_SLOTS) {
    const lease = parseLease(role, raw['leases'][role]);
    if (lease) out[role] = lease;
  }
  return out;
}

/** Encode the full slot map; every role key is present (null when vacant). */
function encodeLeases(leases: LeaseMap): string {
  const slots: Record<string, RoleLease | null> = {};
  for (const role of ROLE_SLOTS) slots[role] = leases[role] ?? null;
  return `${JSON.stringify({ v: 1, leases: slots })}\n`;
}

/** Atomic private write of the whole map. Throws on a storage failure. */
export function writeRoleLeases(leases: LeaseMap, file?: string): void {
  const path = roleLeasesPath(file);
  ensurePrivateDirectory(dirname(path));
  writePrivateFileAtomic(path, encodeLeases(leases));
}

// ---------------------------------------------------------------------------
// Locked read-modify-write
// ---------------------------------------------------------------------------

export type RoleLeaseLockFailure = { ok: false; reason: 'lock-unavailable' };

function withLeaseLock<T>(
  fn: () => T,
  file: string | undefined,
  waitMs: number,
): { ok: true; value: T } | RoleLeaseLockFailure {
  const path = roleLeasesPath(file);
  try {
    ensurePrivateDirectory(dirname(path));
  } catch {
    return { ok: false, reason: 'lock-unavailable' };
  }
  const lock = acquireLocalStoreLock(`${path}.lock`, waitMs);
  if (!lock) return { ok: false, reason: 'lock-unavailable' };
  try {
    return { ok: true, value: fn() };
  } finally {
    releaseLocalStoreLock(lock);
  }
}

export interface RoleLeaseMutationOptions {
  /** Lease file override (tests); default roleLeasesPath(). */
  file?: string;
  /** Store-lock wait in ms (default DEFAULT_LOCK_WAIT_MS). */
  waitMs?: number;
}

/**
 * claimLease under the store lock: read the slot's lease, run the pure
 * transition, persist the result. Eligibility is NOT checked here — the
 * caller decides through decideLeadership first.
 */
export function claimRoleLeaseSlot(
  input: { role: RoleSlot; agentId: string; seatId: string; nowMs: number; ttlMs?: number } & RoleLeaseMutationOptions,
): ClaimResult | RoleLeaseLockFailure {
  const locked = withLeaseLock(() => {
    const leases = readRoleLeases(input.file);
    const result = claimLease(leases[input.role] ?? null, input.role, { agentId: input.agentId, seatId: input.seatId }, input.nowMs, input.ttlMs ?? DEFAULT_LEASE_TTL_MS);
    if (result.ok) {
      leases[input.role] = result.lease;
      writeRoleLeases(leases, input.file);
    }
    return result;
  }, input.file, input.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  return locked.ok ? locked.value : locked;
}

/** heartbeatLease under the store lock; persists only a successful renewal. */
export function heartbeatRoleLeaseSlot(
  input: { role: RoleSlot; agentId: string; epoch: number; nowMs: number } & RoleLeaseMutationOptions,
): HeartbeatResult | RoleLeaseLockFailure {
  const locked = withLeaseLock(() => {
    const leases = readRoleLeases(input.file);
    const result = heartbeatLease(leases[input.role] ?? null, input.agentId, input.epoch, input.nowMs);
    if (result.ok) {
      leases[input.role] = result.lease;
      writeRoleLeases(leases, input.file);
    }
    return result;
  }, input.file, input.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  return locked.ok ? locked.value : locked;
}

export interface ReleaseRoleLeaseResult {
  ok: true;
  /** True when the caller was the live holder at the given epoch and vacated it. */
  released: boolean;
  /** The slot's lease after the attempt (unchanged on a refused release). */
  lease: RoleLease | null;
}

/** releaseLease under the store lock; persists the vacated or unchanged lease. */
export function releaseRoleLeaseSlot(
  input: { role: RoleSlot; agentId: string; epoch: number } & RoleLeaseMutationOptions,
): ReleaseRoleLeaseResult | RoleLeaseLockFailure {
  const locked = withLeaseLock(() => {
    const leases = readRoleLeases(input.file);
    const before = leases[input.role] ?? null;
    const next = releaseLease(before, input.agentId, input.epoch);
    const released = before !== null && before.holder !== null && (next === null || next.holder === null);
    if (next) leases[input.role] = next;
    else delete leases[input.role];
    writeRoleLeases(leases, input.file);
    return { ok: true as const, released, lease: next };
  }, input.file, input.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  return locked.ok ? locked.value : locked;
}

// ---------------------------------------------------------------------------
// Status read (no lock: writes are atomic, a reader sees whole documents)
// ---------------------------------------------------------------------------

export interface RoleLeaseSlotStatus {
  role: RoleSlot;
  state: LeaseState;
  lease: RoleLease | null;
  /** Live leases only: ms until the heartbeat lapses. */
  expiresInMs: number | null;
}

/** Every slot's lease state at `nowMs`, in ROLE_SLOTS order. */
export function roleLeaseStates(nowMs: number, file?: string): RoleLeaseSlotStatus[] {
  const leases = readRoleLeases(file);
  return ROLE_SLOTS.map((role) => {
    const lease = leases[role] ?? null;
    const state = leaseState(lease, nowMs);
    return {
      role,
      state,
      lease,
      expiresInMs: state === 'live' && lease ? lease.heartbeatAtMs + lease.ttlMs - nowMs : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Live resolution — the inputs decideLeadership needs
// ---------------------------------------------------------------------------

export interface LiveRoleResolution {
  role: RoleSlot;
  resolution: RoleResolution;
  /** The capacity snapshot's publish time; null when no snapshot exists. */
  snapshotPublishedAt: string | null;
  /** Seats the snapshot contributed (0 on a fresh install — every slot stands by). */
  seats: number;
}

export interface ResolveLiveRoleOptions {
  nowMs?: number;
  /** Raises the role's context floor for this request (RoleResolveInput.contextTokens). */
  contextTokens?: number;
  /** Lanes to set aside, e.g. the one that just exhausted (failoverRole's exclude). */
  exclude?: readonly string[];
}

/**
 * resolveRole over the fleet's LIVE inputs — the same assembly the daemon's
 * seat shadow runs: the Verse-published capacity snapshot, the operator's
 * budget policy and the cached learned-outcome seat evidence. A missing
 * snapshot yields zero candidates and decideLeadership answers stand-by —
 * an honest "no lane can hold this slot right now", never a guessed seat.
 */
export function resolveLiveRole(role: RoleSlot, opts: ResolveLiveRoleOptions = {}): LiveRoleResolution {
  const nowMs = opts.nowMs ?? Date.now();
  const snapshot = readCapacitySnapshot();
  const seats = snapshot?.seats ?? [];
  const resolution = resolveRole({
    role,
    capacities: seats,
    policy: loadBudgetPolicy(),
    opts: { nowMs, ...learnedSeatRouteEvidence(nowMs) },
    ...(opts.contextTokens !== undefined ? { contextTokens: opts.contextTokens } : {}),
    ...(opts.exclude !== undefined ? { exclude: opts.exclude } : {}),
  });
  return { role, resolution, snapshotPublishedAt: snapshot?.publishedAt ?? null, seats: seats.length };
}
