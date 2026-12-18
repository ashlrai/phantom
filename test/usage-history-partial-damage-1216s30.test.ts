import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ledgerReader from '../src/core/fleet/runs-resource-ledger.js';
import type { ResourceLedgerV1 } from '../src/core/fleet/runs-resource-ledger.js';
import {
  readUsageHistory, recordLedgerUsage, USAGE_HISTORY_MAX_AGE_MS, USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageReading,
} from '../src/core/fleet/usage-history.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000;
const iso = (t: number): string => new Date(t).toISOString();
const RESET = iso(NOW + 3 * 24 * H);
const reading = (hoursAgo: number, usedPct: number, pool = 'synthetic-alpha'): UsageReading =>
  ({ pool, used_pct: usedPct, observed_at: iso(NOW - hoursAgo * H), reset_at: RESET, source: 'synthetic-test' });

const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'usage-history-partial-damage-')); dirs.push(d); return d; };
const writeHistory = (dir: string, rows: unknown[]): string => {
  mkdirSync(join(dir, 'metrics'), { recursive: true });
  const text = `${JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows })}\n`;
  writeFileSync(usageHistoryPath(dir), text);
  return text;
};
const mockLedger = (lanes: ResourceLedgerV1['lanes'] = []): void => {
  const ledger: ResourceLedgerV1 = {
    v: 1, generatedAt: iso(NOW), asOf: lanes.length ? iso(NOW) : null, lanes, apiSpend: null, jobsMalformedRows: null,
    sources: { status: lanes.length ? 'healthy' : 'missing', apiSpend: 'missing', jobs: 'missing' },
  };
  vi.spyOn(ledgerReader, 'readResourceLedger').mockImplementation(async (opts = {}) => {
    if (opts.recordHistory && opts.runsDir) {
      const rec = await recordLedgerUsage(opts.runsDir, ledger, NOW);
      if (rec.status === 'failed') return { ...ledger, sources: { ...ledger.sources, usageHistory: 'degraded' } };
    }
    return ledger;
  });
};

afterEach(() => { dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })); vi.restoreAllMocks(); });

describe('usage-history partial row damage', () => {
  it('marks valid envelope with malformed row degraded while preserving surviving points and damaged file', async () => {
    const dir = tmp(), first = reading(4, 24), second = reading(1, 32);
    const original = writeHistory(dir, [
      first,
      { pool: 'synthetic-beta', used_pct: 'corrupt', observed_at: iso(NOW - 2 * H), reset_at: RESET, source: 'synthetic-test' },
      second,
    ]);
    mockLedger([{
      lane: 'synthetic-alpha', running: 1, target: 1, held: false, window: 'weekly', usedPct: 35,
      creditsRemaining: null, resetAt: RESET, burnPctPerHour: null, tokensPerHour6h: null, projectedExhaustion: null,
      source: 'synthetic-test', deadSignal: null, observation: { source: 'synthetic-test', asOf: iso(NOW) },
    }]);

    const report = await readUsageHistory({ runsDir: dir, now: () => NOW });
    expect(report).toMatchObject({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'degraded' });
    expect(report.pools.map(p => p.pool)).toEqual(['synthetic-alpha']);
    expect(report.pools[0]).toMatchObject({
      pool: 'synthetic-alpha', used_pct: 35,
      points: [{ at: first.observed_at, used_pct: 24 }, { at: second.observed_at, used_pct: 32 }, { at: iso(NOW), used_pct: 35 }],
    });
    expect(await readUsageHistory({ runsDir: dir, now: () => NOW, storedOnly: true })).toMatchObject({
      source_state: 'degraded', evidence: 'stored-only', readOnly: true, pools: [{
        pool: 'synthetic-alpha', used_pct: 32, points: [{ at: first.observed_at, used_pct: 24 }, { at: second.observed_at, used_pct: 32 }],
      }],
    });
    expect(readFileSync(usageHistoryPath(dir), 'utf8')).toBe(original);
  });

  it('marks all-invalid rows degraded without fabricating zero usage', async () => {
    const dir = tmp();
    writeHistory(dir, [
      null,
      { pool: '../invalid', used_pct: 12, observed_at: iso(NOW - H), reset_at: RESET, source: 'synthetic-test' },
      { pool: 'synthetic-beta', used_pct: -1, observed_at: iso(NOW - H), reset_at: RESET, source: 'synthetic-test' },
    ]);
    mockLedger();
    expect(await readUsageHistory({ runsDir: dir, now: () => NOW }))
      .toEqual({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'degraded', pools: [] });
    expect(await readUsageHistory({ runsDir: dir, now: () => NOW, storedOnly: true }))
      .toMatchObject({ source_state: 'degraded', pools: [] });
  });

  it('does not classify valid retention-expired or future rows as structural corruption', async () => {
    const expired = reading(USAGE_HISTORY_MAX_AGE_MS / H + 2, 18), future = reading(-2, 77, 'synthetic-beta'), current = reading(1, 41);
    const mixedDir = tmp();
    writeHistory(mixedDir, [expired, future, current]);
    mockLedger();
    const mixed = await readUsageHistory({ runsDir: mixedDir, now: () => NOW });
    expect(mixed).toMatchObject({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'healthy' });
    expect(mixed.pools).toHaveLength(1);
    expect(mixed.pools[0]).toMatchObject({ pool: 'synthetic-alpha', used_pct: 41, points: [{ at: current.observed_at, used_pct: 41 }] });

    const prunedOnlyDir = tmp();
    writeHistory(prunedOnlyDir, [expired, future]);
    expect(await readUsageHistory({ runsDir: prunedOnlyDir, now: () => NOW }))
      .toEqual({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'missing', pools: [] });
  });

  it('preserves existing healthy and missing semantics', async () => {
    mockLedger();
    const healthyDir = tmp(), a = reading(3, 20), b = reading(1, 28);
    writeHistory(healthyDir, [a, b]);
    const healthy = await readUsageHistory({ runsDir: healthyDir, now: () => NOW });
    expect(healthy).toMatchObject({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'healthy' });
    expect(healthy.pools[0]).toMatchObject({
      pool: 'synthetic-alpha', used_pct: 28, points: [{ at: a.observed_at, used_pct: 20 }, { at: b.observed_at, used_pct: 28 }],
    });

    const missingDir = tmp();
    expect(await readUsageHistory({ runsDir: missingDir, now: () => NOW }))
      .toEqual({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'missing', pools: [] });
    expect(() => readFileSync(usageHistoryPath(missingDir))).toThrow();
  });
});
