import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetSkips, fleetSkips, readJobsTail } from '../src/cli/fleet-skips.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = Date.parse('2026-11-02T12:30:00Z');
const row = (event: string, hours: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event, ts: new Date(now - hours * 3_600_000).toISOString(), repo: 'phantom', pool: 'devin', ...extra });
const read = (...lines: string[]) => async () => lines;
afterEach(() => vi.restoreAllMocks());

const fixture = [
  row('launch', 1), row('precheck_skip', 1), row('precheck_skip', 2),
  row('launch', 1, { repo: 'locus', pool: 'claude-api' }), row('launch', 2, { repo: 'locus', pool: 'claude-api' }),
  row('launch', 8, { repo: 'old' }), row('finish', 1), 'not json', '[]',
];

it('counts per repo and lane, worst skip share first, within the window', async () => {
  const r = await fleetSkips(read(...fixture), 6, now);
  expect(r.totals).toEqual({ launches: 3, skips: 2, skip_share: 0.4 });
  expect(r.by_repo).toEqual([
    { name: 'phantom', launches: 1, skips: 2, skip_share: 2 / 3 },
    { name: 'locus', launches: 2, skips: 0, skip_share: 0 },
  ]);
  expect(r.by_lane.map(g => g.name)).toEqual(['devin', 'claude-api']);
  expect((await fleetSkips(read(...fixture), 12, now)).by_repo.map(g => g.name)).toContain('old');
});
it('counts the live skipped_empty+code spelling but not other skipped_empty rows', async () => {
  const r = await fleetSkips(read(
    row('launch', 1), row('skipped_empty', 1, { code: 10 }), row('precheck_skip', 2, { code: 11 }),
    row('skipped_empty', 1, { reason: 'task_empty_repeat_24h' }),
    row('skipped_empty', 1, { code: 10, applied: false }),
    row('precheck_parked', 1, { code: 13 }),
  ), 6, now);
  expect(r.totals).toEqual({ launches: 1, skips: 2, skip_share: 2 / 3 });
});
it('only reads the last 3000 lines and reports unreadable metrics as unknown', async () => {
  const reader = vi.fn(async (_n: number) => Array.from({ length: 3001 }, () => row('launch', 1)));
  expect((await fleetSkips(reader, 6, now)).totals!.launches).toBe(3000);
  expect(reader).toHaveBeenCalledWith(3000);
  expect(await fleetSkips(async () => null, 6, now)).toMatchObject({ known: false, totals: null });
});
it('discloses a retained-tail cut as ledgerTruncated in JSON and a note in text', async () => {
  const cut = async () => ({ lines: fixture, truncated: true });
  expect(await fleetSkips(cut, 6, now)).toMatchObject({ known: true, ledgerTruncated: true });
  expect((await fleetSkips(read(...fixture), 6, now)).ledgerTruncated).toBe(false);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetSkips(['--json'], cut, now)).toBe(0);
  expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ ledgerTruncated: true });
  expect(await cmdFleetSkips([], cut, now)).toBe(0);
  expect(String(log.mock.calls.at(-1)![0])).toMatch(
    /^Job history covered only the newest 3000 lines within the newest 8 MiB of metrics\/jobs\.jsonl; older rows were not counted\.\nphantom: /);
});
it('the default reader flags byte and line cuts and drops the torn first line', async () => {
  const dir = join(homedir(), '.ashlr-runs', 'metrics');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'jobs.jsonl');
  await rm(path, { force: true });
  expect(await readJobsTail(3000)).toBeNull();
  try {
    // Over 3000 lines inside the byte bound: the line cap cuts older rows.
    await writeFile(path, `${Array.from({ length: 3001 }, (_, i) => row('launch', 1, { seq: i })).join('\n')}\n`);
    const byLines = await readJobsTail(3000);
    expect(byLines).toMatchObject({ truncated: true });
    expect(byLines !== null && !Array.isArray(byLines) ? byLines.lines.length : -1).toBe(3000);
    // Over the 8 MiB byte bound: older bytes are cut and the torn first line dropped.
    await writeFile(path, `${'x'.repeat(8 * 1024 * 1024)}\n${row('launch', 1)}\n${row('precheck_skip', 1)}\n`);
    const byBytes = await readJobsTail(3000);
    expect(byBytes).toMatchObject({ truncated: true });
    expect(byBytes !== null && !Array.isArray(byBytes) ? byBytes.lines : []).toEqual([
      expect.stringContaining('"event":"launch"'), expect.stringContaining('"event":"precheck_skip"'),
    ]);
    // A small ledger reads whole: no cut flag.
    await writeFile(path, `${row('launch', 1)}\n`);
    expect(await readJobsTail(3000)).toMatchObject({ truncated: false });
  } finally {
    await rm(path, { force: true });
  }
});
it('registers the verb; prints one plain line per repo, json, and exits 2 on bad --hours', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect((await FLEET_SUBCOMMAND_LOADERS['skips']!()).cmdFleetSkips).toBe(cmdFleetSkips);
  expect(await cmdFleetSkips([], read(...fixture), now)).toBe(0);
  expect(log.mock.calls[0]![0]).toBe('phantom: 1 launches, 2 skips, 66.7% skipped\nlocus: 2 launches, 0 skips, 0.0% skipped');
  expect(await cmdFleetSkips(['--hours', '12', '--json'], read(...fixture), now)).toBe(0);
  expect(JSON.parse(log.mock.calls[1]![0])).toMatchObject({ schema: 'fleet.skips.v1', window_hours: 12 });
  const reader = vi.fn(read());
  for (const args of [['--hours'], ['--hours', 'x'], ['--hours', '0'], ['--hours', '-1'], ['--bogus']])
    expect(await cmdFleetSkips(args, reader, now)).toBe(2);
  expect(await cmdFleetSkips(['--help'], reader)).toBe(0);
  expect(reader).not.toHaveBeenCalled();
});
