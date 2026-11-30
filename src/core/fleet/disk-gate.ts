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
 * CPython `float()` for the env values dispatchd parses: decimal and
 * exponent forms, `inf`/`infinity` and `nan` in any case with an optional
 * sign, surrounding whitespace and underscores between digits. Returns null
 * where `float()` raises ValueError — the caller then applies dispatchd's
 * own fallback. `Number()` cannot stand in: it rejects the nan/inf spellings
 * float() accepts (which compare false/true exactly like Python's) while
 * accepting hex and empty-string forms float() refuses.
 */
const PYTHON_FLOAT = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)$/i;

function pythonFloat(raw: string): number | null {
  const text = raw.trim().replace(/(?<=\d)_(?=\d)/g, '');
  if (!PYTHON_FLOAT.test(text)) return null;
  const lower = text.toLowerCase();
  if (lower === 'nan' || lower === '+nan' || lower === '-nan') return NaN;
  if (lower === 'inf' || lower === '+inf' || lower === 'infinity' || lower === '+infinity') return Infinity;
  if (lower === '-inf' || lower === '-infinity') return -Infinity;
  return Number(text);
}

/**
 * dispatchd's reuse-only threshold: `DISK_REUSE_ONLY_GB` env, default 100,
 * unparseable falls back to 100 — the same parse contrib/mac/dispatchd.py
 * applies to its own disk gate. A float()-parseable `nan` or `inf` stays
 * non-finite here too, so `freeGb < threshold` answers exactly what
 * dispatchd's `disk_free_gb < DISK_REUSE_ONLY_GB` does (nan compares false,
 * +inf true, -inf false) instead of silently reading as 100.
 */
function reuseOnlyBelowGb(): number {
  const raw = process.env.DISK_REUSE_ONLY_GB;
  if (raw === undefined || raw.trim() === '') return 100;
  const parsed = pythonFloat(raw);
  return parsed === null ? 100 : parsed;
}

/**
 * Runs-volume free GB for the disk-guard verdict — the same measurement
 * dispatchd makes (`os.statvfs(runsRoot)`, `f_bavail * f_frsize / 1e9`),
 * including its `DISKGUARD_TEST` + `DISKGUARD_FREE_GB` test seam: when the
 * marker file exists under the runs root and the env var is set, the env
 * value stands in for the measurement (an unparseable value fails closed
 * to 0 GB, like dispatchd's except path; a float()-parseable `nan` or
 * `inf` stays non-finite so the reuse-only comparison answers what
 * dispatchd's `disk_free_gb < DISK_REUSE_ONLY_GB` does — nan compares
 * false, turning the gate off). Null when the volume cannot be
 * read — the caller then keeps `.diskguard` marks as evidence rather than
 * guessing the gate state.
 */
async function runsFreeGb(root: string): Promise<number | null> {
  try {
    if (existsSync(join(root, 'DISKGUARD_TEST')) && process.env.DISKGUARD_FREE_GB) {
      const forced = pythonFloat(process.env.DISKGUARD_FREE_GB);
      return forced === null ? 0 : forced;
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

/** The measured disk reading for the stale-marks footer; empty when the gate kept no finite numbers. */
export function diskGateReading(gate: Pick<RunsDiskGate, 'freeGb' | 'reuseOnlyBelowGb'>): string {
  return gate.freeGb === null || !Number.isFinite(gate.freeGb) ||
    gate.reuseOnlyBelowGb === null || !Number.isFinite(gate.reuseOnlyBelowGb)
    ? ''
    : ` (reads ${gate.freeGb.toFixed(1)} GB free, reuse-only below ${gate.reuseOnlyBelowGb} GB)`;
}
