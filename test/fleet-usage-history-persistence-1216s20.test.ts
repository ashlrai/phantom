import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { readUsageHistory, usageHistoryPath } from '../src/core/fleet/usage-history.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000;
const iso = (t: number): string => new Date(t).toISOString();
const RESET = iso(NOW + 3 * 24 * H);
const prior = { pool: 'claude', used_pct: 40, observed_at: iso(NOW - 2 * H), reset_at: RESET, source: 'test' } as const;
const fresh = { pool: 'claude', used_pct: 45, observed_at: iso(NOW - H), reset_at: RESET, source: 'test' } as const;

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-usage-history-persist-'));
  dirs.push(dir);
  return dir;
};

function writeStatus(dir: string, usedPct: number, observedAt: string): void {
  mkdirSync(join(dir, 'queue'), { recursive: true });
  writeFileSync(join(dir, 'queue/status.json'), JSON.stringify({
    last_tick: observedAt,
    lanes: { claude: { running: 1, target: 2 } },
    budget: { claude: { weekly_used_pct: usedPct, reset_at: RESET, observed_at: observedAt, source: 'test' } },
  }));
}

afterEach(() => {
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
  vi.restoreAllMocks();
});

describe('usage history persistence receipts', () => {
  it('marks failed new-sample publication degraded, recovers on the next write, and keeps unchanged samples healthy', async () => {
    const dir = tmp();
    const metrics = join(dir, 'metrics');
    mkdirSync(metrics, { recursive: true, mode: 0o700 });
    writeFileSync(usageHistoryPath(dir), `${JSON.stringify({ schema: 'fleet.usage-history.v1', rows: [prior] })}\n`);
    writeStatus(dir, fresh.used_pct, fresh.observed_at);

    chmodSync(metrics, 0o500);
    const degraded = await readUsageHistory({ runsDir: dir, now: () => NOW });
    expect(degraded.source_state).toBe('degraded');
    expect(degraded.pools).toHaveLength(1);
    expect(degraded.pools[0]).toMatchObject({
      pool: 'claude',
      used_pct: fresh.used_pct,
      observed_at: fresh.observed_at,
      points: [
        { at: prior.observed_at, used_pct: prior.used_pct },
        { at: fresh.observed_at, used_pct: fresh.used_pct },
      ],
    });
    expect(JSON.parse(readFileSync(usageHistoryPath(dir), 'utf8'))).toEqual({
      schema: 'fleet.usage-history.v1',
      rows: [prior],
    });

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageHistory(['--json'], async () => degraded)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ source_state: 'degraded' });

    chmodSync(metrics, 0o700);
    const recovered = await readUsageHistory({ runsDir: dir, now: () => NOW });
    expect(recovered.source_state).toBe('healthy');
    expect(JSON.parse(readFileSync(usageHistoryPath(dir), 'utf8'))).toEqual({
      schema: 'fleet.usage-history.v1',
      rows: [prior, fresh],
    });

    const unchanged = await readUsageHistory({ runsDir: dir, now: () => NOW });
    expect(unchanged.source_state).toBe('healthy');
    expect(unchanged.pools[0]).toMatchObject({
      pool: 'claude',
      used_pct: fresh.used_pct,
      points: [
        { at: prior.observed_at, used_pct: prior.used_pct },
        { at: fresh.observed_at, used_pct: fresh.used_pct },
      ],
    });
    expect(JSON.parse(readFileSync(usageHistoryPath(dir), 'utf8'))).toEqual({
      schema: 'fleet.usage-history.v1',
      rows: [prior, fresh],
    });
  });
});
