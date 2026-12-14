/** Persisted role-lease store: atomic document, locked transitions, live resolution. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeCapacitySnapshot } from '../src/core/routing/budget-store.js';
import type { SeatCapacity } from '../src/core/routing/headroom.js';
import { DEFAULT_LEASE_TTL_MS, type RoleLease } from '../src/core/routing/role-lease.js';
import {
  claimRoleLeaseSlot,
  heartbeatRoleLeaseSlot,
  readRoleLeases,
  releaseRoleLeaseSlot,
  resolveLiveRole,
  roleLeaseStates,
  roleLeasesPath,
  writeRoleLeases,
} from '../src/core/routing/role-lease-store.js';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env['HOME'];
  home = mkdtempSync(join(tmpdir(), 'role-lease-store-'));
  process.env['HOME'] = home;
});

afterEach(() => {
  process.env['HOME'] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const OBSERVED = new Date(NOW - 60_000).toISOString();

function seat(id: string, engine: SeatCapacity['engine'] = 'claude'): SeatCapacity {
  return {
    seatId: id, engine, label: id, free: false, signedOut: false, reachable: null,
    contextWindow: 200_000, observedAt: OBSERVED, spentTodayUsd: null,
    windows: [{ id: 'weekly', usedPercent: 10, resetsAt: '2026-12-18T00:00:00.000Z', resetDescription: null, limitReached: false }],
  };
}

describe('role lease document', () => {
  it('resolves under the relocated HOME and reads vacant when absent', () => {
    expect(roleLeasesPath()).toBe(join(home, '.ashlr', 'routing', 'role-leases.json'));
    expect(readRoleLeases()).toEqual({});
    expect(roleLeaseStates(NOW).map((s) => s.state)).toEqual(['vacant', 'vacant', 'vacant']);
  });

  it('round-trips a lease and writes every role key', () => {
    const lease: RoleLease = {
      role: 'leader', epoch: 3,
      holder: { agentId: 'agent-a', seatId: 'claude' },
      acquiredAtMs: NOW - 1_000, heartbeatAtMs: NOW - 500, ttlMs: DEFAULT_LEASE_TTL_MS,
    };
    writeRoleLeases({ leader: lease });
    expect(readRoleLeases()).toEqual({ leader: lease });
    const doc = JSON.parse(readFileSync(roleLeasesPath(), 'utf8')) as { v: number; leases: Record<string, unknown> };
    expect(doc.v).toBe(1);
    expect(Object.keys(doc.leases).sort()).toEqual(['leader', 'planner', 'reviewer']);
    expect(doc.leases['planner']).toBeNull();
    expect(doc.leases['reviewer']).toBeNull();
  });

  it('reads malformed documents and invalid entries as vacant, keeping valid siblings', () => {
    const path = roleLeasesPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not json\n', { mode: 0o600 });
    expect(readRoleLeases()).toEqual({});

    const good: RoleLease = {
      role: 'planner', epoch: 1, holder: null,
      acquiredAtMs: NOW, heartbeatAtMs: NOW, ttlMs: DEFAULT_LEASE_TTL_MS,
    };
    writeFileSync(path, JSON.stringify({
      v: 1,
      leases: {
        leader: { role: 'leader', epoch: 0, holder: null, acquiredAtMs: NOW, heartbeatAtMs: NOW, ttlMs: 1 },
        planner: good,
        reviewer: { role: 'leader', epoch: 1, holder: null, acquiredAtMs: NOW, heartbeatAtMs: NOW, ttlMs: 1 },
      },
    }), { mode: 0o600 });
    expect(readRoleLeases()).toEqual({ planner: good });
  });
});

describe('persisted transitions', () => {
  it('claims, refuses a live rival, renews the holder and takes over after expiry', () => {
    const a = { agentId: 'agent-a', seatId: 'claude' };
    const b = { agentId: 'agent-b', seatId: 'grok' };

    const first = claimRoleLeaseSlot({ role: 'leader', agentId: a.agentId, seatId: a.seatId, nowMs: NOW });
    expect(first).toMatchObject({ ok: true, takeover: false });
    if (!first.ok) throw new Error('unreachable');
    expect(first.lease.epoch).toBe(1);
    expect(readRoleLeases().leader?.holder).toEqual(a);

    const rival = claimRoleLeaseSlot({ role: 'leader', agentId: b.agentId, seatId: b.seatId, nowMs: NOW + 1_000 });
    expect(rival).toMatchObject({ ok: false, reason: 'held' });

    const renew = claimRoleLeaseSlot({ role: 'leader', agentId: a.agentId, seatId: a.seatId, nowMs: NOW + 2_000 });
    expect(renew).toMatchObject({ ok: true, takeover: false });
    if (!renew.ok) throw new Error('unreachable');
    expect(renew.lease.epoch).toBe(1);
    expect(renew.lease.heartbeatAtMs).toBe(NOW + 2_000);

    // The renew at NOW+2_000 moved the heartbeat; expiry is heartbeat+TTL.
    const late = NOW + 2_000 + DEFAULT_LEASE_TTL_MS + 1;
    const took = claimRoleLeaseSlot({ role: 'leader', agentId: b.agentId, seatId: b.seatId, nowMs: late });
    expect(took).toMatchObject({ ok: true, takeover: true });
    if (!took.ok) throw new Error('unreachable');
    expect(took.lease.epoch).toBe(2);
    expect(took.lease.holder).toEqual(b);
    expect(readRoleLeases().leader?.epoch).toBe(2);
  });

  it('heartbeats only for the holder at the current epoch and fences stale holders', () => {
    const a = { agentId: 'agent-a', seatId: 'claude' };
    const b = { agentId: 'agent-b', seatId: 'grok' };
    const claim = claimRoleLeaseSlot({ role: 'reviewer', agentId: a.agentId, seatId: a.seatId, nowMs: NOW });
    if (!claim.ok) throw new Error('unreachable');

    const wrong = heartbeatRoleLeaseSlot({ role: 'reviewer', agentId: a.agentId, epoch: 99, nowMs: NOW + 1_000 });
    expect(wrong).toEqual({ ok: false, reason: 'lost' });

    const beat = heartbeatRoleLeaseSlot({ role: 'reviewer', agentId: a.agentId, epoch: 1, nowMs: NOW + 30_000 });
    expect(beat).toMatchObject({ ok: true });
    if (!beat.ok) throw new Error('unreachable');
    expect(beat.lease.heartbeatAtMs).toBe(NOW + 30_000);

    const takeoverAt = NOW + 30_000 + DEFAULT_LEASE_TTL_MS + 1;
    const takeover = claimRoleLeaseSlot({ role: 'reviewer', agentId: b.agentId, seatId: b.seatId, nowMs: takeoverAt });
    if (!takeover.ok) throw new Error('unreachable');
    const stale = heartbeatRoleLeaseSlot({ role: 'reviewer', agentId: a.agentId, epoch: 1, nowMs: takeoverAt + 1_000 });
    expect(stale).toEqual({ ok: false, reason: 'lost' });
  });

  it('releases only for the holder at the current epoch and keeps the epoch on record', () => {
    const a = { agentId: 'agent-a', seatId: 'claude' };
    const claim = claimRoleLeaseSlot({ role: 'planner', agentId: a.agentId, seatId: a.seatId, nowMs: NOW });
    if (!claim.ok) throw new Error('unreachable');

    const refused = releaseRoleLeaseSlot({ role: 'planner', agentId: 'agent-b', epoch: 1 });
    expect(refused).toMatchObject({ ok: true, released: false });
    expect(readRoleLeases().planner?.holder).toEqual(a);

    const released = releaseRoleLeaseSlot({ role: 'planner', agentId: a.agentId, epoch: 1 });
    expect(released).toMatchObject({ ok: true, released: true });
    if (!released.ok) throw new Error('unreachable');
    expect(released.lease?.holder).toBeNull();
    expect(released.lease?.epoch).toBe(1);
    expect(roleLeaseStates(NOW).find((s) => s.role === 'planner')?.state).toBe('vacant');

    // A fresh claim continues the epoch sequence, never rewinds it.
    const again = claimRoleLeaseSlot({ role: 'planner', agentId: 'agent-c', seatId: 'grok', nowMs: NOW + 1 });
    if (!again.ok) throw new Error('unreachable');
    expect(again.lease.epoch).toBe(2);
  });
});

describe('lease states', () => {
  it('reports live with a bounded expiry, then expired past the TTL', () => {
    const claim = claimRoleLeaseSlot({ role: 'leader', agentId: 'agent-a', seatId: 'claude', nowMs: NOW, ttlMs: 10_000 });
    if (!claim.ok) throw new Error('unreachable');

    const live = roleLeaseStates(NOW + 4_000).find((s) => s.role === 'leader');
    expect(live?.state).toBe('live');
    expect(live?.expiresInMs).toBe(6_000);

    const expired = roleLeaseStates(NOW + 10_001).find((s) => s.role === 'leader');
    expect(expired?.state).toBe('expired');
    expect(expired?.expiresInMs).toBeNull();
  });
});

describe('resolveLiveRole', () => {
  it('stands by honestly when no capacity snapshot exists', () => {
    const live = resolveLiveRole('leader', { nowMs: NOW });
    expect(live.seats).toBe(0);
    expect(live.snapshotPublishedAt).toBeNull();
    expect(live.resolution.lane).toBeNull();
    expect(live.resolution.candidates).toEqual([]);
    expect(live.resolution.why).toContain('No lane can hold');
  });

  it('resolves candidates from the published capacity snapshot', () => {
    writeCapacitySnapshot([seat('claude'), seat('grok', 'grok')], new Date(NOW));
    const live = resolveLiveRole('leader', { nowMs: NOW });
    expect(live.seats).toBe(2);
    expect(live.snapshotPublishedAt).not.toBeNull();
    expect(live.resolution.candidates.map((c) => c.seatId)).toEqual(expect.arrayContaining(['claude', 'grok']));
    expect(live.resolution.lane).not.toBeNull();
  });
});
