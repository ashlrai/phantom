/**
 * ready-recovery-wait.ts — dispatchd's parent-active deferral.
 *
 * Right after the claude-recovery drop and before ACTIVE_LAUNCHES, the
 * launch fill defers every ready row that is an undone `-CR1` recovery
 * child while its parent job is still active (contrib/mac/dispatchd.py):
 *
 *   parent = recovery_children.get(j)
 *   if j in recoveries or (parent and recoveries[parent]['done']): continue
 *   if parent and (parent in alive | reaping | publishing | ACTIVE_LAUNCHES
 *                  or os.path.isdir(WTROOT + '/' + parent)):
 *       rest.append(line); seen.add(j); continue
 *
 * A recovery child is requeued every tick (`requeue.extend` re-adds every
 * non-done entry), so while its parent still holds a live attempt, a reap
 * marker, a publish process or a finished worktree the child waits on
 * every tick — `phm fleet unfed`/`supply`/`lane-starve`/`launchable` must
 * not count it as feedable or launchable supply.
 *
 * The parent's activity union has five legs; the replay models the three
 * observable from runs-root state and the dispatchd host's checkout:
 *
 *   - `reaping`: queue/run/*.reaping basenames — the same glob dispatchd
 *     folds, read from the caller's queue/run listing like the .batched
 *     leg of readReadyDeadJobs;
 *   - `ACTIVE_LAUNCHES`: the jobs-ledger fold every consumer already
 *     computes (activeLaunchJobs);
 *   - `os.path.isdir(WTROOT/<parent>)`: the finished-worktree probe,
 *     host-gated exactly like readReadyWorktrees — evaluated only where
 *     ~/Projects/ashlrai exists.
 *
 * The remaining two legs — `alive` and `publishing` — come from
 * dispatchd's `ps` scan plus the `.dispatched` grace files and the `lsof`
 * cwd probe; none of that process state is published to the runs root
 * (queue/process-snapshot.json records only known/reason), so a parent
 * active solely through them stays unmodelled. The verdict is therefore
 * a lower bound on dispatchd's wait set, never a guessed one: a child
 * whose parent matches no modelled leg reads clean even though an
 * unobserved ps leg could still hold it — the same caveat the sibling
 * ledger folds carry.
 *
 * `readReadyRecoveryWaits` returns the child job ids that defer —
 * undefined without ready text, and also when undone recovery children
 * exist but NONE of the three legs is observable on this host (the gate
 * cannot be evaluated at all, so it stays unmodelled rather than
 * reporting a fabricated all-clear). An absent or malformed
 * claude-recoveries.json yields no children — dispatchd reads a missing
 * file as {} and a malformed one never survives its own json.loads — so
 * the gate is inert and the result is an empty set, not undefined.
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';
import { recoveryRelations } from './ready-dead.js';

/** The reason code the market replay records for a parent-active deferral. */
export const PARENT_ACTIVE = 'parent_active';

const REAPING_SUFFIX = '.reaping';
const CLAUDE_RECOVERIES_MAX_BYTES = 1024 * 1024;

/** Job ids owning a `.reaping` marker in a queue/run listing; other entries are ignored. */
export function reapingJobIds(entryNames: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const name of entryNames) {
    if (name.endsWith(REAPING_SUFFIX)) {
      const id = name.slice(0, name.length - REAPING_SUFFIX.length);
      if (id.length > 0) ids.add(id);
    }
  }
  return ids;
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyRecoveryWaitIo {
  /** Directory probe matching os.path.isdir — false on any error. */
  isDirectory?: (path: string) => Promise<boolean>;
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyRecoveryWaitOptions {
  /** The home dispatchd's WTROOT expands to; defaults to os.homedir(). */
  home?: string;
  io?: ReadyRecoveryWaitIo;
}

async function probeIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Parent-active deferral verdicts for the ready rows the market replay
 * can see: the job ids of undone `-CR1` recovery children whose parent
 * is provably still active — in the queue/run `.reaping` set, in
 * ACTIVE_LAUNCHES, or holding a ~/Projects/ashlrai/wt/<parent> dir.
 * `runEntries` is the queue/run listing the reaping leg reads (null when
 * it cannot be listed — that leg then contributes nothing);
 * `activeAttempts` is the ACTIVE_LAUNCHES fold (null/undefined when the
 * jobs ledger could not be read — that leg contributes nothing). The
 * wt/<parent> leg is host-gated like readReadyWorktrees: only where
 * ~/Projects/ashlrai exists. Children whose recovery entry already reads
 * `done` never reach this gate in dispatchd — the claude-recovery drop
 * removes them first — so only undone children are candidates, matching
 * recoveryRelations' shared `done === true` semantics. dispatchd's
 * `seen` dedup keeps each job's first valid row; the verdict is per job,
 * so later rows add nothing.
 */
export async function readReadyRecoveryWaits(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  runEntries: readonly string[] | null,
  activeAttempts: ReadonlySet<string> | null | undefined,
  options: ReadyRecoveryWaitOptions = {},
): Promise<ReadonlySet<string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const isDirectory = options.io?.isDirectory ?? probeIsDirectory;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  const jobs = [...new Set(rows.map(row => row.id))];
  if (jobs.length === 0) return new Set();
  // queue/claude-recoveries.json is a runs-root read like the other gate
  // inputs: absent or malformed yields no children — dispatchd's own read
  // treats a missing file as {} — so the gate is inert, never guessed.
  const relations = recoveryRelations(
    await readText(join(root, 'queue', 'claude-recoveries.json'), CLAUDE_RECOVERIES_MAX_BYTES));
  const candidates = new Map<string, string>();
  for (const job of jobs) {
    const child = relations.children.get(job);
    // dispatchd's `parent and` guard requires a non-empty parent id; the
    // wt probe would otherwise resolve WTROOT itself as a directory.
    if (child !== undefined && !child.done && child.parent !== '') {
      candidates.set(job, child.parent);
    }
  }
  if (candidates.size === 0) return new Set();
  const reaping = runEntries === null ? null : reapingJobIds(runEntries);
  const launches = activeAttempts ?? null;
  const home = options.home ?? homedir();
  const projectsRoot = join(home, 'Projects', 'ashlrai');
  const wtRoot = await isDirectory(projectsRoot);
  // With undone children present but no observable leg the gate cannot be
  // evaluated at all — unmodelled, never a fabricated all-clear.
  if (reaping === null && launches === null && !wtRoot) return undefined;
  const parents = [...new Set(candidates.values())];
  const wtActive = new Set<string>();
  if (wtRoot) {
    await Promise.all(parents.map(async parent => {
      if (await isDirectory(join(projectsRoot, 'wt', parent))) wtActive.add(parent);
    }));
  }
  const waits = new Set<string>();
  for (const [child, parent] of candidates) {
    if (reaping?.has(parent) === true || launches?.has(parent) === true || wtActive.has(parent)) {
      waits.add(child);
    }
  }
  return waits;
}
