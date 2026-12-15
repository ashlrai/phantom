/**
 * disk-maint apply - executes a plan, one re-validated candidate at a time.
 *
 * Every action re-runs the protect-list against the live path, re-checks the
 * entry's kind and freshness snapshot, then does the smallest possible thing:
 *
 *   delete-file     unlink - only when the file still has the planned size
 *                 and mtime (a touched file is kept, not eaten mid-write).
 *   compress-file   stream-gzip to <path>.gz with an exclusive create, hash-
 *                 verify the archive against the source, then unlink.
 *   rotate-compress rename a live rolling log to <name>.rotate-<epoch>, then
 *                 the same verified gzip; a failed gzip renames it back.
 *   delete-dir      rm -rf equivalent - only inside the managed roots, only
 *                 on a real directory whose realpath resolves there too.
 *   worktree-remove `git worktree remove` from the owning repo - never
 *                 --force, never a branch or ref mutation; dirty or missing
 *                 worktrees simply fail and stay.
 *
 * A failure moves on to the next candidate; freed bytes are counted per
 * class from what actually left the volume (compressed bytes stay behind).
 */
import { execFile } from 'node:child_process';
import {
  closeSync, constants, fsyncSync, lstatSync, openSync,
  renameSync, rmSync, unlinkSync,
  createReadStream, createWriteStream,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { promisify } from 'node:util';
import {
  artifactJobInactive, artifactJobName, candidateStillSafe, completedArtifactJobs, DEFAULT_POLICY,
  DISK_MAX_JOBS_BYTES, probeFreeBytes,
  type DiskMaintPlan, type MaintCandidate, type MaintClassId,
} from './plan.js';
import { readSource, type Source } from '../fleet/runs-parked-queue.js';
import { isInsideRoot, protectedReason, protectedRoots, realPathOrNull, resolveMaintRoots, type MaintRoots } from './protect.js';
import { bytesToGb } from './removal-plan.js';
import { ARCHIVE_CLASSES, type ArchiveSink } from './archive.js';
import { buildOutputJob, CACHE_TOOLS, ollamaModelName } from './reclaim.js';
import { isKeptWorktree, measureWorktreeBytes, readKeptWorktrees } from '../worktree-retention.js';
import { FILTER_LISTING_ARGS, filterDriverOverrides, repoScopedFilterDrivers, withDaemonGitHardening } from '../sandbox/safe-git.js';
import { sanitizedGitProcessEnv } from './worktree-evidence.js';
import { worktreeActivity, worktreeHasUnpushed, worktreeHold, worktreeOutcomes, worktreePayloadHold, type WorktreeDeps } from './worktrees.js';

const execFileAsync = promisify(execFile);

export type ApplyStatus = 'done' | 'refused' | 'failed';
export interface ApplyItemResult {
  path: string;
  action: MaintCandidate['action'];
  status: ApplyStatus;
  /** Bytes actually reclaimed on the volume (0 for refused/failed). */
  freedBytes: number;
  detail?: string;
}
export interface ApplyClassResult {
  id: MaintClassId;
  results: ApplyItemResult[];
  freedBytes: number;
  failures: number;
  refusals: number;
}
export interface DiskMaintApplyResult {
  schema: 'disk-maint-apply.v1';
  generatedAt: string;
  freeGb: number | null;
  classes: ApplyClassResult[];
  totals: { freedBytes: number; failures: number; refusals: number; done: number };
}

export interface ApplyDeps extends WorktreeDeps {
  roots?: MaintRoots;
  /** Extra containment roots are never needed; managed roots are derived. */
  runner?: (file: string, args: string[]) => Promise<string>;
  now?: number;
  worktreeFailedAgeHours?: number;
  readJobs?: (path: string) => Promise<{ state: Source; text: string }>;
  freeBytes?: (path: string) => number | null | Promise<number | null>;
  /** Backup-drive archive: files and models of ARCHIVE_CLASSES move here instead of being deleted. */
  archive?: ArchiveSink;
  /** Directory size probe for `tool-clean` (tests inject it). */
  measure?: (dir: string) => { bytes: number };
}

const defaultRunner = async (file: string, args: string[]): Promise<string> => {
  const options = { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 };
  // Package-manager and model cleaners: fixed argv from CACHE_TOOLS / ollama rm, user env.
  if (file !== 'git') return (await execFileAsync(file, args, { ...options, timeout: 300_000 })).stdout;
  const env = sanitizedGitProcessEnv();
  const hardening = withDaemonGitHardening(env);
  if (args.includes('remove')) {
    const config = await execFileAsync(file, [...args.slice(0, 2), ...FILTER_LISTING_ARGS], { ...options, env: hardening })
      .catch((error: { code?: number }) => { if (error.code !== 1) throw error; return { stdout: '' }; });
    return (await execFileAsync(file, args, { ...options, env: withDaemonGitHardening(env, filterDriverOverrides(repoScopedFilterDrivers(config.stdout))) })).stdout;
  }
  return (await execFileAsync(file, args, { ...options, env: hardening })).stdout;
};

/** Managed roots a directory removal must physically resolve inside. */
function managedRoots(roots: MaintRoots): string[] {
  const out: string[] = [];
  for (const path of [roots.ashlrDir, roots.runsDir, roots.wtDir, roots.sideProjectsDir, roots.hubDir]) {
    if (!path) continue;
    const physical = realPathOrNull(path);
    out.push(physical ?? resolve(path));
  }
  return out;
}

function sha256(path: string, gunzip = false): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const source: NodeJS.ReadableStream = gunzip ? createReadStream(path).pipe(createGunzip()) : createReadStream(path);
    source.on('data', (chunk: Buffer) => hash.update(chunk));
    source.on('end', () => resolvePromise(hash.digest('hex')));
    source.on('error', rejectPromise);
  });
}

/**
 * Verified gzip-in-place: stream src through gzip into an exclusively
 * created dest, fsync, then prove the archive decompresses to the source's
 * exact bytes before the caller unlinks anything. Returns dest size.
 */
async function gzipVerified(src: string, dest: string): Promise<number> {
  const fd = openSync(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await pipeline(createReadStream(src), createGzip(), createWriteStream(dest, { fd, autoClose: false }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  const [sourceHash, archivedHash] = await Promise.all([sha256(src), sha256(dest, true)]);
  if (sourceHash !== archivedHash) throw new Error('archive verification failed');
  return lstatSync(dest).size;
}

async function applyOne(candidate: MaintCandidate, roots: MaintRoots, protectedRootsList: readonly string[], deps: ApplyDeps, cls: MaintClassId): Promise<ApplyItemResult> {
  const base = { path: candidate.path, action: candidate.action };
  const runner = deps.runner ?? defaultRunner;
  const problem = candidateStillSafe(candidate, roots, protectedRootsList);
  if (problem === 'gone') return { ...base, status: 'refused', freedBytes: 0, detail: 'already gone' };
  if (problem) return { ...base, status: 'refused', freedBytes: 0, detail: problem };
  const archive = deps.archive && ARCHIVE_CLASSES.has(cls) ? deps.archive : null;
  try {
    // Archive tier: the original leaves only after the verified copy is indexed.
    if (archive && (candidate.action === 'delete-file' || candidate.action === 'compress-file' || candidate.action === 'rotate-compress' || candidate.action === 'model-remove')
      && !(candidate.action === 'model-remove' && ollamaModelName(candidate.path, roots))) {
      const { dest } = await archive.put(candidate.path, { cls, bytes: candidate.bytes });
      if (candidate.action === 'model-remove') rmSync(candidate.path, { recursive: true });
      else unlinkSync(candidate.path);
      return { ...base, status: 'done', freedBytes: candidate.bytes, detail: `archived to ${dest}` };
    }
    switch (candidate.action) {
      case 'tool-clean': {
        const tool = CACHE_TOOLS.find(t => t.id === candidate.tool)!;
        if (tool.argv) await runner(tool.argv[0]!, tool.argv.slice(1));
        else rmSync(candidate.path, { recursive: true });
        const left = lstatSync(candidate.path, { throwIfNoEntry: false }) ? (deps.measure ?? ((dir: string) => measureWorktreeBytes(dir)))(candidate.path).bytes : 0;
        return { ...base, status: 'done', freedBytes: Math.max(0, candidate.bytes - left), detail: `${tool.id} cache` };
      }
      case 'model-remove': {
        const model = ollamaModelName(candidate.path, roots);
        if (model) await runner('ollama', ['rm', model]);
        else rmSync(candidate.path, { recursive: true });
        return { ...base, status: 'done', freedBytes: candidate.bytes, detail: model ?? 'LM Studio model' };
      }
      case 'delete-file':
        unlinkSync(candidate.path);
        return { ...base, status: 'done', freedBytes: candidate.bytes };
      case 'compress-file': {
        const gzBytes = await gzipVerified(candidate.path, `${candidate.path}.gz`);
        unlinkSync(candidate.path);
        return { ...base, status: 'done', freedBytes: Math.max(0, candidate.bytes - gzBytes), detail: `compressed to ${basename(candidate.path)}.gz` };
      }
      case 'rotate-compress': {
        const rotated = `${candidate.path}.rotate-${Date.now()}`;
        try { renameSync(candidate.path, rotated); }
        catch { return { ...base, status: 'failed', freedBytes: 0, detail: 'rename failed' }; }
        try {
          const gzBytes = await gzipVerified(rotated, `${rotated}.gz`);
          unlinkSync(rotated);
          return { ...base, status: 'done', freedBytes: Math.max(0, candidate.bytes - gzBytes), detail: `rotated to ${basename(rotated)}.gz` };
        } catch (error) {
          try { renameSync(rotated, candidate.path); } catch { /* leave rotated copy */ }
          return { ...base, status: 'failed', freedBytes: 0, detail: (error as Error).message };
        }
      }
      case 'delete-dir': {
        const physical = realPathOrNull(candidate.path);
        if (!physical || !managedRoots(roots).some(root => isInsideRoot(root, physical))) {
          return { ...base, status: 'refused', freedBytes: 0, detail: 'escaped managed roots' };
        }
        rmSync(candidate.path, { recursive: true });
        return { ...base, status: 'done', freedBytes: candidate.bytes };
      }
      case 'worktree-remove': {
        const physical = realPathOrNull(candidate.path);
        const wtRoots = [realPathOrNull(join(roots.runsDir, 'wt')) ?? join(roots.runsDir, 'wt'), realPathOrNull(roots.wtDir) ?? roots.wtDir];
        if (!physical || !wtRoots.some(root => join(root, basename(candidate.path)) === physical)) {
          return { ...base, status: 'refused', freedBytes: 0, detail: 'escaped worktree roots' };
        }
        const payloadHold = await worktreePayloadHold(physical, roots, protectedRootsList, Date.now() + 500);
        if (payloadHold) return { ...base, status: 'refused', freedBytes: 0, detail: payloadHold };
        const common = (await runner('git', ['-C', physical, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
        const repo = common.endsWith(`${sep}.git`) ? common.slice(0, -'.git'.length) : common;
        if (!repo || protectedReason(repo, roots, protectedRootsList)) {
          return { ...base, status: 'refused', freedBytes: 0, detail: 'repo unresolvable' };
        }
        await runner('git', ['-C', repo, 'worktree', 'remove', '--', candidate.path]);
        return { ...base, status: 'done', freedBytes: candidate.bytes };
      }
    }
  } catch (error) {
    return { ...base, status: 'failed', freedBytes: 0, detail: (error as Error).message.split('\n')[0] };
  }
}

export async function applyDiskMaint(plan: DiskMaintPlan, deps: ApplyDeps = {}): Promise<DiskMaintApplyResult> {
  const roots = deps.roots ?? plan.roots ?? resolveMaintRoots();
  const rootsList = protectedRoots(roots);
  const readJobs = deps.readJobs ?? ((path: string) => readSource(path, DISK_MAX_JOBS_BYTES, true));
  let activity: Awaited<ReturnType<typeof worktreeActivity>> = null;
  let outcomes: Awaited<ReturnType<typeof worktreeOutcomes>> = null;
  const jobsToRecheck = new Set(plan.classes.flatMap(cls => cls.candidates.flatMap(
    candidate => candidate.action === 'worktree-remove' ? [basename(candidate.path)] : [],
  )));
  let refreshAt = 0;
  const refresh = async () => {
    if (Date.now() < refreshAt) return;
    [activity, outcomes] = await Promise.all([
      worktreeActivity(roots, deps),
      readJobs(join(roots.runsDir, 'metrics', 'jobs.jsonl')).then(jobs =>
        worktreeOutcomes(jobs, jobsToRecheck, roots, { ...deps, worktreePullCacheOnly: true })),
    ]);
    refreshAt = Date.now() + 5_000;
  };
  const classes: ApplyClassResult[] = [];
  for (const cls of plan.classes) {
    const results: ApplyItemResult[] = [];
    const item: ApplyClassResult = { id: cls.id, results, freedBytes: 0, failures: 0, refusals: 0 };
    if (!cls.enabled) { classes.push(item); continue; }
    for (const candidate of cls.candidates) {
      let eligible = true;
      if (candidate.action === 'worktree-remove') {
        try {
          await refresh();
          const name = basename(candidate.path);
          const fresh = outcomes?.get(name);
          eligible = fresh !== undefined && !fresh.hold && fresh.at === candidate.mtimeMs &&
            (!fresh.failed || (deps.now ?? Date.now()) - fresh.at >
              (deps.worktreeFailedAgeHours ?? DEFAULT_POLICY.worktreeFailedAgeHours) * 3_600_000) &&
            worktreeHold(roots, name, activity) === null &&
            !isKeptWorktree(candidate.path, await readKeptWorktrees()) &&
            await (deps.worktreeHasUnpushed ?? worktreeHasUnpushed)(candidate.path, fresh.prHead) === false;
          eligible &&= worktreeHold(roots, name, activity) === null;
        } catch { eligible = false; }
      } else if (cls.id === 'build-outputs') {
        try {
          await refresh();
          const job = buildOutputJob(candidate.path, roots);
          eligible = job !== null && worktreeHold(roots, job, activity) === null;
        } catch { eligible = false; }
      } else if (cls.id === 'job-artifacts') {
        const job = artifactJobName(basename(candidate.path));
        try {
          const jobs = await readJobs(join(roots.runsDir, 'metrics', 'jobs.jsonl'));
          eligible = !!job && candidate.action === 'delete-file' && candidate.path === join(roots.runsDir, basename(candidate.path)) &&
            jobs.state === 'healthy' && completedArtifactJobs(jobs.text).has(job) && artifactJobInactive(roots, job);
        } catch { eligible = false; }
      }
      const result: ApplyItemResult = eligible ? await applyOne(candidate, roots, rootsList, deps, cls.id) :
        { path: candidate.path, action: candidate.action, status: 'refused', freedBytes: 0, detail: 'job activity or completion unverified' };
      results.push(result);
      item.freedBytes += result.freedBytes;
      if (result.status === 'failed') item.failures++;
      else if (result.status === 'refused') item.refusals++;
    }
    classes.push(item);
  }
  const freeBytes = await probeFreeBytes(roots.runsDir, deps.freeBytes);
  const freeGb = freeBytes === null ? null : bytesToGb(freeBytes);
  return {
    schema: 'disk-maint-apply.v1',
    generatedAt: new Date(deps.now ?? Date.now()).toISOString(),
    freeGb,
    classes,
    totals: {
      freedBytes: classes.reduce((s, c) => s + c.freedBytes, 0),
      failures: classes.reduce((s, c) => s + c.failures, 0),
      refusals: classes.reduce((s, c) => s + c.refusals, 0),
      done: classes.reduce((s, c) => s + c.results.filter(r => r.status === 'done').length, 0),
    },
  };
}
