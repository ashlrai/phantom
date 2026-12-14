import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetBets, defaultFleetBetsReaders, parseTs, readBets } from '../src/cli/fleet-bets.js';

const fixtures = resolve(__dirname, 'fixtures/fleet-bets');
const readers = defaultFleetBetsReaders(fixtures);
afterEach(() => vi.restoreAllMocks());

it('reports each READY bet once, with the right status, from fixture files', async () => {
  const report = readBets(await readers.vision(), await readers.jobs(3000));
  expect(report.bets.map(({ id, status }) => [id, status])).toEqual([
    ['RQ-MERGEDQ8', 'merged'], ['RQ-OPENQ8', 'PR open'], ['RQ-RUNQ8', 'launched'],
    ['RQ-SKIPQ8', 'skipped'], ['RQ-EMPTYQ8', 'empty'], ['RQ-NEWQ8', 'not seen'],
  ]);
  expect(report).toMatchObject({ merged: 1, total: 6 });
  expect(report.bets[0]).toMatchObject({ lane: 'codex', model: 'gpt-x', ttm_s: 1800, url: 'https://github.com/ashlrai/phantom/pull/1' });
  expect(report.bets[1]!.url).toBe('https://github.com/ashlrai/phantom/pull/2');
  expect(report.bets[3]).toMatchObject({ precheck_code: 42 });
});

it('accepts ts offsets with and without a colon, and lets the newest row win', () => {
  expect(parseTs('2026-11-03T10:00:00-0500')).toBe(Date.parse('2026-11-03T15:00:00Z'));
  expect(parseTs('2026-11-03T10:00:00+05:30')).toBe(Date.parse('2026-11-03T04:30:00Z'));
  expect(parseTs('nope')).toBeNaN();
  const rows = [
    { event: 'outcome', job: 'RQ-AQ8', state: 'MERGED', ttm_s: 5, ts: '2026-11-03T10:00:00-0500' }, // 15:00Z
    { event: 'outcome', job: 'RQ-AQ8', state: 'OPEN', ts: '2026-11-03T11:00:00+0000' }, // 11:00Z, older
  ].map(r => JSON.stringify(r)).join('\n');
  expect(readBets('- READY RQ-AQ8', rows).bets[0]).toMatchObject({ status: 'merged', ttm_s: 5 });
});

it('marks bets skipped under the live skipped_empty+code spelling, newest row wins', () => {
  const jobs = [
    JSON.stringify({ event: 'skipped_empty', job: 'RQ-AQ8', code: 10, ts: '2026-11-03T10:00:00Z' }),
    JSON.stringify({ event: 'skipped_empty', job: 'RQ-BQ8', reason: 'task_empty_repeat_24h', ts: '2026-11-03T10:00:00Z' }),
    JSON.stringify({ event: 'skipped_empty', job: 'RQ-CQ8', code: 14, applied: false, ts: '2026-11-03T09:00:00Z' }),
    JSON.stringify({ event: 'skipped_empty', job: 'RQ-CQ8', code: 14, ts: '2026-11-03T10:00:00Z' }),
    JSON.stringify({ event: 'precheck_skip', job: 'RQ-DQ8', code: 11, ts: '2026-11-03T08:00:00Z' }),
    JSON.stringify({ event: 'skipped_empty', job: 'RQ-DQ8', code: 12, ts: '2026-11-03T11:00:00Z' }),
  ].join('\n');
  const report = readBets(['RQ-AQ8', 'RQ-BQ8', 'RQ-CQ8', 'RQ-DQ8'].map(id => `- READY ${id}`).join('\n'), jobs);
  expect(report.bets.map(({ id, status, precheck_code }) => [id, status, precheck_code])).toEqual([
    ['RQ-AQ8', 'skipped', 10], ['RQ-BQ8', 'not seen', undefined],
    ['RQ-CQ8', 'skipped', 14], ['RQ-DQ8', 'skipped', 12],
  ]);
});

it('reads only the last 3000 lines and treats missing files as not seen', async () => {
  const old = JSON.stringify({ event: 'launch', job: 'RQ-OLDQ8', lane: 'x' });
  const filler = JSON.stringify({ event: 'launch', job: 'RQ-OTHERQ8' });
  const ledger = [old, ...Array(3000).fill(filler)].join('\n');
  const dir = mkdtempSync(join(tmpdir(), 'fleet-bets-'));
  mkdirSync(join(dir, 'metrics'));
  writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), ledger);
  const tail = await defaultFleetBetsReaders(dir).jobs(3000);
  expect(tail!.split('\n')).toHaveLength(3000);
  expect(readBets('- READY RQ-OLDQ8', tail).bets[0]!.status).toBe('not seen');
  expect(readBets('- READY RQ-OLDQ8', [old, ...Array(2999).fill(filler)].join('\n')).bets[0]!.status).toBe('launched');
  expect(await defaultFleetBetsReaders(join(dir, 'missing')).vision()).toBeNull();
  expect(readBets(null, null)).toMatchObject({ merged: 0, total: 0, bets: [] });
});

it('prints the total first in plain words, and JSON with --json', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetBets([], readers)).toBe(0);
  const lines = String(log.mock.calls[0]![0]).split('\n');
  expect(lines[0]).toBe('merged 1 of 6');
  expect(lines).toContain('RQ-MERGEDQ8: merged (1800s to merge)');
  expect(lines).toContain('RQ-OPENQ8: PR open (https://github.com/ashlrai/phantom/pull/2)');
  expect(lines).toContain('RQ-RUNQ8: launched (codex, gpt-x)');
  expect(lines).toContain('RQ-SKIPQ8: skipped (precheck 42)');
  expect(lines).toContain('RQ-NEWQ8: not seen');
  log.mockClear();
  expect(await cmdFleetBets(['--json'], readers)).toBe(0);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.bets.v1', merged: 1, total: 6 });
});

it('rejects extra arguments and survives unreadable files', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetBets(['--wat'], readers)).toBe(2);
  const failing = { vision: async () => { throw new Error('boom'); }, jobs: async () => null };
  expect(await cmdFleetBets([], failing)).toBe(1);
  expect(await cmdFleetBets(['--json'], failing)).toBe(1);
  // --json failure answers with the same typed envelope the unfed/
  // lane-starve/dead-heads family emits — text mode still prints nothing
  // to stdout, so the only console.log call is the envelope.
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    schema: 'fleet.bets.v1', readOnly: true, error: 'unable to read the leader vision or jobs ledger',
  });
  expect(err).toHaveBeenCalledTimes(3);
});

it('answers a --json usage failure with the typed envelope, not bare stderr', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetBets(['--wat', '--json'], readers)).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    schema: 'fleet.bets.v1', readOnly: true, error: 'Usage: ashlr fleet bets [--json]',
  });
  expect(err).toHaveBeenCalledOnce();
  log.mockClear();
  expect(await cmdFleetBets(['--json', '--json'], readers)).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.bets.v1', readOnly: true });
});
