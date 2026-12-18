import { afterEach, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetLaneIdle, explainIdleLanes } from '../src/cli/fleet-lane-idle.js';

const lane = (overrides = {}) => ({ running: 1, target: 3, queued: 2, held: false, ...overrides });
/** A dispatchd.status.v1 document whose last_tick is fresh against the given clock. */
const statusDoc = (lanes: Record<string, unknown>, over: Record<string, unknown> = {}, now = Date.now()) =>
  JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(now).toISOString(), admission: { cap: 8, running: 1 }, ...over, lanes });
afterEach(() => vi.restoreAllMocks());

it('explains all four reasons with hold and empty-queue precedence, omitting full lanes', () => {
  const lanes = { held: lane({ held: true }), empty: lane({ queued: 0 }), blocked: lane(), full: lane({ running: 3 }), over: lane({ running: 4 }) };
  expect(explainIdleLanes({ lanes, admission: { admit: false, gate_reason: 'load high\nwait' } }).map(l => l.line))
    .toEqual(['held: held', 'empty: nothing queued', 'blocked: admission closed (load high wait)']);
  expect(explainIdleLanes({ lanes: { ready: lane() }, admission: { admit: true, cap: 8, running: 1, gate_reason: null } })[0])
    .toMatchObject({ reason: 'queued work not launching', gate_reason: null, running: 1, target: 3, queued: 2 });
});

it('omits a lane at its shed launch ceiling and reports room against it', () => {
  const lanes = {
    shedFull: lane({ running: 2, target: 4, effective_target: 2 }),
    shedRoom: lane({ running: 1, target: 4, effective_target: 2 }),
  };
  const rows = explainIdleLanes({ lanes, admission: { admit: true, cap: 8, running: 1 } });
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
    expect(explainIdleLanes({ lanes: { codex: lane() }, admission })[0]!.reason).toBe('global admission cap or running unknown');
  }
  // Hold and empty-queue precedence still win over a proven cap block.
  const lanes = { held: lane({ held: true }), empty: lane({ queued: 0 }), blocked: lane() };
  expect(explainIdleLanes({ lanes, admission: { cap: 8, running: 8 } }).map(l => l.reason))
    .toEqual(['held', 'nothing queued', 'blocked by the global cap']);
});

it('reads the exact status path once and exposes only the typed projection in JSON and plain text', async () => {
  const reader = vi.fn().mockResolvedValue(statusDoc({ codex: lane() }, { unrelated: 'private metadata' }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneIdle(['--json'], reader)).toBe(0);
  expect(reader).toHaveBeenCalledExactlyOnceWith(join(homedir(), '.ashlr-runs', 'queue', 'status.json'));
  expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true, statusFresh: true, lanes: [{ line: 'codex: queued work not launching' }] });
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
it('exits 2 and flags the snapshot when status.json is stale, untimestamped or not a dispatchd status [fleet-lane-idle]', async () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const lanes = { codex: lane() };
  const cases: Array<[string, string, string | null]> = [
    ['stale tick', statusDoc(lanes, { last_tick: new Date(now - 120_001).toISOString() }), new Date(now - 120_001).toISOString()],
    ['future tick', statusDoc(lanes, { last_tick: new Date(now + 60_000).toISOString() }), new Date(now + 60_000).toISOString()],
    ['missing tick', statusDoc(lanes, { last_tick: undefined }), null],
    ['unparseable tick', statusDoc(lanes, { last_tick: 'not a time' }), null],
    ['missing schema', JSON.stringify({ last_tick: new Date(now).toISOString(), admission: { cap: 8, running: 1 }, lanes }), new Date(now).toISOString()],
    ['wrong schema', statusDoc(lanes, { schema: 'other.v1', last_tick: new Date(now).toISOString() }), new Date(now).toISOString()],
  ];
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const [name, data, asOf] of cases) {
    const reader = async () => data;
    expect(await cmdFleetLaneIdle(['--json'], reader, now), name).toBe(2);
    const body = JSON.parse(output.mock.calls.at(-1)![0]);
    expect(body.schema, name).toBe('fleet.lane-idle.v1');
    expect(body.statusFresh, name).toBe(false);
    expect(body.statusAsOf, name).toBe(asOf);
    // The lane reasons still print — they are the last published state, not a live verdict.
    expect(body.lanes[0].line, name).toBe('codex: queued work not launching');
  }
});

it('prints the stale-snapshot note in text mode and still exits 2', async () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const staleTick = new Date(now - 300_000).toISOString();
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetLaneIdle([], async () => statusDoc({ codex: lane() }, { last_tick: staleTick }), now)).toBe(2);
  const text = output.mock.calls.at(-1)![0];
  expect(text).toContain('codex: queued work not launching');
  expect(text).toContain(`Status snapshot is stale: last dispatcher tick ${staleTick}; counts above are the last published state, not live.`);
});

it('holds the freshness boundary at two minutes', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const lanes = { codex: lane() };
  const edge = new Date(now - 120_000).toISOString();
  const fresh = await cmdFleetLaneIdle(['--json'], async () => statusDoc(lanes, { last_tick: edge }), now);
  expect(fresh).toBe(0);
  const over = await cmdFleetLaneIdle(['--json'], async () => statusDoc(lanes, { last_tick: new Date(now - 120_001).toISOString() }), now);
  expect(over).toBe(2);
});

it('names the probed path and the no-fleet fix when no dispatcher status exists [fleet-lane-idle]', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  expect(await cmdFleetLaneIdle(['--json'], async () => { throw enoent; })).toBe(2);
  const body = JSON.parse(output.mock.calls.at(-1)![0]);
  expect(body.error).toContain('No dispatcher status at ');
  expect(body.error).toContain('queue/status.json');
  expect(body.error).toContain('phm fleet lane-idle');
});

it('validates arguments and prints help without reading', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn();
  expect(await cmdFleetLaneIdle(['--help'], reader)).toBe(0);
  expect(await cmdFleetLaneIdle(['--json', '--help'], reader)).toBe(0);
  expect(await cmdFleetLaneIdle(['--help', '--json'], reader)).toBe(0);
  expect(await cmdFleetLaneIdle(['--bogus'], reader)).toBe(2);
  expect(await cmdFleetLaneIdle(['--json', '--json'], reader)).toBe(2);
  expect(reader).not.toHaveBeenCalled();
  // A refused flag names the usage on stderr like every sibling lane report,
  // never a silent exit 2 a first-run operator cannot diagnose.
  expect(err).toHaveBeenCalledTimes(2);
  for (const call of err.mock.calls) expect(call[0]).toContain('Usage: ashlr fleet lane-idle');
  // The --json refusal also answers with the typed envelope on stdout.
  const envelope = JSON.parse(String(log.mock.calls.at(-1)![0]));
  expect(envelope).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true });
  expect(envelope.error).toContain('Usage: ashlr fleet lane-idle');
});
