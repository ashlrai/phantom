import { afterEach, expect, it, vi } from 'vitest';
const read = vi.hoisted(() => vi.fn());
vi.mock('../src/core/verse/fleet-live-api.js', () => ({ buildFleetLiveSnapshot: read }));
import { cmdFleetLaneSlots } from '../src/cli/fleet-lane-slots.js';

afterEach(() => vi.restoreAllMocks());
it('preserves observed slot counts, including zero', async () => {
  read.mockResolvedValue({ laneSlotsObserved: true, snapshot: { lanes: [
    { lane: 'local', slots: 4, busy: 1, capReason: null },
    { lane: 'codex', slots: 0, busy: 2, capReason: 'off' },
  ] } });
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneSlots(['--json'])).toBe(0);
  const report = JSON.parse(output.mock.calls[0]![0]) as { readOnly: true };
  // The report only reads the Fleet screen's slot projection — it writes no
  // queue line, job or state — so the --json envelope carries the same
  // readOnly marker the sibling fleet read reports do.
  expect(report.readOnly).toBe(true);
  expect(report).toMatchObject({ schema: 'fleet.lane-slots.v1',
    lanes: [{ slots: 4, busy: 1 }, { slots: 0, busy: 2 }] });
  expect(await cmdFleetLaneSlots(['--bogus'])).toBe(2);
});

it('prints usage for --help anywhere in argv without reading the snapshot', async () => {
  read.mockClear();
  const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const args of [['--help'], ['--json', '--help'], ['--help', '--json'], ['-h']]) {
    expect(await cmdFleetLaneSlots(args)).toBe(0);
    expect(String(out.mock.calls.at(-1)![0])).toContain('Usage: phm fleet lane-slots');
  }
  expect(read).not.toHaveBeenCalled();
});

it('names the usage on stderr for a refused flag, like every sibling lane report', async () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await cmdFleetLaneSlots(['--bogus'])).toBe(2);
  expect(await cmdFleetLaneSlots(['--json', '--json'])).toBe(2);
  expect(err).toHaveBeenCalledTimes(2);
  for (const call of err.mock.calls) expect(call[0]).toContain('Usage: phm fleet lane-slots');
  // --json can sit after the flag that fails, so the refusal answers with the
  // typed envelope the sibling fleet read reports emit.
  expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.lane-slots.v1', readOnly: true });
});

it.each([
  'No standing tick has reported lanes in the last 10 minutes.',
  'Autonomous dispatch is paused.',
  'Stop is in force.',
  'No standing grant is in force.',
])('reports unobserved slots as unknown with reason %s', async (capReason) => {
  read.mockResolvedValue({ laneSlotsObserved: false, snapshot: { lanes: [
    { lane: 'codex', slots: 0, busy: 2, capReason },
  ] } });
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneSlots(['--json'])).toBe(0);
  expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ lanes: [{ slots: null, busy: 2, capReason }] });
  expect(await cmdFleetLaneSlots([])).toBe(0);
  expect(output.mock.calls.at(-1)![0]).toContain('codex: unknown slots, 2 working');
});
