import { describe, expect, it } from 'vitest';
import {
  pendingProposalIsStaleForProductionVelocity as isStale,
  positiveInt,
  positiveIntOrNull,
  productionVelocityRaw,
  resolveProductionVelocityPendingPolicy as policy,
} from '../src/core/fabric/production-velocity-pending.js';
import type { AshlrConfig } from '../src/core/types.js';

const cfg = (productionVelocity?: unknown) => ({ foundry: productionVelocity === undefined ? {} : { productionVelocity } }) as unknown as AshlrConfig;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe('production-velocity pending policy', () => {
  it('is off by default, with no stale-pending expiry', () => {
    expect(policy(cfg())).toEqual({ enabled: false, stalePendingTtlHours: Number.POSITIVE_INFINITY });
    expect(policy({} as AshlrConfig).enabled).toBe(false);
  });

  it.each([
    [true, true],
    [false, false],
    [{ enabled: true }, true],
    [{ profile: 'resource-control' }, true],
    [{ enabled: false, profile: 'resource-control' }, false],
    [{ enabled: true, profile: 'off' }, false],
    [{ profile: 'something-else' }, false],
    ['yes', false],
    [['enabled'], false],
  ])('productionVelocity %j enabled=%s', (raw, enabled) => {
    expect(policy(cfg(raw)).enabled).toBe(enabled);
  });

  it('defaults the stale TTL to 24h and sanitises overrides', () => {
    expect(policy(cfg(true)).stalePendingTtlHours).toBe(24);
    expect(policy(cfg({ enabled: true, stalePendingTtlHours: 6.9 })).stalePendingTtlHours).toBe(6);
    expect(policy(cfg({ enabled: true, stalePendingTtlHours: 0.5 })).stalePendingTtlHours).toBe(1);
    for (const bad of [0, -3, Number.NaN, '12', null]) {
      expect(policy(cfg({ enabled: true, stalePendingTtlHours: bad })).stalePendingTtlHours).toBe(24);
    }
  });

  it('exposes the raw flag only for booleans and plain objects', () => {
    expect(productionVelocityRaw(cfg(true))).toBe(true);
    expect(productionVelocityRaw(cfg({ a: 1 }))).toEqual({ a: 1 });
    expect(productionVelocityRaw(cfg([1]))).toBeNull();
    expect(productionVelocityRaw(cfg('x'))).toBeNull();
  });

  it('positive-int helpers floor, clamp to 1 and reject non-finite input', () => {
    expect(positiveIntOrNull(2.7)).toBe(2);
    expect(positiveIntOrNull(Number.POSITIVE_INFINITY)).toBeNull();
    expect(positiveInt(undefined, 5)).toBe(5);
  });
});

describe('pendingProposalIsStaleForProductionVelocity', () => {
  const on = cfg({ enabled: true, stalePendingTtlHours: 10 });
  it('expires a pending proposal exactly at the TTL, not before', () => {
    expect(isStale({ status: 'pending', createdAt: ago(10) }, on, { now: NOW })).toBe(true);
    expect(isStale({ status: 'pending', createdAt: ago(9.99) }, on, { now: NOW })).toBe(false);
  });
  it('treats a missing status as pending but never expires a decided proposal', () => {
    expect(isStale({ createdAt: ago(48) }, on, { now: NOW })).toBe(true);
    for (const status of ['approved', 'rejected', 'applied'] as const) {
      expect(isStale({ status, createdAt: ago(48) }, on, { now: NOW })).toBe(false);
    }
  });
  it('never expires anything when the policy is off or the config is missing', () => {
    expect(isStale({ createdAt: ago(9999) }, cfg(), { now: NOW })).toBe(false);
    expect(isStale({ createdAt: ago(9999) }, undefined, { now: NOW })).toBe(false);
  });
  it('ignores a missing or malformed createdAt and a future one', () => {
    expect(isStale({}, on, { now: NOW })).toBe(false);
    expect(isStale({ createdAt: 'not-a-date' }, on, { now: NOW })).toBe(false);
    expect(isStale({ createdAt: ago(-5) }, on, { now: NOW })).toBe(false);
  });
  it('accepts Date, epoch and ISO-string clocks', () => {
    const p = { createdAt: ago(11) };
    expect(isStale(p, on, { now: new Date(NOW) })).toBe(true);
    expect(isStale(p, on, { now: new Date(NOW).toISOString() })).toBe(true);
    expect(isStale(p, on, { now: NOW - 3 * 3_600_000 })).toBe(false);
  });
});
