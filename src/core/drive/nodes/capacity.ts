import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, cpus, freemem, homedir, loadavg, platform, totalmem, uptime } from 'node:os';
import { parseLinuxMemory } from '../../resources/telemetry-parsers.js';
import { readPlatformHostHeadroom, type HostHeadroom } from '../../run/host-headroom.js';
import { ADVERTISED_PACK, admissionPolicy, admitNode, nodeRamSlots, packRamBytes, type AdmissionPolicy, type HostPressure } from './admission.js';
import { nodeSampleHostId } from './capacity-sample.js';
import { hostSlots, type HostSlotLease, type HostSlots } from './host-slots.js';
import { nodeProfile, profileAdmission } from './profiles.js';

import type { HostStats } from './state.js';

export interface NodeCapacity {
  slots: number;
  ramBytes: number;
  held: 'memory-unmeasured' | 'memory-pressure' | 'disk-unmeasured' | 'disk-pressure' |
    'cpu-unmeasured' | 'cpu-pressure' | 'host-slots-unmeasured' | 'host-slots-exhausted' | null;
  /** Plain-words admission verdict ("muse: swap 8.4 GB used (ceiling 4 GB), refusing").
   * Local only: the beat sample (capacity-sample.ts) never carries it. */
  reason?: string;
}

type PackResourceHint = 'memory-bound' | 'cpu-bound';
type CpuReading = { parallelism: number; load: number[] };
export interface CapacityOptions {
  pack?: string;
  resourceHint?: PackResourceHint;
  /** Injected load reader; absent or null skips the load gate (Windows has no load average). */
  readCpu?: () => CpuReading | null;
  /** Injected memory-headroom reader; defaults to the allocatable share
   * (`allocatableMemoryHeadroom`: memory_pressure on macOS, MemAvailable on
   * Linux, Windows CIM); other platforms read nothing and hold. */
  readMemory?: () => HostHeadroom | null;
  /** Injected free-disk reader in bytes; defaults to statfs of the home directory. */
  readDisk?: () => number | null;
  /** Injected cumulative swap-out counter; defaults to vm_stat / /proc/vmstat. */
  readSwapouts?: () => number | null;
  /** Swap-out pages per minute since the previous sample; absent skips the gate. */
  swapoutsPerMin?: number | null;
  /** Node id named in the reason and used to find a fleet-profile override. */
  node?: string;
  /** Per-node limits over the RAM-scaled defaults (admission.ts). */
  policy?: Partial<AdmissionPolicy>;
  registry?: HostSlots;
  lease?: HostSlotLease;
  now?: () => number;
}
/** API/probe packs retain memory-only admission. Local inference also needs measured CPU headroom. */
const PACK_RESOURCE_HINTS: Readonly<Record<string, PackResourceHint>> = {
  'codex-file': 'memory-bound', 'shell-check': 'memory-bound', 'omlx-ping': 'memory-bound', 'omlx-chat': 'cpu-bound',
};

export { nodeRamSlots, packRamBytes };

/** The host-slot lease budget: the node's admission slot cap, shared by every worker identity on the host. */
export function nodeSlotBudget(ramBytes: number, policy: Partial<AdmissionPolicy> = {}): number {
  return admissionPolicy(ramBytes, policy).maxSlots;
}

const validCpu = (cpu: CpuReading | null): cpu is CpuReading => !!cpu && Number.isSafeInteger(cpu.parallelism) &&
  cpu.parallelism >= 1 && Array.isArray(cpu.load) && cpu.load.length === 3 && [0, 1, 2].every(i => Number.isFinite(cpu.load[i]) && cpu.load[i]! >= 0);

/** One-minute load and core count; null on Windows, where os.loadavg() is a [0,0,0] stub. */
export const readHostCpu = (): CpuReading | null => platform() === 'win32' ? null : { parallelism: availableParallelism(), load: loadavg() };

/**
 * One node's compute offer: admission.ts `admitNode` over whole-host memory,
 * kernel pressure, swap, swap-out rate, disk and load, with RAM-scaled limits
 * and any per-node override, then the pack checks (a pack whose RAM budget
 * does not fit holds memory; cpu-bound packs also need one free core).
 */
export function assessNodeCapacity(ramBytes: number, memory: HostHeadroom | null, freeDiskBytes: number | null, light = false, options: CapacityOptions = {}): NodeCapacity {
  const pack = options.pack ?? ADVERTISED_PACK;
  const node = options.node ?? 'this computer';
  let cpu: CpuReading | null = null;
  try { cpu = options.readCpu?.() ?? null; } catch { /* unknown skips the load gate, cpu-bound packs hold */ }
  const measuredCpu = validCpu(cpu) ? cpu : null;
  const admission = admitNode(node, {
    ramBytes,
    freeMemoryPercent: memory ? memory.freePercent : null,
    pressureLevel: memory ? memory.pressureLevel ?? null : null,
    swapUsedGb: memory ? memory.swapGb : null,
    ...(options.swapoutsPerMin === undefined ? {} : { swapoutsPerMin: options.swapoutsPerMin }),
    freeDiskBytes,
    ...(measuredCpu ? { load1: measuredCpu.load[0]!, cores: measuredCpu.parallelism } : {}),
  }, admissionPolicy(ramBytes, options.policy));
  const hold = (held: NonNullable<NodeCapacity['held']>, words: string): NodeCapacity =>
    ({ ramBytes, slots: 0, held, reason: `${node}: ${words}, refusing` });
  if (admission.held) return { ramBytes, slots: 0, held: admission.held, reason: admission.reason };
  // The floor is pack-aware so a pack without a measured budget keeps the
  // conservative 4 GiB estimate. `slots` stays in the advertised codex-file
  // currency — the host-slot lease registry has one budget.
  if (!nodeRamSlots(ramBytes, pack)) return hold('memory-pressure', `${Math.round(ramBytes / 1024 ** 3)} GB of RAM is too little for a ${pack} job`);
  const hint = options.resourceHint ?? (Object.hasOwn(PACK_RESOURCE_HINTS, pack) ? PACK_RESOURCE_HINTS[pack] : 'memory-bound');
  if (hint === 'cpu-bound') {
    if (!measuredCpu) return hold('cpu-unmeasured', 'CPU load not measured');
    if (measuredCpu.load[0]! + 1 > measuredCpu.parallelism) return hold('cpu-pressure', 'no free core for a local model');
  }
  if (!admission.admit) return { ramBytes, slots: 0, held: null, reason: admission.reason };
  // Only the fixed light recipe runner uses this profile; every gate above still applies.
  const slots = light ? Math.min(2, admission.slots) : admission.slots;
  return { ramBytes, slots, held: null, reason: admission.reason };
}

let lastSwapouts: { total: number; atMs: number } | null = null;
/** Swap-out pages per minute since this process's previous reading; null on
 * the first reading, after a counter reset, or past memguard's 15-minute
 * window (an old delta is not a rate). */
export function swapoutRate(total: number | null, atMs: number): number | null {
  const prev = lastSwapouts;
  if (total === null || !Number.isSafeInteger(total) || total < 0) return null;
  lastSwapouts = { total, atMs };
  const elapsed = prev ? atMs - prev.atMs : NaN;
  if (!prev || !(elapsed > 0) || elapsed > 15 * 60_000 || total < prev.total) return null;
  return (total - prev.total) * 60_000 / elapsed;
}

function readSwapoutsTotal(): number | null {
  try {
    // vm_stat's cumulative "Swapouts:" counter, or Linux /proc/vmstat pswpout.
    const n = platform() === 'darwin' ? Number(readStatsCommand('/usr/bin/vm_stat', []).match(/^Swapouts:\s+(\d+)\./m)?.[1])
      : platform() === 'linux' ? Number(readStatsFile('/proc/vmstat')?.match(/^pswpout\s+(\d+)\s*$/m)?.[1]) : NaN;
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch { /* unknown */ }
  return null;
}

/** This computer's whole-host readings for admission (admission.ts), without
 * touching the host-slot registry: the read-only `phm nodes` row uses it. */
export function readHostPressure(): HostPressure {
  let memory: HostHeadroom | null = null;
  try { memory = allocatableMemoryHeadroom(); } catch { /* unknown holds */ }
  let disk: number | null = null;
  try { const stat = statfsSync(homedir()); disk = stat.bavail * stat.bsize; } catch { /* unknown holds */ }
  const cpu = readHostCpu();
  return { ramBytes: totalmem(), freeMemoryPercent: memory?.freePercent ?? null, pressureLevel: memory?.pressureLevel ?? null,
    swapUsedGb: memory?.swapGb ?? null, freeDiskBytes: disk, ...(validCpu(cpu) ? { load1: cpu.load[0]!, cores: cpu.parallelism } : {}) };
}

/** Additive to DISKGUARD: never substitutes for the runner's existing disk checks. */
export function readNodeCapacity(light = false, options: CapacityOptions = {}): NodeCapacity {
  const readDisk = options.readDisk ?? (() => { const disk = statfsSync(homedir()); return disk.bavail * disk.bsize; });
  let freeDisk: number | null = null;
  try { freeDisk = readDisk(); } catch { /* unknown holds */ }
  const readMemory = options.readMemory ?? (() => allocatableMemoryHeadroom());
  let memory: HostHeadroom | null = null;
  try { memory = readMemory(); } catch { /* unknown holds */ }
  const node = options.node ?? nodeSampleHostId();
  const policy = options.policy ?? profileAdmission(nodeProfile(node));
  let swapoutsPerMin = options.swapoutsPerMin;
  if (swapoutsPerMin === undefined) {
    try { swapoutsPerMin = swapoutRate((options.readSwapouts ?? readSwapoutsTotal)(), (options.now ?? Date.now)()); } catch { swapoutsPerMin = null; }
  }
  const resolved = { readCpu: readHostCpu, ...options, node, policy, swapoutsPerMin };
  return shareNodeCapacity(assessNodeCapacity(totalmem(), memory, freeDisk, light, resolved), resolved);
}

/** Observation is advisory; every attempt must acquire an atomic lease before pulling. */
export function shareNodeCapacity(capacity: NodeCapacity, options: CapacityOptions = {}): NodeCapacity {
  if (capacity.held) return capacity;
  try {
    const registry = options.registry ?? hostSlots();
    const budget = nodeSlotBudget(capacity.ramBytes, options.policy);
    const available = registry.available(budget, options.lease);
    const slots = Math.min(capacity.slots, available);
    const node = options.node ?? 'this computer';
    return slots ? { ...capacity, slots } : { ...capacity, slots: 0, held: 'host-slots-exhausted', reason: `${node}: all ${budget} slots busy, refusing` };
  } catch { return { ...capacity, slots: 0, held: 'host-slots-unmeasured', reason: `${options.node ?? 'this computer'}: host slots not measured, refusing` }; }
}

/** Reader seams for host-stat sampling; tests inject fakes. */
interface HostStatsDeps {
  readCommand?: (file: string, args: string[]) => string;
  readFile?: (path: string) => string | null;
}

type StatsCommandReader = NonNullable<HostStatsDeps['readCommand']>;
type StatsFileReader = NonNullable<HostStatsDeps['readFile']>;

const readStatsCommand: StatsCommandReader = (file, args) => execFileSync(file, args, {
  encoding: 'utf8', timeout: 1_000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});
/** Bounded read of a /proc virtual file; oversized or unreadable is unknown. */
const readStatsFile: StatsFileReader = path => {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length <= 256 * 1024 ? text : null;
  } catch { return null; }
};

/** Bytes of RAM the OS reports as available to new work; null stays unknown.
 * macOS `memory_pressure -Q` reports the free percentage that counts reclaimable
 * pages — the same figure `phm node capacity` publishes — where `os.freemem()`
 * counts only never-reused pages and reads near zero on a healthy Mac. Linux
 * uses MemAvailable from /proc/meminfo. Other platforms have no honest reader
 * here; callers keep the OS free-page count rather than inventing availability. */
export function availableMemoryBytes(os: string, totalBytes: number, deps: HostStatsDeps = {}): number | null {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return null;
  if (os === 'darwin') {
    try {
      const text = (deps.readCommand ?? readStatsCommand)('/usr/bin/memory_pressure', ['-Q']);
      const pct = Number(text.match(/System-wide memory free percentage:\s*(\d+)%/i)?.[1]);
      return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.min(totalBytes, Math.round(totalBytes * pct / 100)) : null;
    } catch { return null; }
  }
  if (os === 'linux') {
    try {
      const mem = parseLinuxMemory((deps.readFile ?? readStatsFile)('/proc/meminfo'));
      return mem !== null && mem.freeBytes <= totalBytes ? mem.freeBytes : null;
    } catch { return null; }
  }
  return null;
}

/** The allocatable share of physical RAM as a percentage — the same figure
 * `phm node capacity` publishes as `mem_free.free_percent`: macOS
 * `memory_pressure -Q`'s free percentage (which counts reclaimable pages,
 * where vm_stat's unallocated+speculative reads near zero on a healthy Mac),
 * Linux MemAvailable. Windows and other platforms have no reader here and
 * stay null — unknown stays unknown, never a guessed share; the headroom
 * wrapper below keeps the platform headroom's own figure for them. The
 * share reports at the capacity document's 0.1 precision, the same figure
 * `mem_free.free_percent` carries. */
export function allocatableMemoryPercent(os: string, totalBytes: number, deps: HostStatsDeps = {}): number | null {
  const bytes = availableMemoryBytes(os, totalBytes, deps);
  if (bytes === null || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) return null;
  const pct = bytes / totalBytes * 100;
  // The share reports at the capacity document's precision — computeNodeCapacity
  // rounds mem_free.free_percent to 0.1 — because the figure is derived through
  // a byte round-trip: memory_pressure's integer percent becomes rounded bytes
  // and a percent again, which otherwise surfaces float noise like
  // 68.0000000051 in `phm node contributor status --json`.
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.round(pct * 10) / 10 : null;
}

/** The memory reading contributor surfaces (`phm node contributor status`,
 * the standalone join reply) report: the platform headroom's pressure level,
 * used swap and verdict inputs with `freePercent` re-sourced to the
 * allocatable share above. The admission reading's own `freePercent` counts
 * only unallocated+speculative pages on macOS — the figure
 * `availableMemoryBytes` documents as reading near zero on a healthy Mac —
 * so reporting it as "allocatable to new work" misstates a healthy machine;
 * Linux MemAvailable and Windows AvailableMBytes already are the allocatable
 * share, so the re-source reports the same figure there. Where no allocatable
 * reader exists the headroom's own `freePercent` stands — the platform's
 * honest figure, never a fabricated one. The verdict still gates on
 * `pressureLevel`, never this percentage, so admission semantics are
 * unchanged. */
export function allocatableMemoryHeadroom(
  read: () => HostHeadroom | null = readPlatformHostHeadroom,
  os: string = platform(),
  totalBytes: number = totalmem(),
  statsDeps: HostStatsDeps = {},
): HostHeadroom | null {
  const headroom = read();
  if (headroom === null) return null;
  const pct = allocatableMemoryPercent(os, totalBytes, statsDeps);
  return pct === null ? headroom : { ...headroom, freePercent: pct };
}

/** One bounded platform memory probe plus Node OS counters and statfs; no
 * network, provider queries or writes. Deltas are calculated by the viewer. */
export function sampleHostStats(deps: HostStatsDeps = {}): HostStats {
  let diskFree: number | null = null;
  try { const disk = statfsSync(homedir()); diskFree = disk.bavail * disk.bsize; } catch { /* unknown */ }
  const ramTotal = totalmem();
  const free = Math.max(0, Math.min(availableMemoryBytes(platform(), ramTotal, deps) ?? freemem(), ramTotal));
  return { sampledAtMs: Date.now(), uptimeSeconds: uptime(), load: platform() === 'win32' ? [null, null, null] : loadavg(), ramTotal,
    ramUsed: ramTotal - free, diskFree,
    cores: cpus().map(c => ({ total: Object.values(c.times).reduce((n, t) => n + t, 0), idle: c.times.idle })) };
}
