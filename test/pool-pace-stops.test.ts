import { link, lstat, mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { reservePace } from '../src/core/usage/reserve-pace.js';
import { buildFleetPace, readFleetPace } from '../src/core/fleet/pace-verdict.js';
import { readPoolSources } from '../src/core/fleet/pool-evidence.js';
import { paceStops } from '../src/core/fleet/pace-stops.js';
import { cmdPoolWhy } from '../src/cli/pool-why.js';
import { cmdPool } from '../src/cli/pool.js';
import { cmdFleetPace } from '../src/cli/fleet-pace.js';
const now = Date.parse('2026-11-21T12:00:00Z'), at = (h: number) => new Date(now + h * 3_600_000).toISOString();
let root: string;
afterEach(async () => { vi.restoreAllMocks(); if (root) await rm(root, { recursive: true, force: true }); });
const input = (usedPct = 75, hoursLeft = 150, burnPctPerHour: number | null = 1.7) => ({ id: 'claude', usedPct, hoursLeft, burnPctPerHour, resetAt: at(hoursLeft) });
const report = (used = 75, hours = 150, burn: number | null = 1.7) => buildFleetPace({ generatedAt: at(0), pools: [input(used, hours, burn)] }, now);

it('handles help and invalid pool why input without reading pool data', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = vi.fn(async () => report());
  for (const flag of ['--help', '-h']) {
    expect(await cmdPoolWhy([flag], read)).toBe(0);
    expect(await cmdPoolWhy(['claude', flag], read)).toBe(0);
    expect(await cmdPool(['why', flag], { readPace: read })).toBe(0);
  }
  expect(log).toHaveBeenCalledWith('Usage: phm pool why <pool> [--json]');
  expect(error).not.toHaveBeenCalled();
  for (const args of [[], ['../bad'], ['claude', '--wat'], ['claude', '--json', '--json']]) expect(await cmdPoolWhy(args, read)).toBe(2);
  expect(read).not.toHaveBeenCalled();
});
it('uses the full allowance, shows the measured empty time and keeps unknowns unknown', () => {
  expect(reservePace(input())).toMatchObject({ verdict: 'over', safeBurnPerHour: 25 / 150 });
  expect(reservePace(input()).line).toContain('empty in about 15 h');
  expect(reservePace(input(99, 10, 1)).safeBurnPerHour).toBe(0.1);
  expect(reservePace(input(20, 10, 1)).verdict).toBe('ok');
  expect(reservePace(input(75, 150, null))).toMatchObject({ verdict: 'unknown', hoursToEmpty: null });
});
it('reads every budget pool, prefers the last pair and falls back to reported burn', async () => {
  root = await mkdtemp(join(tmpdir(), 'pace-'));
  await mkdir(join(root, 'queue')); await mkdir(join(root, 'metrics'));
  await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at(0), budget: {
    claude: { use_it_all: { known: true, stale: false, used_pct: 75, observed_at: at(0), hours_to_reset: 150, reset_at: at(150), burn_pct_per_hour: 1 } },
    gemini: { use_it_all: { used_pct: 20, observed_at: at(0), hours_to_reset: 10, burn_pct_per_hour: 1 } }, grok: {},
  } }));
  await writeFile(join(root, 'metrics/usage-history.json'), JSON.stringify({ schema: 'fleet.usage-history.v1', v: 1, rows: [-1, 0].map(h => ({ pool: 'claude', used_pct: 75 + 1.7 * h, observed_at: at(h), reset_at: at(150), source: null })) }));
  const data = await readFleetPace({ runsDir: root, now: () => now });
  expect(data.pools.filter(p => ['claude', 'gemini', 'grok'].includes(p.pool))).toMatchObject([{ pool: 'claude', verdict: 'over', recentPerHour: 1.7 }, { pool: 'gemini', verdict: 'ok' }, { pool: 'grok', verdict: 'unknown' }]);
});

it('ages quota from its capture time even when the dispatcher republishes it on a fresh tick', async () => {
  root = await mkdtemp(join(tmpdir(), 'pace-capture-'));
  await mkdir(join(root, 'queue'));
  await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at(0), budget: {
    claude: { weekly_used_pct: 100, as_of: Date.parse(at(-25)) / 1000, reset_at: at(12) },
    gemini: { weekly_used_pct: 100, reset_at: at(12) },
    grok: { weekly_used_pct: 100, observed_at: at(1), reset_at: at(12) },
    zai: { observed_at: at(0), use_it_all: { used_pct: 100, reset_at: at(12) } },
    cursor: { weekly_used_pct: 100, as_of: at(-2), reset_at: at(12) },
  } }));
  await writeFile(join(root, 'queue/cursor-reading.json'), JSON.stringify({
    pct: 20, ts: at(-1), reset_at: at(12),
  }));
  const data = await readFleetPace({ runsDir: root, now: () => now });
  const rows = Object.fromEntries(data.pools.map(p => [p.pool, p]));
  expect(rows.claude).toMatchObject({ verdict: 'stale', ageHours: 25, usedPct: null });
  for (const pool of ['gemini', 'grok', 'zai']) {
    expect(rows[pool]).toMatchObject({ state: 'unknown', usedPct: null });
  }
  expect(rows.cursor).toMatchObject({ usedPct: 20, source: 'queue/cursor-reading.json' });
});
it('plans by default, applies and clears owned stops, preserving foreign files and links', async () => {
  root = await mkdtemp(join(tmpdir(), 'pace-'));
  const file = join(root, 'STOP-docs'), config = { claude: ['docs'] };
  await paceStops(report(), root, config); await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await paceStops(report(100), root, config, true); expect(await readFile(file, 'utf8')).toBe('written-by: phm pools pace\nclaude is spent\n');
  await paceStops(report(75, 150, null), root, config, true); expect(await readFile(file, 'utf8')).toContain('written-by');
  await paceStops(report(20, 10, 1), root, config, true); await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(file, 'manual hold\n'); await paceStops(report(), root, config, true); await paceStops(report(20, 10, 1), root, config, true);
  expect(await readFile(file, 'utf8')).toBe('manual hold\n'); await rm(file);
  const target = join(root, 'manual'), content = 'written-by: phm pools pace\nmanual hold\n';
  await writeFile(target, content); await symlink(target, file, 'file');
  expect(await paceStops(report(20, 10, 1), root, config, true)).toMatchObject({ plans: [{ action: 'keep' }] });
  expect((await lstat(file)).isSymbolicLink()).toBe(true);
  expect(await readFile(target, 'utf8')).toBe(content);
  await expect(paceStops(report(), root, { claude: ['../docs'] }, true)).rejects.toThrow();
  vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
  await writeFile(join(root, 'loops.json'), JSON.stringify(config));
  expect(await cmdFleetPace(['--write-stops', root, '--loops', join(root, 'loops.json'), '--json'], { read: async () => report() })).toBe(0);
  expect(await cmdFleetPace(['--apply'], { read: async () => report() })).toBe(2);
});

it('leaves marker-like hard links and directories alone', async () => {
  root = await mkdtemp(join(tmpdir(), 'pace-foreign-'));
  const file = join(root, 'STOP-docs'), target = join(root, 'manual'), config = { claude: ['docs'] };
  const content = 'written-by: phm pools pace\nmanual hold\n';
  await writeFile(target, content); await link(target, file);
  expect(await paceStops(report(20, 10, 1), root, config, true)).toMatchObject({ plans: [{ action: 'keep' }] });
  expect(await readFile(file, 'utf8')).toBe(content);
  expect(await readFile(target, 'utf8')).toBe(content);
  await rm(file); await mkdir(file);
  expect(await paceStops(report(20, 10, 1), root, config, true)).toMatchObject({ plans: [{ action: 'keep' }] });
  expect((await lstat(file)).isDirectory()).toBe(true);
});

it('explains free slots, stale provider records, history and exhausted pools without negative burn', async () => {
  root = await mkdtemp(join(tmpdir(), 'pool-'));
  await mkdir(join(root, 'queue')); await mkdir(join(root, 'metrics'));
  await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at(0), lanes: {
    'codex-local': { running: 1, target: 3 }, 'devin-flash': { running: 0, target: 2 }, devin: { target: 0 },
  }, budget: { 'codex-personal': { weekly_used_pct: 100, reset_at: at(12), observed_at: at(0) } } }));
  await writeFile(join(root, 'queue/grok-reading.json'), JSON.stringify({ pct: 30, ts: now / 1000 - 72 * 3600, reset_at: (now / 1000) + 3600, src: 'provider' }));
  await writeFile(join(root, 'metrics/usage-history.json'), JSON.stringify({ schema: 'fleet.usage-history.v1', v: 1,
    rows: [-1, 0].map(h => ({ pool: 'cursor', used_pct: 20 + h, observed_at: at(h), reset_at: at(10), source: 'provider' })) }));
  const read = () => readFleetPace({ runsDir: root, now: () => now });
  const data = await read(), rows = Object.fromEntries(data.pools.map(p => [p.pool, p]));
  expect(data.pools).toHaveLength(11);
  expect(rows['codex-local']).toMatchObject({ state: 'behind', verdict: 'free', headroom: { slots: 2 } });
  expect(rows['codex-local']!.headroom!.ramBytes).toBeGreaterThan(0);
  expect(rows['devin-flash']).toMatchObject({ state: 'behind', verdict: 'free', headroom: { slots: 2 } });
  expect(rows.grok).toMatchObject({ verdict: 'stale', ageHours: 72, usedPct: null, line: 'grok: stale (72h); refresh the provider reading' });
  expect(rows['codex-personal']).toMatchObject({ state: 'ahead', verdict: 'spent', safeBurnPerHour: 0, line: `codex-personal: spent until ${at(12)}` });
  expect(rows.cursor).toMatchObject({ usedPct: 20, recentPerHour: 1, source: 'metrics/usage-history.json' });
  expect(rows.devin!.source).toContain('queue/devin-reading.json');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdPoolWhy(['grok', '--json'], read)).toBe(0);
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ schema: 'pool.why.v1', verdict: 'stale', explanation: expect.stringContaining('stale (72h)') });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdPool(['why', '../bad'])).toBe(2);
  expect(await cmdPoolWhy(['absent'], read)).toBe(1);
  expect(error).toHaveBeenCalledTimes(2);
});

it('leaves codex-local CPU headroom unknown on win32, where os.loadavg() is a [0,0,0] stub', async () => {
  root = await mkdtemp(join(tmpdir(), 'pool-'));
  const lanes = { 'codex-local': { running: 1, target: 3 } };
  const win = await readPoolSources(root, {}, lanes, [], now, null, () => 'win32');
  expect(win['codex-local']!.headroom).toMatchObject({ slots: 2 });
  expect(win['codex-local']!.headroom!.ramBytes).toBeGreaterThan(0);
  expect(win['codex-local']!.headroom!.cpuCores).toBeUndefined();
  const posix = await readPoolSources(root, {}, lanes, [], now, null, () => 'linux');
  expect(typeof posix['codex-local']!.headroom!.cpuCores).toBe('number');
});

it('omits the CPU claim from a pace line whose cpu headroom was never measured', () => {
  const data = buildFleetPace({ generatedAt: at(0), pools: [
    { id: 'codex-local', usedPct: null, hoursLeft: null, burnPctPerHour: null, resetAt: null,
      headroom: { slots: 2, ramBytes: 8 * 1024 ** 3 } },
    { id: 'devin-flash', usedPct: null, hoursLeft: null, burnPctPerHour: null, resetAt: null,
      headroom: { slots: 1, ramBytes: 4 * 1024 ** 3, cpuCores: 4 } },
  ] }, now);
  const rows = Object.fromEntries(data.pools.map(p => [p.pool, p]));
  expect(rows['codex-local']!.line).toContain('RAM bytes');
  expect(rows['codex-local']!.line).not.toContain('CPU cores');
  expect(rows['codex-local']!.line).not.toContain('undefined');
  expect(rows['devin-flash']!.line).toContain('4.0 CPU cores available');
});
