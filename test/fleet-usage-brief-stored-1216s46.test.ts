import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief, USAGE_BRIEF_SCHEMA } from '../src/cli/fleet-usage-brief.js';
import { readStoredUsageBrief } from '../src/core/fleet/usage-brief-stored.js';
import { USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageHistoryV1, type UsageReading } from '../src/core/fleet/usage-history.js';

const ledger = vi.hoisted(() => vi.fn(async () => ({ lanes: [], sources: { status: 'healthy', usageHistory: 'healthy' } })));
vi.mock('../src/core/fleet/runs-resource-ledger.js', () => ({ readResourceLedger: ledger }));

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000, D = 24 * H;
const iso = (time: number): string => new Date(time).toISOString();
const MARKER = 'PRIVATE-BRIEF-EXTRA-7z9';
const dirs: string[] = [];

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'usage-brief-stored-'));
  dirs.push(dir);
  return dir;
}
async function writeHistory(dir: string, rows: unknown[]): Promise<string> {
  await mkdir(join(dir, 'metrics'), { recursive: true });
  const path = usageHistoryPath(dir);
  await writeFile(path, `${JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows, private_extra: `/private/brief-test/${MARKER}` })}\n`);
  return path;
}
const rowsFor = (base: number, marker = false): unknown[] => [
  { pool: 'claude', used_pct: 20, observed_at: iso(base - 2 * H), reset_at: iso(base + 3 * D),
    source: marker ? `fixture ${MARKER}` : 'fixture', nested: marker ? { path: `/private/brief-test/${MARKER}` } : undefined },
  { pool: 'claude', used_pct: 24, observed_at: iso(base - H), reset_at: iso(base + 3 * D), source: 'fixture' },
  { pool: 'devin', used_pct: 0, observed_at: iso(base - H), reset_at: iso(base + 3 * D), source: 'fixture' },
];
const out = (log: ReturnType<typeof vi.spyOn>): string => log.mock.calls.map(call => String(call[0])).join('\n');

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ledger.mockClear();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('phm fleet usage-brief --stored-only', () => {
  it('projects stored evidence through the real CLI in JSON and text without provider reads or store mutation', async () => {
    const dir = await tmp();
    const base = Date.now();
    const path = await writeHistory(dir, rowsFor(base, true));
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    const beforeBytes = await readFile(path);
    const beforeMtime = (await stat(path)).mtimeMs;
    const beforeMetrics = (await readdir(join(dir, 'metrics'))).sort();
    const beforeRoot = (await readdir(dir)).sort();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    expect(await cmdFleetUsageBrief(['--stored-only', '--json'])).toBe(0);
    const rawJson = String(log.mock.calls[0]![0]);
    const doc = JSON.parse(rawJson) as Record<string, any>;
    expect(rawJson).not.toContain(MARKER);
    expect(rawJson).not.toContain('/private/brief-test');
    expect(doc).toMatchObject({ schema: USAGE_BRIEF_SCHEMA, v: 1, source_state: 'healthy', source_mode: 'stored-only',
      readOnly: true, pools_total: 2, pools_omitted: 0, truncated: false });
    expect(Number.isFinite(Date.parse(String(doc.generated_at)))).toBe(true);
    expect(doc.pools.map((pool: any) => pool.pool)).toEqual(['claude', 'devin']);
    expect(doc.pools[0]).toMatchObject({ used_pct: 24, observed_at: iso(base - H), reset_at: iso(base + 3 * D) });
    expect(doc.pools[1]).toMatchObject({ used_pct: 0, observed_at: iso(base - H) });

    expect(await cmdFleetUsageBrief(['--stored-only', '--pool', 'devin', '--json'])).toBe(0);
    const match = JSON.parse(String(log.mock.calls[1]![0])) as any;
    expect(match.selection).toEqual({ pool: 'devin', matched: true });
    expect(match.pools.map((pool: any) => pool.pool)).toEqual(['devin']);
    expect(await cmdFleetUsageBrief(['--stored-only', '--pool', 'ghost', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls[2]![0]))).toMatchObject({ selection: { pool: 'ghost', matched: false }, pools: [] });

    log.mockClear();
    expect(await cmdFleetUsageBrief(['--stored-only'])).toBe(0);
    const text = out(log);
    expect(text).toContain('Stored-only projection: no provider was probed and no history was recorded');
    expect(text).toContain('generated time is projection time only');
    expect(text).toContain('claude: 24% used');
    expect(text).toContain('devin: 0% used');
    expect(text).not.toContain('may record fresh observations');
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain('/private/brief-test');
    expect(JSON.stringify(log.mock.calls)).not.toContain(MARKER);

    expect(await readFile(path)).toEqual(beforeBytes);
    expect((await stat(path)).mtimeMs).toBe(beforeMtime);
    expect((await readdir(join(dir, 'metrics'))).sort()).toEqual(beforeMetrics);
    expect((await readdir(dir)).sort()).toEqual(beforeRoot);
    expect(ledger).not.toHaveBeenCalled();
  });

  it('uses a fixed projection clock in the helper and preserves the original reading times', async () => {
    const dir = await tmp();
    const rows = rowsFor(NOW) as UsageReading[];
    await writeHistory(dir, rows);
    const report = await readStoredUsageBrief({ runsDir: dir, now: () => NOW, pool: 'claude' });
    expect(report).toMatchObject({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'healthy',
      source_mode: 'stored-only', readOnly: true });
    expect(report.pools).toHaveLength(1);
    expect(report.pools[0]).toMatchObject({ pool: 'claude', used_pct: 24, observed_at: iso(NOW - H), reset_at: iso(NOW + 3 * D),
      runway: { verdict: 'runs dry early', pace_per_hour: 4, runway_hours: 19, hours_to_reset: 72, hours_early: 53,
        target_pace_per_hour: 1.06 } });
    expect(report.pools[0]!.points).toEqual([
      { at: iso(NOW - 2 * H), used_pct: 20 }, { at: iso(NOW - H), used_pct: 24 },
    ]);
    expect(ledger).not.toHaveBeenCalled();
  });

  it('keeps absent history missing without creating metrics, while damaged evidence is degraded', async () => {
    const dir = await tmp();
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--stored-only', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ source_state: 'missing', source_mode: 'stored-only', readOnly: true, pools: [] });
    expect(await readdir(dir)).toEqual([]);

    for (const kind of ['malformed', 'wrong-schema', 'unreadable'] as const) {
      const damaged = join(dir, kind);
      await mkdir(join(damaged, 'metrics'), { recursive: true });
      const path = usageHistoryPath(damaged);
      if (kind === 'malformed') await writeFile(path, '{broken');
      else if (kind === 'wrong-schema') await writeFile(path, '{"schema":"other","rows":[]}');
      else await mkdir(path);
      const inventory = (await readdir(join(damaged, 'metrics'))).sort();
      vi.stubEnv('ASHLR_RUNS_DIR', damaged);
      log.mockClear();
      expect(await cmdFleetUsageBrief(['--stored-only', '--json'])).toBe(1);
      const raw = String(log.mock.calls[0]![0]);
      expect(JSON.parse(raw)).toMatchObject({ source_state: 'degraded', source_mode: 'stored-only', readOnly: true, pools: [] });
      expect(raw).not.toContain(damaged);
      expect(raw).not.toContain('{broken');
      expect((await readdir(join(damaged, 'metrics'))).sort()).toEqual(inventory);
      if (kind !== 'unreadable') expect(await readFile(path, 'utf8')).toBe(kind === 'malformed' ? '{broken' : '{"schema":"other","rows":[]}');
    }
    expect(ledger).not.toHaveBeenCalled();
  });

  it('keeps default measured mode and preserves injection caller shape', async () => {
    const dir = await tmp();
    await writeHistory(dir, rowsFor(Date.now()));
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--json'])).toBe(0);
    const fresh = JSON.parse(String(log.mock.calls[0]![0])) as Record<string, unknown>;
    expect(fresh.source_mode).toBeUndefined();
    expect(fresh.readOnly).toBeUndefined();
    expect(ledger).toHaveBeenCalledWith(expect.objectContaining({ recordHistory: true }));
    ledger.mockClear();

    log.mockClear();
    expect(await cmdFleetUsageBrief([])).toBe(0);
    expect(out(log)).toContain('may record fresh observations locally');
    expect(out(log)).not.toContain('Stored-only projection');

    const empty: UsageHistoryV1 = { schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'missing', pools: [] };
    const read = vi.fn(async () => empty);
    expect(await cmdFleetUsageBrief(['--stored-only', '--json'], read)).toBe(0);
    expect(read).toHaveBeenNthCalledWith(1, undefined, true);
    expect(await cmdFleetUsageBrief(['--json'], read)).toBe(0);
    expect(read).toHaveBeenNthCalledWith(2, undefined);
  });

  it('refuses duplicate, ambiguous or valued flags before any read and documents stored-only help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = vi.fn(async (): Promise<UsageHistoryV1> => ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'missing', pools: [] }));
    for (const args of [
      ['--stored-only', '--stored-only'], ['--stored-only=true'], ['--stored-only', 'true'],
      ['--stored-only', '--help'], ['--pool', '--stored-only'], ['--pool', 'devin', '--pool', 'claude', '--stored-only'],
      ['--json', '--json', '--stored-only'],
    ]) {
      expect(await cmdFleetUsageBrief(args, read)).toBe(2);
    }
    expect(read).not.toHaveBeenCalled();
    expect(ledger).not.toHaveBeenCalled();
    log.mockClear();
    expect(await cmdFleetUsageBrief(['--help'], read)).toBe(0);
    const help = String(log.mock.calls[0]![0]);
    expect(help).toContain('[--stored-only]');
    expect(help).toContain('no provider is probed');
    expect(help).toContain('no observation is recorded');
    expect(help).toContain('generated time is projection time');
    expect(read).not.toHaveBeenCalled();
  });
});
