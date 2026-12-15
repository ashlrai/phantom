/**
 * disk-maint reclaim scanners for the node disk floor: rebuildable build
 * output inside idle worktrees, package-manager caches and cold local models.
 *
 * Everything here is rebuildable or re-downloadable and nothing is a guess:
 *
 *   build-outputs  dist, build, .next, target, coverage and node_modules
 *                  inside worktrees no process, queue row, keep pin or lease
 *                  holds. Tracked paths are never listed (git must say so).
 *   pkg-caches     a fixed table of package-manager caches, each cleaned by
 *                  the tool's own command (or one fixed directory), never by
 *                  a path read from disk. The directories sit under
 *                  ~/Library, so the protect-list cannot vouch for them;
 *                  `toolCacheProblem` is their separate, narrower guard.
 *   models         Ollama manifests (removed with `ollama rm`, which keeps
 *                  shared layers) and LM Studio model folders untouched for
 *                  the policy window. Gated: only nodes that do not host
 *                  models are ever allowed to plan it.
 */
import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { isInsideRoot, protectedReason, realPathOrNull, type MaintRoots } from './protect.js';
import { hardenedGitEnv } from './worktree-evidence.js';
import { worktreeHold, type WorktreeActivity as Activity } from './worktrees.js';
import type { MaintCandidate } from './plan.js';

const run = promisify(execFile);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_CACHE_BYTES = 50 * 1e6;
const MAX_DEPTH = 3;
const MAX_VISITED = 20_000;

export const BUILD_DIRS: ReadonlySet<string> = new Set(['dist', 'build', '.next', 'target', 'coverage', 'node_modules']);

export interface ReclaimCtx {
  roots: MaintRoots;
  now: number;
  protectedRoots: readonly string[];
  refused: { path: string; reason: string }[];
  measure: (dir: string) => { bytes: number; complete: boolean };
  deadlineMs: number;
  policy: { buildOutputMinAgeHours: number; modelDays: number };
}

const lstat = (path: string) => { try { return lstatSync(path); } catch { return null; } };

function refuse(ctx: ReclaimCtx, path: string): boolean {
  const reason = protectedReason(path, ctx.roots, ctx.protectedRoots);
  if (reason) ctx.refused.push({ path, reason });
  return reason !== null;
}

/** True/false from git, null when git cannot say (the caller then keeps the dir). */
export type IsTracked = (worktree: string, relPath: string) => Promise<boolean | null>;
export const gitIsTracked: IsTracked = async (worktree, relPath) => {
  try {
    const { stdout } = await run('git', ['-C', worktree, 'ls-files', '-z', '--', relPath], { env: hardenedGitEnv(), timeout: 2_000, maxBuffer: 1 << 20 });
    return stdout.length > 0;
  } catch { return null; }
};

/** Build-output dirs inside the worktree, not descending into a match or into .git. */
function findBuildDirs(root: string, deadlineMs: number): string[] {
  const found: string[] = [];
  const pending: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (pending.length) {
    const { dir, depth } = pending.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git' || Date.now() >= deadlineMs || ++visited > MAX_VISITED) continue;
      const path = join(dir, entry.name);
      if (BUILD_DIRS.has(entry.name)) found.push(path);
      else if (depth + 1 < MAX_DEPTH) pending.push({ dir: path, depth: depth + 1 });
    }
  }
  return found;
}

/** The job a build-output path lives under, or null when it is not directly inside a worktree root. */
export function buildOutputJob(path: string, roots: MaintRoots): string | null {
  for (const root of [roots.wtDir, join(roots.runsDir, 'wt')]) {
    const rel = relative(root, path);
    if (rel && !rel.startsWith('..') && rel.includes(sep)) return rel.split(sep)[0]!;
  }
  return null;
}

export async function scanBuildOutputs(ctx: ReclaimCtx, activity: Activity | null, isTracked: IsTracked = gitIsTracked): Promise<{ candidates: MaintCandidate[]; complete: boolean }> {
  const candidates: MaintCandidate[] = [];
  let complete = activity !== null;
  if (activity === null) return { candidates, complete };
  for (const root of [join(ctx.roots.runsDir, 'wt'), ctx.roots.wtDir]) {
    if (refuse(ctx, root)) continue;
    let names: string[];
    try { names = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch { continue; }
    for (const name of names) {
      const worktree = join(root, name);
      if (worktreeHold(ctx.roots, name, activity) !== null || refuse(ctx, worktree)) continue;
      for (const path of findBuildDirs(worktree, ctx.deadlineMs)) {
        if (Date.now() >= ctx.deadlineMs) { complete = false; break; }
        const st = lstat(path);
        if (!st || !st.isDirectory() || st.isSymbolicLink() || refuse(ctx, path)) continue;
        const ageHours = (ctx.now - st.mtimeMs) / HOUR_MS;
        if (ageHours < ctx.policy.buildOutputMinAgeHours) continue;
        if (await isTracked(worktree, relative(worktree, path)) !== false) continue;
        const measured = ctx.measure(path);
        complete &&= measured.complete;
        candidates.push({ path, action: 'delete-dir', bytes: measured.bytes, ageDays: Math.floor(ageHours / 24), mtimeMs: st.mtimeMs,
          reason: `rebuildable ${basename(path)} in idle worktree ${name}` });
      }
    }
  }
  return { candidates: candidates.sort((a, b) => b.bytes - a.bytes), complete };
}

export interface CacheTool {
  id: string;
  dirs: (home: string) => string[];
  /** The tool's own cleaner; absent means the fixed directories are removed directly. */
  argv?: readonly string[];
}

export const CACHE_TOOLS: readonly CacheTool[] = [
  { id: 'npm', dirs: h => [join(h, '.npm', '_cacache')], argv: ['npm', 'cache', 'clean', '--force'] },
  { id: 'bun', dirs: h => [join(h, '.bun', 'install', 'cache')], argv: ['bun', 'pm', 'cache', 'rm'] },
  { id: 'pnpm', dirs: h => [join(h, 'Library', 'pnpm', 'store'), join(h, '.local', 'share', 'pnpm', 'store')], argv: ['pnpm', 'store', 'prune'] },
  { id: 'pip', dirs: h => [join(h, 'Library', 'Caches', 'pip'), join(h, '.cache', 'pip')], argv: ['pip3', 'cache', 'purge'] },
  { id: 'uv', dirs: h => [join(h, '.cache', 'uv')], argv: ['uv', 'cache', 'clean'] },
  { id: 'cargo', dirs: h => [join(h, '.cargo', 'registry', 'cache')] },
  { id: 'homebrew', dirs: h => [join(h, 'Library', 'Caches', 'Homebrew')], argv: ['brew', 'cleanup', '--prune=all'] },
];

export function scanPkgCaches(ctx: ReclaimCtx): MaintCandidate[] {
  const out: MaintCandidate[] = [];
  for (const tool of CACHE_TOOLS) {
    for (const path of tool.dirs(ctx.roots.home)) {
      const st = lstat(path);
      if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
      const measured = ctx.measure(path);
      if (measured.bytes < MIN_CACHE_BYTES) continue;
      out.push({ path, action: 'tool-clean', tool: tool.id, bytes: measured.bytes, ageDays: null, mtimeMs: null,
        reason: `${tool.id} package cache (re-downloaded on demand)` });
    }
  }
  return out;
}

/** Null when `candidate` is a table cache directory of this home, else why not. */
export function toolCacheProblem(candidate: MaintCandidate, roots: MaintRoots): string | null {
  const tool = CACHE_TOOLS.find(t => t.id === candidate.tool);
  if (!tool || !tool.dirs(roots.home).includes(candidate.path)) return 'unknown-cache';
  const st = lstat(candidate.path);
  if (!st) return 'gone';
  if (st.isSymbolicLink() || !st.isDirectory()) return 'linked';
  const physical = realPathOrNull(candidate.path);
  const home = realPathOrNull(roots.home);
  return physical && home && isInsideRoot(home, physical) ? null : 'escaped-home';
}

const MODEL_NAME = /^[\w.:@+-]+$/;

/** `llama3:8b` style name for an Ollama manifest path, null when the layout is not host/ns/name/tag. */
export function ollamaModelName(path: string, roots: MaintRoots): string | null {
  const rel = relative(join(roots.home, '.ollama', 'models', 'manifests'), path).split(sep);
  if (rel.length !== 4 || rel.some(part => !MODEL_NAME.test(part) || part.startsWith('.'))) return null;
  const [host, ns, name, tag] = rel as [string, string, string, string];
  const base = host === 'registry.ollama.ai' ? (ns === 'library' ? name : `${ns}/${name}`) : `${host}/${ns}/${name}`;
  return `${base}:${tag}`;
}

function manifestBytes(path: string): number {
  try {
    const m = JSON.parse(readFileSync(path, 'utf8').slice(0, 1 << 20)) as { config?: { size?: number }; layers?: { size?: number }[] };
    return [m.config, ...(m.layers ?? [])].reduce((sum, l) => sum + (Number.isFinite(l?.size) ? l!.size! : 0), 0);
  } catch { return 0; }
}

function lmStudioBytesAndUse(dir: string): { bytes: number; usedMs: number } {
  let bytes = 0;
  let usedMs = 0;
  const pending = [dir];
  let visited = 0;
  while (pending.length && visited < MAX_VISITED) {
    const current = pending.pop()!;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      visited++;
      const path = join(current, entry.name);
      if (entry.isDirectory()) { pending.push(path); continue; }
      const st = lstat(path);
      if (!st || !st.isFile()) continue;
      bytes += st.size;
      usedMs = Math.max(usedMs, st.mtimeMs, st.atimeMs);
    }
  }
  return { bytes, usedMs };
}

/** Ollama manifests and LM Studio model folders idle for `policy.modelDays`. Last use is the newest mtime/atime. */
export function scanModels(ctx: ReclaimCtx): MaintCandidate[] {
  const out: MaintCandidate[] = [];
  const cutoff = ctx.now - ctx.policy.modelDays * DAY_MS;
  const note = `model unused ${ctx.policy.modelDays}d on a node that does not host models`;
  const manifests = join(ctx.roots.home, '.ollama', 'models', 'manifests');
  const stack = [manifests];
  let visited = 0;
  while (stack.length && visited < MAX_VISITED) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      visited++;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(path); continue; }
      const st = lstat(path);
      if (!st || !st.isFile() || ollamaModelName(path, ctx.roots) === null) continue;
      const used = Math.max(st.mtimeMs, st.atimeMs);
      if (used < cutoff) out.push({ path, action: 'model-remove', bytes: manifestBytes(path), ageDays: Math.floor((ctx.now - used) / DAY_MS), mtimeMs: st.mtimeMs, reason: note });
    }
  }
  const lmRoot = join(ctx.roots.home, '.lmstudio', 'models');
  for (const publisher of safeDirs(lmRoot)) {
    for (const model of safeDirs(join(lmRoot, publisher))) {
      const path = join(lmRoot, publisher, model);
      const { bytes, usedMs } = lmStudioBytesAndUse(path);
      if (bytes > 0 && usedMs < cutoff) out.push({ path, action: 'model-remove', bytes, ageDays: Math.floor((ctx.now - usedMs) / DAY_MS), mtimeMs: lstat(path)?.mtimeMs ?? null, reason: note });
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

function safeDirs(parent: string): string[] {
  try { return readdirSync(parent, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink() && MODEL_NAME.test(e.name) && !e.name.startsWith('.')).map(e => e.name); }
  catch { return []; }
}

/**
 * Null when `candidate` is exactly one Ollama manifest or one LM Studio
 * publisher/model folder of this home. The protect-list refuses model roots
 * by design, so a model candidate never goes through it - this narrower check
 * replaces it and accepts nothing else under those roots.
 */
export function modelProblem(candidate: MaintCandidate, roots: MaintRoots): string | null {
  const st = lstat(candidate.path);
  if (!st) return 'gone';
  if (st.isSymbolicLink()) return 'linked';
  const lm = join(roots.home, '.lmstudio', 'models');
  const lmRel = relative(lm, candidate.path).split(sep);
  const isLm = !lmRel[0]!.startsWith('.') && lmRel.length === 2 && lmRel.every(p => p && MODEL_NAME.test(p));
  if (isLm) {
    if (!st.isDirectory()) return 'not-a-directory';
    const physical = realPathOrNull(candidate.path);
    const root = realPathOrNull(lm);
    return physical && root && relative(root, physical).split(sep).length === 2 && isInsideRoot(root, physical) ? null : 'escaped-models';
  }
  if (ollamaModelName(candidate.path, roots) === null || !st.isFile()) return 'not-a-model';
  const physical = realPathOrNull(candidate.path);
  const root = realPathOrNull(join(roots.home, '.ollama', 'models', 'manifests'));
  return physical && root && isInsideRoot(root, physical) ? null : 'escaped-models';
}
