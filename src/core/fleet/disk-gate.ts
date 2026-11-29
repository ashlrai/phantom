/**
 * disk-gate.ts — the runs-volume reading behind dispatchd's `.diskguard`
 * marks, shared by every report that weighs carried marks (`phm fleet
 * unfed`, `phm fleet lane-starve`). dispatchd samples the volume once per
 * process start (`os.statvfs(runsRoot)` in GB, decimal) and writes a job's
 * `queue/run/<job>.diskguard` mark only while its reuse-only gate is
 * active — but the mark persists after the volume recovers until the job
 * launches, so a carried mark is live evidence only while the volume still
 * reads below the reuse-only threshold.
 *
 * `reuseOnly` is that live verdict at read time; `freeGb` and
 * `reuseOnlyBelowGb` carry the measurement it was computed from. All three
 * stay null when the volume could not be measured — an unmeasured gate
 * keeps marks as evidence, the same fail-closed read dispatchd applies to
 * its own statvfs.
 */
import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';

export interface RunsDiskGate {
  /** Runs-volume free space at read time, GB (decimal, dispatchd's unit); null when unmeasured. */
  freeGb: number | null;
  /** The reuse-only threshold `freeGb` was compared against, GB; null when unmeasured. */
  reuseOnlyBelowGb: number | null;
  /** Whether the volume reads below the reuse-only threshold — dispatchd's `disk_reuse_only` verdict at read time; null when unmeasured. */
  reuseOnly: boolean | null;
}

/**
 * dispatchd's reuse-only threshold: `DISK_REUSE_ONLY_GB` env, default 100,
 * unparseable falls back to 100 — the same parse contrib/mac/dispatchd.py
 * applies to its own disk gate.
 */
function reuseOnlyBelowGb(): number {
  const raw = process.env.DISK_REUSE_ONLY_GB;
  if (raw === undefined || raw.trim() === '') return 100;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 100;
}

/**
 * Runs-volume free GB for the disk-guard verdict — the same measurement
 * dispatchd makes (`os.statvfs(runsRoot)`, `f_bavail * f_frsize / 1e9`),
 * including its `DISKGUARD_TEST` + `DISKGUARD_FREE_GB` test seam: when the
 * marker file exists under the runs root and the env var is set, the env
 * value stands in for the measurement (an unparseable value fails closed
 * to 0 GB, like dispatchd's except path). Null when the volume cannot be
 * read — the caller then keeps `.diskguard` marks as evidence rather than
 * guessing the gate state.
 */
async function runsFreeGb(root: string): Promise<number | null> {
  try {
    if (existsSync(join(root, 'DISKGUARD_TEST')) && process.env.DISKGUARD_FREE_GB) {
      const forced = Number(process.env.DISKGUARD_FREE_GB);
      return Number.isNaN(forced) ? 0 : forced;
    }
    const s = await statfs(root);
    const frsize = s.frsize > 0 ? s.frsize : s.bsize;
    return (s.bavail * frsize) / 1e9;
  } catch {
    return null;
  }
}

/** The disk-gate reading reports weigh `.diskguard` marks against; never throws. */
export async function readRunsDiskGate(root: string): Promise<RunsDiskGate> {
  const freeGb = await runsFreeGb(root);
  if (freeGb === null) return { freeGb: null, reuseOnlyBelowGb: null, reuseOnly: null };
  const reuseOnlyBelowGb_ = reuseOnlyBelowGb();
  return { freeGb, reuseOnlyBelowGb: reuseOnlyBelowGb_, reuseOnly: freeGb < reuseOnlyBelowGb_ };
}

/** The measured disk reading for the stale-marks footer; empty when the gate kept no numbers. */
export function diskGateReading(gate: Pick<RunsDiskGate, 'freeGb' | 'reuseOnlyBelowGb'>): string {
  return gate.freeGb === null || gate.reuseOnlyBelowGb === null ? ''
    : ` (reads ${gate.freeGb.toFixed(1)} GB free, reuse-only below ${gate.reuseOnlyBelowGb} GB)`;
}
