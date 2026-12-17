import { execFileSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { availableParallelism, cpus, freemem, homedir, loadavg, platform, totalmem, uptime } from 'node:os';
import { parseLinuxMemory } from '../../resources/telemetry-parsers.js';
import { assessHostHeadroom, readPlatformHostHeadroom, type HostHeadroom } from '../../run/host-headroom.js';
import { hostSlots, type HostSlotLease, type HostSlots } from './host-slots.js';

import type { HostStats } from './state.js';

const GIB = 1024 ** 3;
export const NODE_DISK_FLOOR_BYTES = 20_000_000_000;
export interface NodeCapacity {
  slots: number;
  ramBytes: number;
  held: 'memory-unmeasured' | 'memory-pressure' | 'disk-unmeasured' | 'disk-pressure' |
    'cpu-unmeasured' | 'cpu-pressure' | 'host-slots-unmeasured' | 'host-slots-exhausted' | null;
}

type PackResourceHint = 'memory-bound' | 'cpu-bound';
export interface CapacityOptions {
  pack?: string;
  resourceHint?: PackResourceHint;
  readCpu?: () => { parallelism: number; load: number[] } | null;
  /** Injected memory-headroom reader; defaults to the platform reader (macOS
   * kernel telemetry, Linux /proc, Windows CIM; other platforms read nothing
   * and hold). */
  readMemory?: () => HostHeadroom | null;
  /** Injected free-disk reader in bytes; defaults to statfs of the home directory. */
  readDisk?: () => number | null;
  registry?: HostSlots;
  lease?: HostSlotLease;
}
/** API/probe packs retain memory-only admission. Local inference also needs measured CPU headroom. */
const PACK_RESOURCE_HINTS: Readonly<Record<string, PackResourceHint>> = {
  'codex-file': 'memory-bound', 'shell-check': 'memory-bound', 'omlx-ping': 'memory-bound', 'omlx-chat': 'cpu-bound',
};

const MIB = 1024 ** 2;

/**
 * Per-slot RAM budget by job pack. Only this divisor is pack-aware: the host reserve
 * (max(4 GiB, 30%)), the 64-slot cap, pressure and disk guards apply to every pack.
 * Unknown packs (including future local-model packs, whose footprint belongs to the
 * model planner in local-runtime/omlx) keep the conservative 4 GiB budget.
 */
const PACK_RAM_BYTES: Readonly<Record<string, number>> = {
  'codex-file': GIB, // `codex exec`: thin CLI around API calls, ~0.5-1 GiB real
  'shell-check': 384 * MIB, // pure local probes
  'omlx-ping': 384 * MIB,
};
const DEFAULT_PACK_RAM_BYTES = 4 * GIB;
/** Slots are advertised before a job is pulled, so they use the dominant workload: API-bound CLI jobs. */
const ADVERTISED_PACK = 'codex-file';

export function packRamBytes(pack: string = ADVERTISED_PACK): number {
  return Object.hasOwn(PACK_RAM_BYTES, pack) ? PACK_RAM_BYTES[pack]! : DEFAULT_PACK_RAM_BYTES;
}

export function nodeRamSlots(bytes: number, pack: string = ADVERTISED_PACK): number {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return 0;
  return Math.max(0, Math.min(64, Math.floor((bytes - Math.max(4 * GIB, bytes * 0.3)) / packRamBytes(pack))));
}

export function assessNodeCapacity(ramBytes: number, memory: HostHeadroom | null, freeDiskBytes: number | null, light = false, options: CapacityOptions = {}): NodeCapacity {
  let held: NodeCapacity['held'] = null;
  const headroom = assessHostHeadroom(memory);
  const pack = options.pack ?? ADVERTISED_PACK;
  if (!headroom.reading) held = 'memory-unmeasured';
  // The floor is pack-aware so a pack without a measured budget keeps the
  // conservative 4 GiB estimate (PACK_RAM_BYTES). `slots` stays in the
  // advertised codex-file currency — the host-slot lease registry has one
  // budget — so a pack assessment reports remaining advertised capacity.
  else if (!nodeRamSlots(ramBytes, pack) || !headroom.allowed) held = 'memory-pressure';
  else if (freeDiskBytes === null || !Number.isFinite(freeDiskBytes) || freeDiskBytes < 0) held = 'disk-unmeasured';
  else if (freeDiskBytes < NODE_DISK_FLOOR_BYTES) held = 'disk-pressure';
  const hint = options.resourceHint ?? (Object.hasOwn(PACK_RESOURCE_HINTS, pack) ? PACK_RESOURCE_HINTS[pack] : 'memory-bound');
  if (!held && hint === 'cpu-bound') {
    let cpu = null;
    try { cpu = options.readCpu?.() ?? null; } catch { /* unknown holds */ }
    if (!cpu || !Number.isSafeInteger(cpu.parallelism) || cpu.parallelism < 1 || !Array.isArray(cpu.load) ||
        cpu.load.length !== 3 || [0, 1, 2].some(i => !Number.isFinite(cpu.load[i]) || cpu.load[i]! < 0)) held = 'cpu-unmeasured';
    else if (cpu.load[0]! + 1 > cpu.parallelism) held = 'cpu-pressure';
  }
  // Only the fixed light recipe runner uses this profile; all pressure/disk floors still apply.
  return { ramBytes, slots: held ? 0 : light ? Math.min(2, nodeRamSlots(ramBytes) * 2) : nodeRamSlots(ramBytes), held };
}

/** Additive to DISKGUARD: never substitutes for the runner's existing disk checks. */
export function readNodeCapacity(light = false, options: CapacityOptions = {}): NodeCapacity {
  const readDisk = options.readDisk ?? (() => { const disk = statfsSync(homedir()); return disk.bavail * disk.bsize; });
  let freeDisk: number | null = null;
  try { freeDisk = readDisk(); } catch { /* unknown holds */ }
  const readCpu = () => platform() === 'win32' ? null : { parallelism: availableParallelism(), load: loadavg() };
  const readMemory = options.readMemory ?? readPlatformHostHeadroom;
  return shareNodeCapacity(assessNodeCapacity(totalmem(), readMemory(), freeDisk,
    light, { readCpu, ...options }), options);
}

/** Observation is advisory; every attempt must acquire an atomic lease before pulling. */
export function shareNodeCapacity(capacity: NodeCapacity, options: CapacityOptions = {}): NodeCapacity {
  if (capacity.held) return capacity;
  try {
    const registry = options.registry ?? hostSlots();
    const available = registry.available(nodeRamSlots(capacity.ramBytes), options.lease);
    const slots = Math.min(capacity.slots, available);
    return { ...capacity, slots, held: slots ? null : 'host-slots-exhausted' };
  } catch { return { ...capacity, slots: 0, held: 'host-slots-unmeasured' }; }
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
