import { afterEach, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetLaneIdle } from '../src/cli/fleet-lane-idle.js';

const lane = (o = {}) => ({ running: 1, target: 3, queued: 2, held: false, ...o });
const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const doc = (lanes: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(NOW).toISOString(), admission: { cap: 8, running: 1 }, ...over, lanes });
afterEach(() => vi.restoreAllMocks());

it('selects one exact lane key among similarly named lanes, in both flag forms and orders', async () => {
  const lanes = { devin: lane({ running: 3, target: 3, queued: 0 }),
    'devin-flash': lane({ running: 0, target: 2, queued: 0 }), devin2: lane({ running: 5, target: 4, queued: 9 }) };
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = vi.fn().mockResolvedValue(doc(lanes));
  for (const args of [['--lane', 'devin-flash', '--json'], ['--json', '--lane=devin-flash'],
    ['--lane=devin-flash', '--json'], ['--lane', 'devin-flash']]) {
    expect(await cmdFleetLaneIdle(args, reader, NOW), args.join(' ')).toBe(0);
    const text = String(log.mock.calls.at(-1)![0]);
    if (args.includes('--json')) {
      const body = JSON.parse(text);
      expect(body.lanes).toEqual([expect.objectContaining({ lane: 'devin-flash', reason: 'nothing queued', running: 0, target: 2, queued: 0 })]);
      expect(body.selection).toMatchObject({ lane: 'devin-flash', belowTarget: true });
    } else expect(text).toBe('devin-flash: nothing queued');
  }
  // 'devin' is its own full lane — the prefix never substring-matches the others.
  expect(await cmdFleetLaneIdle(['--lane=devin', '--json'], reader, NOW)).toBe(0);
  const full = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(full.lanes).toEqual([]);
  expect(full.selection).toMatchObject({ lane: 'devin', running: 3, target: 3, queued: 0, belowTarget: false });
  expect(await cmdFleetLaneIdle(['--lane', 'devin'], reader, NOW)).toBe(0);
  expect(String(log.mock.calls.at(-1)![0])).toBe('devin: at or above its launch target (running 3, target 3, 0 queued).');
  expect(await cmdFleetLaneIdle(['--lane', 'dev', '--json'], reader, NOW)).toBe(2);
  expect(JSON.parse(String(log.mock.calls.at(-1)![0])).error).toContain('dev');
  // No selector: the report is unchanged — every below-target lane, no selection field.
  expect(await cmdFleetLaneIdle(['--json'], reader, NOW)).toBe(0);
  const all = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(all.lanes.map((l: { lane: string }) => l.lane)).toEqual(['devin-flash']);
  expect(all.selection).toBeUndefined();
  expect(await cmdFleetLaneIdle([], reader, NOW)).toBe(0);
  expect(String(log.mock.calls.at(-1)![0])).toBe('devin-flash: nothing queued');
});

it('keeps freshness fields on a selected idle lane and refuses an unknown lane with a sanitized error', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = vi.fn().mockResolvedValue(doc({ codex: lane() }));
  expect(await cmdFleetLaneIdle(['--lane=codex', '--json'], reader, NOW)).toBe(0);
  const body = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(body).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true, statusFresh: true,
    statusAsOf: new Date(NOW).toISOString(), selection: { lane: 'codex', belowTarget: true } });
  expect(body.lanes).toEqual([expect.objectContaining({ reason: 'queued work not launching' })]);
  expect(reader).toHaveBeenCalledExactlyOnceWith(join(homedir(), '.ashlr-runs', 'queue', 'status.json'));
  for (const args of [['--lane', 'nosuch', '--json'], ['--lane', 'nosuch']]) {
    expect(await cmdFleetLaneIdle(args, reader, NOW), args.join(' ')).toBe(2);
    const out = String(log.mock.calls.at(-1)![0]);
    if (args.includes('--json')) {
      const refused = JSON.parse(out);
      expect(refused).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true });
      expect(refused.error).toContain('nosuch');
      expect(refused.lanes).toBeUndefined();
    } else expect(out).toContain('Unknown lane "nosuch"');
  }
});

it('keeps exit 2 on a stale snapshot even when the selected lane is at target', async () => {
  const stale = new Date(NOW - 300_000).toISOString();
  const reader = vi.fn().mockResolvedValue(doc({ devin: lane({ running: 3, target: 3, queued: 0 }) }, { last_tick: stale }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneIdle(['--lane', 'devin', '--json'], reader, NOW)).toBe(2);
  const body = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(body.statusFresh).toBe(false);
  expect(body.lanes).toEqual([]);
  expect(body.selection).toMatchObject({ lane: 'devin', belowTarget: false });
  expect(await cmdFleetLaneIdle(['--lane', 'devin'], reader, NOW)).toBe(2);
  const text = String(log.mock.calls.at(-1)![0]);
  expect(text).toContain('devin: at or above its launch target');
  expect(text).toContain(`Status snapshot is stale: last dispatcher tick ${stale}`);
});

it('rejects malformed selectors and unknown flags with exit 2 before any read, envelope under --json', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn();
  const bad = [['--lane'], ['--lane='], ['--lane', ''], ['--lane', '--json'], ['--lane', 'a', '--lane', 'b'], ['--lane=a', '--lane=b'],
    ['--lane', 'a', '--lane=a'], ['--bogus'], ['codex'], ['--json', '--json'], ['--json=x'], ['--lanes', 'x'], ['--lane', 'x', 'extra']];
  for (const args of bad) expect(await cmdFleetLaneIdle(args, reader, NOW), args.join(' ')).toBe(2);
  expect(reader).not.toHaveBeenCalled();
  for (const args of [['--lane'], ['--lane', 'a', '--lane', 'b', '--json'], ['--bogus', '--json'], ['--json', '--json']]) {
    await cmdFleetLaneIdle(args, reader, NOW);
    const body = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(body).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true });
    expect(body.error).toContain('Usage: ashlr fleet lane-idle');
  }
});

it('never leaks sensitive-looking lane labels through selection or refusal output', async () => {
  const secret = 'ghp_ABCDEFGHIJKLMNOP';
  const weird = `bad\tlane ${secret}`;
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = vi.fn().mockResolvedValue(doc({ [weird]: lane({ running: 0, target: 1, queued: 0 }), codex: lane() }));
  expect(await cmdFleetLaneIdle(['--json'], reader, NOW)).toBe(0);
  const unfiltered = String(log.mock.calls.at(-1)![0]);
  expect(unfiltered).not.toContain(secret);
  expect(await cmdFleetLaneIdle(['--lane', weird, '--json'], reader, NOW)).toBe(0);
  const selected = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(JSON.stringify(selected)).not.toContain(secret);
  expect(selected.selection).toMatchObject({ lane: 'bad lane [REDACTED]', belowTarget: true });
  expect(selected.lanes[0].lane).toBe('bad lane [REDACTED]');
  expect(await cmdFleetLaneIdle(['--lane', secret, '--json'], reader, NOW)).toBe(2);
  const refused = String(log.mock.calls.at(-1)![0]);
  expect(refused).not.toContain(secret);
  expect(JSON.parse(refused).error).toContain('[REDACTED]');
  expect(reader).toHaveBeenCalledTimes(3);
});
