/**
 * ready-worktree.ts — dispatchd's finished-worktree deferral.
 *
 * After the shared work market chooses a lane and the pacing and
 * codex-local gates admit the row, the launch fill checks the job's
 * worktree before launch_hold, the parked/repair-freshness checks and the
 * empty gate (contrib/mac/dispatchd.py): a ready row whose
 * ~/Projects/ashlrai/wt/<job> directory still exists defers every tick —
 * "finished worktree awaiting reap: never double up" — unless the job is
 * exempt. Two exemptions apply: queue/keep.txt names jobs kept for the
 * supervisor (a one-shot pass consumed at launch), and a publish receipt
 * whose last RESULT line is neither RESULT PR nor RESULT EMPTY —
 * PUBLISH-ABORT, FAIL and friends mark work the supervisor still owns,
 * while PR/EMPTY receipts and no receipt at all stay deferred.
 *
 * The mark lives on the dispatchd host's filesystem, so the read is
 * host-gated exactly like readReadyAdmission: without ~/Projects/ashlrai
 * the wt/ probes are unobservable and the function returns undefined,
 * which every consumer reads as unmodelled. keep.txt and the .publish
 * receipts are runs-root reads and degrade per leg like dispatchd's rd() —
 * an unreadable keep list reads as empty and a missing receipt reads as
 * no RESULT line, never as a guessed exemption.
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';
import { publishResultLine } from './ready-dead.js';

/** The reason code the market replay records for a finished-worktree deferral. */
export const WORKTREE_PENDING_REAP = 'worktree_pending_reap';

const KEEP_MAX_BYTES = 64 * 1024;
const PUBLISH_MAX_BYTES = 256 * 1024;

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyWorktreeIo {
  /** Directory probe matching os.path.isdir — false on any error. */
  isDirectory?: (path: string) => Promise<boolean>;
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyWorktreeOptions {
  /** The home dispatchd's H expands to; defaults to os.homedir(). */
  home?: string;
  io?: ReadyWorktreeIo;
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
 * Finished-worktree verdicts for the ready rows the market replay can
 * see: job id -> `worktree_pending_reap`, with only deferred jobs
 * present. Returns undefined when the gate cannot be evaluated on this
 * host — no ready text, or no ~/Projects/ashlrai checkout root (the wt/
 * marks are dispatchd-host state like readReadyAdmission's probes) — and
 * an empty map when the host is right but no ready job carries the mark.
 * dispatchd's `seen` dedup keeps each job's first valid row; the verdict
 * is per job, so later rows add nothing.
 */
export async function readReadyWorktrees(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  options: ReadyWorktreeOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const home = options.home ?? homedir();
  const isDirectory = options.io?.isDirectory ?? probeIsDirectory;
  const readText = options.io?.readText ?? probeReadText;
  const projectsRoot = join(home, 'Projects', 'ashlrai');
  if (!(await isDirectory(projectsRoot))) return undefined;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  const jobs = [...new Set(rows.map(row => row.id))];
  if (jobs.length === 0) return new Map();
  // queue/keep.txt is dispatchd's one-shot supervisor exemption, read once
  // per tick and consumed at launch. dispatchd's rd() yields "" on any
  // read failure, so an absent or unreadable list reads as empty — kept
  // jobs then defer like any other, exactly like the dispatcher.
  const keepText = await readText(join(root, 'queue', 'keep.txt'), KEEP_MAX_BYTES);
  const keep = new Set((keepText ?? '').split(/\s+/).filter(id => id.length > 0));
  const candidates = jobs.filter(job => !keep.has(job));
  const marked = await Promise.all(candidates.map(async job =>
    [job, await isDirectory(join(projectsRoot, 'wt', job))] as const));
  const worktrees = new Map<string, string>();
  await Promise.all(marked.filter(([, isDir]) => isDir).map(async ([job]) => {
    // dispatchd's result(): the receipt's LAST RESULT line decides. A
    // kept-for-supervisor receipt — any RESULT that is not RESULT PR or
    // RESULT EMPTY (PUBLISH-ABORT, FAIL, ...) — exempts the job; PR/EMPTY
    // receipts and no receipt defer, matching `res and not
    // res.startswith(("RESULT PR", "RESULT EMPTY"))`.
    const res = publishResultLine(await readText(join(root, `${job}.publish`), PUBLISH_MAX_BYTES) ?? '');
    if (res === null || res.startsWith('RESULT PR') || res.startsWith('RESULT EMPTY')) {
      worktrees.set(job, WORKTREE_PENDING_REAP);
    }
  }));
  return worktrees;
}
