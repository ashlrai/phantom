import { afterEach, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetLaneIdle, explainIdleLanes } from '../src/cli/fleet-lane-idle.js';

const lane = (overrides = {}) => ({ running: 1, target: 3, queued: 2, held: false, ...overrides });
afterEach(() => vi.restoreAllMocks());

it('explains all four reasons with hold and empty-queue precedence, omitting full lanes', () => {
  const lanes = { held: lane({ held: true }), empty: lane({ queued: 0 }), blocked: lane(), full: lane({ running: 3 }), over: lane({ running: 4 }) };
  expect(explainIdleLanes({ lanes, admission: { admit: false, gate_reason: 'load high\nwait' } }).map(l => l.line))
    .toEqual(['held: held', 'empty: nothing queued', 'blocked: admission closed (load high wait)']);
  expect(explainIdleLanes({ lanes: { ready: lane() }, admission: { admit: true, gate_reason: null } })[0])
    .toMatchObject({ reason: 'queued work not launching', gate_reason: null, running: 1, target: 3, queued: 2 });
});

it('omits a lane at its shed launch ceiling and reports room against it', () => {
  const lanes = {
    shedFull: lane({ running: 2, target: 4, effective_target: 2 }),
    shedRoom: lane({ running: 1, target: 4, effective_target: 2 }),
  };
  const rows = explainIdleLanes({ lanes, admission: { admit: true } });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ lane: 'shedRoom', running: 1, target: 2, reason: 'queued work not launching' });
});

it('reports the global cap block the same way fleet admission does', () => {
  const atCap = { cap: 8, running: 8 };
  expect(explainIdleLanes({ lanes: { codex: lane() }, admission: atCap })[0])
    .toMatchObject({ reason: 'blocked by the global cap', gate_reason: null, line: 'codex: blocked by the global cap' });
  // A non-cap block outranks the cap: freeing cap cannot launch while gated.
  expect(explainIdleLanes({ lanes: { codex: lane() }, admission: { ...atCap, gate_reason: 'load high', admit: false, decision: 'stop' } })[0]!.reason)
    .toBe('admission closed');
  // A stop verdict at the cap is still the cap's block, matching fleet admission.
  expect(explainIdleLanes({ lanes: { codex: lane() }, admission: { ...atCap, admit: false, decision: 'stop' } })[0]!.reason)
    .toBe('blocked by the global cap');
  // Under the cap the same stop verdict is a non-cap block.
  expect(explainIdleLanes({ lanes: { codex: lane() }, admission: { cap: 8, running: 3, admit: false, decision: 'stop' } })[0]!.reason)
    .toBe('admission closed');
});

it('leaves the cap unknown when the admission block cannot prove it', () => {
  for (const admission of [
    { cap: 8 }, { running: 8 }, { cap: 'eight', running: 8 }, { cap: 8, running: -1 }, { cap: 8, running: 8.5 },
  ]) {
    expect(explainIdleLanes({ lanes: { codex: lane() }, admission })[0]!.reason).toBe('queued work not launching');
  }
  // Hold and empty-queue precedence still win over a proven cap block.
  const lanes = { held: lane({ held: true }), empty: lane({ queued: 0 }), blocked: lane() };
  expect(explainIdleLanes({ lanes, admission: { cap: 8, running: 8 } }).map(l => l.reason))
    .toEqual(['held', 'nothing queued', 'blocked by the global cap']);
});

it('reads the exact status path once and exposes only the typed projection in JSON and plain text', async () => {
  const reader = vi.fn().mockResolvedValue(JSON.stringify({ lanes: { codex: lane() }, unrelated: 'private metadata' }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneIdle(['--json'], reader)).toBe(0);
  expect(reader).toHaveBeenCalledExactlyOnceWith(join(homedir(), '.ashlr-runs', 'queue', 'status.json'));
  expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true, lanes: [{ line: 'codex: queued work not launching' }] });
  expect(output.mock.calls[0]![0]).not.toContain('private metadata');
  expect(await cmdFleetLaneIdle([], reader)).toBe(0);
  expect(output.mock.calls.at(-1)![0]).toBe('codex: queued work not launching');
});

it('handles pauses, closed admission without a gate reason, and an empty fleet', () => {
  for (const status of [{ paused: 'maintenance' }, { admission: { admit: false } }, { admission: { decision: 'stop' } }]) {
    expect(explainIdleLanes({ lanes: { codex: lane() }, ...status })[0]!.reason).toBe('admission closed');
  }
  expect(explainIdleLanes({ lanes: {} })).toEqual([]);
});

it('classifies invalid status without echoing its contents or reader errors', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const data of ['private broken json', '{}', JSON.stringify({ lanes: { bad: lane({ running: -1 }) } })]) {
    expect(await cmdFleetLaneIdle(['--json'], async () => data)).toBe(2);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).error).toContain('is not a valid dispatchd status document');
  }
  expect(await cmdFleetLaneIdle([], async () => { throw new Error('private path'); })).toBe(2);
  expect(output.mock.calls.at(-1)![0]).not.toContain('private path');
});
it('names the probed path and the no-fleet fix when no dispatcher status exists', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  expect(await cmdFleetLaneIdle(['--json'], async () => { throw enoent; })).toBe(2);
  const body = JSON.parse(output.mock.calls.at(-1)![0]);
  expect(body.error).toContain('No dispatcher status at ');
  expect(body.error).toContain('queue/status.json');
  expect(body.error).toContain('phm fleet lane-idle');
});

it('validates arguments and prints help without reading', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn();
  expect(await cmdFleetLaneIdle(['--help'], reader)).toBe(0);
  expect(await cmdFleetLaneIdle(['--bogus'], reader)).toBe(2);
  expect(await cmdFleetLaneIdle(['--json', '--json'], reader)).toBe(2);
  expect(reader).not.toHaveBeenCalled();
  // A refused flag names the usage on stderr like every sibling lane report,
  // never a silent exit 2 a first-run operator cannot diagnose.
  expect(err).toHaveBeenCalledTimes(2);
  for (const call of err.mock.calls) expect(call[0]).toContain('Usage: ashlr fleet lane-idle');
});
