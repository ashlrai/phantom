import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cmdFleetIdleSlots,
  IDLE_SLOTS_LOG_TAIL_MIN_BYTES,
  readFleetIdleSlots,
} from '../src/cli/fleet-idle-slots.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = new Date(2026, 10, 3, 12).getTime();
const tick = (time: string, run: object) => `2026-11-03 ${time} tick run=${JSON.stringify(run)} q=1 launched=0 reap=0 pause=False`;
/** ~`bytes` of non-tick log lines, to push dispatchd.log over the bounded tail cap. */
const padLines = (bytes: number): string => {
  const line = 'x'.repeat(1000);
  return `${Array.from({ length: Math.ceil(bytes / 1001) }, () => line).join('\n')}\n`;
};
const dirs: string[] = [];
async function fixture(log: string[], slots: unknown = { work: { target: 4, floor: 0, ceiling: 6 }, fast: { target: 2 }, last_change_by: 'x' }) {
  const dir = await mkdtemp(join(tmpdir(), 'idle-slots-'));
  dirs.push(dir);
  await mkdir(join(dir, 'queue'));
  await writeFile(join(dir, 'dispatchd.log'), log.join('\n'));
  if (slots !== null) await writeFile(join(dir, 'queue', 'slots.json'), JSON.stringify(slots));
  return dir;
}
afterEach(async () => { vi.restoreAllMocks(); delete process.env.ASHLR_RUNS_DIR; await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });

describe('fleet idle-slots', () => {
  it('weights running and idle slot-hours by tick gap', async () => {
    const runsDir = await fixture([tick('11:00:00', { work: 1, fast: 2 }), tick('11:05:00', { work: 3, fast: 2 }), tick('11:15:00', { work: 4 })]);
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.ticks).toBe(3);
    // work: 1 for 300s, 3 for 600s -> avg 7/3; idle 3*300 + 1*600 = 1500 slot-s
    expect(r.lanes.find(l => l.lane === 'work')).toEqual({ lane: 'work', target: 4, averageRunning: 2.33, idleSlotHours: 0.42 });
    expect(r.lanes.find(l => l.lane === 'fast')).toEqual({ lane: 'fast', target: 2, averageRunning: 2, idleSlotHours: 0 });
    expect(r.totalIdleSlotHours).toBe(0.42);
  });
  it('honors --hours, skips downtime gaps and ignores malformed lines', async () => {
    const runsDir = await fixture([tick('08:00:00', { work: 0 }), tick('10:30:00', { work: 0 }), 'junk', '2026-11-03 10:31:00 tick run={bad} q=1 launched=0',
      tick('11:00:00', { work: 2 }), tick('11:06:00', { work: 2 })]);
    const r = (await readFleetIdleSlots({ runsDir, now, hours: 2 }))!;
    expect(r.ticks).toBe(3);
    expect(r.skippedGaps).toBe(1);
    expect(r.lanes.find(l => l.lane === 'work')).toMatchObject({ averageRunning: 2, idleSlotHours: 0.2 });
  });
  it('measures idle against the launch target, not a shed lane\'s configured target', async () => {
    const runsDir = await fixture(
      [tick('11:00:00', { work: 1, fast: 0, clamp: 1 }), tick('11:10:00', { work: 1, fast: 0, clamp: 1 })],
      { work: { target: 4, effective_target: 2 }, fast: { target: 2, effective_target: 9 },
        clamp: { target: 3, effective_target: 'x' }, last_change_by: 'x' });
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    // work: launch target min(4, 2) = 2, running 1 -> 1 idle slot over 600 s = 0.17 h
    // (the configured target would have invented 3 idle slots).
    expect(r.lanes.find(l => l.lane === 'work')).toEqual({ lane: 'work', target: 2, averageRunning: 1, idleSlotHours: 0.17 });
    // An effective_target above the configured target never raises it.
    expect(r.lanes.find(l => l.lane === 'fast')).toEqual({ lane: 'fast', target: 2, averageRunning: 0, idleSlotHours: 0.33 });
    // A non-numeric effective_target is ignored; the configured target stands.
    expect(r.lanes.find(l => l.lane === 'clamp')).toEqual({ lane: 'clamp', target: 3, averageRunning: 1, idleSlotHours: 0.33 });
  });
  it('reads the launch target through the lanes wrapper form too', async () => {
    const runsDir = await fixture(
      [tick('11:00:00', { work: 0 }), tick('11:10:00', { work: 0 })],
      { lanes: { work: { target: 4, effective_target: 1 } }, hard_cap: 8 });
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.lanes).toEqual([{ lane: 'work', target: 1, averageRunning: 0, idleSlotHours: 0.17 }]);
  });
  it('keeps targets unknown without slots.json and fails when the log is unreadable', async () => {
    const runsDir = await fixture([tick('11:00:00', { work: 1 }), tick('11:05:00', { work: 1 })], null);
    expect((await readFleetIdleSlots({ runsDir, now }))!.lanes).toEqual([{ lane: 'work', target: null, averageRunning: 1, idleSlotHours: null }]);
    expect(await readFleetIdleSlots({ runsDir: join(runsDir, 'missing'), now })).toBeNull();
  });
  it('prints plain words and JSON, honoring ASHLR_RUNS_DIR, and rejects bad flags', async () => {
    process.env.ASHLR_RUNS_DIR = await fixture([tick('11:00:00', { work: 1 }), tick('11:06:00', { work: 1 })]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetIdleSlots(['--json'], { now })).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({ schema: 'fleet.idle-slots.v1', hours: 2, ticks: 2 });
    expect(await cmdFleetIdleSlots(['--hours', '3'], { now })).toBe(0);
    expect(log.mock.calls[1]![0]).toContain('work: average running 1, target 4, idle 0.3 slot-hours');
    // --hours=<n> spells the same flag — the = form the sibling fleet parsers take.
    expect(await cmdFleetIdleSlots(['--hours=3'], { now })).toBe(0);
    expect(await cmdFleetIdleSlots(['--json', '--hours=3'], { now })).toBe(0);
    for (const bad of [['--hours'], ['--hours', '0'], ['--hours', 'x'], ['--nope'],
      ['--hours='], ['--hours=0'], ['--hours=x'], ['--hours==3'], ['--hours', '3', '--hours=4'], ['--hours=3', '--hours', '4']]) {
      expect(await cmdFleetIdleSlots(bad, { now })).toBe(2);
    }
    // A --json refusal answers with the typed envelope on stdout, usage on stderr.
    expect(await cmdFleetIdleSlots(['--json', '--nope'], { now })).toBe(2);
    const envelope = JSON.parse(log.mock.calls.at(-1)![0] as string);
    expect(envelope).toMatchObject({ schema: 'fleet.idle-slots.v1', readOnly: true });
    expect(envelope.error).toContain('Usage: phm fleet idle-slots');
    expect(err).toHaveBeenCalled();
  });
  it('answers a missing dispatchd.log with the classified error — envelope under --json, sentence in text, exit 2', async () => {
    // Every sibling lane report (unfed, starved, lane-share, lane-starve,
    // launchable, lane-idle, idle-lanes, shed-plan) answers a missing
    // dispatcher read this way; idle-slots used to print a content-free
    // stderr line and exit 1, which --json consumers could not parse.
    const runsDir = await mkdtemp(join(tmpdir(), 'idle-slots-'));
    dirs.push(runsDir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetIdleSlots(['--json'], { runsDir, now })).toBe(2);
    const envelope = JSON.parse(log.mock.calls[0]![0] as string);
    expect(envelope).toMatchObject({ schema: 'fleet.idle-slots.v1', readOnly: true });
    expect(envelope.error).toContain(`No dispatchd.log at ${join(runsDir, 'dispatchd.log')}`);
    expect(envelope.error).toContain('no fleet dispatcher log');
    log.mockClear();
    expect(await cmdFleetIdleSlots([], { runsDir, now })).toBe(2);
    expect(log.mock.calls[0]![0]).toBe(envelope.error);
    expect(err).not.toHaveBeenCalled();
  });
  it('classifies a dispatchd.log that exists but cannot be read', async () => {
    // A directory at the log path: the bounded open succeeds but isFile()
    // refuses it, and lstat still resolves — the "exists but cannot be read"
    // side of the split, never the no-fleet sentence.
    const runsDir = await fixture([tick('11:00:00', { work: 1 })]);
    await rm(join(runsDir, 'dispatchd.log'));
    await mkdir(join(runsDir, 'dispatchd.log'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetIdleSlots(['--json'], { runsDir, now })).toBe(2);
    const envelope = JSON.parse(log.mock.calls[0]![0] as string);
    expect(envelope).toMatchObject({ schema: 'fleet.idle-slots.v1', readOnly: true });
    expect(envelope.error).toBe(`Cannot read dispatchd.log: ${join(runsDir, 'dispatchd.log')} exists but cannot be read.`);
  });
  it('flags a capped log read and partial window coverage instead of hiding it', async () => {
    // dispatchd.log is append-only and never rotated; past the tail cap only the
    // newest bytes are read, so in-window ticks older than the tail are gone.
    const runsDir = await fixture([padLines(IDLE_SLOTS_LOG_TAIL_MIN_BYTES + 65_536),
      tick('11:00:00', { work: 1 }), tick('11:05:00', { work: 1 })]);
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.logTruncated).toBe(true);
    expect(r.windowTruncated).toBe(true);
    expect(r.coveredFrom).toBe(new Date(2026, 10, 3, 11, 0).toISOString());
    expect(r.ticks).toBe(2);
    // Aggregation over the retained ticks is unaffected by the cut.
    expect(r.lanes.find(l => l.lane === 'work')).toMatchObject({ idleSlotHours: 0.25 });
  });
  it('reports logTruncated without windowTruncated when the retained tail still reaches the window start', async () => {
    // A pre-window tick inside the retained tail proves coverage back to
    // windowStart even though older log content was cut.
    const runsDir = await fixture([padLines(524_288), tick('09:00:00', { work: 0 }),
      padLines(IDLE_SLOTS_LOG_TAIL_MIN_BYTES - 262_144),
      tick('11:00:00', { work: 1 }), tick('11:05:00', { work: 1 })]);
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.logTruncated).toBe(true);
    expect(r.windowTruncated).toBe(false);
    expect(r.coveredFrom).toBe(new Date(2026, 10, 3, 9, 0).toISOString());
    expect(r.ticks).toBe(2);
    expect(r.lanes.find(l => l.lane === 'work')).toMatchObject({ idleSlotHours: 0.25 });
  });
  it('marks coverage unknown when a capped log tail holds no tick lines', async () => {
    const runsDir = await fixture([padLines(IDLE_SLOTS_LOG_TAIL_MIN_BYTES + 65_536)]);
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.logTruncated).toBe(true);
    expect(r.windowTruncated).toBe(true);
    expect(r.coveredFrom).toBeNull();
    expect(r.ticks).toBe(0);
  });
  it('reports coveredFrom from the earliest retained tick even when the file fits the cap', async () => {
    const runsDir = await fixture([tick('08:00:00', { work: 0 }),
      tick('11:00:00', { work: 1 }), tick('11:05:00', { work: 1 })]);
    const r = (await readFleetIdleSlots({ runsDir, now }))!;
    expect(r.logTruncated).toBe(false);
    expect(r.windowTruncated).toBe(false);
    expect(r.coveredFrom).toBe(new Date(2026, 10, 3, 8, 0).toISOString());
    expect(r.ticks).toBe(2);
  });
  it('is registered as a fleet verb', () => { expect(FLEET_SUBCOMMAND_LOADERS['idle-slots']).toBeTypeOf('function'); });
});
