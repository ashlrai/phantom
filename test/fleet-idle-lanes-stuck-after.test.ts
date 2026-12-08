import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetIdleLanes } from '../src/cli/fleet-idle-lanes.js';
import { DEFAULT_STUCK_AFTER_MIN } from '../src/core/fleet/idle-lane-age.js';
afterEach(() => vi.restoreAllMocks());

const NOW = Date.parse('2026-11-04T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function fixture(contents: unknown) {
  return vi.fn(async (p: string) => {
    if (p.endsWith('status.json')) {
      return typeof contents === 'string' ? contents : JSON.stringify(contents);
    }
    throw new Error('unreadable or over read bound');
  });
}

function readerWithLedger(status: unknown, ledger: string | Error) {
  return vi.fn(async (p: string) => {
    if (p.endsWith('status.json')) {
      return typeof status === 'string' ? status : JSON.stringify(status);
    }
    if (ledger instanceof Error) throw ledger;
    return ledger;
  });
}

it('a red lane quiet for 20 min is not STUCK by default, but STUCK with --stuck-after 15', async () => {
  const lane = 'stuck-demo';
  const status = JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(NOW).toISOString(), lanes: { [lane]: { running: 0, target: 4, queued: 17, held: false } } });
  const ledger = JSON.stringify({ pool: lane, ts: ago(20) });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const r = readerWithLedger(status, ledger);

    // Default: 20 min quiet is under 30 → not stuck
    expect(await cmdFleetIdleLanes(['--json'], r)).toBe(1);
    const parsedDefault = JSON.parse(logs.mock.calls[0]![0]);
    expect(parsedDefault.lanes[0].stuck).toBe(false);

    // --stuck-after 15: 20 min >= 15 → stuck
    const r2 = readerWithLedger(status, ledger);
    expect(await cmdFleetIdleLanes(['--json', '--stuck-after', '15'], r2)).toBe(1);
    const parsed15 = JSON.parse(logs.mock.calls[1]![0]);
    expect(parsed15.lanes[0].stuck).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('--json --stuck-after 15 reports stuckAfterMin 15 and stuck true; --json alone reports stuckAfterMin 30', async () => {
  const lane = 'json-test';
  const status = JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(NOW).toISOString(), lanes: { [lane]: { running: 0, target: 4, queued: 17, held: false } } });
  const ledger = JSON.stringify({ pool: lane, ts: ago(20) });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    // --json alone: stuckAfterMin 30
    const r1 = readerWithLedger(status, ledger);
    await cmdFleetIdleLanes(['--json'], r1);
    const alone = JSON.parse(logs.mock.calls[0]![0]);
    expect(alone.stuckAfterMin).toBe(DEFAULT_STUCK_AFTER_MIN);
    expect(alone.lanes[0].stuck).toBe(false); // 20 < 30

    // --json --stuck-after 15: stuckAfterMin 15
    const r2 = readerWithLedger(status, ledger);
    await cmdFleetIdleLanes(['--json', '--stuck-after', '15'], r2);
    const with15 = JSON.parse(logs.mock.calls[1]![0]);
    expect(with15.stuckAfterMin).toBe(15);
    expect(with15.lanes[0].stuck).toBe(true); // 20 >= 15
  } finally { vi.useRealTimers(); }
});

it('flag order --stuck-after 15 --json works the same way', async () => {
  const lane = 'order-test';
  const status = JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(NOW).toISOString(), lanes: { [lane]: { running: 0, target: 4, queued: 17, held: false } } });
  const ledger = JSON.stringify({ pool: lane, ts: ago(20) });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const r = readerWithLedger(status, ledger);
    await cmdFleetIdleLanes(['--stuck-after', '15', '--json'], r);
    const parsed = JSON.parse(logs.mock.calls[0]![0]);
    expect(parsed.stuckAfterMin).toBe(15);
    expect(parsed.lanes[0].stuck).toBe(true);
  } finally { vi.useRealTimers(); }
});

it.each([['--json', '--stuck-after=15'], ['--stuck-after=15', '--json']])('accepts inline threshold with flag order %j %j', async (...args) => {
  const lane = 'eq-test';
  const status = JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(NOW).toISOString(), lanes: { [lane]: { running: 0, target: 4, queued: 17, held: false } } });
  const ledger = JSON.stringify({ pool: lane, ts: ago(20) });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  try {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const r = readerWithLedger(status, ledger);
    expect(await cmdFleetIdleLanes(args, r)).toBe(1);
    const parsed = JSON.parse(logs.mock.calls[0]![0]);
    expect(parsed.stuckAfterMin).toBe(15);
    expect(parsed.lanes[0].stuck).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('exits 2 for bad --stuck-after=: empty, out of range, non-numeric, repeated across spellings, --json=<x>', async () => {
  const r = fixture({ lanes: {} });
  const bads: string[][] = [
    ['--stuck-after='],                 // empty value
    ['--stuck-after=0'],                // under 1
    ['--stuck-after=1441'],             // over 1440
    ['--stuck-after=abc'],              // non-numeric
    ['--stuck-after=2.5'],
    ['--stuck-after=15', '--stuck-after=20'],
    ['--stuck-after=15', '--json', '--json'],
    ['--stuck-after=15', '--bogus'],
    ['--bogus=15', '--json'],
    ['--stuck-after=15', '--stuck-after', '20'], // repeated across spellings
    ['--stuck-after', '15', '--stuck-after=20'], // repeated across spellings
    ['--json=x', '--stuck-after=15'],   // bare flag must not take =
    ['--json=x'],                       // bare flag must not take =
  ];
  for (const args of bads) {
    expect(await cmdFleetIdleLanes(args, r)).toBe(2);
  }
  expect(r).not.toHaveBeenCalled();
});

it('exits 2 for bad --stuck-after: missing, 0, 1441, 2.5, abc, repeated, --bogus', async () => {
  const r = fixture({ lanes: {} });
  const bads: string[][] = [
    ['--stuck-after'],          // missing value
    ['--stuck-after', '0'],     // under 1
    ['--stuck-after', '1441'],  // over 1440
    ['--stuck-after', '2.5'],   // non-integer
    ['--stuck-after', 'abc'],   // non-numeric
    ['--stuck-after', '15', '--stuck-after', '20'], // repeated
    ['--bogus'],                // unknown argument
  ];
  for (const args of bads) {
    expect(await cmdFleetIdleLanes(args, r)).toBe(2);
  }
  expect(r).not.toHaveBeenCalled();
});

it('prints the usage block on stderr for a refused argument shape, like the sibling lane reports', async () => {
  const r = fixture({ lanes: {} });
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const args of [['--bogus'], ['--stuck-after'], ['--stuck-after', '15', '--bogus'], ['--json=x']]) {
    expect(await cmdFleetIdleLanes(args, r)).toBe(2);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('Usage: ashlr fleet idle-lanes'));
  }
  // The refusal happens before any status read and never prints a report.
  expect(r).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('--help still returns 0', async () => {
  const r = fixture({ lanes: {} });
  expect(await cmdFleetIdleLanes(['--help'], r)).toBe(0);
});
