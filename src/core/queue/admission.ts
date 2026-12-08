/**
 * Load-aware admission (RQ-LOADGATE-1): the read-only mirror of the gate in contrib/mac/dispatchd.py.
 * `phm pool admission` reports what dispatchd would decide right now. It never claims, launches or writes.
 * Keep the limits in step with GATE_* in dispatchd.py.
 */
import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { loadavg, availableParallelism } from 'node:os';
import { join } from 'node:path';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { GLOBAL_SLOT_KEYS } from '../fleet/runs-lane-targets.js';
import { adaptiveSettle, readAdaptiveSettle, type SettleInputs, type SettleConfig, type SettleDecision } from './adaptive-settle.js';
import { isNonNegativeInt, isPlainRecord, parseEpochOrIsoMs } from './schema.js';

const LOAD_MAX = 36;
const PROCS_MAX = 800;
/** Floor of the active-worktree limit; the limit scales with cores (worktreesMax). */
const WORKTREES_MAX = 40;
/** Active job worktrees allowed per core before admission blocks (18 cores → 72). */
const WORKTREES_PER_CPU = 4;
/**
 * A job worktree is ACTIVE when its job log, its `.base` record or the worktree
 * directory changed within this window. Parked worktrees (kept for uncommitted
 * work, publish holds) sit idle and are reported as `worktreesParked`, not counted.
 */
const ACTIVE_WORKTREE_WINDOW_S = 30 * 60;

export function worktreesMax(ncpu: number): number {
  const cores = Number.isFinite(ncpu) && ncpu >= 1 ? Math.floor(ncpu) : 1;
  return Math.max(WORKTREES_MAX, WORKTREES_PER_CPU * cores);
}
export const DAEMON_TICK_MAX_S = 15 * 60;
/**
 * RQ-QUEUE-BATCH-1: dispatchd adapts the fleet cap every tick (contrib/mac/concurrency.py, queue/concurrency.json);
 * the fixed 18 is gone. A top-level slots.json hard_cap is an optional operator ceiling; a malformed one fails
 * closed to this legacy value, as dispatchd does.
 */
const LEGACY_GLOBAL_HARD_CAP = 18;
const STATUS_TIMEOUT_MS = 30_000;

/** RQ-PACE-TO-RESET: one lane's weekly-quota pacing verdict (mirrors dispatchd's usage_verdict). */
export interface UsagePacingVerdict {
  admit: boolean; reason: string;
  used_fraction: number | null; elapsed_fraction: number | null; limit: number | null;
}
export interface LaneAdmission { routine: UsagePacingVerdict; critical: UsagePacingVerdict }

/**
 * Weekly quota pacing: routine claims defer when weekly_used_pct is ahead of
 * the reset window (elapsed fraction + 0.10 headroom); critical work may spend
 * into the 95% reserve. Unknown usage admits; a missing/unusable reset falls
 * back to the 60% routine ceiling. Numeric reset_at is Unix seconds; strings
 * are ISO timestamps — same contract as dispatchd's usage_verdict.
 */
export function usageVerdict(row: Record<string, unknown>, now: number, critical = false): UsagePacingVerdict {
  const used = row.weekly_used_pct;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) {
    return { admit: true, reason: 'usage unknown', used_fraction: null, elapsed_fraction: null, limit: null };
  }
  const reset = parseEpochOrIsoMs(row.reset_at);
  const week = 7 * 86400_000;
  const elapsed = Number.isFinite(reset) && now < reset && reset <= now + week ? Math.max(0, 1 - (reset - now) / week) : null;
  const limit = critical ? 0.95 : elapsed === null ? 0.60 : Math.min(1, elapsed + 0.10);
  const admit = used / 100 <= limit;
  return { admit, reason: `${critical ? 'critical reserve' : elapsed === null ? 'reset unknown: 60% fallback' : 'reset pacing'}: ${admit ? 'admit' : 'defer'}`,
    used_fraction: used / 100, elapsed_fraction: elapsed, limit };
}

export interface InstallLockHolder { pid: number; job?: string; command?: string; since?: number }
export interface AdmissionInput {
  settleInputs?: Pick<SettleInputs, 'memoryFreePercent' | 'swapGrowthGb' | 'launchesLast10Minutes'>;
  settleConfig?: SettleConfig;
  load1: number; ncpu: number; procs: number;
  /** Active job worktrees (recent activity); parked ones are `worktreesParked`. */
  worktrees: number;
  worktreesParked?: number;
  /** Seconds since the ashlr daemon's lastTickAt, or null when unknown. */
  daemonTickAgeS: number | null; daemonWhy?: string | null;
  slots: Record<string, unknown>; running: number; holder: InstallLockHolder | null;
  /** dispatchd's adaptive cap from queue/concurrency.json, or null on hosts that have not run the controller. */
  adaptiveCap?: number | null;
}
export interface AdmissionReport {
  /** Advisory interval only; the pinned host guard must consume the policy to enforce it. */
  settle: SettleDecision;
  snapshot?: Record<string, unknown>;
  /** Per-lane weekly-quota pacing verdicts (RQ-PACE-TO-RESET); absent on very old hosts. */
  lanes?: Record<string, LaneAdmission>;
  admit: boolean; reason: string | null; reasons: string[];
  /** Only an older dispatchd snapshot can set this (its LOADGATE_OFF marker); live probes never disable the gate. */
  disabled: boolean;
  load: { load1: number; max: number }; ncpu: number; procs: number; worktrees: number;
  /** The core-scaled active-worktree limit. */
  worktreesMax?: number;
  /** Job worktrees that exist but show no recent activity; never a blocker. */
  worktreesParked?: number;
  daemon: { tickAgeSeconds: number | null; maxAgeSeconds: number; error: string | null };
  cap: number; hardCap: number | null; adaptiveCap: number | null; running: number; installLock: { holder: InstallLockHolder | null };
  /**
   * Set when an admission.v2 snapshot exists but is not reported as the live
   * decision — missing its `ts`, older than DAEMON_TICK_MAX_S (or dated far
   * enough ahead this clock cannot call it fresh), or carrying no readable
   * `admit` verdict — and the report then comes from live probes.
   */
  staleSnapshot?: { ts: string | null; ageSeconds: number | null };
}

/**
 * min(sum of unheld lane targets, adaptive cap, operator hard_cap); a lane target is itself bounded by that lane's
 * hard_cap. Hosts without controller state keep the legacy ncpu bound in place of the adaptive cap.
 */
export function globalCap(slots: Record<string, unknown>, ncpu: number, adaptiveCap: number | null = null): { cap: number; hardCap: number | null } {
  const hardCap = !('hard_cap' in slots) ? null : isNonNegativeInt(slots.hard_cap) ? slots.hard_cap : LEGACY_GLOBAL_HARD_CAP;
  let sum = 0;
  for (const [lane, value] of Object.entries(slots)) {
    if (GLOBAL_SLOT_KEYS.has(lane) || !isPlainRecord(value)) continue;
    if (value.held === true || !isNonNegativeInt(value.target)) continue;
    sum += isNonNegativeInt(value.hard_cap) ? Math.min(value.target, value.hard_cap) : value.target;
  }
  return { cap: Math.max(0, Math.min(sum, adaptiveCap ?? ncpu, hardCap ?? Infinity)), hardCap };
}

export function evaluateAdmission(input: AdmissionInput): AdmissionReport {
  const loadMax = Math.min(2 * input.ncpu, LOAD_MAX);
  const reasons: string[] = [];
  if (!(input.load1 <= loadMax)) reasons.push(`loadavg ${input.load1.toFixed(1)} > ${loadMax.toFixed(1)}`);
  if (input.procs > PROCS_MAX) reasons.push(`procs ${input.procs} > ${PROCS_MAX}`);
  const wtMax = worktreesMax(input.ncpu);
  if (input.worktrees > wtMax) reasons.push(`worktrees ${input.worktrees} > ${wtMax}`);
  if (input.daemonTickAgeS === null) reasons.push(`daemon_status_unavailable (${input.daemonWhy ?? 'unknown'})`);
  else if (input.daemonTickAgeS > DAEMON_TICK_MAX_S) reasons.push(`daemon_tick_stale ${Math.floor(input.daemonTickAgeS)}s > ${DAEMON_TICK_MAX_S}s`);
  const adaptiveCap = input.adaptiveCap ?? null;
  const { cap, hardCap } = globalCap(input.slots, input.ncpu, adaptiveCap);
  const blockers = [...reasons];
  if (input.running >= cap) blockers.push(`at_cap running ${input.running} >= cap ${cap}`);
  const blocked = blockers.length > 0;
  return {
    settle: adaptiveSettle({ memoryFreePercent: null, swapGrowthGb: null, launchesLast10Minutes: null,
      ...input.settleInputs, load1: input.load1, ncpu: input.ncpu, runningJobs: input.running }, input.settleConfig),
    admit: !blocked, reason: blocked ? blockers.join('; ') : null, reasons, disabled: false,
    load: { load1: input.load1, max: loadMax }, ncpu: input.ncpu, procs: input.procs, worktrees: input.worktrees,
    worktreesMax: wtMax, ...(input.worktreesParked !== undefined ? { worktreesParked: input.worktreesParked } : {}),
    daemon: { tickAgeSeconds: input.daemonTickAgeS, maxAgeSeconds: DAEMON_TICK_MAX_S, error: input.daemonWhy ?? null },
    cap, hardCap, adaptiveCap, running: input.running, installLock: { holder: input.holder },
  };
}

export interface ReadAdmissionOptions {
  settleConfig?: SettleConfig;
  runsDir?: string; now?: () => number;
  load1?: () => number; ncpu?: () => number;
  countProcesses?: () => Promise<number>;
  /** ISO lastTickAt from `ashlr daemon status --json`; reject or return null when unavailable. */
  daemonLastTickAt?: () => Promise<string | null>;
  pidAlive?: (pid: number) => boolean;
}

function run(file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}
const defaultProcs = async () => (await run('ps', ['-axo', 'pid='], 20_000)).split('\n').filter(l => l.trim()).length;
const defaultDaemon = async () => {
  const lastTickAt = (JSON.parse(await run('ashlr', ['daemon', 'status', '--json'], STATUS_TIMEOUT_MS)) as { lastTickAt?: unknown }).lastTickAt;
  return typeof lastTickAt === 'string' ? lastTickAt : null;
};
const defaultAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
async function text(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); } catch { return null; }
}
async function mtimeMs(path: string): Promise<number | null> {
  try { return (await stat(path)).mtimeMs; } catch { return null; }
}

export async function readAdmission(opts: ReadAdmissionOptions = {}): Promise<AdmissionReport> {
  const now = (opts.now ?? Date.now)();
  const root = opts.runsDir ?? defaultRunsDir();
  const report = await readAdmissionState(opts, root, now);
  return { ...report, settle: await readAdaptiveSettle(root, now, report.snapshot, opts.settleConfig) };
}

async function readAdmissionState(opts: ReadAdmissionOptions, root: string, now: number): Promise<Omit<AdmissionReport, 'settle'>> {
  const queue = join(root, 'queue');
  // v2 is the dispatcher verdict, including starvation probes and its rolling swap window.
  // Keep the legacy probe path for hosts that have not installed the pinned dispatcher yet.
  let staleSnapshot: AdmissionReport['staleSnapshot'];
  try {
    const a = JSON.parse(await text(join(queue, 'admission.json')) ?? '{}') as Record<string, unknown>;
    // dispatchd rewrites the snapshot every tick. One it stopped refreshing is a dead dispatcher's last
    // verdict (with its tick age frozen at write time), so it must not be reported as the current decision.
    const ts = typeof a.ts === 'string' ? a.ts : null;
    const writtenAt = ts === null ? NaN : Date.parse(ts);
    // A timestamp far ahead of this clock proves nothing about freshness either.
    const rawAgeS = (now - writtenAt) / 1000;
    const fresh = Number.isFinite(rawAgeS) && Math.abs(rawAgeS) <= DAEMON_TICK_MAX_S;
    const ageSeconds = Number.isFinite(rawAgeS) ? Math.max(0, rawAgeS) : null;
    if (a.schema === 'dispatchd.admission.v2' && typeof a.admit === 'boolean' && fresh) return {
      admit: a.admit, reason: typeof a.reason === 'string' ? a.reason : null,
      reasons: Array.isArray(a.reasons) ? a.reasons as string[] : [], disabled: a.disabled === true,
      load: { load1: Number(a.load1), max: Number(a.load_max) }, ncpu: Number(a.ncpu),
      procs: Number(a.procs), worktrees: Number(a.worktrees),
      ...(isNonNegativeInt(a.worktrees_max) ? { worktreesMax: a.worktrees_max } : {}),
      daemon: { tickAgeSeconds: typeof a.daemon_tick_age_s === 'number' ? a.daemon_tick_age_s : null,
        maxAgeSeconds: Number(a.tick_max_s), error: null },
      cap: Number(a.cap), hardCap: isNonNegativeInt(a.hard_cap) ? a.hard_cap : null,
      adaptiveCap: isNonNegativeInt(a.concurrency_cap) ? a.concurrency_cap : null, running: Number(a.running),
      installLock: { holder: a.install_lock_holder as InstallLockHolder | null }, snapshot: a,
      lanes: a.lanes as Record<string, LaneAdmission> | undefined,
    };
    // Any other v2 file — a stale or missing timestamp, or a verdict field that
    // is not the boolean dispatchd always writes — is still a dispatcher snapshot
    // on disk, so name it rather than reporting it as indistinguishable from a
    // host that never ran the pinned dispatcher.
    if (a.schema === 'dispatchd.admission.v2') staleSnapshot = { ts, ageSeconds };
  } catch { /* Older hosts use the legacy probes below. */ }
  const alive = opts.pidAlive ?? defaultAlive;

  let slots: Record<string, unknown> = {};
  try { const raw: unknown = JSON.parse(await text(join(queue, 'slots.json')) ?? '{}'); if (isPlainRecord(raw)) slots = raw; } catch { /* unreadable: cap 0 */ }

  let adaptiveCap: number | null = null;
  try {
    const c = JSON.parse(await text(join(queue, 'concurrency.json')) ?? '{}') as Record<string, unknown>;
    if (c.schema === 'dispatchd.concurrency.v1' && isNonNegativeInt(c.cap)) adaptiveCap = c.cap;
  } catch { /* no controller state: legacy ncpu bound */ }

  let running = 0;
  try {
    const lanes = (JSON.parse(await text(join(queue, 'status.json')) ?? '{}') as { lanes?: Record<string, { running?: unknown }> }).lanes ?? {};
    for (const row of Object.values(lanes)) if (isNonNegativeInt(row?.running)) running += row.running;
  } catch { /* no status yet: nothing known to be running */ }

  // Active, not existing: a worktree kept for uncommitted work stays on disk for days and is no load.
  let worktrees = 0; let worktreesParked = 0;
  try {
    const activeSince = now - ACTIVE_WORKTREE_WINDOW_S * 1000;
    for (const name of (await readdir(root)).filter(n => n.endsWith('.base'))) {
      const fields = (await text(join(root, name)))?.split(/\s+/).filter(Boolean) ?? [];
      if (fields.length < 4) continue;
      const dirMtime = await mtimeMs(fields[2]!);
      if (dirMtime === null) continue;
      const touched = Math.max(dirMtime, await mtimeMs(join(root, name)) ?? 0,
        await mtimeMs(join(root, `${name.slice(0, -'.base'.length)}.log`)) ?? 0);
      if (touched >= activeSince) worktrees++; else worktreesParked++;
    }
  } catch { /* no runs dir */ }

  let daemonTickAgeS: number | null = null; let daemonWhy: string | null = null;
  try {
    const at = await (opts.daemonLastTickAt ?? defaultDaemon)();
    const ms = at === null ? NaN : Date.parse(at);
    if (Number.isFinite(ms)) daemonTickAgeS = Math.max(0, (now - ms) / 1000); else daemonWhy = 'no lastTickAt';
  } catch (e) { daemonWhy = e instanceof Error ? e.constructor.name : 'error'; }

  let procs = 0;
  try { procs = await (opts.countProcesses ?? defaultProcs)(); } catch { procs = Number.POSITIVE_INFINITY; /* unreadable: fail closed */ }

  let holder: InstallLockHolder | null = null;
  try {
    const h = JSON.parse((await text(join(queue, 'install.lock')))?.trim() || 'null') as InstallLockHolder | null;
    if (h && Number.isInteger(h.pid) && h.pid > 0 && alive(h.pid)) holder = h;
  } catch { /* garbage content is no holder */ }

  // RQ-PACE-TO-RESET: mirror dispatchd's per-lane weekly pacing verdicts from
  // budget-overrides.json for hosts whose dispatcher predates the lanes field.
  let usage: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(await text(join(queue, 'budget-overrides.json')) ?? '{}');
    if (isPlainRecord(raw)) usage = raw;
  } catch { /* unknown usage: every verdict admits */ }
  const lanes = Object.fromEntries(Object.keys(slots).filter(lane => !GLOBAL_SLOT_KEYS.has(lane)).map(lane => {
    const row = usage[lane];
    const r = isPlainRecord(row) ? row : {};
    return [lane, { routine: usageVerdict(r, now), critical: usageVerdict(r, now, true) }];
  }));
  const report = evaluateAdmission({
    load1: (opts.load1 ?? (() => loadavg()[0]!))(), ncpu: (opts.ncpu ?? availableParallelism)(),
    // RQ-BATCH-SESSIONS-2: queue/LOADGATE_OFF no longer disables the gate (dispatchd reports it as off_switch_ignored).
    procs, worktrees, worktreesParked, daemonTickAgeS, daemonWhy, slots, running, holder, adaptiveCap,
  });
  report.lanes = lanes;
  return staleSnapshot ? { ...report, staleSnapshot } : report;
}
