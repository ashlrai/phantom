/**
 * Node disk floor: the continuous cleaner every node's Phantom runs.
 *
 * One cycle probes free disk, plans with the standing disk-maint scanners
 * and, only while free space is under the node's floor, reclaims tier by tier
 * until it is back above the floor plus a small headroom:
 *
 *   1 worktrees        merged/closed job worktrees (the sanctioned reaper;
 *                      a worktree with unpushed commits is never removed)
 *   2 build outputs    dist, build, .next, target, coverage, node_modules in
 *                      idle worktrees, plus quiet shared bridge targets
 *   3 package caches   npm, bun, pnpm, pip, uv, cargo, Homebrew
 *   4 logs             run logs and artifacts past the compress age, always
 *                      (compression first, so this tier runs above the floor too)
 *   5 models           Ollama/LM Studio models idle 30d, only on a node that
 *                      is not meant to host models
 *
 * Every cycle writes its plan (`plan-<ts>.json`) and audit lines
 * (`audit.jsonl`) under ~/.ashlr/disk-floor, dry run or not. The protect-list
 * and every apply-time re-check are the standing disk-maint ones, unchanged.
 */
import { closeSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { applyDiskMaint, type ApplyDeps, type DiskMaintApplyResult } from './apply.js';
import { createArchiveSink, findArchiveVolume } from './archive.js';
import { planDiskMaint, probeFreeBytes, type DiskMaintPlan, type MaintClassId, type MaintDeps } from './plan.js';
import { resolveMaintRoots, type MaintRoots } from './protect.js';
import { bytesToGb } from './removal-plan.js';

export const DISK_FLOOR_SCHEMA = 'disk-floor.v1';
const GB = 1e9;
const KEEP_PLANS = 20;
const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
const LOCK_STALE_MS = 2 * 3_600_000;
const NODE_NAME = /^[a-z][\w-]{0,31}$/i;

/** Defaults per Mac of the pool; `hostsModels` nodes never lose a model. */
export const NODE_DEFAULTS: Readonly<Record<string, { floorGb: number; hostsModels: boolean }>> = {
  main: { floorGb: 150, hostsModels: true },
  air: { floorGb: 30, hostsModels: false },
  muse: { floorGb: 40, hostsModels: false },
};
const UNKNOWN_NODE = { floorGb: 20, hostsModels: true };

export interface NodeFloor {
  node: string;
  floorGb: number;
  hostsModels: boolean;
  /** Backup volume name to archive to; null matches any `*backup*` volume. */
  archiveLabel: string | null;
  warnings: string[];
}

export interface FloorTier { id: string; classes: readonly MaintClassId[]; always?: true }
export const FLOOR_TIERS: readonly FloorTier[] = [
  { id: 'worktrees', classes: ['worktrees-runs', 'worktrees-jobs'] },
  { id: 'build-outputs', classes: ['build-outputs', 'bridge-targets'] },
  { id: 'package-caches', classes: ['pkg-caches', 'caches'] },
  { id: 'logs', classes: ['run-logs', 'ashlr-logs', 'job-artifacts', 'agent-sessions', 'recovery-dirs', 'staging'], always: true },
  { id: 'models', classes: ['models'] },
];

export interface FloorOverrides { node?: string; floorGb?: number; hostname?: string; env?: NodeJS.ProcessEnv }

/**
 * Node name, floor and role: flags first, then `~/.ashlr/disk-floor.json`
 * ({ node, floorGb, hostsModels, archiveLabel }), then the Mac's hostname,
 * then conservative unknown-node defaults (small floor, models are kept).
 */
export function resolveNodeFloor(roots: MaintRoots, over: FloorOverrides = {}): NodeFloor {
  const warnings: string[] = [];
  let file: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(roots.ashlrDir, 'disk-floor.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed as Record<string, unknown>;
    else warnings.push('disk-floor.json is not an object; ignored');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push('disk-floor.json unreadable; ignored'); }
  const name = (v: unknown): string | null => (typeof v === 'string' && NODE_NAME.test(v) ? v.toLowerCase() : null);
  const host = (over.hostname ?? osHostname()).toLowerCase();
  const fromHost = /muse/.test(host) ? 'muse' : /(^|[^a-z])air([^a-z]|$)|cronk/.test(host) ? 'air' : /macbook-pro|(^|[^a-z])main([^a-z]|$)/.test(host) ? 'main' : null;
  const node = name(over.node) ?? name(file['node']) ?? name((over.env ?? process.env)['PHANTOM_NODE']) ?? fromHost ?? 'unknown';
  const base = NODE_DEFAULTS[node] ?? UNKNOWN_NODE;
  const num = (v: unknown, from: string): number | null => {
    if (v === undefined) return null;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 4000) return v;
    warnings.push(`${from} floorGb must be 1-4000; ignored`);
    return null;
  };
  const label = file['archiveLabel'];
  if (label !== undefined && (typeof label !== 'string' || !/^[\w .-]{1,64}$/.test(label))) warnings.push('archiveLabel must be a plain volume name; ignored');
  if (file['hostsModels'] !== undefined && typeof file['hostsModels'] !== 'boolean') warnings.push('hostsModels must be true or false; ignored');
  return {
    node,
    floorGb: num(over.floorGb, '--floor-gb') ?? num(file['floorGb'], 'disk-floor.json') ?? base.floorGb,
    hostsModels: typeof file['hostsModels'] === 'boolean' ? file['hostsModels'] : base.hostsModels,
    archiveLabel: typeof label === 'string' && /^[\w .-]{1,64}$/.test(label) ? label : null,
    warnings,
  };
}

export interface FloorTierPlan { id: string; items: number; bytes: number; run: boolean; why: string }
export interface FloorPlan {
  schema: typeof DISK_FLOOR_SCHEMA;
  generatedAt: string;
  node: string;
  floorGb: number;
  /** Cleaning stops once free space reaches this. */
  targetGb: number;
  freeGb: number | null;
  below: boolean;
  archiveVolume: string | null;
  tiers: FloorTierPlan[];
  /** Worktrees held back because they carry commits not on a remote: push them first. */
  heldUnpushed: number;
  warnings: string[];
}

export interface FloorDeps extends ApplyDeps, Omit<MaintDeps, 'allow' | 'only'> {
  floor?: FloorOverrides;
  volumesDir?: string;
}

const headroomGb = (floorGb: number): number => Math.max(5, Math.round(floorGb * 0.1));

/** Pure: which tiers run for this free space, and why the others do not. */
export function selectTiers(plan: DiskMaintPlan, floor: NodeFloor, freeGb: number | null): { tiers: FloorTierPlan[]; below: boolean } {
  const below = freeGb !== null && freeGb < floor.floorGb;
  const target = floor.floorGb + headroomGb(floor.floorGb);
  let projected = freeGb ?? 0;
  const tiers = FLOOR_TIERS.map((tier): FloorTierPlan => {
    const classes = plan.classes.filter(c => tier.classes.includes(c.id) && c.enabled);
    const items = classes.reduce((n, c) => n + c.candidates.length, 0);
    const bytes = classes.reduce((n, c) => n + c.bytes, 0);
    const reachable = freeGb !== null && projected < target;
    const run = items > 0 && (tier.always === true || (below && reachable));
    if (run && !tier.always) projected += bytes / GB;
    const why = tier.id === 'models' && floor.hostsModels ? 'node hosts models'
      : tier.always ? 'standing hygiene'
      : freeGb === null ? 'free space unknown'
      : !below ? 'above floor'
      : !reachable ? 'target already reached' : items === 0 ? 'nothing reclaimable' : 'below floor';
    return { id: tier.id, items, bytes, run, why };
  });
  return { tiers, below };
}

export async function planFloor(deps: FloorDeps = {}): Promise<{ plan: FloorPlan; maint: DiskMaintPlan; floor: NodeFloor }> {
  const roots = deps.roots ?? resolveMaintRoots();
  const floor = resolveNodeFloor(roots, deps.floor);
  const freeBytes = await probeFreeBytes(roots.home, deps.freeBytes);
  const freeGb = freeBytes === null ? null : bytesToGb(freeBytes);
  const belowFloor = freeGb !== null && freeGb < floor.floorGb;
  // Models are only ever planned below the floor on a node that does not host them.
  const allow = new Set<string>(belowFloor && !floor.hostsModels ? ['models'] : []);
  const maint = await planDiskMaint({ ...deps, roots, allow, only: undefined, worktree: undefined });
  const { tiers, below } = selectTiers(maint, floor, freeGb);
  const volume = findArchiveVolume(floor.archiveLabel, deps.volumesDir);
  const unpushed = maint.classes.reduce((n, c) => n + (c.protectReasons?.['unpushed-commits'] ?? 0), 0);
  return {
    floor, maint,
    plan: {
      schema: DISK_FLOOR_SCHEMA, generatedAt: maint.generatedAt, node: floor.node, floorGb: floor.floorGb,
      targetGb: floor.floorGb + headroomGb(floor.floorGb), freeGb, below, archiveVolume: volume,
      tiers, heldUnpushed: unpushed, warnings: floor.warnings,
    },
  };
}

export interface FloorRun {
  plan: FloorPlan;
  planFile: string | null;
  applied: { tier: string; result: DiskMaintApplyResult }[];
  freedBytes: number;
  freeGbAfter: number | null;
  failures: number;
  /** Set when another cycle held the lock and this one did nothing. */
  skipped?: string;
}

function takeLock(dir: string, now: number): (() => void) | null {
  const path = join(dir, 'lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch {
      try { if (now - statSync(path).mtimeMs <= LOCK_STALE_MS) return null; rmSync(path, { force: true }); } catch { /* retry */ }
    }
  }
  return null;
}

function audit(dir: string, lines: object[]): void {
  const file = join(dir, 'audit.jsonl');
  try { if (statSync(file).size > AUDIT_MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* first write */ }
  appendFileSync(file, lines.map(l => `${JSON.stringify(l)}\n`).join(''), { mode: 0o600 });
}

function prunePlans(dir: string): void {
  try { for (const name of readdirSync(dir).filter(n => /^plan-.*\.json$/.test(n)).sort().slice(0, -KEEP_PLANS)) rmSync(join(dir, name), { force: true }); } catch { /* best effort */ }
}

/** One cycle: plan, write the plan and audit lines, and with `apply` reclaim tier by tier. */
export async function runFloor(deps: FloorDeps & { apply?: boolean } = {}): Promise<FloorRun> {
  const roots = deps.roots ?? resolveMaintRoots();
  const now = deps.now ?? Date.now();
  const dir = join(roots.ashlrDir, 'disk-floor');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = deps.apply ? takeLock(dir, now) : () => undefined;
  if (!release) {
    const { plan } = await planFloor({ ...deps, roots });
    return { plan, planFile: null, applied: [], freedBytes: 0, freeGbAfter: plan.freeGb, failures: 0, skipped: 'another disk-floor cycle is running' };
  }
  try {
    const { plan, maint, floor } = await planFloor({ ...deps, roots });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const planFile = join(dir, `plan-${stamp}.json`);
    writeFileSync(planFile, `${JSON.stringify({ ...plan, apply: deps.apply === true, maint }, null, 2)}\n`, { mode: 0o600 });
    prunePlans(dir);
    const base = { at: new Date(now).toISOString(), node: plan.node };
    audit(dir, [{ ...base, kind: deps.apply ? 'run' : 'plan', floorGb: plan.floorGb, freeGb: plan.freeGb, below: plan.below, archive: plan.archiveVolume, tiers: plan.tiers.filter(t => t.run).map(t => `${t.id}:${t.items}:${Math.round(t.bytes / 1e6)}MB`), planFile }]);
    const run: FloorRun = { plan, planFile, applied: [], freedBytes: 0, freeGbAfter: plan.freeGb, failures: 0 };
    if (!deps.apply) return run;
    const archive = plan.archiveVolume ? createArchiveSink({ volume: plan.archiveVolume, node: floor.node, now }) : undefined;
    for (const tier of FLOOR_TIERS) {
      const tp = plan.tiers.find(t => t.id === tier.id)!;
      if (!tp.run) continue;
      // Stop as soon as the measured volume is back at the target; the always-tier is hygiene and keeps going.
      const free = await probeFreeBytes(roots.home, deps.freeBytes);
      if (!tier.always && free !== null && free / GB >= plan.targetGb) { audit(dir, [{ ...base, kind: 'tier-skip', tier: tier.id, why: 'target reached' }]); continue; }
      const tierPlan: DiskMaintPlan = { ...maint, classes: maint.classes.filter(c => tier.classes.includes(c.id)) };
      const result = await applyDiskMaint(tierPlan, { ...deps, roots, archive });
      run.applied.push({ tier: tier.id, result });
      run.freedBytes += result.totals.freedBytes;
      run.failures += result.totals.failures;
      run.freeGbAfter = result.freeGb;
      audit(dir, result.classes.flatMap(c => c.results.map(r => ({ ...base, kind: 'action', tier: tier.id, class: c.id, action: r.action, path: r.path, status: r.status, freedBytes: r.freedBytes, detail: r.detail }))));
    }
    audit(dir, [{ ...base, kind: 'done', freedBytes: run.freedBytes, freeGb: run.freeGbAfter, failures: run.failures }]);
    return run;
  } finally { release(); }
}

export function formatFloor(run: FloorRun): string[] {
  const { plan } = run;
  const lines = [`disk floor - ${plan.node}: ${plan.freeGb === null ? 'free space unknown' : `${plan.freeGb} GB free`}, floor ${plan.floorGb} GB (clean to ${plan.targetGb} GB)${plan.below ? ' - BELOW FLOOR' : ''}`];
  if (run.skipped) lines.push(run.skipped);
  for (const t of plan.tiers) lines.push(`  ${t.run ? '*' : ' '} ${t.id}: ${t.items} items, ${bytesToGb(t.bytes)} GB - ${t.run ? 'runs' : 'skipped'} (${t.why})`);
  const done = new Map(run.applied.map(a => [a.tier, a.result.totals.freedBytes]));
  for (const [tier, freed] of done) lines.push(`  freed in ${tier}: ${bytesToGb(freed)} GB`);
  if (plan.heldUnpushed) lines.push(`  ${plan.heldUnpushed} worktree(s) held: unpushed commits, push them first`);
  lines.push(plan.archiveVolume ? `archive volume: ${plan.archiveVolume}` : 'archive volume: none mounted (reclaim deletes)');
  for (const w of plan.warnings) lines.push(`warning: ${w}`);
  if (run.planFile) lines.push(`plan: ${run.planFile}`);
  if (run.applied.length || run.skipped) lines.push(`freed ${bytesToGb(run.freedBytes)} GB${run.failures ? `, ${run.failures} failures` : ''}`);
  else lines.push('dry run: nothing was changed; add --apply to reclaim');
  return lines;
}
