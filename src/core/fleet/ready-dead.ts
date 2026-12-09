/**
 * ready-dead.ts — dispatchd's pre-market dead-supply drops.
 *
 * Before the shared work market evaluates a ready.tsv row the dispatcher
 * removes rows that can never launch (contrib/mac/dispatchd.py launch
 * fill), in this order: the claude-recovery drop removes a job that owns a
 * `claude-recoveries.json` entry (`j in recoveries` — superseded by its
 * `-CR1` child) or a `-CR1` child whose recovery already finished
 * (`recoveries[parent]['done']`); `retired()` drops a job listed in
 * queue/RETIRED or named by a `- RETIRED ...` router-queue.md line, a
 * `RESULT PR` publish receipt drops the row as already done
 * (`SKIP_DONE`), a `RESULT EMPTY` receipt drops a `RQ-DRAIN-<repo>-<pr>-<sha>`
 * job the same way, and a `queue/run/<job>.batched` lease drops it as owned
 * by a running batch session (`SKIP_BATCHED`). The market replay keeps
 * those rows in `waiting` — restock can re-mint them — but they must never
 * count as feedable or launchable, exactly like the empty-gate and
 * disk-gate verdicts.
 *
 * Every leg reads runs-root files only, so the gate evaluates on any
 * host with a runs directory and degrades per leg when a file is absent:
 * a missing recoveries file, RETIRED list, publish receipt or run listing
 * simply yields no verdict for that cause, never a guessed drop. One
 * ordering subtlety is kept: dispatchd's retired() fails closed for the
 * whole tick — an unreadable router-queue.md holds EVERY row at the
 * retired check before the RESULT or .batched legs can run — while the
 * claude-recovery drop precedes it, so `readReadyDeadJobs` returns the
 * recovery verdicts alone, not partial others, when the queue text is
 * absent. `readReadyDeadJobs` returns job id -> reason code with
 * dispatchd's first-match precedence (`recovery_superseded`/
 * `recovery_done` before `retired` before `result_pr` before
 * `result_empty` before `batch_leased`); `undefined` only when there is
 * no ready text to enumerate.
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';

/** The reason codes the dead-supply fold records, in dispatchd's check order. */
export const DEAD_SUPPLY_RECOVERY_PARENT = 'recovery_superseded';
export const DEAD_SUPPLY_RECOVERY_DONE = 'recovery_done';
export const DEAD_SUPPLY_RETIRED = 'retired';
export const DEAD_SUPPLY_RESULT_PR = 'result_pr';
export const DEAD_SUPPLY_RESULT_EMPTY = 'result_empty';
export const DEAD_SUPPLY_BATCH_LEASED = 'batch_leased';

const BATCHED_SUFFIX = '.batched';
const PUBLISH_MAX_BYTES = 256 * 1024;
const RETIRED_MAX_BYTES = 1024 * 1024;
const CLAUDE_RECOVERIES_MAX_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
};

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Job ids owning a `.batched` lease in a queue/run listing; other entries are ignored. */
export function batchedJobIds(entryNames: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const name of entryNames) {
    if (name.endsWith(BATCHED_SUFFIX)) {
      const id = name.slice(0, name.length - BATCHED_SUFFIX.length);
      if (id.length > 0) ids.add(id);
    }
  }
  return ids;
}

/**
 * dispatchd's `result()`: the job's publish receipt decides by its LAST
 * RESULT line — earlier RESULT lines are superseded. dispatchd reads the
 * whole receipt; the caller bounds the read, and an over-bound or
 * unreadable receipt yields no verdict — the row keeps scoring exactly
 * like before, never a guessed drop.
 */
export function publishResultLine(text: string): string | null {
  let last: string | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.startsWith('RESULT')) last = line;
  }
  return last;
}

/**
 * dispatchd's `result()` + `SKIP_DONE` leg: `startswith("RESULT PR")` drops
 * the ready row. Prefix semantics are deliberate — "RESULT PRX" drops too,
 * exactly like dispatchd.
 */
export function publishResultPr(text: string): boolean {
  return publishResultLine(text)?.startsWith('RESULT PR') ?? false;
}

/**
 * dispatchd's `drain_target()`: only the refix producer's exact id —
 * `RQ-DRAIN-<repo>-<pr>-<sha7>`, optionally `-CR1` — identifies a PR drain
 * job; every other id returns no target. `repo` is the caller's repo cell
 * (a ready row's raw f[1], or an in-flight job's `_job_repo`); an empty
 * cell yields no target like dispatchd's `if repo` guard. Returns the PR
 * number digits exactly as dispatchd's capture group spells them.
 */
export function drainTargetPr(job: string, repo: string | null | undefined): string | null {
  if (!repo) return null;
  const base = job.endsWith('-CR1') ? job.slice(0, -'-CR1'.length) : job;
  const match = new RegExp(`^RQ-DRAIN-${escapeRe(repo)}-([1-9][0-9]*)-[0-9a-fA-F]{7}$`).exec(base);
  return match === null ? null : match[1]!;
}

/**
 * Boolean form of `drainTargetPr` for the RESULT EMPTY dead-supply leg,
 * whose check is `target and res.startswith("RESULT EMPTY")`.
 */
export function drainTargetRepo(job: string, repo: string | null | undefined): boolean {
  return drainTargetPr(job, repo) !== null;
}

/**
 * The job ids dispatchd's `retired()` drops among `jobIds`: members of the
 * queue/RETIRED whitespace list plus jobs named by a `- RETIRED ...`
 * router-queue.md line — the same `^- RETIRED (?:\S+ )*?<job>[ \[(]`
 * pattern dispatchd searches, evaluated only against RETIRED lines (every
 * other line fails the anchor anyway). The router-queue leg is fail-closed
 * in dispatchd — an unreadable queue holds every row rather than dropping
 * it — so a null queue yields no verdicts at all, matching the
 * hold-everything tick. Recovery children whose PARENT (not the row's own
 * id) is retired are out of scope here: dispatchd checks `retired(parent
 * or j) or retired(j)`, and the parent leg stays unmodelled, so those rows
 * keep scoring like before rather than being guessed dead.
 */
export function retiredJobIds(
  routerQueue: string | null | undefined,
  retiredList: string | null | undefined,
  jobIds: readonly string[],
): Set<string> {
  const out = new Set<string>();
  if (routerQueue === null || routerQueue === undefined) return out;
  const listed = new Set((retiredList ?? '').split(/\s+/).filter(id => id.length > 0));
  const retiredText = routerQueue.split('\n')
    .filter(line => line.startsWith('- RETIRED ')).join('\n');
  for (const job of jobIds) {
    if (listed.has(job)) {
      out.add(job);
      continue;
    }
    if (retiredText.length > 0
        && new RegExp(`^- RETIRED (?:\\S+ )*?${escapeRe(job)}[ \\[(]`, 'm').test(retiredText)) {
      out.add(job);
    }
  }
  return out;
}

/**
 * dispatchd's claude-recovery relations, folded from queue/claude-recoveries.json
 * (`{parent: {job: child, done, ...}}`, the same file dispatchd builds
 * `recovery_children` = {child: parent} and `j in recoveries` from): the set of
 * parent job ids that own a recovery entry, and each recovery child's parent id
 * with its `done` flag. An absent or malformed file yields empty relations —
 * dispatchd's `json.loads(rd(path)) if os.path.exists(path) else {}` reads a
 * missing file as no recoveries, and a malformed one is treated the same way
 * here rather than guessed.
 */
export interface RecoveryRelations {
  /** Job ids that are recovery parents — dispatchd's `j in recoveries` keys. */
  parents: ReadonlySet<string>;
  /** Recovery child job id -> its parent job id and `done` flag. */
  children: ReadonlyMap<string, { parent: string; done: boolean }>;
}

export function recoveryRelations(text: string | null | undefined): RecoveryRelations {
  const parents = new Set<string>();
  const children = new Map<string, { parent: string; done: boolean }>();
  const raw = parseJson(text ?? null);
  if (!isRecord(raw)) return { parents, children };
  for (const [parent, entry] of Object.entries(raw)) {
    parents.add(parent);
    if (isRecord(entry) && typeof entry.job === 'string') {
      children.set(entry.job, { parent, done: entry.done === true });
    }
  }
  return { parents, children };
}

/**
 * dispatchd's pre-market claude-recovery drop (contrib/mac/dispatchd.py launch
 * fill): `parent = recovery_children.get(j)` then `j in recoveries or
 * (parent and recoveries[parent]['done'])` removes the row before ACTIVE_LAUNCHES,
 * retired() and every later gate — a job that owns a recovery entry is superseded
 * by its `-CR1` child, and a recovery child whose attempt already finished is
 * stale. Returns the dead-supply code, or null when the row is not a recovery
 * drop. The sibling parent-active deferral (`parent in alive | reaping |
 * publishing | ACTIVE_LAUNCHES or wt/<parent>` exists) is a `rest.append`
 * wait, not a drop — readReadyRecoveryWaits models its runs-root and host
 * legs as the `parent_active` verdict.
 */
export function recoveryDeadCode(job: string, relations: RecoveryRelations): string | null {
  if (relations.parents.has(job)) return DEAD_SUPPLY_RECOVERY_PARENT;
  const child = relations.children.get(job);
  if (child !== undefined && child.done) return DEAD_SUPPLY_RECOVERY_DONE;
  return null;
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyDeadIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
}

export interface ReadyDeadReadOptions {
  io?: ReadyDeadIo;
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
 * Dead-supply verdicts for the ready rows the market replay can see:
 * job id -> `recovery_superseded` | `recovery_done` | `retired` |
 * `result_pr` | `result_empty` | `batch_leased`, with only dropped jobs
 * present. `runEntries` is the queue/run listing the `.batched` leg reads
 * (null when it cannot be listed — that leg then contributes nothing).
 * Returns `undefined` only without ready text. dispatchd's retired()
 * fails closed for the whole tick — an unreadable router-queue.md holds
 * every row before the RESULT/.batched legs — but the claude-recovery
 * drop precedes that check, so a null queue yields only the recovery
 * verdicts rather than an empty map, and every other absent input
 * degrades only its own leg, never a guessed drop.
 */
export async function readReadyDeadJobs(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  runEntries: readonly string[] | null,
  options: ReadyDeadReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedup keeps each job's first valid row — the repo
  // cell the drain_target leg reads comes from that same row.
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  const jobs = [...firstRow.keys()];
  const dead = new Map<string, string>();
  if (jobs.length > 0) {
    // dispatchd's claude-recovery drop precedes ACTIVE_LAUNCHES, retired()
    // and every later gate — a recovery parent superseded by its -CR1 child
    // or a -CR1 child whose attempt already finished is dead supply on
    // every lane. queue/claude-recoveries.json is a runs-root read like the
    // rest, so it degrades only its own leg: absent or malformed yields no
    // verdicts, never a guessed drop.
    const relations = recoveryRelations(
      await readText(join(root, 'queue', 'claude-recoveries.json'), CLAUDE_RECOVERIES_MAX_BYTES));
    for (const job of jobs) {
      const code = recoveryDeadCode(job, relations);
      if (code !== null) dead.set(job, code);
    }
  }
  // dispatchd's retired() fails closed for the whole tick — an unreadable
  // router-queue.md holds every row at the retired check before the
  // RESULT/.batched legs run — so with no queue text only the recovery
  // verdicts (which precede it) survive, and every other absent input
  // degrades only its own leg, never a guessed drop.
  if (routerQueue === null || routerQueue === undefined) return dead;
  if (jobs.length === 0) return dead;
  // dispatchd checks retired() before the RESULT and .batched legs, so
  // the first applicable cause is the one recorded — later legs are not
  // even probed for a job an earlier gate already dropped.
  const retired = retiredJobIds(
    routerQueue,
    await readText(join(root, 'queue', 'RETIRED'), RETIRED_MAX_BYTES),
    jobs,
  );
  for (const job of jobs) {
    if (!dead.has(job) && retired.has(job)) dead.set(job, DEAD_SUPPLY_RETIRED);
  }
  const survivors = jobs.filter(job => !dead.has(job));
  const publishes = await Promise.all(survivors.map(async job =>
    [job, await readText(join(root, `${job}.publish`), PUBLISH_MAX_BYTES)] as const));
  for (const [job, text] of publishes) {
    const res = publishResultLine(text ?? '');
    if (res === null) continue;
    if (res.startsWith('RESULT PR')) {
      dead.set(job, DEAD_SUPPLY_RESULT_PR);
    } else if (res.startsWith('RESULT EMPTY') && drainTargetRepo(job, firstRow.get(job)!.repoCell)) {
      dead.set(job, DEAD_SUPPLY_RESULT_EMPTY);
    }
  }
  const batched = batchedJobIds(runEntries ?? []);
  for (const job of jobs) {
    if (!dead.has(job) && batched.has(job)) dead.set(job, DEAD_SUPPLY_BATCH_LEASED);
  }
  return dead;
}
