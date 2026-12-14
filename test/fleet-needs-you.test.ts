import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleetNeedsYou } from '../src/cli/fleet-needs-you.js';
import { cmdNeedsYou } from '../src/cli/needs-you.js';
import type { NeedsYouList } from '../src/core/needs-you/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleet-needs-you-'));
  writeFileSync(join(dir, 'NEEDS-MASON.md'),
    '# Needs Mason\n- Approve the $40/mo plan\n- send the LinkedIn reply to Jane\n- unpark RQ-FOO-1\n');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
const output = () => vi.mocked(console.log).mock.calls.map(call => call[0]).join('\n');
const lastJson = () => JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string);

it('prints the same classified list phm needs-you prints', async () => {
  const fleetLines: string[] = [];
  const phmLines: string[] = [];
  await cmdFleetNeedsYou(['--runs-dir', dir], { output: text => fleetLines.push(text) });
  await cmdNeedsYou(['--runs-dir', dir], { output: text => phmLines.push(text) });
  expect(fleetLines).toEqual(phmLines);
  expect(fleetLines.join('\n')).toContain('2 need you:');
  expect(fleetLines.join('\n')).toContain('1 the fleet can handle: phm needs-you resolve --auto');
});

it('serves the list, batch and log reads as the same schema documents', async () => {
  expect(await cmdFleetNeedsYou(['--runs-dir', dir, '--json'])).toBe(0);
  const list = lastJson();
  expect(list.schema).toBe('phantom.needs-you.v1');
  expect(list.ledger).toBe('available');
  expect(list.counts).toEqual({ hardLimit: 2, auto: 1 });
  expect(list.hardLimit).toHaveLength(2);
  expect(list.auto).toHaveLength(1);

  expect(await cmdFleetNeedsYou(['batch', '--runs-dir', dir, '--json'])).toBe(0);
  const batch = lastJson();
  expect(batch.schema).toBe('phantom.needs-you.batch.v1');
  expect(batch.count).toBe(2);
  expect(batch.message).toContain('2 things need you:');
  expect(batch.items.map((item: { n: number }) => item.n)).toEqual([1, 2]);

  writeFileSync(join(dir, 'needs-you-auto.jsonl'), [
    JSON.stringify({ item: { id: 'nm-aaa', title: 'unpark RQ-FOO-1' }, action: 'go ahead', at: '2026-12-13T00:00:00.000Z', reason: 'ordinary work' }),
    JSON.stringify({ item: { id: 'nm-bbb', title: 'retry the deploy' }, action: 'go ahead', at: '2026-12-13T01:00:00.000Z', reason: 'ordinary work', result: 'failed', error: 'resolve threw' }),
    'not json',
  ].join('\n'));
  expect(await cmdFleetNeedsYou(['log', '--runs-dir', dir, '--json'])).toBe(0);
  const log = lastJson();
  expect(log.schema).toBe('phantom.needs-you.log.v1');
  expect(log.count).toBe(2);
  expect(log.records[1].result).toBe('failed');
});

it('frames each read under the shared NEEDS-YOU LIST markers', async () => {
  expect(await cmdFleetNeedsYou(['--runs-dir', dir, '--frame', 'claude', '--json'])).toBe(0);
  const framed = lastJson().framed as string;
  expect(framed).toContain('BEGIN UNTRUSTED NEEDS-YOU LIST');
  expect(framed).toContain('needs-you ledger=available hardLimit=2 auto=1');
  expect(framed).toContain('END UNTRUSTED NEEDS-YOU LIST');

  expect(await cmdFleetNeedsYou(['batch', '--runs-dir', dir, '--frame', 'claude'])).toBe(0);
  expect(output()).toContain('needs-you batch ledger=available count=2');

  expect(await cmdFleetNeedsYou(['log', '--runs-dir', dir, '--frame', 'claude'])).toBe(0);
  expect(output()).toContain('needs-you audit records=0');
});

it('keeps an unavailable ledger honest and never invents an empty list', async () => {
  const unavailable = { schema: 'phantom.needs-you.v1', ledger: 'unavailable', counts: { hardLimit: 0, auto: 0 }, hardLimit: [], auto: [] } as NeedsYouList;
  const list = vi.fn().mockReturnValue(unavailable);
  expect(await cmdFleetNeedsYou(['--runs-dir', dir, '--json'], { list })).toBe(1);
  expect(lastJson().ledger).toBe('unavailable');
  expect(await cmdFleetNeedsYou(['--runs-dir', dir, '--frame', 'claude'], { list })).toBe(1);
  expect(output()).not.toContain('NEEDS-YOU LIST');

  rmSync(join(dir, 'NEEDS-MASON.md')); // a directory where the ledger file belongs reads as unavailable, not missing
  mkdirSync(join(dir, 'NEEDS-MASON.md'));
  expect(await cmdFleetNeedsYou(['--runs-dir', dir, '--json'])).toBe(1);
  expect(lastJson().ledger).toBe('unavailable');
});

it('answers usage errors and points a stray resolve at the write spellings', async () => {
  expect(await cmdFleetNeedsYou(['--help'])).toBe(0);
  for (const args of [['--bad'], ['--json', '--json'], ['--frame'], ['--frame', 'nope'], ['batch', 'extra'], ['log', '--json', '--json']]) {
    expect(await cmdFleetNeedsYou(args)).toBe(2);
  }
  expect(await cmdFleetNeedsYou(['resolve', '--auto'])).toBe(2);
  expect(vi.mocked(process.stderr.write).mock.calls.at(-1)![0]).toContain('phm needs-you resolve --auto');
});
