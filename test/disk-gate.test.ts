import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskGateFromPublished, diskGateReading, publishedDiskFreeGb, publishedDiskGate, readRunsDiskGate } from '../src/core/fleet/disk-gate.js';

let dir: string;
const savedFree = process.env.DISKGUARD_FREE_GB;
const savedBelow = process.env.DISK_REUSE_ONLY_GB;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'disk-gate-'));
  delete process.env.DISKGUARD_FREE_GB;
  delete process.env.DISK_REUSE_ONLY_GB;
});
afterEach(() => {
  if (savedFree === undefined) delete process.env.DISKGUARD_FREE_GB;
  else process.env.DISKGUARD_FREE_GB = savedFree;
  if (savedBelow === undefined) delete process.env.DISK_REUSE_ONLY_GB;
  else process.env.DISK_REUSE_ONLY_GB = savedBelow;
  rmSync(dir, { recursive: true, force: true });
});

/** Pins the free-space reading through dispatchd's own DISKGUARD_TEST seam. */
function seam(): void {
  writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
}

describe('readRunsDiskGate env parse parity with dispatchd float()', () => {
  it('reads ordinary decimal, exponent and whitespace spellings like Python float()', async () => {
    seam();
    for (const [env, freeGb] of [['250', 250], ['2.5e2', 250], [' 42.5 ', 42.5], ['1_000', 1000], ['.5', 0.5]] as const) {
      process.env.DISKGUARD_FREE_GB = env;
      const gate = await readRunsDiskGate(dir);
      expect(gate.freeGb).toBe(freeGb);
      expect(gate.reuseOnly).toBe(freeGb < 100);
    }
  });

  it('keeps a float()-parseable nan free value non-finite so the gate reads off, like dispatchd', async () => {
    seam();
    for (const env of ['nan', 'NaN', '-nan']) {
      process.env.DISKGUARD_FREE_GB = env;
      const gate = await readRunsDiskGate(dir);
      // Python: float('nan') < 100.0 is False — the reuse-only gate is off and
      // carried .diskguard marks are stale leftovers, not live deferrals.
      expect(gate.freeGb).toBeNaN();
      expect(gate.reuseOnly).toBe(false);
    }
  });

  it('keeps a float()-parseable infinite free value non-finite so the gate reads off, like dispatchd', async () => {
    seam();
    for (const env of ['inf', 'Infinity', '+INF']) {
      process.env.DISKGUARD_FREE_GB = env;
      const gate = await readRunsDiskGate(dir);
      // Python: float('inf') < 100.0 is False — same off verdict.
      expect(gate.freeGb).toBe(Infinity);
      expect(gate.reuseOnly).toBe(false);
    }
    process.env.DISKGUARD_FREE_GB = '-inf';
    const gate = await readRunsDiskGate(dir);
    expect(gate.freeGb).toBe(-Infinity);
    expect(gate.reuseOnly).toBe(true);
  });

  it('fails closed to 0 GB only where Python float() raises ValueError', async () => {
    seam();
    for (const env of ['abc', '0x10', '1__0', '   ', '1,000']) {
      process.env.DISKGUARD_FREE_GB = env;
      const gate = await readRunsDiskGate(dir);
      // dispatchd's except path: disk_free_gb = 0.0 -> 0 < 100 -> reuse-only on.
      expect(gate.freeGb).toBe(0);
      expect(gate.reuseOnly).toBe(true);
    }
  });

  it('honors nan/inf spellings of DISK_REUSE_ONLY_GB the way dispatchd compares them', async () => {
    seam();
    // 50 GB sits below the default 100 GB threshold, so each spelling's
    // verdict differs from the old Number()-parse fallback of 100.
    process.env.DISKGUARD_FREE_GB = '50';
    // Python: 50.0 < nan is False -> gate off; the old parse read the
    // threshold as 100 and reported the gate on.
    process.env.DISK_REUSE_ONLY_GB = 'nan';
    expect((await readRunsDiskGate(dir)).reuseOnly).toBe(false);
    // Python: 50.0 < inf is True -> gate on.
    process.env.DISK_REUSE_ONLY_GB = 'inf';
    const gate = await readRunsDiskGate(dir);
    expect(gate.reuseOnly).toBe(true);
    expect(gate.reuseOnlyBelowGb).toBe(Infinity);
    // Python: 50.0 < -inf is False -> gate off; old parse read 100 -> on.
    process.env.DISK_REUSE_ONLY_GB = '-infinity';
    expect((await readRunsDiskGate(dir)).reuseOnly).toBe(false);
    // Unparseable still falls back to dispatchd's 100.
    process.env.DISK_REUSE_ONLY_GB = 'lots';
    expect(await readRunsDiskGate(dir)).toMatchObject({ reuseOnlyBelowGb: 100, reuseOnly: true });
  });

  it('prints no parenthetical for non-finite readings', () => {
    expect(diskGateReading({ freeGb: NaN, reuseOnlyBelowGb: 100 })).toBe('');
    expect(diskGateReading({ freeGb: 40, reuseOnlyBelowGb: Infinity })).toBe('');
    expect(diskGateReading({ freeGb: null, reuseOnlyBelowGb: 100 })).toBe('');
    expect(diskGateReading({ freeGb: 40, reuseOnlyBelowGb: 100 })).toBe(' (reads 40.0 GB free, reuse-only below 100 GB)');
  });
});

describe('published disk gate', () => {
  it('reads admission.disk_free_gb and nothing else', () => {
    expect(publishedDiskFreeGb({ disk_free_gb: 42.5 })).toBe(42.5);
    expect(publishedDiskFreeGb({ disk_free_gb: 0 })).toBe(0);
    for (const admission of [null, undefined, 'x', 4, [], {}, { disk_free_gb: '40' }, { disk_free_gb: NaN }, { disk_free_gb: Infinity }]) {
      expect(publishedDiskFreeGb(admission)).toBeNull();
    }
  });

  it('weighs a published figure by the same threshold the live read applies', () => {
    expect(diskGateFromPublished(40)).toEqual({ freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true });
    expect(diskGateFromPublished(250)).toEqual({ freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false });
    // dispatchd fails closed to 0 GB when its statvfs fails; the published
    // 0 reads below the threshold exactly like the live path's 0.
    expect(diskGateFromPublished(0)).toMatchObject({ reuseOnly: true });
    process.env.DISK_REUSE_ONLY_GB = '300';
    expect(diskGateFromPublished(250)).toMatchObject({ reuseOnlyBelowGb: 300, reuseOnly: true });
    for (const freeGb of [null, NaN, Infinity, -Infinity]) {
      expect(diskGateFromPublished(freeGb)).toBeNull();
    }
  });

  it('builds the gate from raw status.json text and degrades to null', () => {
    expect(publishedDiskGate('{"admission":{"disk_free_gb":40}}'))
      .toEqual({ freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true });
    expect(publishedDiskGate('{"admission":{"disk_free_gb":5000}}'))
      .toMatchObject({ freeGb: 5000, reuseOnly: false });
    for (const status of ['', 'not json', 'null', '[]', '{}', '{"admission":{}}', '{"admission":{"disk_free_gb":"x"}}', '{"admission":null}']) {
      expect(publishedDiskGate(status)).toBeNull();
    }
  });
});
