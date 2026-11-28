import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireTscSlots,
  buildTypecheckJobs,
  runCheckPool,
  withTscSlots,
} from '../scripts/verify-changed.mjs';

const dirs: string[] = [];
const savedCacheDir = process.env.PHANTOM_TSC_CACHE_DIR;

function scratch(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A slot dir held by this (live) process, so acquisition must skip it. */
function holdSlot(slotsDir: string, index: number) {
  const slotPath = join(slotsDir, `slot-${index}`);
  mkdirSync(slotPath, { recursive: true });
  writeFileSync(join(slotPath, 'pid'), `${process.pid}\n`);
}

const noSleep = () => {};

const OFF_SELECTION = {
  contribTypecheck: false,
  scriptsTypecheck: false,
  testTypecheckFiles: [] as string[],
  examplesTypecheckFiles: [] as string[],
  rootTypecheckFiles: [] as string[],
};
const OFF_PROJECTS = { backend: false, web: false, desktop: false };

afterEach(() => {
  if (savedCacheDir === undefined) delete process.env.PHANTOM_TSC_CACHE_DIR;
  else process.env.PHANTOM_TSC_CACHE_DIR = savedCacheDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('acquireTscSlots', () => {
  it('takes up to wanted distinct slots, bounded by count', () => {
    const dir = scratch('vc-slots-');
    const slots = acquireTscSlots(dir, { wanted: 5, count: 2, maxWaitMs: 2_000, sleep: noSleep });
    expect(slots).not.toBeNull();
    expect(slots!.map((slot: { index: number }) => slot.index).sort()).toEqual([0, 1]);
    for (const slot of slots!) slot.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('returns the slots it could take when the rest stay held', () => {
    const dir = scratch('vc-slots-');
    holdSlot(dir, 0);
    const slots = acquireTscSlots(dir, { wanted: 3, count: 3, maxWaitMs: 2_000, sleep: noSleep });
    expect(slots).not.toBeNull();
    expect(slots).toHaveLength(2);
    for (const slot of slots!) slot.release();
  });

  it('returns null when every slot is held by a live process', () => {
    const dir = scratch('vc-slots-');
    for (let index = 0; index < 2; index += 1) holdSlot(dir, index);
    const slots = acquireTscSlots(dir, { wanted: 1, count: 2, maxWaitMs: 40, sleep: noSleep });
    expect(slots).toBeNull();
  });
});

describe('withTscSlots', () => {
  it('holds every acquired slot for the body and releases them all after', async () => {
    const dir = scratch('vc-slots-');
    const held = await withTscSlots(dir, { wanted: 2, count: 3, maxWaitMs: 2_000, sleep: noSleep }, async (slots: unknown[]) => {
      expect(slots).toHaveLength(2);
      expect(readdirSync(dir).sort()).toEqual(['slot-0', 'slot-1']);
      return 'done';
    });
    expect(held).toEqual({ acquired: true, result: 'done' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('reports acquired:false without running the body when no slot frees', async () => {
    const dir = scratch('vc-slots-');
    holdSlot(dir, 0);
    let ran = false;
    const held = await withTscSlots(dir, { wanted: 1, count: 1, maxWaitMs: 40, sleep: noSleep }, async () => {
      ran = true;
    });
    expect(held.acquired).toBe(false);
    expect(ran).toBe(false);
  });
});

describe('runCheckPool', () => {
  it('bounds concurrency and returns results in submission order', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const jobs = [0, 1, 2, 3, 4].map((index) => ({
      label: `job-${index}`,
      run: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Later jobs finish first: order must come from the index, not completion.
        await new Promise((resolve) => setTimeout(resolve, (5 - index) * 4));
        inFlight -= 1;
        return { ok: true, entries: [{ stream: 'log', text: `result-${index}` }] };
      },
    }));
    const results = await runCheckPool(jobs, 2);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(results.map((result: { entries: { text: string }[] }) => result.entries[0].text))
      .toEqual(['result-0', 'result-1', 'result-2', 'result-3', 'result-4']);
  });

  it('turns a throwing job into its own FAIL result instead of rejecting', async () => {
    const jobs = [
      { label: 'bad typecheck', run: async () => { throw new Error('boom'); } },
      { label: 'good typecheck', run: async () => ({ ok: true, entries: [{ stream: 'log', text: 'PASS good typecheck' }] }) },
    ];
    const results = await runCheckPool(jobs, 2);
    expect(results[0].ok).toBe(false);
    expect(results[0].entries.map((entry: { text: string }) => entry.text)).toEqual(['boom', 'FAIL bad typecheck']);
    expect(results[1].ok).toBe(true);
  });
});

describe('buildTypecheckJobs', () => {
  it('emits the eight canonical skip lines when nothing is selected', () => {
    const jobs = buildTypecheckJobs('/nonexistent', {
      selection: OFF_SELECTION,
      projects: OFF_PROJECTS,
      timeout: 60,
      exists: () => false,
    });
    expect(jobs.map((job: { label: string }) => job.label)).toEqual([
      'PASS contrib typecheck skipped: no contrib program input changed',
      'PASS scripts typecheck skipped: no scripts program input changed',
      'PASS test typecheck skipped: no changed TypeScript file under test/',
      'PASS examples typecheck skipped: no changed TypeScript file under examples/ or benchmarks/',
      'PASS root typecheck skipped: no changed TypeScript file at the repository root',
      'PASS backend typecheck skipped: no backend change',
      'PASS web typecheck skipped: no changed path under src/web-ui/',
      'PASS desktop typecheck skipped: no desktop change',
    ]);
    expect(jobs.every((job: { compiles: boolean }) => !job.compiles)).toBe(true);
  });

  it('compiles a changed test file only when the typescript preflight passes', () => {
    const selection = { ...OFF_SELECTION, testTypecheckFiles: ['test/x.test.ts'] };
    const ready = buildTypecheckJobs('/fake', {
      selection, projects: OFF_PROJECTS, timeout: 60, exists: () => true,
    });
    const testJob = ready[2];
    expect(testJob.compiles).toBe(true);
    expect(testJob.label).toBe('test typecheck');

    const missing = buildTypecheckJobs('/fake', {
      selection, projects: OFF_PROJECTS, timeout: 60, exists: () => false,
    });
    expect(missing[2].compiles).toBe(false);
    expect(missing[2].label).toBe('SKIP test typecheck: node_modules/typescript/package.json is absent; run npm ci to restore it');
  });

  it('runs the backend project native-first and publishes the tsc cache on pass', async () => {
    const root = scratch('vc-tsc-');
    writeFileSync(join(root, 'tsconfig.json'), '{}');
    writeFileSync(join(root, 'package-lock.json'), '{}');
    process.env.PHANTOM_TSC_CACHE_DIR = join(root, 'shared');
    const calls: { cmd: string; args: string[] }[] = [];
    const spawnAsync = async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const infoIndex = args.indexOf('--tsBuildInfoFile');
      if (infoIndex >= 0) {
        const info = args[infoIndex + 1];
        mkdirSync(dirname(info), { recursive: true });
        writeFileSync(info, 'compiled');
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const jobs = buildTypecheckJobs(root, {
      selection: OFF_SELECTION,
      projects: { backend: true, web: false, desktop: false },
      timeout: 60,
      spawnAsync,
      exists: () => false,
    });
    const backend = jobs.find((job: { label: string }) => job.label === 'tsc --noEmit');
    const result = await backend!.run();
    expect(result.ok).toBe(true);
    expect(result.entries.at(-1)).toEqual({ stream: 'log', text: 'PASS tsc --noEmit' });
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(process.execPath);
    expect(calls[0].args[0]).toBe('node_modules/typescript/bin/tsc');
    expect(calls[0].args).toContain('--noEmit');
    expect(readdirSync(join(root, 'shared'))).toHaveLength(1);
  });

  it('prefers tsgo and falls back to tsc only on a native crash', async () => {
    const root = scratch('vc-tsc-');
    writeFileSync(join(root, 'tsconfig.json'), '{}');
    writeFileSync(join(root, 'package-lock.json'), '{}');
    process.env.PHANTOM_TSC_CACHE_DIR = join(root, 'shared');
    const cmds: string[] = [];
    const spawnAsync = async (cmd: string, args: string[]) => {
      cmds.push(cmd);
      if (cmd.endsWith('tsgo')) return { status: null, signal: 'SIGSEGV', stdout: '', stderr: '' };
      const infoIndex = args.indexOf('--tsBuildInfoFile');
      if (infoIndex >= 0) {
        const info = args[infoIndex + 1];
        mkdirSync(dirname(info), { recursive: true });
        writeFileSync(info, 'compiled');
      }
      return { status: 0, stdout: '', stderr: '' };
    };
    const jobs = buildTypecheckJobs(root, {
      selection: OFF_SELECTION,
      projects: { backend: true, web: false, desktop: false },
      timeout: 60,
      spawnAsync,
      exists: () => true,
    });
    const backend = jobs.find((job: { label: string }) => job.label === 'tsc --noEmit');
    const result = await backend!.run();
    expect(result.ok).toBe(true);
    expect(cmds).toHaveLength(2);
    expect(cmds[0].endsWith('tsgo')).toBe(true);
    expect(cmds[1]).toBe(process.execPath);
    expect(result.entries.map((entry: { text: string }) => entry.text)).toContain('Native compiler crashed; falling back to tsc');
    expect(result.entries.at(-1)).toEqual({ stream: 'log', text: 'PASS tsc --noEmit' });
  });
});
