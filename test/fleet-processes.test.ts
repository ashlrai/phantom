import { expect, it, vi } from 'vitest';
import { cmdFleetProcesses, type FleetProcessesDeps } from '../src/cli/fleet-processes.js';
import type { ProcessVitalsIo } from '../src/core/fleet/process-vitals.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const date = 'Mon Nov 16 12:00:00 2026', now = Date.parse(date) + 180_000;
const boot = '12345678-1234-1234-1234-123456789abc';
const start = Math.floor(Date.parse(date) / 1000).toString(16).padStart(64, '0');
const ps = (pid: number, ppid = 1, executable = '/usr/bin/node', uid = 501, cpu = '1.5') =>
  `${pid} ${ppid} ${uid} ${cpu} ${pid * 10} ${date} ${executable}`;

/** One proven orphan root (pid 10 -> finished job RQ-DONE) plus two ordinary owners. */
function fixture() {
  const files = new Map([
    ['/runs/metrics/jobs.jsonl', JSON.stringify({ job: 'RQ-DONE', event: 'outcome', state: 'MERGED', ts: new Date(now - 90_000).toISOString() })],
    ['/runs/queue/run/resource-sessions/RQ-DONE.json', JSON.stringify({ schemaVersion: 1, jobId: 'RQ-DONE', rootPid: 10, startSource: 'ps-lstart', start, bootId: boot, ownerWitness: 'a'.repeat(64) })],
  ]);
  const outputs = new Map<string, string | null>([
    ['/bin/ps', [ps(10), ps(11, 1, '/Applications/Editor.app/Contents/MacOS/Editor'), ps(12, 11)].join('\n')],
    ['/usr/sbin/lsof', [10, 11, 12].map(p => `p${p}\nn/home/Projects/ashlrai/wt/${p === 10 ? 'RQ-DONE' : 'RQ-LIVE'}`).join('\n')],
    ['/bin/launchctl', '99 0 ai.ashlr.daemon'], ['/usr/sbin/sysctl', boot],
  ]);
  const io: ProcessVitalsIo = { home: '/home', uid: 501, now: () => now, run: vi.fn(async file => outputs.get(file) ?? null), read: file => files.get(file) ?? null, signal: vi.fn() };
  return { io, outputs, files };
}

function deps(io: ProcessVitalsIo) {
  const log = vi.fn(), error = vi.fn();
  return { deps: { io, runsDir: '/runs', output: { log, error } } as FleetProcessesDeps, log, error };
}
const json = (log: ReturnType<typeof vi.fn>) => JSON.parse(log.mock.calls.at(-1)![0] as string);

it('is registered as a fleet subcommand [fleet-processes]', () => {
  expect(typeof FLEET_SUBCOMMAND_LOADERS['processes']).toBe('function');
});

it('previews the census and reap candidates as a read-only report and never signals', async () => {
  const f = fixture(), { deps: d, log } = deps(f.io);
  expect(await cmdFleetProcesses(['--json'], d)).toBe(0);
  const report = json(log);
  expect(report).toMatchObject({ schema: 'fleet.processes.v1', readOnly: true });
  expect(report.state).not.toBe('unknown');
  expect(report.reaper.plan).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(report.reaper.candidates).toEqual([{ pid: 10, job: 'RQ-DONE' }]);
  expect(report.reaper.signalled).toEqual([]);
  expect(Array.isArray(report.topCpu)).toBe(true);
  expect(Array.isArray(report.topMemory)).toBe(true);
  expect(f.io.signal).not.toHaveBeenCalled();
});

it('prints a readable census and the reap plan in text mode', async () => {
  const f = fixture(), { deps: d, log } = deps(f.io);
  expect(await cmdFleetProcesses([], d)).toBe(0);
  const text = log.mock.calls.at(-1)![0] as string;
  expect(text).toContain('Process census');
  expect(text).toContain('Orphan reaper');
  expect(text).toContain('RQ-DONE (pid 10)');
  expect(text).toContain('--apply sha256:');
});

it('applies a matching plan digest and reports signalled roots', async () => {
  const f = fixture(), { deps: d, log } = deps(f.io);
  await cmdFleetProcesses(['--json'], d);
  const plan = json(log).reaper.plan as string;
  expect(await cmdFleetProcesses(['--json', '--apply', plan], d)).toBe(0);
  const applied = json(log);
  expect(applied.readOnly).toBe(false);
  expect(applied.reaper.signalled).toEqual([10]);
  expect(applied.reaper.skipped).toEqual([]);
  expect(vi.mocked(f.io.signal).mock.calls).toEqual([[10]]);
});

it('refuses a stale plan digest, signals nothing and answers the typed envelope', async () => {
  const f = fixture(), { deps: d, log, error } = deps(f.io);
  expect(await cmdFleetProcesses(['--json', '--apply', `sha256:${'0'.repeat(64)}`], d)).toBe(1);
  const report = json(log);
  expect(report.readOnly).toBe(false);
  expect(report.error).toContain('plan changed');
  expect(f.io.signal).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it('exits 1 when the census is unknown', async () => {
  const f = fixture();
  f.outputs.set('/bin/ps', null);
  const { deps: d, log } = deps(f.io);
  expect(await cmdFleetProcesses(['--json'], d)).toBe(1);
  expect(json(log).state).toBe('unknown');
});

it('answers a bad flag or a valueless --apply with the typed usage envelope and exit 2', async () => {
  const f = fixture(), { deps: d, log, error } = deps(f.io);
  expect(await cmdFleetProcesses(['--bogus', '--json'], d)).toBe(2);
  expect(json(log)).toMatchObject({ schema: 'fleet.processes.v1', readOnly: true, error: expect.stringContaining('Usage:') });
  expect(error).toHaveBeenCalled();

  const g = fixture(), e2 = deps(g.io);
  expect(await cmdFleetProcesses(['--apply'], e2.deps)).toBe(2);
  expect(e2.error).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
});

it('keeps unknown owners and partial evidence honest in the report', async () => {
  const f = fixture();
  f.outputs.set('/bin/launchctl', '');
  f.outputs.set('/usr/sbin/lsof', null);
  const { deps: d, log } = deps(f.io);
  expect(await cmdFleetProcesses(['--json'], d)).toBe(0);
  expect(json(log).state).toBe('partial');
});
