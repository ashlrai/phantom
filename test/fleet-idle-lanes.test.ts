import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { cmdFleetIdleLanes } from '../src/cli/fleet-idle-lanes.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function fixture(contents: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'idle-lanes-'));
  dirs.push(dir);
  const path = join(dir, 'status.json');
  await writeFile(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return vi.fn(async (_path: string) => readFile(path, 'utf8'));
}
/** A dispatchd.status.v1 document whose last_tick is fresh against the active clock. */
function statusDoc(lanes: unknown, over: Record<string, unknown> = {}) {
  return { schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), ...over, lanes };
}
it('reports every idle lane and queued held lane, with red exit status', async () => {
  const row = (running: number, target: number, queued: number, held = false) => ({ running, target, queued, held });
  const reader = await fixture(statusDoc({
    codex: row(1, 3, 4), local: row(0, 2, 1), held: row(3, 2, 5, true),
    full: row(2, 2, 3), over: row(3, 2, 1), empty: row(0, 2, 0), heldEmpty: row(0, 2, 0, true),
  }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes(['--json'], reader)).toBe(1);
  expect(reader.mock.calls[0]![0]).toMatch(/\.ashlr-runs\/queue\/status.json$/);
  expect(JSON.parse(output.mock.calls[0]![0]).lanes).toEqual([
    { lane: 'codex', status: 'red', running: 1, target: 3, queued: 4 },
    { lane: 'local', status: 'red', running: 0, target: 2, queued: 1 },
    { lane: 'held', status: 'warn', running: 3, target: 2, queued: 5 },
  ]);
});
it('warns without failing for held work and prints plain words', async () => {
  const reader = await fixture(statusDoc({ held: { running: 0, target: 2, queued: 3, held: true } }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes([], reader)).toBe(0);
  expect(output).toHaveBeenCalledWith('warn: held: 0/2 running, 3 queued');
});
it.each([
  { paused: 'disk guard' },
  { admission: { decision: 'stop' } },
  { admission: { cap: 4, running: 4 } },
])('suppresses red and preserves held warnings during a fleet-wide block (%j)', async block => {
  const tick = new Date().toISOString();
  const lanes = {
    codex: { running: 1, target: 3, queued: 4, held: false },
    local: { running: 0, target: 2, queued: 3, held: true },
  };
  const reader = await fixture(statusDoc(lanes, { last_tick: tick, paused: block.paused,
    admission: block.admission && { ts: tick, ...block.admission } }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes(['--json'], reader)).toBe(0);
  expect(JSON.parse(output.mock.calls[0]![0]).lanes).toEqual([
    { lane: 'local', status: 'warn', running: 0, target: 2, queued: 3 },
  ]);
});

it('keeps the lane-local verdict when a stop belongs to another tick', async () => {
  const reader = await fixture(statusDoc(
    { codex: { running: 1, target: 3, queued: 4, held: false } },
    { last_tick: new Date().toISOString(), admission: { ts: '2026-11-02T12:00:00Z', decision: 'stop' } }));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes(['--json'], reader)).toBe(1);
});
it('accepts an empty fleet and classifies invalid status without echoing its contents', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes([], await fixture(statusDoc({})))).toBe(0);
  for (const contents of ['private malformed data', {}, { lanes: [] }, { lanes: { bad: { held: false, running: -1, target: 2, queued: 1 } } }]) {
    expect(await cmdFleetIdleLanes(['--json'], await fixture(contents))).toBe(2);
    expect(JSON.parse(output.mock.calls.at(-1)![0]).error).toContain('is not a valid dispatchd status document');
  }
  expect(await cmdFleetIdleLanes(['--json'], async () => { throw new Error('private'); })).toBe(2);
  expect(JSON.parse(output.mock.calls.at(-1)![0]).error).toContain('exists but cannot be read');
});
it('names the probed path and the no-fleet fix when no dispatcher status exists', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  expect(await cmdFleetIdleLanes(['--json'], async () => { throw enoent; })).toBe(2);
  const body = JSON.parse(output.mock.calls.at(-1)![0]);
  expect(body.error).toContain('No dispatcher status at ');
  expect(body.error).toContain('queue/status.json');
  expect(body.error).toContain('phm fleet idle-lanes');
});
it('exits 2 and flags the snapshot when status.json is stale, untimestamped or not a dispatchd status', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const now = Date.parse('2026-11-19T12:00:00Z');
  const lanes = { codex: { running: 1, target: 3, queued: 4, held: false } };
  const staleTick = new Date(now - 120_001).toISOString();
  const cases: Array<[string, unknown, string | null]> = [
    ['stale tick', { schema: 'dispatchd.status.v1', last_tick: staleTick, lanes }, staleTick],
    ['future tick', { schema: 'dispatchd.status.v1', last_tick: new Date(now + 60_000).toISOString(), lanes }, new Date(now + 60_000).toISOString()],
    ['missing tick', { schema: 'dispatchd.status.v1', lanes }, null],
    ['unparseable tick', { schema: 'dispatchd.status.v1', last_tick: 'not a time', lanes }, null],
    ['missing schema', { last_tick: new Date(now).toISOString(), lanes }, new Date(now).toISOString()],
    ['wrong schema', { schema: 'other.v1', last_tick: new Date(now).toISOString(), lanes }, new Date(now).toISOString()],
  ];
  for (const [name, doc, asOf] of cases) {
    const reader = await fixture(doc);
    expect(await cmdFleetIdleLanes(['--json'], reader, now), name).toBe(2);
    const body = JSON.parse(output.mock.calls.at(-1)![0]);
    expect(body.statusFresh, name).toBe(false);
    expect(body.statusAsOf, name).toBe(asOf);
    // The last published lanes are still reported, never hidden.
    expect(body.lanes, name).toEqual([{ lane: 'codex', status: 'red', running: 1, target: 3, queued: 4 }]);
  }
});
it.each([{}, { held: { running: 0, target: 2, queued: 3, held: true } }])('exits 2 for stale status even without red lanes (%j)', async lanes => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const reader = await fixture(statusDoc(lanes, { last_tick: new Date(now - 120_001).toISOString() }));
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes(['--json'], reader, now)).toBe(2);
  expect(JSON.parse(output.mock.calls[0]![0]).statusFresh).toBe(false);
});
it.each([0, 30_000, 120_000])('reports a %ims-old status.json as live and exits on the lane verdict', async age => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const tick = new Date(now - age).toISOString();
  const reader = await fixture({ schema: 'dispatchd.status.v1', last_tick: tick,
    lanes: { codex: { running: 1, target: 3, queued: 4, held: false } } });
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes(['--json'], reader, now)).toBe(1);
  const body = JSON.parse(output.mock.calls[0]![0]);
  expect(body.statusFresh).toBe(true);
  expect(body.statusAsOf).toBe(tick);
});
it('warns that a stale snapshot is not live in text output', async () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const staleTick = new Date(now - 130_000).toISOString();
  const reader = await fixture({ schema: 'dispatchd.status.v1', last_tick: staleTick,
    lanes: { codex: { running: 1, target: 3, queued: 4, held: false } } });
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetIdleLanes([], reader, now)).toBe(2);
  const text = String(output.mock.calls.at(-1)![0]);
  expect(text).toContain('red: codex: 1/3 running, 4 queued');
  expect(text).toContain('Status snapshot is stale');
  expect(text).toContain(staleTick);
});
it('handles help and rejects unknown or duplicate flags without reading status', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = vi.fn();
  expect(await cmdFleetIdleLanes(['--help'], reader)).toBe(0);
  expect(await cmdFleetIdleLanes(['--json', '--help'], reader)).toBe(0);
  expect(await cmdFleetIdleLanes(['--help', '--json'], reader)).toBe(0);
  expect(await cmdFleetIdleLanes(['--bad'], reader)).toBe(2);
  expect(await cmdFleetIdleLanes(['--json', '--json'], reader)).toBe(2);
  expect(reader).not.toHaveBeenCalled();
});

it('marks both the lane report and the status-failure envelope readOnly like the sibling lane reports', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const reader = await fixture(statusDoc({ codex: { running: 0, target: 2, queued: 3, held: false } }));
  expect(await cmdFleetIdleLanes(['--json'], reader)).toBe(1);
  expect(JSON.parse(output.mock.calls[0]![0]).readOnly).toBe(true);
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  expect(await cmdFleetIdleLanes(['--json'], async () => { throw enoent; })).toBe(2);
  const body = JSON.parse(output.mock.calls.at(-1)![0]);
  expect(body.readOnly).toBe(true);
  expect(body.error).toContain('No dispatcher status at ');
});

it('loads idle-lanes through the generated fleet registry', async () => {
  const module = await FLEET_SUBCOMMAND_LOADERS['idle-lanes']!();
  expect(module.cmdFleetIdleLanes).toBe(cmdFleetIdleLanes);
});

it('answers --json usage refusals with the report envelope on stdout', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reader = vi.fn(async () => { throw new Error('must not read'); });
  // --json can sit after the flag that fails, so the envelope reads it off
  // raw argv — the same rule fleet supply's work mode follows.
  for (const args of [['--stuck-after', 'abc', '--json'], ['--json', '--bogus'], ['--json', '--json']]) {
    output.mockClear();
    expect(await cmdFleetIdleLanes(args, reader)).toBe(2);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
      schema: 'fleet.idle-lanes.v1', readOnly: true, error: expect.stringContaining('Usage: ashlr fleet idle-lanes'),
    });
    expect(error).toHaveBeenCalled();
  }
  expect(reader).not.toHaveBeenCalled();
  // Text mode keeps the refusal on stderr and prints nothing to stdout.
  output.mockClear();
  error.mockClear();
  expect(await cmdFleetIdleLanes(['--bogus'], reader)).toBe(2);
  expect(output).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalled();
});
