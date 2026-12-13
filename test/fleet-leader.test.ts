import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLeader, readFleetLeader } from '../src/cli/fleet-leader.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const event = (minute: string, rc: number) => `2026-11-02 08:${minute}:00 OPUS-LEADER rc=${rc}`;
const now = new Date(2026, 10, 2, 9, 0, 0).getTime();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('ashlr fleet leader', () => {
  it('reads the matching first line for each failure and calculates the streak and age', async () => {
    const readOutput = vi.fn(async (path: string) => path.includes('11020802') ? 'first reason\nignored' : 'second reason\nignored');
    const report = await readFleetLeader({ readEvents: async () => [event('01', 0), event('02', 1), 'other', event('03', -1)].join('\n'), readOutput, now });
    expect(report).toMatchObject({ failedInRow: 2, lastOkAgeSeconds: 3540, runs: [
      { time: '2026-11-02 08:01:00', status: 'ok', reason: null },
      { status: 'failed', reason: 'first reason' }, { status: 'failed', reason: 'second reason' },
    ] });
    expect(readOutput).toHaveBeenCalledTimes(2);
    expect(readOutput.mock.calls[0]![0]).toMatch(/leader\/opus-run-11020802\.out$/);
  });
  it('limits the event window before selecting the last 12 runs', async () => {
    const lines = [event('00', 0), ...Array.from({ length: 2000 }, (_, i) => i < 1987 ? 'other' : event('01', 1))];
    const report = await readFleetLeader({ readEvents: async () => lines.join('\n') + '\n', readOutput: async () => { throw new Error(); }, now });
    expect(report.runs).toHaveLength(12);
    expect(report.failedInRow).toBe(12);
    expect(report.lastOkAgeSeconds).toBeNull();
    expect(report.runs[0]!.reason).toBeNull();
  });
  it('resets the streak on success and leaves a future success age unknown', async () => {
    const report = await readFleetLeader({ readEvents: async () => [event('01', 1), event('02', 0)].join('\n'), readOutput: async () => '', now: now - 3600000 });
    expect(report.failedInRow).toBe(0);
    expect(report.lastOkAgeSeconds).toBeNull();
  });
  it('reads the dispatch log and leader outputs under ASHLR_RUNS_DIR', async () => {
    // fleet leader-health resolves the same two files under the documented
    // override; the default reader must not keep reaching for ~/.ashlr-runs.
    vi.stubEnv('ASHLR_RUNS_DIR', '/fleet/runs');
    const seen: string[] = [];
    const report = await readFleetLeader({
      readEvents: async (path: string) => { seen.push(path); return event('01', 1); },
      readOutput: async (path: string) => { seen.push(path); return 'failure reason\nignored'; },
      now,
    });
    expect(seen).toEqual([
      join('/fleet/runs', 'queue', 'dispatch-events.log'),
      join('/fleet/runs', 'leader', 'opus-run-11020801.out'),
    ]);
    expect(report.runs[0]).toMatchObject({ status: 'failed', reason: 'failure reason' });
  });
  it('reads a real journal through the bounded tail reader when no reader is injected', async () => {
    // The default events reader is a bounded tail of the append-only planner
    // journal; a small file reads whole, so the fold is unchanged.
    const root = await mkdtemp(join(tmpdir(), 'leader-tail-'));
    try {
      await mkdir(join(root, 'queue'), { recursive: true });
      await writeFile(join(root, 'queue', 'dispatch-events.log'), `${event('01', 0)}\n${event('02', 0)}\n`);
      vi.stubEnv('ASHLR_RUNS_DIR', root);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await cmdFleetLeader(['--json'], { now })).toBe(0);
      const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(report.runs).toHaveLength(2);
      expect(report.runs.every((run: { status: string }) => run.status === 'ok')).toBe(true);
      expect(report.failedInRow).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('prints plain and JSON output, handles invalid input and dispatch errors', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const options = { readEvents: async () => event('01', 1), readOutput: async () => 'problem\nignored', now };
    expect(await cmdFleetLeader([], options)).toBe(0);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('2026-11-02 08:01:00 failed: problem\nfailed in a row: 1\nlast ok age: unknown'));
    expect(await cmdFleetLeader(['--json'], options)).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ schema: 'fleet.leader.v1', readOnly: true });
    expect(await cmdFleetLeader(['--bad'], options)).toBe(2);
    expect(error).toHaveBeenCalled();
    // --json usage refusals answer with the report envelope on stdout —
    // --json can sit after the flag that fails, so it is read off raw argv.
    for (const args of [['--bad', '--json'], ['--json', '--json'], ['--json', 'extra']]) {
      log.mockClear(); error.mockClear();
      expect(await cmdFleetLeader(args, options)).toBe(2);
      expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({
        schema: 'fleet.leader.v1', readOnly: true, error: 'Usage: ashlr fleet leader [--json]',
      });
      expect(String(error.mock.calls[0]![0])).toContain('Usage: ashlr fleet leader');
    }
    // Text mode keeps the refusal on stderr and prints nothing to stdout.
    log.mockClear(); error.mockClear();
    expect(await cmdFleetLeader(['--bad'], options)).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    expect(await cmdFleetLeader(['--json'], { readEvents: async () => { throw new Error('private'); } })).toBe(2);
    expect(log.mock.calls.at(-1)![0]).not.toContain('private');
    expect(await cmdFleetLeader([], { readEvents: async () => '2026-99-99 00:00:00 OPUS-LEADER rc=0' })).toBe(2);
    expect((await FLEET_SUBCOMMAND_LOADERS.leader!()).cmdFleetLeader).toBe(cmdFleetLeader);
  });
});
