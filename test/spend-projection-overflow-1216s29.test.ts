import { describe, expect, it } from 'vitest';
import { projectUsageSpend } from '../src/core/usage/spend.js';
import type { SpendRow, SpendSnapshot } from '../src/core/usage/spend.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const TICK = '2026-12-16T12:00:00.000Z';
const HOUR_MS = 3_600_000;
/** Epoch seconds at the parser's bound: 8.64e15 ms out, ~2.4 billion hours. */
const FAR_RESET_S = 8.64e12;
const iso = (ms: number): string => new Date(ms).toISOString();

const status = (budget: Record<string, unknown>): Record<string, unknown> => ({
  schema: 'dispatchd.status.v1', last_tick: TICK, budget,
});

const NUMERIC_FIELDS = [
  'usedPercent', 'hoursLeft', 'burnPerHour', 'projectedUnusedPercent',
  'projectedUsedPercent', 'remainingUsd', 'projectedUnusedUsd',
] as const;

function rowOf(snapshot: SpendSnapshot, pool: string): SpendRow {
  const row = snapshot.pools.find(r => r.pool === pool);
  if (row === undefined) throw new Error(`no spend row for ${pool}`);
  return row;
}

/**
 * Every emitted number is finite or null, and a JSON round trip is lossless:
 * a non-finite field would serialize to null while the row still asserts a
 * known verdict.
 */
function expectJsonSafe(snapshot: SpendSnapshot): void {
  const revived = JSON.parse(JSON.stringify(snapshot)) as SpendSnapshot;
  expect(revived).toEqual(snapshot);
  for (const row of snapshot.pools) {
    for (const field of NUMERIC_FIELDS) {
      const value = row[field];
      expect(value === null || Number.isFinite(value), `${row.pool}.${field}`).toBe(true);
    }
  }
}

describe('spend projection overflow', () => {
  it('keeps a finite extreme burn over a valid distant reset unknown, never on-pace', () => {
    const snapshot = projectUsageSpend(status({
      devin: { use_it_all: { known: true, stale: false, used_pct: 25,
        reset_at: FAR_RESET_S, burn_pct_per_hour: 1e300 } },
      local: { use_it_all: { known: true, stale: false, used_pct: 40,
        reset_at: iso(NOW + 10 * HOUR_MS), burn_pct_per_hour: Number.MAX_VALUE } },
    }), NOW);
    const devin = rowOf(snapshot, 'devin');
    expect(devin).toMatchObject({ verdict: 'unknown', status: 'unknown',
      reason: 'projection out of range', usedPercent: 25, burnPerHour: 1e300,
      projectedUnusedPercent: null, projectedUsedPercent: null });
    expect(Number.isFinite(devin.hoursLeft)).toBe(true);
    const local = rowOf(snapshot, 'local');
    expect(local).toMatchObject({ verdict: 'unknown', status: 'unknown',
      reason: 'projection out of range', usedPercent: 40,
      burnPerHour: Number.MAX_VALUE, projectedUnusedPercent: null,
      projectedUsedPercent: null });
    expectJsonSafe(snapshot);
  });

  it('keeps a used-up percent reading exhausted even when burn times hours overflows', () => {
    const snapshot = projectUsageSpend(status({
      zai: { use_it_all: { known: true, stale: false, used_pct: 100,
        reset_at: FAR_RESET_S, burn_pct_per_hour: 1e300 } },
    }), NOW);
    expect(rowOf(snapshot, 'zai')).toMatchObject({ verdict: 'used-up', status: 'exhausted',
      usedPercent: 100, projectedUnusedPercent: 0, projectedUsedPercent: 100 });
    expectJsonSafe(snapshot);
  });

  it('keeps extreme gift amounts finite while preserving the measured waste', () => {
    const snapshot = projectUsageSpend(status({
      'claude-api': { gift: { usd_remaining: 5e307, usd_granted: 1e308, as_of: TICK,
        expires_at: iso(NOW + 24 * HOUR_MS), usd_burn_per_hour: 0 } },
    }), NOW);
    const row = rowOf(snapshot, 'claude-api');
    // roundTo(5e307, 1) overflows to Infinity; the row must stay finite.
    expect(row).toMatchObject({ unit: 'usd', verdict: 'behind', status: 'behind',
      usedPercent: 50, remainingUsd: 5e307, burnPerHour: 0,
      projectedUnusedUsd: 5e307, projectedUnusedPercent: 50,
      projectedUsedPercent: 50 });
    expectJsonSafe(snapshot);
  });

  it('reports a gift whose burn times hours overflows as unknown', () => {
    const snapshot = projectUsageSpend(status({
      devin: { gift: { usd_remaining: 100, usd_granted: 200, as_of: TICK,
        expires_at: FAR_RESET_S, usd_burn_per_hour: 1e300 } },
    }), NOW);
    const row = rowOf(snapshot, 'devin');
    expect(row).toMatchObject({ unit: 'usd', verdict: 'unknown', status: 'unknown',
      reason: 'projection out of range', remainingUsd: 100, usedPercent: 50,
      burnPerHour: 1e300, projectedUnusedUsd: null, projectedUnusedPercent: null,
      projectedUsedPercent: null });
    expect(Number.isFinite(row.hoursLeft)).toBe(true);
    expectJsonSafe(snapshot);
  });

  it('leaves ordinary zero and measured burn projections unchanged', () => {
    const snapshot = projectUsageSpend(status({
      zai: { use_it_all: { known: true, stale: false, used_pct: 30,
        reset_at: iso(NOW + 10 * HOUR_MS), burn_pct_per_hour: 0 } },
      local: { use_it_all: { known: true, stale: false, used_pct: 95,
        reset_at: iso(NOW + 10 * HOUR_MS), burn_pct_per_hour: 1 } },
      'claude-api': { gift: { usd_remaining: 40, usd_granted: 100, as_of: TICK,
        expires_at: iso(NOW + 10 * HOUR_MS), usd_burn_per_hour: 0 } },
    }), NOW);
    expect(rowOf(snapshot, 'zai')).toMatchObject({ verdict: 'behind', status: 'behind',
      usedPercent: 30, burnPerHour: 0, hoursLeft: 10, projectedUnusedPercent: 70,
      projectedUsedPercent: 30, summary: 'behind: 70% would go unused' });
    expect(rowOf(snapshot, 'local')).toMatchObject({ verdict: 'on-pace', status: 'on-pace',
      usedPercent: 95, burnPerHour: 1, projectedUnusedPercent: 0,
      projectedUsedPercent: 100, summary: 'on pace' });
    expect(rowOf(snapshot, 'claude-api')).toMatchObject({ unit: 'usd', verdict: 'behind',
      status: 'behind', remainingUsd: 40, usedPercent: 60, burnPerHour: 0,
      projectedUnusedUsd: 40, projectedUnusedPercent: 40,
      projectedUsedPercent: 60 });
    expectJsonSafe(snapshot);
  });
});
