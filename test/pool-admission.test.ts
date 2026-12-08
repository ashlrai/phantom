/**
 * RQ-LOADGATE-1 — `phm pool admission` and the read-only admission core that mirrors dispatchd's load gate.
 * Temp runs dirs and injected probes only; nothing reads the real load, process table, daemon or ~/.ashlr-runs.
 */
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdPool } from '../src/cli/pool.js';
import { evaluateAdmission, globalCap, readAdmission, type AdmissionInput } from '../src/core/queue/admission.js';
import { readLaneTargets, setLaneTarget } from '../src/core/fleet/runs-lane-targets.js';
import { releaseLaneHold } from '../src/core/fleet/runs-lane-hold.js';

const NOW = Date.parse('2026-11-02T12:00:00Z');
const lane = (target: number, extra: Record<string, unknown> = {}) => ({ target, floor: 0, ceiling: 16, held: false, last_change: 0, ...extra });
const healthy = (over: Partial<AdmissionInput> = {}): AdmissionInput => ({
  load1: 1, ncpu: 18, procs: 300, worktrees: 5, daemonTickAgeS: 10, slots: { devin: lane(10), hard_cap: 18 }, running: 2, holder: null, ...over,
});

describe('evaluateAdmission gates', () => {
  it('admits a healthy host', () => {
    const r = evaluateAdmission(healthy());
    expect(r).toMatchObject({ admit: true, reason: null, cap: 10, hardCap: 18, running: 2, ncpu: 18 });
  });
  it('blocks on loadavg over 2 x ncpu', () => {
    const r = evaluateAdmission(healthy({ ncpu: 4, load1: 8.5 }));
    expect(r.admit).toBe(false);
    expect(r.reason).toBe('loadavg 8.5 > 8.0');
    expect(evaluateAdmission(healthy({ ncpu: 4, load1: 8 })).admit).toBe(true);
  });
  it('blocks on loadavg over 36 whatever ncpu is', () => {
    expect(evaluateAdmission(healthy({ ncpu: 64, load1: 36.5 })).reason).toBe('loadavg 36.5 > 36.0');
    expect(evaluateAdmission(healthy({ ncpu: 64, load1: 35.9 })).admit).toBe(true);
  });
  it('fails closed on a NaN load reading', () => {
    expect(evaluateAdmission(healthy({ load1: Number.NaN })).admit).toBe(false);
  });
  it('blocks on more than 800 processes', () => {
    expect(evaluateAdmission(healthy({ procs: 801 })).reason).toBe('procs 801 > 800');
    expect(evaluateAdmission(healthy({ procs: 800 })).admit).toBe(true);
  });
  it('blocks on more active job worktrees than the core-scaled limit max(40, 4 x ncpu)', () => {
    // 18 cores: 72 active worktrees are admitted, 73 block.
    expect(evaluateAdmission(healthy({ worktrees: 73 })).reason).toBe('worktrees 73 > 72');
    expect(evaluateAdmission(healthy({ worktrees: 72 })).admit).toBe(true);
    expect(evaluateAdmission(healthy({ worktrees: 72 })).worktreesMax).toBe(72);
    // A small host keeps the 40 floor.
    expect(evaluateAdmission(healthy({ ncpu: 4, load1: 1, worktrees: 41 })).reason).toBe('worktrees 41 > 40');
    expect(evaluateAdmission(healthy({ ncpu: 4, load1: 1, worktrees: 40 })).admit).toBe(true);
  });
  it('blocks on a daemon tick older than 15 minutes, or an unreadable status', () => {
    expect(evaluateAdmission(healthy({ daemonTickAgeS: 901 })).reason).toBe('daemon_tick_stale 901s > 900s');
    expect(evaluateAdmission(healthy({ daemonTickAgeS: 900 })).admit).toBe(true);
    const gone = evaluateAdmission(healthy({ daemonTickAgeS: null, daemonWhy: 'Error' }));
    expect(gone).toMatchObject({ admit: false, reason: 'daemon_status_unavailable (Error)' });
  });
  it('lists every tripped gate', () => {
    const r = evaluateAdmission(healthy({ load1: 200, procs: 900, worktrees: 500, daemonTickAgeS: 2000 }));
    expect(r.reasons).toHaveLength(4);
  });
  it('reports at_cap once running reaches the cap', () => {
    const r = evaluateAdmission(healthy({ running: 10 }));
    expect(r).toMatchObject({ admit: false, reason: 'at_cap running 10 >= cap 10' });
  });
  it('live probes never disable the gate: a tripped reason always blocks, alongside the cap (RQ-BATCH-SESSIONS-2)', () => {
    const r = evaluateAdmission(healthy({ load1: 500 }));
    expect(r).toMatchObject({ admit: false, disabled: false });
    expect(r.reasons).toHaveLength(1);
    expect(evaluateAdmission(healthy({ load1: 500, running: 10 })).reason).toMatch(/^loadavg 500\.0 > .*; at_cap /);
  });
});

describe('globalCap', () => {
  it('is min(sum of unheld targets, ncpu, hard_cap) on hosts without the adaptive controller', () => {
    expect(globalCap({ a: lane(10), b: lane(10) }, 18).cap).toBe(18);
    expect(globalCap({ a: lane(10), b: lane(10) }, 4).cap).toBe(4);
    expect(globalCap({ a: lane(3), b: lane(2) }, 18).cap).toBe(5);
    expect(globalCap({ a: lane(10), b: lane(10), hard_cap: 7 }, 18)).toEqual({ cap: 7, hardCap: 7 });
  });
  it('skips held lanes, bounds each lane by its own hard_cap, and has no fixed global hard_cap', () => {
    expect(globalCap({ a: lane(10, { held: true }), b: lane(4) }, 18).cap).toBe(4);
    expect(globalCap({ a: lane(10, { hard_cap: 3 }), b: lane(4) }, 18).cap).toBe(7);
    expect(globalCap({ a: lane(30, { ceiling: 32 }) }, 64)).toEqual({ cap: 30, hardCap: null });
    expect(globalCap({ a: lane(5), hard_cap: -1 }, 18).hardCap).toBe(18);   // malformed fails closed to the legacy 18
    expect(globalCap({ a: lane(5), hard_cap: null }, 18).hardCap).toBe(18);
  });
  it('uses the adaptive cap in place of ncpu, still under an operator hard_cap', () => {
    expect(globalCap({ a: lane(30, { ceiling: 32 }) }, 8, 24)).toEqual({ cap: 24, hardCap: null });
    expect(globalCap({ a: lane(30, { ceiling: 32 }), hard_cap: 20 }, 8, 24)).toEqual({ cap: 20, hardCap: 20 });
    expect(globalCap({ a: lane(3) }, 8, 24).cap).toBe(3);
  });
});

describe('readAdmission and phm pool admission', () => {
  let dir: string; let queue: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pool-admission-'));
    queue = join(dir, 'queue');
    await mkdir(queue, { recursive: true });
    await writeFile(join(queue, 'slots.json'), JSON.stringify({ devin: lane(6), hard_cap: 18 }));
    await writeFile(join(queue, 'status.json'), JSON.stringify({ lanes: { devin: { running: 3 }, claude: { running: 1 } } }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });
  const probes = (over = {}) => ({
    runsDir: dir, now: () => NOW, load1: () => 2, ncpu: () => 18, countProcesses: async () => 120,
    daemonLastTickAt: async () => new Date(NOW - 60_000).toISOString(), ...over,
  });

  it('reads the v2 dispatcher decision and preserves every signal', async () => {
    const snapshot = { schema: 'dispatchd.admission.v2', admit: true, decision: 'halve_claims',
      load1: 64, ncpu: 18, load_max: 54, procs: 962, memory_pressure: 1, claim_limit: 2,
      warnings: ['loadavg 64.0 > 54.0'], ts: '2026-11-02T11:59:00+0000' };
    await writeFile(join(queue, 'admission.json'), JSON.stringify(snapshot));
    const report = await readAdmission(probes({ countProcesses: async () => { throw new Error('must not probe'); } }));
    expect(report).toMatchObject({ admit: true, load: { load1: 64, max: 54 }, snapshot });
  });

  it('reports load, ncpu, cap, running and an admit verdict from the runs dir', async () => {
    const r = await readAdmission(probes());
    expect(r).toMatchObject({ admit: true, cap: 6, adaptiveCap: null, running: 4, ncpu: 18, procs: 120, load: { load1: 2, max: 36 } });
    expect(r.daemon.tickAgeSeconds).toBe(60);
    expect(r.installLock.holder).toBeNull();
  });
  it('exposes lane pacing through the JSON CLI', async () => {
    await writeFile(join(queue, 'budget-overrides.json'), JSON.stringify({ devin: { weekly_used_pct: 69, reset_at: new Date(NOW + 86400_000).toISOString() } }));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdPool(['admission', '--json'], probes())).toBe(0);
    const report = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(report.lanes.devin.routine).toMatchObject({ admit: true, used_fraction: .69, reason: 'reset pacing: admit' });
    expect(report.lanes.devin.critical.limit).toBe(.95);
  });
  it('legacy probes bound the cap by the adaptive controller state, not ncpu', async () => {
    await writeFile(join(queue, 'slots.json'), JSON.stringify({ devin: lane(30, { ceiling: 32 }) }));
    await writeFile(join(queue, 'concurrency.json'), JSON.stringify({ schema: 'dispatchd.concurrency.v1', cap: 24 }));
    expect(await readAdmission(probes())).toMatchObject({ cap: 24, adaptiveCap: 24, hardCap: null, ncpu: 18 });
    await writeFile(join(queue, 'concurrency.json'), JSON.stringify({ schema: 'other', cap: 24 }));
    expect(await readAdmission(probes())).toMatchObject({ cap: 18, adaptiveCap: null });
  });
  it('keeps live load protection and stale-snapshot diagnostics alongside lane pacing', async () => {
    await writeFile(join(queue, 'LOADGATE_OFF'), '');
    await writeFile(join(queue, 'budget-overrides.json'), JSON.stringify({ devin: { weekly_used_pct: 69 } }));
    await writeFile(join(queue, 'admission.json'), JSON.stringify({
      schema: 'dispatchd.admission.v2', admit: true, ts: '2026-11-02T09:00:00Z',
    }));
    const report = await readAdmission(probes({ load1: () => 500 }));
    expect(report).toMatchObject({
      admit: false, disabled: false,
      staleSnapshot: { ts: '2026-11-02T09:00:00Z', ageSeconds: 10800 },
      lanes: { devin: { routine: { admit: false }, critical: { admit: true } } },
    });
    expect(report.reason).toMatch(/loadavg 500\.0 >/);
  });
  it.each(['2026-11-02T11:58:00+0000', '2026-11-02T06:58:00-0500'])('maps the v2 adaptive cap and an absent operator hard_cap at %s', async ts => {
    await writeFile(join(queue, 'admission.json'), JSON.stringify({ schema: 'dispatchd.admission.v2', admit: true,
      cap: 22, hard_cap: null, concurrency_cap: 22, running: 3, ts }));
    expect(await readAdmission(probes())).toMatchObject({ cap: 22, hardCap: null, adaptiveCap: 22 });
  });
  it('a v2 snapshot dispatchd stopped refreshing is not reported as the live decision', async () => {
    const dead = { schema: 'dispatchd.admission.v2', admit: true, cap: 22, concurrency_cap: 22, running: 0, daemon_tick_age_s: 5 };
    for (const [ts, ageSeconds] of [['2026-11-02T09:00:00+0000', 3 * 3600], ['2026-11-03T12:00:00+0000', 0], [undefined, null]] as const) {
      await writeFile(join(queue, 'admission.json'), JSON.stringify({ ...dead, ts }));
      const r = await readAdmission(probes());
      // Live probes: the runs dir has 4 running against a lane target of 6, and the tick age is measured now.
      expect(r).toMatchObject({ running: 4, cap: 6, adaptiveCap: null, daemon: { tickAgeSeconds: 60 }, staleSnapshot: { ts: ts ?? null, ageSeconds } });
      expect(r.snapshot).toBeUndefined();
    }
    await writeFile(join(queue, 'admission.json'), JSON.stringify({ ...dead, ts: '2026-11-02T11:50:00+0000' }));
    const fresh = await readAdmission(probes());
    expect(fresh).toMatchObject({ running: 0, cap: 22 });
    expect(fresh.staleSnapshot).toBeUndefined();
  });
  it('a fresh v2 snapshot with no readable admit verdict is named, not silently probed', async () => {
    // dispatchd always writes admit as a boolean; a v2 file missing it or carrying
    // another shape is a dispatcher snapshot on disk that cannot be the live
    // verdict, so it must surface like a stale one instead of reading as a legacy host.
    for (const admit of [undefined, 'yes', 1]) {
      await writeFile(join(queue, 'admission.json'), JSON.stringify({ schema: 'dispatchd.admission.v2', admit, ts: '2026-11-02T11:59:00+0000', cap: 22, running: 0 }));
      const r = await readAdmission(probes());
      expect(r).toMatchObject({ running: 4, cap: 6, adaptiveCap: null, staleSnapshot: { ts: '2026-11-02T11:59:00+0000', ageSeconds: 60 } });
      expect(r.snapshot).toBeUndefined();
    }
  });
  it('counts only .base files whose worktree directory exists', async () => {
    const wt = join(dir, 'wt-1'); await mkdir(wt);
    await writeFile(join(dir, 'RQ-A.base'), `abc x ${wt} devin\n`);
    await writeFile(join(dir, 'RQ-B.base'), `abc x ${join(dir, 'gone')} devin\n`);
    await writeFile(join(dir, 'RQ-C.base'), 'short\n');
    expect((await readAdmission(probes())).worktrees).toBe(1);
  });
  it('counts active job worktrees, not parked ones holding uncommitted work (441 parked do not block)', async () => {
    const idle = new Date(NOW - 6 * 3600_000);
    // Avoid a separate thread-pool handoff for each of the thousands of fixture writes.
    for (let i = 0; i < 441; i++) {
      const wt = join(dir, `parked-${i}`);
      const base = join(dir, `RQ-P${i}.base`);
      const log = join(dir, `RQ-P${i}.log`);
      mkdirSync(wt);
      writeFileSync(base, `abc x ${wt} devin\n`);
      writeFileSync(log, 'done\n');
      for (const path of [wt, base, log]) utimesSync(path, idle, idle);
    }
    const live = join(dir, 'live-1');
    const liveBase = join(dir, 'RQ-LIVE.base');
    const liveLog = join(dir, 'RQ-LIVE.log');
    mkdirSync(live);
    writeFileSync(liveBase, `abc x ${live} devin\n`);
    for (const path of [live, liveBase]) utimesSync(path, idle, idle);
    // A running job keeps writing its log: that alone marks its worktree active.
    const fresh = new Date(NOW - 60_000);
    writeFileSync(liveLog, 'working\n');
    utimesSync(liveLog, fresh, fresh);
    const report = await readAdmission(probes());
    expect(report).toMatchObject({ worktrees: 1, worktreesParked: 441, worktreesMax: 72 });
    expect(report.reasons.join(' ')).not.toMatch(/worktrees/);
  });
  it('trips on each live probe', async () => {
    expect((await readAdmission(probes({ load1: () => 40 }))).reason).toContain('loadavg 40.0 > 36.0');
    expect((await readAdmission(probes({ countProcesses: async () => 1000 }))).reason).toContain('procs 1000 > 800');
    expect((await readAdmission(probes({ daemonLastTickAt: async () => new Date(NOW - 20 * 60_000).toISOString() }))).reason).toContain('daemon_tick_stale 1200s');
    expect((await readAdmission(probes({ daemonLastTickAt: async () => null }))).reason).toContain('daemon_status_unavailable (no lastTickAt)');
    expect((await readAdmission(probes({ daemonLastTickAt: async () => { throw new Error('spawn ashlr ENOENT'); } }))).reason).toContain('daemon_status_unavailable (Error)');
    expect((await readAdmission(probes({ countProcesses: async () => { throw new Error('no ps'); } }))).admit).toBe(false);
  });
  it('reports the install-lock holder only while its pid is alive', async () => {
    await writeFile(join(queue, 'install.lock'), JSON.stringify({ pid: 4242, job: 'RQ-X', command: 'npm ci', since: 1 }));
    expect((await readAdmission(probes({ pidAlive: () => true }))).installLock.holder).toMatchObject({ pid: 4242, job: 'RQ-X' });
    expect((await readAdmission(probes({ pidAlive: () => false }))).installLock.holder).toBeNull();
    await writeFile(join(queue, 'install.lock'), 'not json');
    expect((await readAdmission(probes({ pidAlive: () => true }))).installLock.holder).toBeNull();
    await writeFile(join(queue, 'install.lock'), '');
    expect((await readAdmission(probes({ pidAlive: () => true }))).installLock.holder).toBeNull();
  });
  it('queue/LOADGATE_OFF no longer disables the gate (RQ-BATCH-SESSIONS-2)', async () => {
    await writeFile(join(queue, 'LOADGATE_OFF'), '');
    const report = await readAdmission(probes({ load1: () => 500 }));
    expect(report).toMatchObject({ admit: false, disabled: false });
    expect(report.reason).toMatch(/loadavg 500\.0 >/);
  });
  it('missing slots and status read as cap 0 and nothing running, blocking claims', async () => {
    await rm(join(queue, 'slots.json')); await rm(join(queue, 'status.json'));
    expect(await readAdmission(probes())).toMatchObject({ cap: 0, running: 0, admit: false });
  });

  it('--json prints the report; text prints the verdict; bad arguments exit 2', async () => {
    const out: string[] = []; const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: string) => { out.push(String(m)); });
    vi.spyOn(console, 'error').mockImplementation((m: string) => { err.push(String(m)); });
    await writeFile(join(queue, 'install.lock'), JSON.stringify({ pid: 7, job: 'RQ-HOLD', command: 'bun install' }));
    const deps = probes({ pidAlive: () => true });
    expect(await cmdPool(['admission', '--json'], deps)).toBe(0);
    const json = JSON.parse(out[0]!);
    expect(json).toMatchObject({ admit: true, reason: null, ncpu: 18, cap: 6, running: 4, load: { load1: 2 }, installLock: { holder: { pid: 7, job: 'RQ-HOLD' } } });
    expect(await cmdPool(['admission'], probes({ pidAlive: () => true, load1: () => 99 }))).toBe(0);
    expect(out[1]).toContain('admit=false reason=loadavg 99.0 > 36.0');
    expect(out[1]).toContain('install lock holder=pid 7 job RQ-HOLD (bun install)');
    expect(await cmdPool(['admission', '--bogus'], deps)).toBe(2);
    expect(await cmdPool(['admission', '--json', '--json'], deps)).toBe(2);
    expect(await cmdPool([], deps)).toBe(2);
    expect(await cmdPool(['--help'])).toBe(0);
    expect(err.length).toBe(3);
  });
  it('--json stays valid JSON when the process table is unreadable', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: string) => { out.push(String(m)); });
    await cmdPool(['admission', '--json'], probes({ countProcesses: async () => { throw new Error('x'); } }));
    expect(JSON.parse(out[0]!)).toMatchObject({ admit: false, procs: null });
  });
});

describe('slots.json readers tolerate the global hard_cap', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pool-admission-slots-'));
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue/slots.json'), JSON.stringify({ devin: lane(4, { held: true, hard_cap: 8 }), hard_cap: 18 }));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  it('lists only lanes, keeps hard_cap on rewrite, and bounds a target by the lane hard_cap', async () => {
    const snapshot = await readLaneTargets({ runsDir: dir });
    expect(snapshot.lanes.map(l => l.lane)).toEqual(['devin']);
    await expect(setLaneTarget('devin', 9, { runsDir: dir })).rejects.toThrow();
    await setLaneTarget('devin', 8, { runsDir: dir });
    await releaseLaneHold('devin', { runsDir: dir });
    const raw = JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, 'queue/slots.json'), 'utf8'));
    expect(raw.hard_cap).toBe(18);
    expect(raw.devin).toMatchObject({ target: 8, hard_cap: 8 });
  });
});
