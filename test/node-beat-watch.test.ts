/**
 * `phm node beat --watch [--every <seconds>]` keeps a node session alive by
 * repeating the ordinary beat — the keep-alive docs/add-a-computer.md could
 * not previously offer, since a join's session expires 30 s after the last
 * beat. The watch flags are dispatcher-level: stripped before the beat parser
 * sees them, so the fleet flag table and the pool wire protocol are unchanged.
 * Capacity and host stats are re-measured on this machine each pass (the same
 * fresh samples the pool worker reports) unless the caller passed them
 * explicitly; usage and auth are never invented.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';
import type { HostStats } from '../src/core/drive/nodes/state.js';
import { isNodeCapacity } from '../src/core/drive/nodes/state.js';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';
import { cmdNodeBeatWatch, type NodeBeatWatchDeps } from '../src/cli/node-beat-watch.js';
import { cmdNode } from '../src/cli/node.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as privateStorage from '../src/core/util/private-storage.js';

const GIB = 1024 ** 3;
const ready: NodeCapacity = { ramBytes: 16 * GIB, slots: 11, held: null };
const stats: HostStats = { sampledAtMs: 1, uptimeSeconds: 1, load: [1, 1, 1], ramTotal: 1, ramUsed: 1, diskFree: 1, cores: [] };

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { lines.push(String(line)); });
  return lines;
}
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);
afterEach(() => vi.restoreAllMocks());

/** A run that records each beat's args and stops the watch after `beats` passes. */
function recorder(beats: number, ac: AbortController, codes: number[] = []) {
  const seen: string[][] = [];
  let calls = 0;
  return {
    seen,
    run: async (args: string[]) => {
      seen.push([...args]);
      calls += 1;
      if (calls >= beats) ac.abort();
      return codes.shift() ?? 0;
    },
  };
}

const baseDeps = (ac: AbortController, extra: Partial<NodeBeatWatchDeps> = {}): NodeBeatWatchDeps => ({
  signal: ac.signal,
  sleep: async () => undefined,
  measure: () => ready,
  hostStats: () => stats,
  now: () => 1_700_000_000_000,
  host: () => 'watch-node',
  ...extra,
});

describe('standalone node storage bootstrap', () => {
  let home: string;
  function fixtureDirectory() {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'node-bootstrap-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('ASHLR_HOME', home);
    return path.join(home, 'nodes');
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const enqueue = () => cmdNode(['enqueue', '--job', 'sample', '--owner', 'scope', '--json']);

  it.each(['fresh', 'existing'] as const)('uses the lock to check a %s Windows directory', async state => {
    const directory = fixtureDirectory();
    if (state === 'existing') fs.mkdirSync(directory);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    // Exercise the real lock with a synthetic ACL verdict. The fixture starts
    // untrusted and only a newly created directory can receive a private ACL.
    const modes: privateStorage.PrivateStorageMode[] = [];
    let secured = false;
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((target, kind, mode, options) => {
      if (target !== directory || kind !== 'directory') return { ok: true, reason: 'fixture' };
      expect(options?.anchorPath).toBe(home);
      modes.push(mode);
      if (mode === 'secure-created') secured = true;
      return { ok: secured, reason: 'fixture' };
    });
    const lines = capture();
    if (state === 'fresh') {
      expect(await cmdNode(['beat', '--node', 'ghost', '--session', '1', '--json'], {
        beatSample: { measure: () => ready, hostStats: () => stats, host: () => 'fixture' },
      })).toBe(1);
      expect(lastJson(lines).error.code).toBe('session-expired');
    }
    const code = await enqueue();
    if (state === 'fresh') {
      expect(modes[0]).toBe('secure-created');
      expect(code).toBe(0);
      expect(lastJson(lines)).toMatchObject({ jobId: 'sample', enqueued: true });
      expect(await enqueue()).toBe(0);
      expect(lastJson(lines)).toMatchObject({ jobId: 'sample', enqueued: false });
      expect(fs.readdirSync(directory)).toEqual(['nodes.json']);
    } else {
      expect(new Set(modes)).toEqual(new Set(['inspect-existing']));
      expect(code).toBe(1);
      expect(lastJson(lines).error.code).toBe('rejected');
      expect(fs.readdirSync(directory)).toEqual([]);
    }
  });

  it('refuses a loose POSIX directory without changing its mode', async () => {
    const directory = fixtureDirectory();
    fs.mkdirSync(directory);
    fs.chmodSync(directory, 0o755);
    const mode = fs.statSync(directory).mode & 0o777;
    expect(mode & 0o077).not.toBe(0);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const lines = capture();
    expect(await enqueue()).toBe(1);
    expect(lastJson(lines).error.message).toContain('private directory');
    expect(fs.statSync(directory).mode & 0o777).toBe(mode);
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});

describe('phm node beat --watch', () => {
  it('repeats the beat until the stop signal, stripping --watch and --every', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(3, ac);
    const lines = capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--every', '5', '--json'],
      baseDeps(ac, { run }))).toBe(0);
    expect(seen).toHaveLength(3);
    for (const args of seen) {
      expect(args).not.toContain('--watch');
      expect(args).not.toContain('--every');
      expect(args).not.toContain('5');
      expect(args).toEqual(expect.arrayContaining(['--node', 'n1', '--session', '1', '--json']));
    }
    expect(lastJson(lines)).toEqual({ schemaVersion: 1, command: 'beat', watch: { stopped: 'signal', everySeconds: 5 } });
  });

  it('injects a freshly measured capacity sample and host stats each pass', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac);
    let tick = 0;
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, now: () => 1_700_000_000_000 + tick++ }));
    for (const args of seen) {
      const at = args.indexOf('--capacity');
      expect(at).toBeGreaterThanOrEqual(0);
      const sample = JSON.parse(args[at + 1]!) as Record<string, unknown>;
      expect(isNodeCapacity(sample)).toBe(true);
      expect(sample).toMatchObject({ hostId: 'watch-node', slots: 11, held: null });
      const hs = args.indexOf('--host-stats');
      expect(hs).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(args[hs + 1]!)).toEqual(stats);
    }
    // Re-measured, not replayed: the second pass carries a newer sampledAtMs.
    const first = JSON.parse(seen[0]![seen[0]!.indexOf('--capacity') + 1]!) as { sampledAtMs: number };
    const second = JSON.parse(seen[1]![seen[1]!.indexOf('--capacity') + 1]!) as { sampledAtMs: number };
    expect(second.sampledAtMs).toBeGreaterThan(first.sampledAtMs);
  });

  it('respects caller-supplied --capacity and --host-stats instead of re-measuring', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac);
    const measure = vi.fn(() => ready);
    const hostStats = vi.fn(() => stats);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch',
      '--capacity', '{"fixed":true}', '--host-stats', '{"fixed":true}'],
      baseDeps(ac, { run, measure, hostStats }));
    expect(measure).not.toHaveBeenCalled();
    expect(hostStats).not.toHaveBeenCalled();
    for (const args of seen) {
      expect(args.filter(a => a === '--capacity')).toHaveLength(1);
      expect(args[args.indexOf('--capacity') + 1]).toBe('{"fixed":true}');
      expect(args[args.indexOf('--host-stats') + 1]).toBe('{"fixed":true}');
    }
  });

  it('omits the capacity sample when measurement fails or reports an unexpressible hold', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, measure: () => { throw new Error('denied'); } }));
    for (const args of seen) {
      expect(args.some(a => a === '--capacity' || a.startsWith('--capacity='))).toBe(false);
      // A measurement that throws is unknown, not held: no slots claim either way.
      expect(args.some(a => a === '--slots')).toBe(false);
    }

    const ac2 = new AbortController();
    const second = recorder(1, ac2);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac2, { run: second.run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' }) }));
    expect(second.seen[0]!.some(a => a === '--capacity' || a.startsWith('--capacity='))).toBe(false);
  });

  it('advertises --slots 0 on a hold the capacity sample cannot express', async () => {
    // cpu-* and host-slots-* holds have no sample form, so without the zero
    // bound the node would keep its last advertised slots — or read
    // unbounded — while the router kept assigning it held work. The pool
    // worker sends --slots 0 for the same holds (worker.ts routerSlots).
    for (const held of ['cpu-pressure', 'cpu-unmeasured', 'host-slots-exhausted', 'host-slots-unmeasured'] as const) {
      const ac = new AbortController();
      const { seen, run } = recorder(2, ac);
      capture();
      await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
        baseDeps(ac, { run, measure: () => ({ ramBytes: GIB, slots: 0, held }) }));
      for (const args of seen) {
        expect(args.some(a => a === '--capacity' || a.startsWith('--capacity='))).toBe(false);
        expect(args.filter(a => a === '--slots')).toHaveLength(1);
        expect(args[args.indexOf('--slots') + 1]).toBe('0');
      }
    }
  });

  it('treats an empty --capacity/--host-stats paste as unpinned and self-measures each pass', async () => {
    // `phm node measure` exits 1 without printing on a hold the sample cannot
    // express, so `--capacity "$(phm node measure)"` arrives empty. Empty pins
    // nothing: the watch drops it before measuring, so the pass reports the
    // fresh sample a bare beat would — never a valueless flag that suppresses
    // measurement or trips the parser's duplicate-flag refusal.
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch',
      '--capacity', '', '--host-stats='],
      baseDeps(ac, { run }));
    for (const args of seen) {
      expect(args.filter(a => a === '--capacity')).toHaveLength(1);
      const sample = JSON.parse(args[args.indexOf('--capacity') + 1]!) as Record<string, unknown>;
      expect(isNodeCapacity(sample)).toBe(true);
      expect(sample).toMatchObject({ hostId: 'watch-node', slots: 11, held: null });
      expect(args.filter(a => a === '--host-stats')).toHaveLength(1);
      expect(JSON.parse(args[args.indexOf('--host-stats') + 1]!)).toEqual(stats);
      expect(args).not.toContain('');
      expect(args.some(a => a.startsWith('--capacity='))).toBe(false);
    }
  });

  it('an empty --capacity paste on an unreportable hold still advertises --slots 0', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--capacity', ''],
      baseDeps(ac, { run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' }) }));
    const args = seen[0]!;
    expect(args.some(a => a === '--capacity' || a.startsWith('--capacity='))).toBe(false);
    expect(args.filter(a => a === '--slots')).toHaveLength(1);
    expect(args[args.indexOf('--slots') + 1]).toBe('0');
  });

  it('keeps a caller-supplied --slots over the held-node zero and a ready sample over both', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--slots', '4'],
      baseDeps(ac, { run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' }) }));
    expect(seen[0]!.filter(a => a === '--slots')).toHaveLength(1);
    expect(seen[0]![seen[0]!.indexOf('--slots') + 1]).toBe('4');

    // A reportable hold rides inside the sample (slots:0, held set); the
    // watch adds no second --slots claim.
    const ac2 = new AbortController();
    const second = recorder(1, ac2);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac2, { run: second.run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'memory-pressure' }) }));
    const args = second.seen[0]!;
    expect(args.some(a => a === '--slots')).toBe(false);
    const sample = JSON.parse(args[args.indexOf('--capacity') + 1]!) as Record<string, unknown>;
    expect(sample).toMatchObject({ slots: 0, held: 'memory-pressure' });
  });

  it('announces a measured capacity hold once, not every pass', async () => {
    const ac = new AbortController();
    const { run } = recorder(3, ac);
    const lines = capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'memory-pressure' }) }));
    const holds = lines.filter(l => l.includes('capacity held'));
    expect(holds).toHaveLength(1);
    expect(holds[0]).toContain('memory pressure');
    expect(holds[0]).toContain('phm node status');
  });

  it('announces hold entry, a reason change, the clear and a lost measurement — each once', async () => {
    const ac = new AbortController();
    const { run } = recorder(6, ac);
    const lines = capture();
    const seq: Array<() => NodeCapacity> = [
      () => ({ ramBytes: GIB, slots: 0, held: 'memory-pressure' }),
      () => ({ ramBytes: GIB, slots: 0, held: 'memory-pressure' }),
      () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' }),
      () => ready,
      () => ({ ramBytes: GIB, slots: 0, held: 'disk-pressure' }),
      () => { throw new Error('denied'); },
    ];
    let i = 0;
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, measure: () => seq[Math.min(i++, seq.length - 1)]!() }));
    const events = lines.filter(l => l.startsWith('capacity'));
    expect(events).toEqual([
      expect.stringContaining('memory pressure'),
      expect.stringContaining('cpu pressure'),
      expect.stringContaining('hold cleared'),
      expect.stringContaining('disk pressure'),
      expect.stringContaining('measurement unavailable'),
    ]);
  });

  it('stays silent on a ready node and never claims a hold a caller --capacity replaced', async () => {
    const ac = new AbortController();
    const { run } = recorder(2, ac);
    const lines = capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run }));
    expect(lines.filter(l => l.startsWith('capacity'))).toHaveLength(0);

    const ac2 = new AbortController();
    const second = recorder(2, ac2);
    const measure = vi.fn(() => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' as const }));
    const lines2 = capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--capacity', '{"fixed":true}'],
      baseDeps(ac2, { run: second.run, measure }));
    expect(measure).not.toHaveBeenCalled();
    expect(lines2.filter(l => l.startsWith('capacity'))).toHaveLength(0);
  });

  it('still announces a hold when an empty --capacity paste is dropped and re-measured', async () => {
    const ac = new AbortController();
    const { run } = recorder(2, ac);
    const lines = capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--capacity', ''],
      baseDeps(ac, { run, measure: () => ({ ramBytes: GIB, slots: 0, held: 'host-slots-exhausted' }) }));
    const holds = lines.filter(l => l.includes('capacity held'));
    expect(holds).toHaveLength(1);
    expect(holds[0]).toContain('host slots exhausted');
  });

  it('does not announce a hold a failing beat did not apply, then announces once the beat lands', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac, [1, 0]);
    const lines = capture();
    const rejoin = vi.fn(async () => 2);
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, rejoin, measure: () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' }) }));
    expect(seen).toHaveLength(2);
    expect(rejoin).toHaveBeenCalledTimes(1);
    const holds = lines.filter(l => l.includes('capacity held'));
    expect(holds).toHaveLength(1);
    expect(holds[0]).toContain('cpu pressure');
  });

  it('reports hold transitions as watch events under --json', async () => {
    const ac = new AbortController();
    const { run } = recorder(3, ac);
    const lines = capture();
    const seq: Array<() => NodeCapacity> = [
      () => ({ ramBytes: GIB, slots: 0, held: 'host-slots-exhausted' }),
      () => ({ ramBytes: GIB, slots: 0, held: 'host-slots-exhausted' }),
      () => ready,
    ];
    let i = 0;
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--json'],
      baseDeps(ac, { run, measure: () => seq[Math.min(i++, seq.length - 1)]!() }));
    const events = lines.flatMap(l => {
      try {
        const parsed = JSON.parse(l) as { schemaVersion?: number; command?: string; watch?: { event?: string; held?: string } };
        return parsed.watch?.event !== undefined ? [parsed] : [];
      } catch { return []; }
    });
    expect(events).toEqual([
      { schemaVersion: 1, command: 'beat', watch: { event: 'capacity-held', held: 'host-slots-exhausted' } },
      { schemaVersion: 1, command: 'beat', watch: { event: 'capacity-cleared' } },
    ]);
  });

  it('propagates the first failing beat exit code and stops', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(10, ac, [0, 1]);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run }))).toBe(1);
    expect(seen).toHaveLength(2);
  });

  it('rewrites --session to the rejoined session and keeps beating', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(4, ac, [0, 1, 0, 0]);
    const rejoin = vi.fn(async () => 7);
    const lines = capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--json'],
      baseDeps(ac, { run, rejoin }))).toBe(0);
    expect(rejoin).toHaveBeenCalledWith('n1');
    expect(seen.map(a => a[a.indexOf('--session') + 1])).toEqual(['1', '1', '7', '7']);
    // The recovery is announced once, between the failed beat and the next pass.
    const notices = lines.map(l => JSON.parse(l)).filter(e => e.watch?.rejoined === 'n1');
    expect(notices).toEqual([{ schemaVersion: 1, command: 'beat', watch: { rejoined: 'n1', session: 7 } }]);
  });

  it('stops when rejoin hands back the same session — the failure was not the session', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(10, ac, [1]);
    const rejoin = vi.fn(async () => 1);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run, rejoin }))).toBe(1);
    expect(rejoin).toHaveBeenCalledWith('n1');
    expect(seen).toHaveLength(1);
  });

  it('stops when rejoin finds the node gone — a left node is never resurrected', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(10, ac, [1]);
    const rejoin = vi.fn(async () => null);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run, rejoin }))).toBe(1);
    expect(seen).toHaveLength(1);
  });

  it('never consults rejoin on a usage failure or a missing session', async () => {
    const ac = new AbortController();
    const { run } = recorder(10, ac, [2]);
    const rejoin = vi.fn(async () => 9);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run, rejoin }))).toBe(2);
    expect(rejoin).not.toHaveBeenCalled();
    // No --session at all: there is nothing to rewrite, so recovery stays off.
    const ac2 = new AbortController();
    const second = recorder(10, ac2, [1]);
    const rejoin2 = vi.fn(async () => 9);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--watch'], baseDeps(ac2, { run: second.run, rejoin: rejoin2 }))).toBe(1);
    expect(rejoin2).not.toHaveBeenCalled();
  });

  it('keeps a duplicate --session for the beat parser to refuse', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(10, ac, [2]);
    const rejoin = vi.fn(async () => 9);
    capture();
    // The watch lifts only the first well-formed --session; the second stays
    // in the args so the beat parser raises duplicate-flag (exit 2 here).
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--session=2', '--watch'],
      baseDeps(ac, { run, rejoin }))).toBe(2);
    expect(seen[0]).toContain('--session=2');
    expect(seen[0]!.filter(a => a === '--session')).toHaveLength(1);
    expect(seen[0]![seen[0]!.indexOf('--session') + 1]).toBe('1');
    expect(rejoin).not.toHaveBeenCalled();
  });

  it('refuses a bad --every as usage with the beat envelope under --json', async () => {
    for (const args of [
      ['--every'], ['--every', 'abc'], ['--every', '0'], ['--every', '0.5'], ['--every', '26'], ['--every', '5', '--every', '6'],
    ]) {
      const lines = capture();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', ...args, '--json'],
        baseDeps(ac, { run }))).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'beat',
        error: { code: 'usage', fix: 'Run: phm node beat --help' } });
    }
  });

  it('refuses --watch=<value> as a valued switch, never an unknown flag', async () => {
    for (const spelling of ['--watch=false', '--watch=0', '--watch=']) {
      const lines = capture();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', spelling, '--json'],
        baseDeps(ac, { run }))).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'beat',
        error: { code: 'usage', message: expect.stringContaining('takes no value'),
          fix: 'Run: phm node beat --help' } });
    }
  });

  it('refuses a repeated --watch like every other doubled flag', async () => {
    for (const args of [['--watch'], ['--watch', '--watch', '--watch']]) {
      const lines = capture();
      const ac = new AbortController();
      const run = vi.fn(async () => 0);
      expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', ...args, '--json'],
        baseDeps(ac, { run }))).toBe(2);
      expect(run).not.toHaveBeenCalled();
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'beat',
        error: { code: 'usage', message: '--watch was given more than once.',
          fix: 'Run: phm node beat --help' } });
    }
  });

  it('accepts --every=N and fractional seconds inside the bound', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    const sleeps: number[] = [];
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--every=2.5'],
      baseDeps(ac, { run, sleep: async (ms: number) => { sleeps.push(ms); } }));
    expect(sleeps).toEqual([2500]);
    expect(seen[0]).not.toContain('--every=2.5');
  });

  it('prints a plain stop line in text mode', async () => {
    const ac = new AbortController();
    const { run } = recorder(1, ac);
    const lines = capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'], baseDeps(ac, { run }))).toBe(0);
    expect(lines.at(-1)).toContain('Heartbeat stopped');
  });

  it('self-reports --usage as live claims over the measured slot budget', async () => {
    // The pool worker's formula: activeClaims / capacity.slots in permille.
    // ready.slots is 11, so 3 claims report 273 — routing's load ranking sees
    // this node's real utilization instead of usage=unknown on every pass.
    const ac = new AbortController();
    const { seen, run } = recorder(2, ac);
    const claims = vi.fn(() => 3);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, claims }));
    for (const args of seen) {
      expect(args.filter(a => a === '--usage')).toHaveLength(1);
      expect(args[args.indexOf('--usage') + 1]).toBe('273');
    }
    expect(claims).toHaveBeenCalledWith('n1', 1, 1_700_000_000_000);
  });

  it('caps the derived --usage at 1000 and omits it when claims read null', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, claims: () => 40 }));
    expect(seen[0]![seen[0]!.indexOf('--usage') + 1]).toBe('1000');

    const ac2 = new AbortController();
    const second = recorder(1, ac2);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac2, { run: second.run, claims: () => null }));
    expect(second.seen[0]!.some(a => a === '--usage')).toBe(false);
  });

  it('leaves --usage to the caller and never derives it without a measured slot budget', async () => {
    // An explicit --usage wins: the claims seam is never consulted.
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac);
    const claims = vi.fn(() => 3);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch', '--usage', '500'],
      baseDeps(ac, { run, claims }));
    expect(claims).not.toHaveBeenCalled();
    expect(seen[0]!.filter(a => a === '--usage')).toHaveLength(1);
    expect(seen[0]![seen[0]!.indexOf('--usage') + 1]).toBe('500');

    // A pinned --capacity skips this pass's measurement, so there is no fresh
    // slot budget to divide by — the flag stays off rather than guessing
    // against a stale or caller-supplied bound.
    const ac2 = new AbortController();
    const second = recorder(1, ac2);
    const claims2 = vi.fn(() => 3);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch',
      '--capacity', '{"fixed":true}'],
      baseDeps(ac2, { run: second.run, claims: claims2 }));
    expect(claims2).not.toHaveBeenCalled();
    expect(second.seen[0]!.some(a => a === '--usage')).toBe(false);

    // A failed probe and a held node's zero slots derive nothing either.
    for (const measure of [
      () => { throw new Error('denied'); },
      () => ({ ramBytes: GIB, slots: 0, held: 'cpu-pressure' as const }),
    ]) {
      const ac3 = new AbortController();
      const third = recorder(1, ac3);
      const claims3 = vi.fn(() => 3);
      capture();
      await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
        baseDeps(ac3, { run: third.run, measure, claims: claims3 }));
      expect(claims3).not.toHaveBeenCalled();
      expect(third.seen[0]!.some(a => a === '--usage')).toBe(false);
    }
  });

  it('derives --usage for the session a rejoin rewrote, not the dead one', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(3, ac, [0, 1, 0]);
    const claims = vi.fn((_nodeId: string, _session: number, _now: number) => 2);
    const rejoin = vi.fn(async () => 7);
    capture();
    await cmdNodeBeatWatch(['--node', 'n1', '--session', '1', '--watch'],
      baseDeps(ac, { run, claims, rejoin }));
    expect(claims.mock.calls.map(c => c[1])).toEqual([1, 1, 7]);
    for (const args of seen) expect(args[args.indexOf('--usage') + 1]).toBe('182');
  });

  it('omits --usage without a session — there is no record to count claims on', async () => {
    const ac = new AbortController();
    const { seen, run } = recorder(1, ac, [1]);
    const claims = vi.fn(() => 3);
    const rejoin = vi.fn(async () => 9);
    capture();
    expect(await cmdNodeBeatWatch(['--node', 'n1', '--watch'],
      baseDeps(ac, { run, claims, rejoin }))).toBe(1);
    expect(claims).not.toHaveBeenCalled();
    expect(seen[0]!.some(a => a === '--usage')).toBe(false);
  });

  // Windows starts PowerShell for the ACL checks on each real store transaction.
  it('is reachable through the node dispatcher: a dead session fails the first beat', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'node-beat-watch-')));
    const ashlr = join(home, '.ashlr');
    const nodes = join(ashlr, 'nodes');
    try {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('ASHLR_HOME', ashlr);
      // The store lock checks the path back to HOME. A Windows mkdir alone
      // leaves an inherited ACL, so the lock would fail before reading the session.
      for (const dir of [home, ashlr, nodes]) {
        if (dir !== home) mkdirSync(dir, { mode: 0o700 });
        const secured = assurePrivateStoragePath(dir, 'directory', 'secure-created', { anchorPath: home });
        expect(secured.ok, secured.reason).toBe(true);
      }

      const lines = capture();
      expect(await cmdNode(['beat', '--node', 'ghost', '--session', '9', '--watch', '--json'])).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lastJson(lines)).toMatchObject({ schemaVersion: 1, command: 'beat', error: {
        code: 'session-expired', fix: expect.stringContaining('phm node join --node ghost'),
      } });
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  }, process.platform === 'win32' ? 60_000 : undefined);

  it('is reachable through the node dispatcher: a bad --every is a watch usage error, not an unknown flag', async () => {
    const lines = capture();
    expect(await cmdNode(['beat', '--node', 'n1', '--session', '1', '--watch', '--every', '30', '--json'])).toBe(2);
    const out = lastJson(lines);
    expect(out.error).toMatchObject({ code: 'usage' });
    expect(out.error.message).toContain('at most 25');
  });

  it('is reachable through the node dispatcher: --watch=<value> is a watch usage error, not an unknown flag', async () => {
    const lines = capture();
    expect(await cmdNode(['beat', '--node', 'n1', '--session', '1', '--watch=false', '--json'])).toBe(2);
    const out = lastJson(lines);
    expect(out.error).toMatchObject({ code: 'usage' });
    expect(out.error.message).toContain('takes no value');
  });

  it('is reachable through the node dispatcher: a stray --every names the missing --watch, not an unknown flag', async () => {
    for (const every of [['--every', '5'], ['--every=5']]) {
      const lines = capture();
      expect(await cmdNode(['beat', '--node', 'n1', '--session', '1', ...every, '--json'])).toBe(2);
      const out = lastJson(lines);
      expect(out.error).toMatchObject({ code: 'usage' });
      expect(out.error.message).toContain('--watch');
    }
  });
});
