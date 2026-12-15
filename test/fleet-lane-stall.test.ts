import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetLaneStall, readFleetLaneStall, type LaneStallReader } from '../src/cli/fleet-lane-stall.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = 1_800_000_000_000;
const row = (job: string, lane: string, age: number) => ({ text: `${job}\tphantom\t${lane}\twork\n`, mtimeMs: now - age * 60_000 });
/** A dispatchd.status.v1 document whose last_tick is fresh against the given clock. */
const statusDoc = (lanes: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  JSON.stringify({ schema: 'dispatchd.status.v1', last_tick: new Date(now).toISOString(), ...over, lanes });
function reader(): LaneStallReader {
  return {
    runLines: vi.fn(async () => [row('OLD', 'idle', 80), row('DONE', 'idle', 90), row('NEW', 'idle', 44),
      row('BUSY', 'busy', 80), row('OTHER', 'alpha', 60), row('UNKNOWN', 'unknown', 70), row('INVALID', 'invalid', 80)]),
    finishedJobs: async () => new Set(['DONE']),
    queueStatus: async () => statusDoc({ idle: { running: 0 }, alpha: { running: 0 }, busy: { running: 1 }, invalid: { running: '0' } }),
  };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('groups old unfinished jobs by explicit idle lane and orders oldest first', async () => {
  const r = reader();
  const rows = await r.runLines();
  r.runLines = async () => [...rows, row('OLDER', 'idle', 100), row('BOUNDARY', 'idle', 45), row('FUTURE', 'idle', -1), { text: 'bad', mtimeMs: 0 }];
  const view = await readFleetLaneStall(r, now);
  expect(view.lanes).toEqual([
    { lane: 'alpha', jobs: [{ job: 'OTHER', ageMinutes: 60 }] },
    { lane: 'idle', jobs: [{ job: 'OLDER', ageMinutes: 100 }, { job: 'OLD', ageMinutes: 80 }] },
  ]);
  expect(view.statusFresh).toBe(true);
  expect(view.statusAsOf).toBe(new Date(now).toISOString());
});

it.each([[], ['--min-minutes', '79.5'], ['--min-minutes', '0']].map(args => ({ args })))('prints JSON with exit 1 for stalls ($args)', async ({ args }) => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetLaneStall([...args, '--json'], { reader: reader(), now: () => now })).toBe(1);
  expect(JSON.parse(log.mock.calls[0]![0]).lanes.some((g: { lane: string }) => g.lane === 'idle')).toBe(true);
});

it('compares the exact age before rounding the displayed minutes', async () => {
  const r = reader();
  r.runLines = async () => [row('JUST-OVER', 'idle', 45.01)];
  expect((await readFleetLaneStall(r, now)).lanes[0]?.jobs).toEqual([{ job: 'JUST-OVER', ageMinutes: 45 }]);
});

it('prints grouped ages, and exits 0 for an empty result', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetLaneStall([], { reader: reader(), now: () => now })).toBe(1);
  expect(log).toHaveBeenCalledWith('idle (running 0):');
  expect(log).toHaveBeenCalledWith('  OLD: 80 min old');
  expect(await cmdFleetLaneStall(['--min-minutes', '100', '--json'], { reader: reader(), now: () => now })).toBe(0);
  expect(JSON.parse(log.mock.calls.at(-1)![0]).lanes).toEqual([]);
});

it.each([['--min-minutes'], ...['-1', 'NaN', 'Infinity', '', ' ', '1x', '0x10', '1e309'].map(v => ['--min-minutes', v]),
  ['--json', '--json'], ['--min-minutes', '1', '--min-minutes', '2'], ['--wat'], ['job']].map(args => ({ args })))('rejects bad usage $args before reading', async ({ args }) => {
  const r = reader();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await cmdFleetLaneStall(args, { reader: r })).toBe(2);
  expect(r.runLines).not.toHaveBeenCalled();
});

it('answers a --json usage failure with the typed envelope, not bare stderr [fleet-lane-stall]', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = reader();
  // A bad flag before the --json token still answers the report envelope —
  // the refusal reads --json off raw argv, the same rule the sibling lane
  // reports follow.
  expect(await cmdFleetLaneStall(['--wat', '--json'], { reader: r })).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    v: 1, readOnly: true, error: 'Usage: ashlr fleet lane-stall [--min-minutes N] [--json]',
  });
  expect(err).toHaveBeenCalledOnce();
  log.mockClear();
  expect(await cmdFleetLaneStall(['--json', '--json'], { reader: r })).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ v: 1, readOnly: true });
  log.mockClear();
  // A bad --min-minutes value names the reason, not the usage line.
  expect(await cmdFleetLaneStall(['--min-minutes', 'x', '--json'], { reader: r })).toBe(2);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    v: 1, readOnly: true, error: '--min-minutes needs a finite nonnegative number',
  });
  // Without --json the same failures stay stderr-only.
  log.mockClear();
  expect(await cmdFleetLaneStall(['--wat'], { reader: r })).toBe(2);
  expect(log).not.toHaveBeenCalled();
  expect(r.runLines).not.toHaveBeenCalled();
});

it('loads through the fleet registry and documents defaults without reading', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect((await FLEET_SUBCOMMAND_LOADERS['lane-stall']!()).cmdFleetLaneStall).toBe(cmdFleetLaneStall);
  expect(await cmdFleetLaneStall(['--help'])).toBe(0);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('default 45'));
});

it.each(['null', '{}', '{"lanes":[]}', 'invalid'])('reports invalid status as an error: %s', async status => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetLaneStall([], { reader: { ...reader(), queueStatus: async () => status }, runsDir: '/runs' })).toBe(2);
  expect(log).toHaveBeenCalledWith(expect.stringContaining('/runs/queue/status.json is not a valid dispatchd status document'));
});

it('exits 2 and flags the snapshot when status.json is stale, untimestamped or not a dispatchd status [fleet-lane-stall]', async () => {
  const lanes = { idle: { running: 0 } };
  const cases: Array<[string, string, string | null]> = [
    ['stale tick', statusDoc(lanes, { last_tick: new Date(now - 120_001).toISOString() }), new Date(now - 120_001).toISOString()],
    ['future tick', statusDoc(lanes, { last_tick: new Date(now + 60_000).toISOString() }), new Date(now + 60_000).toISOString()],
    ['missing tick', statusDoc(lanes, { last_tick: undefined }), null],
    ['unparseable tick', statusDoc(lanes, { last_tick: 'not a time' }), null],
    ['missing schema', JSON.stringify({ last_tick: new Date(now).toISOString(), lanes }), new Date(now).toISOString()],
    ['wrong schema', statusDoc(lanes, { schema: 'other.v1' }), new Date(now).toISOString()],
  ];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const [name, data, asOf] of cases) {
    const r: LaneStallReader = { ...reader(), queueStatus: async () => data };
    expect(await cmdFleetLaneStall(['--json'], { reader: r, now: () => now }), name).toBe(2);
    const body = JSON.parse(log.mock.calls.at(-1)![0]);
    expect(body.statusFresh, name).toBe(false);
    expect(body.statusAsOf, name).toBe(asOf);
    // The stalled lanes still print — they are the last published state, not a live verdict.
    expect(body.lanes.some((g: { lane: string }) => g.lane === 'idle'), name).toBe(true);
  }
});

it('prints the stale-snapshot note in text mode and still exits 2 [fleet-lane-stall]', async () => {
  const staleTick = new Date(now - 300_000).toISOString();
  const r: LaneStallReader = { ...reader(), queueStatus: async () => statusDoc({ idle: { running: 0 } }, { last_tick: staleTick }) };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetLaneStall([], { reader: r, now: () => now })).toBe(2);
  expect(log).toHaveBeenCalledWith('idle (running 0):');
  expect(log).toHaveBeenCalledWith(`Status snapshot is stale: last dispatcher tick ${staleTick}; the lane list above is the last published state, not live.`);
});

it('holds the freshness boundary at two minutes [fleet-lane-stall]', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const withTick = (tick: string): LaneStallReader => ({ ...reader(), queueStatus: async () => statusDoc({ idle: { running: 0 } }, { last_tick: tick }) });
  // Fresh at exactly two minutes: the stall verdict stands.
  expect(await cmdFleetLaneStall(['--json'], { reader: withTick(new Date(now - 120_000).toISOString()), now: () => now })).toBe(1);
  // One millisecond over: the snapshot can no longer carry a live verdict.
  expect(await cmdFleetLaneStall(['--json'], { reader: withTick(new Date(now - 120_001).toISOString()), now: () => now })).toBe(2);
});

it('classifies a missing status like the sibling lane reports, naming the probed path and the no-fleet fix', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const r: LaneStallReader = { ...reader(), queueStatus: async () => { throw enoent; } };
  expect(await cmdFleetLaneStall(['--json'], { reader: r, runsDir: '/runs' })).toBe(2);
  const out = JSON.parse(log.mock.calls[0]![0]);
  expect(out).toMatchObject({ v: 1, readOnly: true });
  expect(out.error).toContain('No dispatcher status at /runs/queue/status.json');
  expect(out.error).toContain('phm fleet lane-stall');
  expect(r.runLines).not.toHaveBeenCalled();
});

it('reads real TSV fields, mtime and job-id completion markers under the configured runs directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lane-stall-'));
  try {
    vi.stubEnv('ASHLR_RUNS_DIR', root);
    const run = join(root, 'queue', 'run');
    await mkdir(run, { recursive: true });
    await writeFile(join(root, 'queue', 'status.json'), statusDoc({ idle: { running: 0 } }));
    for (const [file, job] of [['alias', 'OLD'], ['finished-alias', 'DONE']]) {
      const path = join(run, `${file}.line`);
      await writeFile(path, row(job!, 'idle', 80).text);
      await utimes(path, new Date(now - 80 * 60_000), new Date(now - 80 * 60_000));
    }
    await writeFile(join(run, 'DONE.fin'), 'done');
    await writeFile(join(run, 'ignored.txt'), 'ignored');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetLaneStall(['--json'], { now: () => now })).toBe(1);
    expect(JSON.parse(log.mock.calls[0]![0]).lanes).toEqual([{ lane: 'idle', jobs: [{ job: 'OLD', ageMinutes: 80 }] }]);
    await rm(run, { recursive: true });
    log.mockClear();
    expect(await cmdFleetLaneStall([], { runsDir: root })).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`Cannot read lane stall markers under ${join(root, 'queue', 'run')}`));
  } finally { await rm(root, { recursive: true, force: true }); }
});
