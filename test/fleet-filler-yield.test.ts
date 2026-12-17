import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetFillerYield, fleetFillerYield, FILLER_ID } from '../src/cli/fleet-filler-yield.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = Date.parse('2026-11-03T12:00:00Z');
const row = (event: string, job: string, hours = 1, extra = {}) => JSON.stringify({ event, job,
  ts: new Date(now - hours * 3_600_000).toISOString(), ...extra });
const read = (...rows: string[]) => async () => rows.join('\n');
const J = (n: number) => `RQ-FOO${n}A123456Q8`;
afterEach(() => vi.restoreAllMocks());

it('matches only author-filler ids', () => {
  expect(FILLER_ID.test('RQ-FOO1A123456Q8')).toBe(true);
  for (const bad of ['RQ-FOO1A123456Q9', 'RQ-FOOA123456Q8', 'rq-FOO1A1Q8', 'RQ-FOO1A1Q8x', 'RQ-PHX-X03', 'XRQ-FOO1A1Q8']) expect(FILLER_ID.test(bad)).toBe(false);
});

it('counts per repo from a fixture file, joins repo via launch, and ignores other ids, codes, old and future rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'filler-yield-'));
  try {
    const path = join(dir, 'jobs.jsonl');
    await writeFile(path, [
      row('launch', J(1), 2, { repo: 'phantom' }), row('launch', J(2), 2, { repo: 'phantom' }),
      row('precheck_skip', J(3), 1, { repo: 'phantom', code: 13 }), row('precheck_skip', J(4), 1, { repo: 'phantom', code: 7 }),
      row('finish', J(1), 1, { empty: true }), row('finish', J(2), 1, { empty: 'true' }),
      row('outcome', J(1), 1, { state: 'MERGED' }), row('outcome', J(1), 0.5, { state: 'MERGED' }), row('outcome', J(2), 1, { state: 'CLOSED' }),
      row('launch', 'RQ-PHX-REAL03', 1, { repo: 'phantom' }), row('launch', J(5), 7, { repo: 'phantom' }), row('launch', J(6), -1, { repo: 'phantom' }),
      row('launch', J(7), 1, { repo: 'other' }), '{', 'null', '[]'].join('\n'));
    const report = await fleetFillerYield(() => readFile(path, 'utf8'), 6, now);
    expect(report.known).toBe(true);
    expect(report.repos).toEqual([
      { repo: 'other', launches: 1, skips: 0, empty_finishes: 0, merged: 0, rows: 1, yield: 0, red: false },
      { repo: 'phantom', launches: 2, skips: 1, empty_finishes: 1, merged: 1, rows: 9, yield: 1 / 3, red: false },
    ]);
    expect(report.red).toBe(false);
    expect((await fleetFillerYield(() => readFile(path, 'utf8'), 24, now)).repos[1]!.launches).toBe(3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('filler-yield is red only when skips are over half of 10 or more rows', async () => {
  const skips = (n: number, repo: string) => Array.from({ length: n }, (_, i) => row('precheck_skip', J(100 + i), 1, { repo, code: 13 }));
  const launches = (n: number, repo: string) => Array.from({ length: n }, (_, i) => row('launch', J(200 + i), 1, { repo }));
  const r = await fleetFillerYield(read(...skips(6, 'a'), ...launches(4, 'a'), ...skips(5, 'b'), ...launches(5, 'b'), ...skips(5, 'c'), ...launches(3, 'c')), 6, now);
  expect(Object.fromEntries(r.repos.map(x => [x.repo, x.red]))).toEqual({ a: true, b: false, c: false });
  expect(r.red).toBe(true);
});

it('counts the live code-13 spellings: skipped_empty+code and precheck_parked', async () => {
  const r = await fleetFillerYield(read(
    row('skipped_empty', J(1), 1, { repo: 'phantom', code: 13 }),
    row('precheck_parked', J(2), 1, { repo: 'phantom', code: 13, retry_at: 1, attempt: 1 }),
    row('skipped_empty', J(3), 1, { repo: 'phantom', code: 10 }),
    row('skipped_empty', J(4), 1, { repo: 'phantom', reason: 'task_empty_repeat_24h' }),
    row('precheck_parked', J(5), 1, { repo: 'phantom', code: 12 }),
    row('launch', J(6), 1, { repo: 'phantom' }),
  ), 6, now);
  expect(r.repos).toEqual([
    { repo: 'phantom', launches: 1, skips: 2, empty_finishes: 0, merged: 0, rows: 6, yield: 0, red: false },
  ]);
});
it('filler-yield reports unknown when the ledger is unreadable or throws', async () => {
  for (const reader of [async () => null, async () => { throw new Error('boom'); }]) {
    expect(await fleetFillerYield(reader, 6, now)).toMatchObject({ known: false, red: false, repos: [] });
  }
  await expect(fleetFillerYield(read(), 0, now)).rejects.toThrow(RangeError);
});

it('filler-yield prints json, exits 1 on red and 0 otherwise, and rejects bad flags', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const red = read(...Array.from({ length: 10 }, (_, i) => row('precheck_skip', J(i), 1, { repo: 'phantom', code: 13 })));
  expect(await cmdFleetFillerYield(['--json'], red, now)).toBe(1);
  expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'fleet.filler-yield.v1', red: true });
  expect(await cmdFleetFillerYield([], red, now)).toBe(1);
  expect(log.mock.calls[1]![0]).toContain('phantom: yield 0.0% (0 merged / 0 launches + 10 skips)');
  expect(log.mock.calls[1]![0]).toContain('RED');
  expect(await cmdFleetFillerYield(['--hours', '0.001'], red, now)).toBe(0);
  expect(await cmdFleetFillerYield([], read(row('launch', J(1), 1, { repo: 'x' })), now)).toBe(0);
  expect(await cmdFleetFillerYield([], async () => null, now)).toBe(0);
  expect(await cmdFleetFillerYield(['-h'], red, now)).toBe(0);
  for (const bad of [['--hours'], ['--hours', 'x'], ['--hours', '-1'], ['--json', '--json'], ['--nope']]) expect(await cmdFleetFillerYield(bad, red, now)).toBe(2);
  expect(err).toHaveBeenCalled();
});

it('filler-yield is registered as a fleet verb', async () => {
  expect((await FLEET_SUBCOMMAND_LOADERS['filler-yield']!()).cmdFleetFillerYield).toBe(cmdFleetFillerYield);
});

it('counts merges from metrics-outcomes reconciler rows', async () => {
  const iso = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const report = await fleetFillerYield(read(
    JSON.stringify({ event: 'launch', job: J(1), repo: 'phantom', ts: iso(1) }),
    JSON.stringify({ outcome: 'MERGED', jobId: J(1), prUrl: 'https://github.com/o/r/pull/1', source: 'metrics-outcomes-reconciler', ts: iso(0.5) }),
    JSON.stringify({ event: 'launch', job: J(2), repo: 'phantom', ts: iso(1) }),
    JSON.stringify({ event: 'publish', job: J(2), url: 'https://github.com/o/r/pull/2', outcome: 'CLOSED', source: 'metrics-outcomes-reconciler', ts: iso(0.5) }),
  ), 6, now);
  expect(report.repos).toEqual([
    { repo: 'phantom', launches: 2, skips: 0, empty_finishes: 0, merged: 1, rows: 4, yield: 0.5, red: false },
  ]);
});

it('prefers reconciler outcome over copied publish state and rejects bare publish merge claims', async () => {
  const iso = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const report = await fleetFillerYield(read(
    JSON.stringify({ event: 'launch', job: J(10), repo: 'phantom', ts: iso(1) }),
    JSON.stringify({ event: 'publish', jobId: J(10), state: 'PUBLISHED', outcome: 'MERGED', source: 'metrics-outcomes-reconciler', mergedAt: iso(0.5) }),
    JSON.stringify({ event: 'publish', jobId: J(10), state: 'PUBLISHED', outcome: 'MERGED', source: 'metrics-outcomes-reconciler', ts: iso(0.4) }),
    JSON.stringify({ event: 'launch', job: J(11), repo: 'phantom', ts: iso(1) }),
    JSON.stringify({ event: 'publish', jobId: J(11), state: 'MERGED', status: 'CLOSED', source: 'metrics-outcomes-reconciler', ts: iso(0.5) }),
    JSON.stringify({ event: 'launch', job: J(12), repo: 'phantom', ts: iso(1) }),
    JSON.stringify({ event: 'publish', job: J(12), outcome: 'MERGED', ts: iso(0.5) }),
  ), 6, now);
  expect(report.repos).toEqual([
    { repo: 'phantom', launches: 3, skips: 0, empty_finishes: 0, merged: 1, rows: 7, yield: 1 / 3, red: false },
  ]);
});
