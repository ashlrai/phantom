/**
 * ready-target-inflight.ts — dispatchd's fix_main/drain same-target
 * in-flight exclusions.
 *
 * After the dead-supply drops and the disk reuse-only mark but before the
 * shared work market chooses a lane, the launch fill defers a ready row
 * whose target a still-running sibling already holds
 * (contrib/mac/dispatchd.py):
 *
 *   fix_main_repos = {_job_repo(j) for j in alive if j is RQ-FIX-MAIN-*
 *                    and _rc(j) is None and not result(j)}
 *   drain_targets  = {drain_target(j, _job_repo(j)) for j in alive
 *                    if _rc(j) is None and not result(j)} - {None}
 *   ...
 *   if j.startswith("RQ-FIX-MAIN-") and repo in fix_main_repos: rest.append
 *   if target and target in drain_targets:              rest.append
 *
 * `alive` is dispatchd's per-tick process set — the ps cmdline scan, the
 * lsof cwd probe, the queue/run/*.dispatched launch-grace marks younger
 * than GRACE (120 s), minus .reaping and publishing jobs — extended by the
 * worktree-account and reap passes, which add every .base job that still
 * lacks completion evidence (no current-attempt publish, not merged, not
 * reaping/publishing, and either fresh artifacts or no local .log), and
 * mutated at launch so a same-tick sibling also defers. ACTIVE_LAUNCHES
 * is deliberately NOT a member source: dispatchd builds both sets from
 * `alive` alone, so a claimed-but-not-yet-launched sibling does not hold
 * the target until its grace mark, worktree record or process appears.
 *
 * The replay approximates `alive` from runs-root evidence only:
 *
 *   - queue/run/*.dispatched basenames — dispatchd's own launch-grace leg;
 *     the 120 s age bound needs per-file mtimes the listing does not
 *     carry, so every surviving mark counts (marks are consumed each
 *     dispatchd tick, which bounds the over-count);
 *   - runs-root *.base basenames — every job holding a worktree record.
 *     dispatchd's retain legs apply tighter conditions (recent artifact
 *     mtime or absent .log, no merged attempt, not publishing) that need
 *     per-file stats and the jobs-ledger merge fold; the replay keeps the
 *     record itself as evidence and lets the .rc/RESULT filters below do
 *     the completion work, so a stale .base for an already-finished job
 *     still drops out while a crashed one stays conservatively held;
 *
 * and subtracts queue/run/*.reaping basenames like dispatchd's
 * `alive -= reaping`. The ps/lsof process legs, the publishing set and
 * the merged-attempt fold stay unmodelled — the same lower-bound-on-
 * liveness caveat every sibling gate carries, here in both directions:
 * the wait sets can miss a job only its process proves and can keep a
 * released one whose .base the reaper has not collected yet.
 *
 * dispatchd then requires `_rc(j) is None` (no queue/run/<job>.rc exit
 * status — a finished job awaiting reap is not in flight) and
 * `not result(j)` (no RESULT line in the job's .publish receipt). Both
 * read per candidate exactly like dispatchd's rd(): an absent or
 * unreadable file yields the same empty verdict — no rc, no result —
 * never a guessed exclusion. `_job_repo` reads queue/run/<job>.line's
 * repo cell first and falls back to the `.base` record's repo field.
 *
 * `readReadyTargetInflight` returns job id -> `fix_main_in_flight` |
 * `drain_in_flight` with only deferred jobs present — undefined without
 * ready text, and also when fix/drain ready rows exist but NEITHER
 * in-flight leg is observable (both listings unavailable), so the wait
 * sets cannot be evaluated at all. With no fix/drain row ready, or no
 * surviving candidate, the verdict set is an empty map: modelled and
 * clean, never unmodelled.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { drainTargetPr, publishResultLine } from './ready-dead.js';
import { reapingJobIds } from './ready-recovery-wait.js';
import { parseReadyMarketRows } from './unfed-market.js';

/** The reason codes the market replay records for the two deferrals. */
export const FIX_MAIN_IN_FLIGHT = 'fix_main_in_flight';
export const DRAIN_IN_FLIGHT = 'drain_in_flight';

const BASE_SUFFIX = '.base';
const DISPATCHED_SUFFIX = '.dispatched';
const PUBLISH_MAX_BYTES = 256 * 1024;
const RUN_FILE_MAX_BYTES = 64 * 1024;

/** dispatchd's `_rc`: the queue/run/<job>.rc exit status — a valid integer
 * means the agent exited; missing, empty or garbage reads None like
 * dispatchd's rd()+fullmatch. */
function rcIsValue(text: string | null): boolean {
  return text !== null && /^-?[0-9]{1,6}$/.test(text.trim());
}

/** Job ids owning a `.base` worktree record in a runs-root listing;
 * other entries — `.base.meta`, `.publish`, logs — are ignored. */
export function baseJobIds(entryNames: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const name of entryNames) {
    if (name.endsWith(BASE_SUFFIX)) {
      const id = name.slice(0, name.length - BASE_SUFFIX.length);
      if (id.length > 0) ids.add(id);
    }
  }
  return ids;
}

/** Job ids owning a `.dispatched` launch-grace mark in a queue/run
 * listing; other entries are ignored. */
export function dispatchedJobIds(entryNames: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const name of entryNames) {
    if (name.endsWith(DISPATCHED_SUFFIX)) {
      const id = name.slice(0, name.length - DISPATCHED_SUFFIX.length);
      if (id.length > 0) ids.add(id);
    }
  }
  return ids;
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyTargetInflightIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyTargetInflightOptions {
  io?: ReadyTargetInflightIo;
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
 * dispatchd's `_job_repo`: the job's queue/run/<job>.line repo cell first,
 * the `.base` record's repo field as fallback, "" when neither yields one.
 * The .line read mirrors rd().strip().split("\t") — a missing or short
 * file falls through to .base, whose whitespace-split record needs four
 * fields before its repo cell counts, exactly like dispatchd's base().
 */
async function jobRepo(
  job: string,
  root: string,
  readText: (path: string, maxBytes: number) => Promise<string | null>,
): Promise<string> {
  const line = await readText(join(root, 'queue', 'run', `${job}.line`), RUN_FILE_MAX_BYTES);
  if (line !== null) {
    const fields = line.trim().split('\t');
    if (fields.length >= 2 && fields[1] !== '') return fields[1]!;
  }
  const base = await readText(join(root, `${job}${BASE_SUFFIX}`), RUN_FILE_MAX_BYTES);
  if (base !== null) {
    const fields = base.trim().split(/\s+/).filter(part => part.length > 0);
    if (fields.length >= 4) return fields[1]!;
  }
  return '';
}

/**
 * Same-target in-flight deferral verdicts for the ready rows the market
 * replay can see: job id -> `fix_main_in_flight` | `drain_in_flight`,
 * with only deferred jobs present. `rootEntries` is the runs-root listing
 * the `.base` leg reads and `runEntries` the queue/run listing the
 * `.dispatched`/`.reaping` legs read (either null when unlistable — that
 * leg then contributes nothing). dispatchd's `seen` dedup keeps each
 * job's first valid row; the verdict is per job, so later rows add
 * nothing.
 */
export async function readReadyTargetInflight(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  rootEntries: readonly string[] | null,
  runEntries: readonly string[] | null,
  options: ReadyTargetInflightOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  const isTargetJob = (id: string): boolean =>
    id.startsWith('RQ-FIX-MAIN-') || id.startsWith('RQ-DRAIN-');
  // The gate can only defer fix-main and drain rows; with none ready the
  // verdict set is trivially empty and no in-flight probing is owed.
  if (![...firstRow.keys()].some(isTargetJob)) return new Map();
  const bases = rootEntries === null ? null : baseJobIds(rootEntries);
  const runIds = runEntries === null ? null : dispatchedJobIds(runEntries);
  const reaping = runEntries === null ? null : reapingJobIds(runEntries);
  // With target rows ready but no observable in-flight leg the wait sets
  // cannot be evaluated at all — unmodelled, never a fabricated all-clear.
  if (bases === null && runIds === null) return undefined;
  const inflight = new Set<string>();
  for (const id of bases ?? []) inflight.add(id);
  for (const id of runIds ?? []) inflight.add(id);
  for (const id of reaping ?? []) inflight.delete(id);
  const candidates = [...inflight].filter(isTargetJob);
  if (candidates.length === 0) return new Map();
  const fixMainRepos = new Set<string>();
  const drainTargets = new Set<string>();
  await Promise.all(candidates.map(async job => {
    // `_rc(j) is None and not result(j)`: an exit status or any RESULT
    // publish line takes the job out of the in-flight sets.
    const rc = await readText(join(root, 'queue', 'run', `${job}.rc`), RUN_FILE_MAX_BYTES);
    if (rcIsValue(rc)) return;
    const publish = await readText(join(root, `${job}.publish`), PUBLISH_MAX_BYTES);
    if (publishResultLine(publish ?? '') !== null) return;
    const repo = await jobRepo(job, root, readText);
    if (job.startsWith('RQ-FIX-MAIN-')) {
      fixMainRepos.add(repo);
    } else {
      const pr = drainTargetPr(job, repo);
      if (pr !== null) drainTargets.add(`${repo}\t${pr}`);
    }
  }));
  const waits = new Map<string, string>();
  for (const [job, row] of firstRow) {
    if (job.startsWith('RQ-FIX-MAIN-') && fixMainRepos.has(row.repoCell)) {
      waits.set(job, FIX_MAIN_IN_FLIGHT);
    } else {
      const pr = drainTargetPr(job, row.repoCell);
      if (pr !== null && drainTargets.has(`${row.repoCell}\t${pr}`)) {
        waits.set(job, DRAIN_IN_FLIGHT);
      }
    }
  }
  return waits;
}
