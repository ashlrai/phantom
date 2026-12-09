/**
 * ready-inflight.ts — dispatchd's post-choose in-flight deferral for the
 * ready row's OWN job.
 *
 * After the shared work market chooses a lane and before the omlx,
 * pacing, codex-local, worktree, launch-hold, parked, freshness, empty
 * gate, batch and precheck legs run, the launch fill re-checks admission
 * against state that moved during the pass
 * (contrib/mac/dispatchd.py):
 *
 *   if (len(launched) >= GATE["claim_limit"] or s.get("held") or lane in hold
 *           or running[lane] >= tgt(lane) or sum(running.values()) >= GCAP
 *           or j in alive or j in reaping or j in publishing):
 *       rest.append(line); seen.add(j); continue
 *
 * The held/cap/global legs are the same verdicts the market view and the
 * fleet-stop fold already carry; the per-job leg — the row's own job
 * still in `alive`, `reaping` or `publishing` — is what this reader
 * models. A job reaches `alive` through dispatchd's process scan, the
 * queue/run/*.dispatched launch-grace marks (120 s), the lsof cwd probe
 * and the worktree-account extension that retains every .base job still
 * lacking completion evidence; `reaping` is exactly the queue/run/*.reaping
 * basenames; `publishing` is a publish.sh/reap-one.sh/postrun_pr.py
 * process whose job still has a .base record.
 *
 * The replay approximates the union from runs-root evidence only:
 *
 *   - queue/run/*.reaping basenames — dispatchd's `reaping` set verbatim;
 *   - queue/run/*.dispatched basenames — dispatchd's launch-grace leg;
 *     marks are consumed each dispatchd tick so a surviving mark is
 *     inside the grace window (the listing carries no mtimes, the same
 *     bound readReadyTargetInflight applies);
 *   - runs-root *.base basenames — the worktree-account leg's candidate
 *     set. dispatchd retains a .base job only while it lacks completion
 *     evidence (no current-attempt publish, not merged, not
 *     reaping/publishing, fresh artifacts or no local .log); the replay
 *     keeps the publish-receipt leg — a .publish file whose last RESULT
 *     line exists is completed publish evidence and drops the job — and
 *     leaves the merge fold and artifact-freshness legs unmodelled, the
 *     same lower-bound-on-liveness caveat every sibling gate carries: a
 *     stale .base the reaper has not collected can keep a finished job
 *     in the set, and a job alive only through the ps/lsof legs stays
 *     invisible.
 *
 * `readReadyInflight` returns job id -> `job_in_flight` with only deferred
 * jobs present — undefined without ready text, and also when ready rows
 * exist but NEITHER listing is observable (both runs-root and queue/run
 * unavailable), so the in-flight sets cannot be evaluated at all. With
 * no surviving candidate the verdict set is an empty map: modelled and
 * clean, never unmodelled.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { publishResultLine } from './ready-dead.js';
import { reapingJobIds } from './ready-recovery-wait.js';
import { baseJobIds, dispatchedJobIds } from './ready-target-inflight.js';
import { parseReadyMarketRows } from './unfed-market.js';

/** The reason code the market replay records for the own-job deferral. */
export const JOB_IN_FLIGHT = 'job_in_flight';

const PUBLISH_MAX_BYTES = 256 * 1024;

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyInflightIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyInflightOptions {
  io?: ReadyInflightIo;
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
 * Own-job in-flight deferral verdicts for the ready rows the market
 * replay can see: job id -> `job_in_flight`, with only deferred jobs
 * present. `rootEntries` is the runs-root listing the `.base` leg reads
 * and `runEntries` the queue/run listing the `.dispatched`/`.reaping`
 * legs read (either null when unlistable — that leg then contributes
 * nothing). dispatchd's `seen` dedup keeps each job's first valid row;
 * the verdict is per job, so later rows add nothing.
 */
export async function readReadyInflight(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  rootEntries: readonly string[] | null,
  runEntries: readonly string[] | null,
  options: ReadyInflightOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  if (firstRow.size === 0) return new Map();
  const bases = rootEntries === null ? null : baseJobIds(rootEntries);
  const runIds = runEntries === null ? null : dispatchedJobIds(runEntries);
  const reaping = runEntries === null ? null : reapingJobIds(runEntries);
  // With ready rows but no observable in-flight leg the sets cannot be
  // evaluated at all — unmodelled, never a fabricated all-clear.
  if (bases === null && runIds === null && reaping === null) return undefined;
  const inflight = new Set<string>();
  // `.reaping` markers and `.dispatched` grace marks are in-flight by
  // definition — dispatchd's check is raw set membership, and a relaunch's
  // grace mark must not be filtered by the previous attempt's publish
  // receipt (claim archives it to .publish.prev-*). Only `.base` records
  // pay the completion-evidence probe: dispatchd's worktree-account leg
  // retains a .base job only while it lacks a current-attempt publish —
  // a .publish receipt whose last RESULT line exists takes the job out of
  // `alive` (and out of `publishing`, whose process requires the record).
  // The merge fold and artifact-freshness legs stay unmodelled.
  for (const id of reaping ?? []) inflight.add(id);
  for (const id of runIds ?? []) inflight.add(id);
  const baseCandidates = [...(bases ?? [])].filter(id => !inflight.has(id) && firstRow.has(id));
  const waits = new Map<string, string>();
  for (const id of inflight) {
    if (firstRow.has(id)) waits.set(id, JOB_IN_FLIGHT);
  }
  await Promise.all(baseCandidates.map(async job => {
    const publish = await readText(join(root, `${job}.publish`), PUBLISH_MAX_BYTES);
    if (publishResultLine(publish ?? '') === null) waits.set(job, JOB_IN_FLIGHT);
  }));
  return waits;
}
