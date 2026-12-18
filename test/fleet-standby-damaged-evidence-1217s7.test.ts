import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief } from '../src/cli/fleet-usage-brief.js';
import { readStoredUsageBrief } from '../src/core/fleet/usage-brief-stored.js';
import { USAGE_HISTORY_MAX_AGE_MS, USAGE_HISTORY_MAX_ROWS, USAGE_HISTORY_SCHEMA, usageHistoryPath } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-17T12:00:00Z');
const iso = (time: number) => new Date(time).toISOString();
const first = { pool: 'fixture-clean', used_pct: 21, observed_at: iso(now - 7_200_000), reset_at: iso(now + 86_400_000), source: 'fixture-source' };
const latest = { ...first, used_pct: 24, observed_at: iso(now - 3_600_000) };
const damaged = { ...latest, pool: 'fixture-damaged', used_pct: 'invalid-reading', source: 'damaged-fixture-source' };
const expired = { ...first, observed_at: iso(now - USAGE_HISTORY_MAX_AGE_MS) };
const future = { ...first, observed_at: iso(now + 1) };

let runsDir: string;
beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'standby-damaged-'));
  await mkdir(join(runsDir, 'metrics'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(runsDir, { recursive: true, force: true });
});

async function writeSnapshot(rows: unknown[]) {
  const path = usageHistoryPath(runsDir);
  await writeFile(path, JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows }));
  return { path, bytes: await readFile(path) };
}

async function project(rows: unknown[], pool?: string) {
  const { path, bytes } = await writeSnapshot(rows);
  const result = await readStoredUsageBrief({ runsDir, now: () => now, pool });
  expect((await readFile(path)).equals(bytes)).toBe(true);
  return result;
}

const measuredPool = {
  pool: first.pool, used_pct: latest.used_pct, observed_at: latest.observed_at, reset_at: latest.reset_at,
  points: [first, latest].map(row => ({ at: row.observed_at, used_pct: row.used_pct })),
};

describe('stored standby usage row integrity', () => {
  it('retains measured observations and marks a mixed snapshot degraded', async () => {
    const report = await project([first, damaged, latest]);
    expect(report).toMatchObject({
      source_state: 'degraded', generated_at: iso(now), source_mode: 'stored-only', readOnly: true,
      pools: [measuredPool],
    });
    expect(JSON.stringify(report)).not.toContain('fixture-source');
    expect(JSON.stringify(report)).not.toContain('invalid-reading');
    expect(JSON.stringify(report)).not.toContain(runsDir);
  });

  it('marks an invalid-only snapshot degraded even when no pools survive', async () => {
    expect(await project([null, damaged, { ...first, observed_at: 'invalid-time' }]))
      .toMatchObject({ source_state: 'degraded', pools: [] });
  });

  it('keeps a genuinely empty snapshot missing', async () => {
    expect(await project([])).toMatchObject({ source_state: 'missing', pools: [] });
  });

  it('keeps valid expired and future observations missing when projection prunes them', async () => {
    expect(await project([expired, future])).toMatchObject({ source_state: 'missing', pools: [] });
    expect(await project([expired, first, latest, future])).toMatchObject({ source_state: 'healthy', pools: [measuredPool] });
  });

  it('detects malformed rows even outside the retention window', async () => {
    expect(await project([{ ...expired, reset_at: 'invalid-reset' }, future]))
      .toMatchObject({ source_state: 'degraded', pools: [] });
  });

  it('keeps a valid snapshot healthy when the global row cap prunes an older pool', async () => {
    const older = { ...first, pool: 'fixture-pruned' };
    const rows = [older, ...Array<unknown>(USAGE_HISTORY_MAX_ROWS).fill(latest)];
    expect(await project(rows)).toMatchObject({ source_state: 'healthy', pools: [{ pool: latest.pool, used_pct: latest.used_pct, observed_at: latest.observed_at }] });
  });

  it('classifies damage outside the selected pool and propagates degraded evidence through the CLI', async () => {
    expect(await project([first, latest, damaged], first.pool))
      .toMatchObject({ source_state: 'degraded', pools: [measuredPool] });

    const { path, bytes } = await writeSnapshot([first, latest, damaged]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = vi.fn((pool?: string, _storedOnly?: boolean, selectedDir?: string) =>
      readStoredUsageBrief({ pool, runsDir: selectedDir, now: () => now }));
    expect(await cmdFleetUsageBrief(['--stored-only', '--runs-dir', runsDir, '--pool', first.pool, '--json'], read)).toBe(1);
    expect(read).toHaveBeenCalledWith(first.pool, true, runsDir);
    const output = String(log.mock.lastCall?.[0]);
    expect(JSON.parse(output)).toMatchObject({
      source_state: 'degraded', source_mode: 'stored-only', readOnly: true, generated_at: iso(now),
      selection: { pool: first.pool, matched: true },
      pools: [{ pool: first.pool, used_pct: latest.used_pct, observed_at: latest.observed_at, reset_at: latest.reset_at }],
    });
    expect(output).not.toContain(runsDir);
    expect(output).not.toContain('fixture-source');
    expect(output).not.toContain('invalid-reading');
    expect((await readFile(path)).equals(bytes)).toBe(true);
  });
});
