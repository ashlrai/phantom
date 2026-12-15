/**
 * Per-node admission from whole-host pressure (RQ-PHX-NODE-ADMISSION-1215).
 *
 * One pure function decides whether a node may start one more job: the node
 * worker and both `phm node join` paths call it through `assessNodeCapacity`
 * (capacity.ts), the router calls it over each node's beat telemetry
 * (`routerAdmission`), and `phm nodes` prints its plain-words reason in each
 * row. Every reading is whole-host: free memory, swap, swap-out rate, free disk
 * and load average count every process on the machine, not only the ones
 * Phantom started, so load from other apps still holds a node.
 *
 * A job is admitted only when ALL gates hold. Each limit scales with the
 * node's RAM (`admissionPolicy`) and can be overridden per node in the fleet
 * profile (`profileAdmission` in profiles.ts).
 */
import { MEMORY_GUARD } from '../../resources/lane-autopilot.js';
import type { HostStats } from './state.js';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export interface AdmissionPolicy {
  /** Most jobs the node runs at once. */
  maxSlots: number;
  /** Refuse when less than this share of RAM is free to allocate (percent). */
  minFreeMemoryPercent: number;
  /** Refuse when more swap than this is in use (GiB). */
  maxSwapGb: number;
  /** Refuse while the kernel swaps out more pages per minute than this. */
  maxSwapoutsPerMin: number;
  /** Refuse when the home filesystem has less free space than this (GiB). */
  minFreeDiskGb: number;
  /** Refuse when the one-minute load average per core is above this. */
  maxLoadPerCore: number;
}

/**
 * Per-slot RAM budget by job pack. The host reserve (max(4 GiB, 30%)) and the
 * 64-slot cap apply to every pack. Unknown packs (including future
 * local-model packs, whose footprint belongs to the model planner in
 * local-runtime/omlx) keep the conservative 4 GiB budget.
 */
const PACK_RAM_BYTES: Readonly<Record<string, number>> = {
  'codex-file': GIB, // `codex exec`: thin CLI around API calls, ~0.5-1 GiB real
  'shell-check': 384 * MIB, // pure local probes
  'omlx-ping': 384 * MIB,
};
const DEFAULT_PACK_RAM_BYTES = 4 * GIB;
/** Slots are advertised before a job is pulled, so they use the dominant workload: API-bound CLI jobs. */
export const ADVERTISED_PACK = 'codex-file';

export function packRamBytes(pack: string = ADVERTISED_PACK): number {
  return Object.hasOwn(PACK_RAM_BYTES, pack) ? PACK_RAM_BYTES[pack]! : DEFAULT_PACK_RAM_BYTES;
}

/** RAM-only ceiling: how many jobs of `pack` fit after the host reserve. */
export function nodeRamSlots(bytes: number, pack: string = ADVERTISED_PACK): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return 0;
  return Math.max(0, Math.min(64, Math.floor((bytes - Math.max(4 * GIB, bytes * 0.3)) / packRamBytes(pack))));
}

/**
 * Default limits by physical RAM. Small Macs get one or a few slots and a
 * tight swap ceiling, because a laptop that is already swapping gets slower
 * with every extra agent (an 8 GB Mac at 8 GB of swap is past saving).
 * Large hosts keep the RAM-derived slot cap and memguard's swap backstop:
 * old swap stays allocated after pressure passes, so only a large amount
 * blocks there. Swap-out rate and the disk floor reuse memguard's and the
 * disk guard's existing thresholds.
 */
export function admissionPolicy(ramBytes: number, override: Partial<AdmissionPolicy> = {}): AdmissionPolicy {
  const gib = Number.isFinite(ramBytes) && ramBytes > 0 ? ramBytes / GIB : 0;
  const shared = { maxSwapoutsPerMin: MEMORY_GUARD.growingSwapoutsPerMin, minFreeDiskGb: 20 };
  const base: AdmissionPolicy =
    gib <= 12 ? { ...shared, maxSlots: Math.min(1, nodeRamSlots(ramBytes)), minFreeMemoryPercent: 20, maxSwapGb: 4, maxLoadPerCore: 1.5 }
    : gib <= 24 ? { ...shared, maxSlots: 3, minFreeMemoryPercent: 20, maxSwapGb: 6, maxLoadPerCore: 1.5 }
    : gib <= 48 ? { ...shared, maxSlots: 8, minFreeMemoryPercent: 15, maxSwapGb: 12, maxLoadPerCore: 2 }
    : { ...shared, maxSlots: nodeRamSlots(ramBytes), minFreeMemoryPercent: 15, maxSwapGb: MEMORY_GUARD.swapBackstopGb, maxLoadPerCore: 2 };
  const merged = { ...base };
  for (const key of Object.keys(base) as (keyof AdmissionPolicy)[]) {
    const value = override[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) merged[key] = value;
  }
  // An override may lower the slot cap but never lift it past what the RAM
  // holds after the host reserve (at most 64, the lease registry's ceiling).
  merged.maxSlots = Math.min(nodeRamSlots(ramBytes), Math.floor(merged.maxSlots));
  return merged;
}

/**
 * Whole-host readings. `null` means the reader ran and could not measure,
 * which holds the node for memory, swap, kernel pressure and disk (unknown is
 * never permission). `undefined` means this source does not report the
 * figure at all, so that gate is skipped: beat telemetry carries no swap, a
 * first sample has no swap-out rate yet, and Windows has no load average.
 */
export interface HostPressure {
  ramBytes: number;
  freeMemoryPercent: number | null;
  /** Kernel memory pressure level: 1 normal, 2 warning, 4 critical. */
  pressureLevel?: 1 | 2 | 4 | null;
  swapUsedGb?: number | null;
  swapoutsPerMin?: number | null;
  freeDiskBytes?: number | null;
  load1?: number | null;
  cores?: number | null;
}

export type AdmissionHeld = 'memory-unmeasured' | 'memory-pressure' | 'disk-unmeasured' | 'disk-pressure' | 'cpu-pressure';

export interface NodeAdmission {
  node: string;
  admit: boolean;
  /** Jobs the node may start now: zero when held or full. */
  slots: number;
  maxSlots: number;
  running: number;
  /** The first failing gate as a capacity hold code; null when every gate passes. */
  held: AdmissionHeld | null;
  /** The failing gates in plain words, without the node name ("" when admitted). */
  detail: string;
  /** One line for a node row: "muse: swap 8.4 GB used (ceiling 4 GB), refusing". */
  reason: string;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const fixed = (n: number) => (Math.round(n * 10) / 10).toString();
const HELD_ORDER: readonly AdmissionHeld[] = ['memory-unmeasured', 'memory-pressure', 'disk-unmeasured', 'disk-pressure', 'cpu-pressure'];

/** Decide admission for one more job. `running` is the jobs the node already holds. */
export function admitNode(node: string, pressure: HostPressure, policy: AdmissionPolicy, running = 0): NodeAdmission {
  const fails: Array<[AdmissionHeld, string]> = [];
  /** What was measured, for an admitted node's reason. */
  const readings: string[] = [];
  const mem = pressure.freeMemoryPercent;
  if (finite(mem)) readings.push(`memory ${Math.round(mem)}% free`);
  if (!finite(mem) || mem < 0 || mem > 100) fails.push(['memory-unmeasured', 'memory not measured']);
  else if (mem < policy.minFreeMemoryPercent) fails.push(['memory-pressure', `memory ${Math.round(mem)}% free (floor ${policy.minFreeMemoryPercent}%)`]);
  if (pressure.pressureLevel !== undefined) {
    if (pressure.pressureLevel === null || ![1, 2, 4].includes(pressure.pressureLevel)) fails.push(['memory-unmeasured', 'memory pressure not measured']);
    else if (pressure.pressureLevel !== 1) fails.push(['memory-pressure', `kernel memory pressure ${pressure.pressureLevel === 2 ? 'warning' : 'critical'}`]);
  }
  if (pressure.swapUsedGb !== undefined) {
    const swap = pressure.swapUsedGb;
    if (finite(swap)) readings.push(`swap ${fixed(swap)} GB`);
    if (!finite(swap) || swap < 0) fails.push(['memory-unmeasured', 'swap not measured']);
    else if (swap > policy.maxSwapGb) fails.push(['memory-pressure', `swap ${fixed(swap)} GB used (ceiling ${policy.maxSwapGb} GB)`]);
  }
  const outs = pressure.swapoutsPerMin;
  if (finite(outs) && outs > policy.maxSwapoutsPerMin) {
    fails.push(['memory-pressure', `swapping out ${Math.round(outs)} pages/min (limit ${policy.maxSwapoutsPerMin})`]);
  }
  if (pressure.freeDiskBytes !== undefined) {
    const disk = pressure.freeDiskBytes;
    if (finite(disk)) readings.push(`disk ${Math.round(disk / GIB)} GB free`);
    if (!finite(disk) || disk < 0) fails.push(['disk-unmeasured', 'disk not measured']);
    else if (disk < policy.minFreeDiskGb * GIB) fails.push(['disk-pressure', `disk ${fixed(disk / GIB)} GB free (floor ${policy.minFreeDiskGb} GB)`]);
  }
  const load = pressure.load1, cores = pressure.cores;
  if (finite(load) && finite(cores) && cores >= 1) readings.push(`load ${fixed(load / cores)} per core`);
  if (finite(load) && load >= 0 && finite(cores) && cores >= 1 && load / cores > policy.maxLoadPerCore) {
    fails.push(['cpu-pressure', `load ${fixed(load)} on ${cores} cores (ceiling ${policy.maxLoadPerCore} per core)`]);
  }
  const held = HELD_ORDER.find(code => fails.some(([c]) => c === code)) ?? null;
  const busy = Math.max(0, Math.floor(running));
  const free = held ? 0 : Math.max(0, policy.maxSlots - busy);
  if (held) {
    const detail = fails.map(([, words]) => words).join('; ');
    return { node, admit: false, slots: 0, maxSlots: policy.maxSlots, running: busy, held, detail, reason: `${node}: ${detail}, refusing` };
  }
  if (free === 0) {
    const detail = policy.maxSlots === 0 ? 'no job slots on this host' : `all ${policy.maxSlots} slots busy`;
    return { node, admit: false, slots: 0, maxSlots: policy.maxSlots, running: busy, held: null, detail, reason: `${node}: ${detail}, refusing` };
  }
  return { node, admit: true, slots: free, maxSlots: policy.maxSlots, running: busy, held: null, detail: '',
    reason: `${node}: admitting, ${free} of ${policy.maxSlots} slots free${readings.length ? ` (${readings.join(', ')})` : ''}` };
}

/**
 * The readings a node's beat telemetry carries (state.ts HostStats): free
 * memory from the allocatable share, disk, and the one-minute load. Swap and
 * kernel pressure are not in the beat, so those gates stay with the node's
 * own measurement (its advertised slots and capacity hold).
 */
export function pressureFromHostStats(stats: HostStats): HostPressure {
  const free = stats.ramTotal > 0 ? (stats.ramTotal - stats.ramUsed) / stats.ramTotal * 100 : null;
  return {
    ramBytes: stats.ramTotal,
    freeMemoryPercent: free,
    ...(stats.diskFree === null ? {} : { freeDiskBytes: stats.diskFree }),
    ...(stats.load[0] === null || stats.load[0] === undefined ? {} : { load1: stats.load[0], cores: stats.cores.length }),
  };
}
