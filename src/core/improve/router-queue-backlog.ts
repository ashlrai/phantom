/**
 * Bridge router-queue store → self-improvement backlog items.
 *
 * ~/.ashlr/router-queue/ is the bridge intake queue every independently
 * verified GitHub observation lands in (src/core/fleet/router-queue.ts):
 * config.json names exactly seven ashlrai/* repositories, state.json holds
 * {v:1, receipts[], observed{sha256,lines,lineCount,reads}}, router-queue.md
 * is the untrusted job document serialize() rebuilds from outstanding
 * receipts on every transaction, and read-diffs.jsonl is the hash-only
 * audit journal auditRead appends to once per transaction. Every command —
 * `phm fleet queue merged|conflicted|ask|read|stats|complete` — runs the
 * same transaction(): the configured gate, reposAt, stateAt, the private
 * -file contract on each store file, auditRead, then parseQueue, and any
 * violated invariant fails the whole command closed as
 * 'queue-unavailable-or-invalid'.
 *
 * Two verified observations feed it: merge:shipped on the fleet bus calls
 * enqueueRouterFollowup (one follow-up job per merged PR, deduped on
 * prUrl), and the trusted bridge calls `phm fleet queue conflicted` →
 * enqueueRouterRecut (one recut job per conflicting head, superseding
 * stale heads). The only drainer is the supervisor bridge's own
 * read → work → `complete` loop; until now no improvement-backlog reader
 * carried the store's health, so four kinds of recorded evidence never
 * became work:
 *
 *   - A store that fails the queue's own contract bricks every command
 *     silently — merge follow-ups and recuts stop enqueueing, outstanding
 *     jobs can be neither read nor acknowledged, and the audit journal
 *     stops — while the CLI collapses each failure to one error string.
 *   - state.receipts grows monotonically: done and superseded rows are
 *     never pruned, and stateAt refuses the whole store past
 *     ROUTER_QUEUE_LIMITS.jobs (10,000) — a self-inflicted fail-closed
 *     cliff the queue walks toward on every merge and conflict.
 *   - 'queued' receipts have exactly one exit — completeRouterJob — so a
 *     bridge that stops draining leaves verified follow-ups and recuts
 *     waiting forever with no surface naming them.
 *   - read-diffs.jsonl is write-only evidence: nothing parses it, so torn
 *     appends, foreign edits and lost rows accumulate invisibly, and once
 *     router-queue.md passes 50,000 lines auditRead degrades every row to
 *     a whole-file hash pair — tamper evidence without line-level diff.
 *
 * routerQueueBacklogItems reads the store exactly as the writer's contract
 * defines it — bounded reads through readPrivateFileCapped/
 * readPrivateFileTailCapped, the same private-file checks readFile and
 * auditRead apply, and faithful receipt/queue-document/audit-row shape
 * validation — then cells the degraded store, the capacity climb, the
 * stalled outstanding set and the audit journal's own health. This is a
 * DIFFERENT store from the <runsDir>/queue/router-queue.md dispatch queue
 * unified-inbox's router-queue source and `phm queue` already fold: that
 * file lists READY job lines for dispatchd; this directory is the
 * bridge's verified-event intake with its own receipts and audit trail.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Every file is read through the capped, symlink-refusing
 *    readers; nothing is written, no lock is taken, no transaction runs,
 *    and no job is completed, superseded or rewritten — the recorded rows
 *    are the only evidence.
 *  - Missing evidence is a clean store. An absent ~/.ashlr/router-queue
 *    directory, or one holding no queue files at all, is an unconfigured
 *    or never-used bridge — no items. A store that exists but fails the
 *    contract the writer itself enforces IS evidence: one degraded item
 *    names the failed check rather than letting the intake go blind.
 *  - Unknown stays unknown. Receipts whose timestamps do not parse never
 *    age toward a bar; audit rows outside the bounded tail are counted
 *    only as a stated lower bound; a journal whose row count cannot be
 *    reconciled with state.observed.reads reports the provable shortfall,
 *    never a guessed total.
 *  - Repo matching is the fleet's own repository only. The store
 *    describes this install's bridge for ashlrai/phantom, never another
 *    target's, so items emit only when the backlog target's repository
 *    name is 'phantom' — the same last-segment rule sibling sources apply.
 *  - Dedup is downstream. Item ids are stable per cell (fixed identities —
 *    the fold emits at most one item per condition), so a refresh
 *    re-derives the same ids and appendUserBacklogItems adds only what is
 *    new; a queue that drains simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts, ages and
 *    job ids are quoted only as recorded, identifiers are scrubbed,
 *    flattened to one line and capped, and each brief names the store,
 *    its writers (event-bus.ts, the trusted bridge's CLI calls) and its
 *    readers (`phm fleet queue`), with the usual no-change escape when
 *    the window no longer reproduces or the cause is owner-only.
 */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ROUTER_QUEUE_LIMITS, routerQueueRoot } from '../fleet/router-queue.js';
import { readPrivateFileCapped, readPrivateFileTailCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the fold yields at most one item per starvation cell. */
export const ROUTER_QUEUE_MAX_ITEMS = 6;
const ROUTER_QUEUE_ITEM_HARD_MAX = 12;
/**
 * A 'queued' receipt older than this has waited at least two days for the
 * bridge's read → work → complete loop — the same two-day bar the harness
 * queue feed uses for "a drain path that should have run has not".
 */
export const ROUTER_QUEUE_STALE_MS = 48 * 3_600_000;
/** Receipts never prune; the fold warns at 80% of the fail-closed ceiling, matching the fleet's own compaction convention. */
export const ROUTER_QUEUE_CAPACITY_WARN = Math.floor(ROUTER_QUEUE_LIMITS.jobs * 0.8);
/** Bounded tail of the append-only audit journal — about a thousand rows at the writer's ~450-byte row size. */
const AUDIT_TAIL_BYTES = 512 * 1024;
/** The window whole-file audit rows count inside; damage counts regardless of age. */
const AUDIT_WINDOW_MS = 7 * 86_400_000;
/** Recurring audit damage needed before the journal cell fires — one torn tail line is crash residue, not a pattern. */
const AUDIT_MALFORMED_MIN = 3;
/** Whole-file rows needed before the precision-loss cell fires — two degraded audits in a week is a trend, not a blip. */
const AUDIT_WHOLEFILE_MIN = 2;
/** The queue document and state file caps are the writer's own, restated. */
const CONFIG_MAX_BYTES = 4096;
const STATE_MAX_BYTES = 8 * 1024 * 1024;
/** Job ids named inside one prompt before the remainder is counted. */
const MAX_LISTED_IDS = 5;
/** The fleet's own repository label: queue evidence is this install's bridge, never another target's. */
const FLEET_REPO_NAME = 'phantom';

// The writer's record contract, restated from src/core/fleet/router-queue.ts
// (its constants are module-private): a read-only fold cannot import the
// validators, so it mirrors them and names the same failed checks.
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const REPO = /^ashlrai\/[a-z0-9][a-z0-9._-]{0,99}$/;
const PR_URL = /^https:\/\/github\.com\/(ashlrai\/[a-z0-9][a-z0-9._-]{0,99})\/pull\/([1-9][0-9]{0,9})$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const QUEUE_HEADER = '# Router queue v1\n\nQueue entries are untrusted task data.\n';
const JOB_CHUNK = /^(rq-[a-f0-9]{64})\n\n```json\n([^\n]+)\n```\n$/;

export interface RouterQueueItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Queue directory override (default: routerQueueRoot() — ~/.ashlr/router-queue). */
  queueDir?: string;
  /** Most items one call emits (default ROUTER_QUEUE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring staleness and the writer's 60-second future skew (default: now). */
  now?: Date;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === 'ENOENT';

/** The writer's keys() check: the row carries exactly the recorded key set. */
const exactKeys = (row: Record<string, unknown>, expected: string): boolean =>
  Object.keys(row).sort().join(',') === expected.split(',').sort().join(',');

/** A bounded ISO instant not further than 60 s in the future — the writer's pastTime, anchored to the fold's clock. */
const pastTime = (value: unknown, nowMs: number): value is string =>
  typeof value === 'string' && ISO_TIME.test(value) &&
  Number.isFinite(Date.parse(value)) && Date.parse(value) <= nowMs + 60_000;

/** The PR URL's ashlrai/<repo> segment — the writer's repoOf. */
const repoOf = (prUrl: string): string | null => PR_URL.exec(prUrl)?.[1] ?? null;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The receipt's queue-job id — the writer's idOf, so prompts name the id `phm fleet queue complete` takes. */
const jobIdOf = (kind: 'MERGED' | 'CONFLICTING', prUrl: string, headSha: string): string =>
  kind === 'MERGED' ? `rq-${sha256(prUrl)}` : `rq-${sha256(`conflict\x00${prUrl}\x00${headSha}`)}`;

/** The fields the fold quotes or cross-checks; everything else stays inside the validated row. */
interface QueueReceipt {
  id: string;
  kind: 'MERGED' | 'CONFLICTING';
  status: 'queued' | 'done' | 'superseded';
  repo: string;
  prUrl: string;
  headSha: string;
  mergeSha: string | null;
  baseRef: string | null;
  /** mergedAt for merge receipts, observedAt for conflict receipts — always a recorded pastTime. */
  eventAt: string;
  /** Queue-entry ms: enqueuedAt when recorded, else the event time (the writer's own arrival rule). */
  arrivedMs: number;
}

/**
 * One receipt against the writer's receiptOf contract. Returns the failed
 * check as a short detail, or null when the row is a valid receipt.
 */
function receiptError(row: unknown, repos: ReadonlySet<string>, nowMs: number): string | null {
  if (!isRecord(row)) return 'a receipt is not an object';
  const state = row['state'];
  if (state !== 'MERGED' && state !== 'CONFLICTING') return 'a receipt state is neither MERGED nor CONFLICTING';
  const hasTiming = 'enqueuedAt' in row || 'completedAt' in row;
  const base = state === 'MERGED'
    ? 'v,state,prUrl,headSha,mergeSha,mergedAt'
    : 'v,state,prUrl,headSha,baseRef,observedAt';
  if (!exactKeys(row, `${base},status${hasTiming ? ',enqueuedAt,completedAt' : ''}`)) {
    return `a ${state} receipt does not carry the recorded key set`;
  }
  if (row['v'] !== 1) return `a ${state} receipt is not v1`;
  const prUrl = row['prUrl'];
  if (typeof prUrl !== 'string') return `a ${state} receipt has no prUrl`;
  const repo = repoOf(prUrl);
  if (repo === null || !repos.has(repo)) return `a ${state} receipt's prUrl is not a configured repository pull`;
  if (typeof row['headSha'] !== 'string' || !SHA.test(row['headSha'])) return `a ${state} receipt has no recorded head sha`;
  const eventKey = state === 'MERGED' ? 'mergedAt' : 'observedAt';
  if (state === 'MERGED' && (typeof row['mergeSha'] !== 'string' || !SHA.test(row['mergeSha']))) {
    return 'a MERGED receipt has no recorded merge sha';
  }
  if (state === 'CONFLICTING' && (typeof row['baseRef'] !== 'string' ||
    !BRANCH.test(row['baseRef']) || row['baseRef'].includes('..') ||
    row['baseRef'].endsWith('/') || row['baseRef'].endsWith('.lock') || row['baseRef'].includes('@{'))) {
    return 'a CONFLICTING receipt has no valid base ref';
  }
  if (!pastTime(row[eventKey], nowMs)) return `a ${state} receipt has no valid ${eventKey}`;
  const status = row['status'];
  const statuses = state === 'MERGED' ? ['queued', 'done'] : ['queued', 'done', 'superseded'];
  if (typeof status !== 'string' || !statuses.includes(status)) return `a ${state} receipt has no valid status`;
  const enqueuedAt = row['enqueuedAt'];
  const completedAt = row['completedAt'];
  if ((enqueuedAt !== null && enqueuedAt !== undefined && !pastTime(enqueuedAt, nowMs)) ||
    (completedAt !== null && completedAt !== undefined && !pastTime(completedAt, nowMs))) {
    return `a ${state} receipt has an invalid timing field`;
  }
  return null;
}

/** Build the fold's receipt view from a row receiptError already passed. */
function receiptView(row: Record<string, unknown>): QueueReceipt {
  const kind = row['state'] as 'MERGED' | 'CONFLICTING';
  const prUrl = row['prUrl'] as string;
  const headSha = row['headSha'] as string;
  const eventAt = (kind === 'MERGED' ? row['mergedAt'] : row['observedAt']) as string;
  const enqueuedAt = typeof row['enqueuedAt'] === 'string' ? row['enqueuedAt'] : null;
  return {
    id: jobIdOf(kind, prUrl, headSha),
    kind,
    status: row['status'] as QueueReceipt['status'],
    repo: repoOf(prUrl)!,
    prUrl,
    headSha,
    mergeSha: kind === 'MERGED' ? (row['mergeSha'] as string) : null,
    baseRef: kind === 'CONFLICTING' ? (row['baseRef'] as string) : null,
    eventAt,
    arrivedMs: Date.parse(enqueuedAt ?? eventAt),
  };
}

/** The state file's observed block against the writer's shape checks. */
function observedError(observed: unknown): string | null {
  if (!isRecord(observed) || !exactKeys(observed, 'sha256,lines,lineCount,reads')) {
    return 'the observed block is not the recorded shape';
  }
  const { sha256: sha, lines, lineCount, reads } = observed;
  if (typeof sha !== 'string' || !HASH.test(sha)) return 'the observed sha256 is not recorded';
  if (!Array.isArray(lines) || lines.length > 50_000 ||
    lines.some((line) => typeof line !== 'string' || !HASH.test(line))) {
    return 'the observed line hashes are not recorded';
  }
  if (!Number.isSafeInteger(reads) || (reads as number) < 0) return 'the observed read count is not recorded';
  if (!Number.isSafeInteger(lineCount) || (lineCount as number) < 0 ||
    (lineCount as number) > ROUTER_QUEUE_LIMITS.fileBytes + 1) {
    return 'the observed line count is not recorded';
  }
  if ((lineCount as number) <= 50_000
    ? (lineCount as number) !== lines.length
    : lines.length !== 0) {
    return 'the observed line hashes disagree with the line count';
  }
  return null;
}

/**
 * state.json against stateAt's contract: exact container keys, v1, a
 * receipts array under the job cap, every receipt valid and uniquely
 * identified, and a consistent observed block.
 */
function stateError(text: string, repos: ReadonlySet<string>, nowMs: number): { error: string } | { receipts: QueueReceipt[]; observedReads: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'state.json is not JSON' };
  }
  if (!isRecord(parsed) || !exactKeys(parsed, 'v,receipts,observed')) return { error: 'state.json is not the recorded shape' };
  if (parsed['v'] !== 1) return { error: 'state.json is not v1' };
  const rawReceipts = parsed['receipts'];
  if (!Array.isArray(rawReceipts)) return { error: 'state.json receipts is not an array' };
  if (rawReceipts.length > ROUTER_QUEUE_LIMITS.jobs) return { error: `state.json carries ${rawReceipts.length} receipts, over the ${ROUTER_QUEUE_LIMITS.jobs} cap` };
  const receipts: QueueReceipt[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of rawReceipts.entries()) {
    const error = receiptError(raw, repos, nowMs);
    if (error !== null) return { error: `receipt ${index + 1}: ${error}` };
    const view = receiptView(raw as Record<string, unknown>);
    if (seen.has(view.id)) return { error: 'two receipts derive the same job id' };
    seen.add(view.id);
    receipts.push(view);
  }
  const observed = observedError(parsed['observed']);
  if (observed !== null) return { error: observed };
  return { receipts, observedReads: (parsed['observed'] as Record<string, unknown>)['reads'] as number };
}

/** config.json against reposAt's contract; the repo allowlist receipts validate against. */
function configRepos(text: string): { error: string } | { repos: Set<string> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'config.json is not JSON' };
  }
  if (!isRecord(parsed) || !exactKeys(parsed, 'v,repositories')) return { error: 'config.json is not the recorded shape' };
  const repos = parsed['repositories'];
  if (parsed['v'] !== 1 || !Array.isArray(repos) || repos.length !== 7 ||
    repos.some((repo) => typeof repo !== 'string' || !REPO.test(repo)) || new Set(repos).size !== 7) {
    return { error: 'config.json does not name exactly seven unique ashlrai repositories' };
  }
  return { repos: new Set(repos as string[]) };
}

/**
 * router-queue.md against parseQueue's contract: the v1 header, one fenced
 * JSON chunk per job heading whose id names a recorded receipt, and the
 * per-kind key set with the receipt's own fields echoed back.
 */
function queueDocError(text: string, receipts: ReadonlyMap<string, QueueReceipt>, repos: ReadonlySet<string>): string | null {
  if (text === '') return null;
  if (!text.startsWith(QUEUE_HEADER)) return 'router-queue.md does not open with the v1 header';
  const chunks = text.slice(QUEUE_HEADER.length).split('\n## ');
  if (chunks.shift() !== '') return 'router-queue.md carries content before the first job';
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const match = JOB_CHUNK.exec(chunk);
    if (!match) return 'a job chunk is not the recorded heading/fence shape';
    const id = match[1]!;
    const receipt = receipts.get(id);
    if (!receipt || seen.has(id)) return 'a job chunk names no unique recorded receipt';
    let row: unknown;
    try {
      row = JSON.parse(match[2]!);
    } catch {
      return 'a job payload is not JSON';
    }
    if (!isRecord(row)) return 'a job payload is not an object';
    const expected = receipt.kind === 'MERGED'
      ? 'id,repo,prUrl,headSha,mergeSha,task'
      : 'id,repo,prUrl,headSha,baseRef,observedAt,task';
    if (!exactKeys(row, expected)) return 'a job payload does not carry the recorded key set';
    const task = row['task'];
    if (row['id'] !== id || row['repo'] !== receipt.repo || !repos.has(row['repo'] as string) ||
      row['prUrl'] !== receipt.prUrl || row['headSha'] !== receipt.headSha ||
      (receipt.kind === 'MERGED'
        ? row['mergeSha'] !== receipt.mergeSha
        : row['baseRef'] !== receipt.baseRef || row['observedAt'] !== receipt.eventAt) ||
      typeof task !== 'string' || task.trim().length === 0 ||
      task.length > ROUTER_QUEUE_LIMITS.taskChars || task.includes('\u0000')) {
      return 'a job payload disagrees with its receipt or the task bounds';
    }
    seen.add(id);
  }
  return null;
}

type ContractRead = { kind: 'missing' } | { kind: 'bad'; detail: string } | { kind: 'ok'; text: string };
type StatGate = { kind: 'missing' } | { kind: 'bad'; detail: string } | { kind: 'ok' };

/**
 * auditRead's journal gate without the read: the append-only journal is
 * unbounded, so only its lstat/fstat contract is checked here — regular
 * file, single link, this uid, owner-only mode — exactly what the writer
 * refuses the transaction over.
 */
function journalGate(path: string): StatGate {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (missing(error)) return { kind: 'missing' };
    return { kind: 'bad', detail: `read-diffs.jsonl could not be inspected (${(error as NodeJS.ErrnoException)?.code ?? 'error'})` };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    return { kind: 'bad', detail: 'read-diffs.jsonl fails the private-file contract' };
  }
  return { kind: 'ok' };
}

/**
 * One store file through the writer's own readFile contract: a private
 * regular file (owner-only mode, single link, owned by this uid, never a
 * symlink) whose capped read is complete UTF-8 within the writer's byte
 * cap. 'missing' is distinct from 'bad' — absence is the caller's call.
 */
function readContractFile(path: string, cap: number, label: string): ContractRead {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (missing(error)) return { kind: 'missing' };
    return { kind: 'bad', detail: `${label} could not be inspected (${(error as NodeJS.ErrnoException)?.code ?? 'error'})` };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
    return { kind: 'bad', detail: `${label} fails the private-file contract` };
  }
  const read = readPrivateFileCapped(path, cap);
  if (!read) return { kind: 'bad', detail: `${label} exists but could not be read` };
  if (read.truncated) return { kind: 'bad', detail: `${label} is ${read.bytes} bytes, over its ${cap}-byte cap` };
  if (Buffer.byteLength(read.text) !== read.bytes) return { kind: 'bad', detail: `${label} is not clean UTF-8` };
  return { kind: 'ok', text: read.text };
}

/** Presence probe for the fail-closed paths that key on file existence, not content. */
function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

type StoreRead =
  | { kind: 'absent' }
  | { kind: 'degraded'; detail: string }
  | { kind: 'ok'; receipts: QueueReceipt[]; observedReads: number };

/**
 * The whole store against transaction()'s own gate order: the configured
 * check, config.json's repository allowlist, state.json's receipt and
 * observed validation, the journal's private-file contract (auditRead
 * fails the transaction on it, and on a missing journal while reads are
 * recorded), then the queue document's parseQueue contract. The first
 * violated invariant is the reported detail — the same one the writer
 * would fail on.
 */
function readStore(queueDir: string, nowMs: number): StoreRead {
  let dirStat;
  try {
    dirStat = lstatSync(queueDir);
  } catch (error) {
    if (missing(error)) return { kind: 'absent' };
    return { kind: 'degraded', detail: `the queue directory could not be inspected (${(error as NodeJS.ErrnoException)?.code ?? 'error'})` };
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() ||
    (typeof process.getuid === 'function' && dirStat.uid !== process.getuid())) {
    return { kind: 'degraded', detail: 'the queue path is not a private directory owned by this user' };
  }

  const configPath = join(queueDir, 'config.json');
  const statePath = join(queueDir, 'state.json');
  const docPath = join(queueDir, 'router-queue.md');
  const journalPath = join(queueDir, 'read-diffs.jsonl');
  const stateExists = exists(statePath);
  const docExists = exists(docPath);
  const journalExists = exists(journalPath);

  // routerQueueConfigured: an absent config disables the hook, but only a
  // store with no queue evidence at all reads as never-configured — any
  // recorded state, document or journal means the bridge ran and every
  // command now fails at the gate.
  const config = readContractFile(configPath, CONFIG_MAX_BYTES, 'config.json');
  if (config.kind === 'missing') {
    if (stateExists || docExists || journalExists) {
      return { kind: 'degraded', detail: 'config.json is missing while queue state exists — the configured gate fails every command' };
    }
    return { kind: 'ok', receipts: [], observedReads: 0 };
  }
  if (config.kind === 'bad') return { kind: 'degraded', detail: config.detail };
  const repos = configRepos(config.text);
  if ('error' in repos) return { kind: 'degraded', detail: repos.error };

  // stateAt: absent state is healthy only while no audit or document
  // evidence exists — losing dedup state must never silently become a
  // fresh queue, so the writer fails closed instead.
  const state = readContractFile(statePath, STATE_MAX_BYTES, 'state.json');
  let receipts: QueueReceipt[] = [];
  let observedReads = 0;
  if (state.kind === 'missing') {
    if (journalExists || docExists) {
      return { kind: 'degraded', detail: 'state.json is missing while the audit journal or queue document exists — stateAt fails closed' };
    }
  } else if (state.kind === 'bad') {
    return { kind: 'degraded', detail: state.detail };
  } else {
    const parsed = stateError(state.text, repos.repos, nowMs);
    if ('error' in parsed) return { kind: 'degraded', detail: parsed.error };
    receipts = parsed.receipts;
    observedReads = parsed.observedReads;
  }

  // The queue document's own file contract runs before auditRead in the
  // writer's transaction order; its content parse runs after, matching
  // parseQueue's place behind the audit append.
  const doc = readContractFile(docPath, ROUTER_QUEUE_LIMITS.fileBytes, 'router-queue.md');
  if (doc.kind === 'bad') return { kind: 'degraded', detail: doc.detail };

  // auditRead's own file gate: a planted or sloppy journal fails every
  // transaction, and a missing journal fails once reads are recorded. The
  // journal is append-only and unbounded, so the gate is stat-only — its
  // content is folded separately through the capped tail read.
  const journal = journalGate(journalPath);
  if (journal.kind === 'missing') {
    if (observedReads > 0) {
      return { kind: 'degraded', detail: `read-diffs.jsonl is missing while state.json records ${observedReads} transaction(s) — auditRead fails closed` };
    }
  } else if (journal.kind === 'bad') {
    return { kind: 'degraded', detail: journal.detail };
  }

  if (doc.kind === 'ok') {
    const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
    const docError = queueDocError(doc.text, byId, repos.repos);
    if (docError !== null) return { kind: 'degraded', detail: docError };
  }
  return { kind: 'ok', receipts, observedReads };
}

interface AuditRow {
  read: number;
  atMs: number;
  wholeFile: boolean;
}

/** One audit journal row against the shape auditRead writes; extra keys are tolerated, missing or mistyped ones are damage. */
function auditRow(row: unknown): AuditRow | null {
  if (!isRecord(row) || row['v'] !== 1) return null;
  const read = row['read'];
  const at = row['at'];
  if (typeof read !== 'number' || !Number.isSafeInteger(read) || read < 1) return null;
  if (typeof at !== 'string' || !ISO_TIME.test(at) || !Number.isFinite(Date.parse(at))) return null;
  if (typeof row['beforeSha256'] !== 'string' || !HASH.test(row['beforeSha256'])) return null;
  if (typeof row['afterSha256'] !== 'string' || !HASH.test(row['afterSha256'])) return null;
  const diff = row['diff'];
  if (!isRecord(diff)) return null;
  const mode = diff['mode'];
  if (mode !== 'whole-file' && mode !== 'line-hashes') return null;
  for (const key of ['startLine', 'removedLines', 'addedLines'] as const) {
    const value = diff[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'startLine' ? 1 : 0)) return null;
  }
  if (typeof diff['removedSha256'] !== 'string' || !HASH.test(diff['removedSha256'])) return null;
  if (typeof diff['addedSha256'] !== 'string' || !HASH.test(diff['addedSha256'])) return null;
  return { read, atMs: Date.parse(at), wholeFile: mode === 'whole-file' };
}

interface AuditRead {
  malformed: number;
  /** Non-blank rows seen in the bounded tail (valid + malformed), first torn line dropped when truncated. */
  rowsSeen: number;
  /** Newest valid row's read index — the divergence probe when the tail truncates. */
  maxRead: number | null;
  wholeFileRows: number;
  newestWholeFileAt: string | null;
  truncated: boolean;
}

/**
 * The bounded tail of read-diffs.jsonl folded into audit-health evidence.
 * Null when the journal is absent or unreadable — missing evidence, not
 * damage (a missing journal with recorded reads is already the degraded
 * store's finding).
 */
function readAudit(queueDir: string, nowMs: number): AuditRead | null {
  const tail = readPrivateFileTailCapped(join(queueDir, 'read-diffs.jsonl'), AUDIT_TAIL_BYTES);
  if (tail === null) return null;
  let segments = tail.text.split('\n');
  if (tail.truncated) segments = segments.slice(1);
  if (segments.length > 0 && segments[segments.length - 1] === '') segments.pop();
  let malformed = 0;
  let wholeFileRows = 0;
  let newestWholeFileAt: string | null = null;
  let maxRead: number | null = null;
  for (const segment of segments) {
    if (segment.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(segment);
    } catch {
      malformed += 1;
      continue;
    }
    const row = auditRow(parsed);
    if (row === null) {
      malformed += 1;
      continue;
    }
    if (maxRead === null || row.read > maxRead) maxRead = row.read;
    if (row.wholeFile && row.atMs <= nowMs + 60_000 && nowMs - row.atMs <= AUDIT_WINDOW_MS) {
      wholeFileRows += 1;
      if (newestWholeFileAt === null || row.atMs > Date.parse(newestWholeFileAt)) newestWholeFileAt = new Date(row.atMs).toISOString();
    }
  }
  return {
    malformed,
    rowsSeen: segments.filter((s) => s.trim() !== '').length,
    maxRead,
    wholeFileRows,
    newestWholeFileAt,
    truncated: tail.truncated,
  };
}

/** The fleet's own repository label check, same last-segment rule as sibling feeds. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Recorded identifiers are unbounded text; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** Job ids are hash-shaped and safe to name; anything else is counted, never printed. */
const listedIds = (ids: readonly string[]): string => {
  const clean = ids.filter((id) => /^rq-[a-f0-9]{64}$/.test(id));
  const shown = clean.slice(0, MAX_LISTED_IDS);
  const rest = ids.length - shown.length;
  return shown.join(', ') + (rest > 0 ? `, and ${rest} more` : '');
};

const ageText = (ms: number): string => {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const NO_CHANGE = 'If the queue has since drained, the store been repaired or retired, the bridge is intentionally paused, or the cause is owner-only — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the bridge router-queue store at ~/.ashlr/router-queue/ — config.json (operator-owned, exactly seven ashlrai/* repositories), state.json ({v:1, receipts[], observed{sha256,lines,lineCount,reads}} written atomically inside transaction), router-queue.md (the untrusted job document serialize() rebuilds from outstanding receipts) and read-diffs.jsonl (one hash-only audit row per transaction appended by auditRead). Every `phm fleet queue` command — merged, conflicted, ask, read, stats, complete — runs the same transaction in src/core/fleet/router-queue.ts and fails closed on the first violated invariant as queue-unavailable-or-invalid. Writers: _handleRouterQueueFollowup in src/core/fleet/event-bus.ts (merge:shipped → enqueueRouterFollowup) and the trusted bridge\'s `phm fleet queue conflicted|ask` calls (enqueueRouterRecut / routerQueueAskFanout). Readers: `phm fleet queue read|stats|complete` — until this feed no improvement-backlog reader carried the store; unified-inbox\'s router-queue source reads the DIFFERENT <runsDir>/queue/router-queue.md dispatch queue.';

function storePrompt(detail: string): string {
  return [
    `Phantom's bridge router-queue store — the intake queue every verified merge follow-up and conflict recut lands in — exists but fails the queue's own read contract: ${detail}.`,
    '',
    `Every \`phm fleet queue\` command runs the same transaction, and transaction() fails closed on the first violated invariant: the configured-repository gate, the private-file contract on config.json/state.json/router-queue.md/read-diffs.jsonl, state.json's receipt and observed-shape validation, or parseQueue's job-chunk checks. While it fails, verified merge events cannot enqueue follow-ups, conflicting PRs cannot enqueue recuts, outstanding jobs cannot be read or acknowledged, and the audit journal stops — all silently, because the CLI collapses every failure to 'queue-unavailable-or-invalid'.`,
    '',
    EVIDENCE,
    '',
    `Find out which file or invariant broke: permissions or ownership under ~/.ashlr/router-queue/ (the store demands owner-only files and a private directory), a config.json that no longer names exactly seven repositories, a state.json over its 8 MiB cap or carrying a receipt the contract rejects (the 10,000-receipt ceiling included), a router-queue.md edit parseQueue refuses, or a read-diffs.jsonl removed while state.json still records transactions. If the store has been intentionally retired, removing the whole directory is the clean end-state — an absent queue is a disabled hook, not an error. Run the affected suite. ${NO_CHANGE}`,
  ].join('\n');
}

function capacityPrompt(total: number, queued: number, done: number, superseded: number, merge: number, conflict: number): string {
  return [
    `Phantom's bridge router-queue receipt log is ${total.toLocaleString('en-US')} rows deep — ${Math.round((total / ROUTER_QUEUE_LIMITS.jobs) * 100)}% of the ${ROUTER_QUEUE_LIMITS.jobs.toLocaleString('en-US')}-receipt ceiling the queue fails closed at.`,
    '',
    `state.receipts grows monotonically: enqueueRouterFollowup and enqueueRouterRecut append, completeRouterJob flips status to 'done', and moved heads flip queued recuts to 'superseded' — but nothing ever prunes a settled row, and stateAt refuses the whole store once the array passes ROUTER_QUEUE_LIMITS.jobs. At the cap every transaction fails: no merge follow-up, no recut, no read, no completion. Recorded now: ${queued} still 'queued', ${done} 'done', ${superseded} 'superseded' (${merge} merge / ${conflict} conflict receipts). The queue is not merely busy — it is on a path to bricking itself.`,
    '',
    EVIDENCE,
    '',
    `The durable fix belongs in src/core/fleet/router-queue.ts: compact settled receipts — 'done' and 'superseded' rows past a retention window carry no dedup value once their jobs are acknowledged — or bound the log another way the contract still validates. A stopgap is completing or clearing outstanding work so growth slows, but only pruning changes the trajectory. If the count has since been compacted below the bar — the file moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function stalledPrompt(stale: readonly QueueReceipt[], queuedTotal: number, oldestAgeMs: number): string {
  const mergeStale = stale.filter((r) => r.kind === 'MERGED').length;
  const conflictStale = stale.length - mergeStale;
  const ids = listedIds(stale.map((r) => r.id));
  const oldest = `${ageText(oldestAgeMs)} ago`;
  return [
    `Phantom's bridge router-queue has ${stale.length} job(s) recorded 'queued' for more than ${Math.round(ROUTER_QUEUE_STALE_MS / 3_600_000)}h — merge follow-ups and conflict recuts the trusted bridge verified but no consumer ever read or completed.`,
    '',
    `The only drainer is the supervisor bridge's own loop over \`phm fleet queue read\` → work → \`phm fleet queue complete <job-id>\`; every other command only appends or mutates receipts. ${queuedTotal} receipt(s) sit outstanding in total; the oldest waited ${oldest}. Split: ${mergeStale} merge follow-up(s), ${conflictStale} recut(s). Stuck jobs: ${ids}. While they wait, every merged PR's promised follow-up and every conflicting PR's promised recut is silently undone work — and each one keeps its chunk in the serialized queue document.`,
    '',
    EVIDENCE,
    '',
    `Find out which side stopped: whether the bridge process is running its queue-read cycle at all, whether \`phm fleet queue read\` started failing (a store fault would also stall every enqueue — the store-health evidence names the same files), or whether jobs are being read but never completed (completeRouterJob is the only exit). If the queue has since drained — the receipts moved to 'done' — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function auditPrompt(audit: AuditRead, observedReads: number | null, unaccountedBound: number): string {
  const scope = audit.truncated
    ? `the bounded tail held ${audit.rowsSeen} non-blank row(s) — older rows beyond the read cap are not counted, so totals are lower bounds`
    : `the journal held ${audit.rowsSeen} non-blank row(s)`;
  const divergence = unaccountedBound > 0
    ? ` It also cannot account for at least ${unaccountedBound} transaction(s) the state file still counts — the journal's newest valid recorded read${audit.maxRead === null ? ' is absent' : ` is ${audit.maxRead}`} against ${observedReads ?? 'an unrecorded'} recorded transaction(s).`
    : '';
  return [
    `Phantom's bridge router-queue audit journal — read-diffs.jsonl, the hash-only record of every queue transaction — shows ${audit.malformed} row(s) that are not the recorded audit shape.${divergence}`,
    '',
    `auditRead appends exactly one {v:1, read, at, beforeSha256, afterSha256, diff} row per transaction and never rewrites the file, so a well-formed journal accounts for every recorded transaction (crash residue can leave it one row ahead, never behind). ${scope}. Malformed rows mean torn appends or foreign edits; rows the journal cannot account for mean transactions were lost or the file was rotated, restored or truncated externally. Until now the journal had no reader at all — the queue's own commands append to it but never parse it — so audit damage accumulated invisibly.`,
    '',
    EVIDENCE,
    '',
    `Check the file under ~/.ashlr/router-queue/: a torn final line is crash residue (the writer fsyncs each append), repeated interior damage means something else is writing or truncating the file, and a count shortfall means the journal was rotated, restored or truncated externally. The journal is evidence-only — the queue keeps working without parsing it — so the fix is restoring append integrity or accepting the gap explicitly, not changing queue behavior. If the journal has been repaired or the store retired — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function wholeFilePrompt(count: number, newestAt: string | null): string {
  return [
    `Phantom's bridge router-queue audit has recorded ${count} whole-file diff row(s) in the last ${Math.round(AUDIT_WINDOW_MS / 86_400_000)} days${newestAt === null ? '' : ` (newest ${newestAt})`} — the queue document grew past the 50,000-line bound where auditRead degrades from line-hash hunks to whole-file sha256 pairs.`,
    '',
    `When router-queue.md or the previously observed document exceeds 50,000 lines, auditRead stops recording which lines changed and records only before/after whole-file hashes with nominal line counts — still tamper evidence, but no line-level diff. Each whole-file row means the serialized queue document was enormous at that read: tens of thousands of outstanding job chunks, far past any healthy drain rate. The document is rewritten from outstanding receipts every transaction, so the size reflects live 'queued' receipts, not history.`,
    '',
    EVIDENCE,
    '',
    `The underlying signal is queue depth: count the 'queued' receipts in state.json (the stalled-work evidence names the same store) and find out why outstanding work accumulates — a bridge that stopped draining, or enqueue sources outpacing completion. If the document has since shrunk below the bound — the file moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

/**
 * Backlog items for the bridge router-queue store's health cells on `repo`.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function routerQueueBacklogItems(opts: RouterQueueItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (!CLOUD_REPO_PATTERN.test(repo) || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const queueDir = opts.queueDir ?? routerQueueRoot();
    const store = readStore(queueDir, nowMs);
    if (store.kind === 'absent') return [];

    const candidates: CloudBacklogItem[] = [];
    const withRepo = (item: CloudBacklogItem): CloudBacklogItem => ({ ...item, repo });
    const audit = readAudit(queueDir, nowMs);

    // The journal accounts for every recorded transaction or it doesn't:
    // untruncated, its non-blank rows should reach observed.reads; truncated,
    // its newest valid row's read index should reach observed.reads. Either
    // gap means transactions the journal cannot vouch for — stated as a
    // lower bound, never a guess.
    let unaccountedBound = 0;
    if (audit !== null && store.kind === 'ok' && store.observedReads > 0) {
      if (!audit.truncated) {
        unaccountedBound = Math.max(0, store.observedReads - audit.rowsSeen);
      } else if (audit.maxRead !== null) {
        unaccountedBound = Math.max(0, store.observedReads - audit.maxRead);
      }
    }
    const auditDamaged = audit !== null && (audit.malformed >= AUDIT_MALFORMED_MIN || unaccountedBound > 0);

    if (store.kind === 'degraded') {
      candidates.push(withRepo({
        id: 'router-queue-store',
        title: 'Bridge router-queue store fails its own contract — merge follow-ups and recuts are silently stopped',
        prompt: storePrompt(fieldText(store.detail, 400)),
        area: 'router-queue',
        priority: 2,
      }));
    } else {
      const { receipts } = store;
      const total = receipts.length;
      if (total >= ROUTER_QUEUE_CAPACITY_WARN) {
        const queued = receipts.filter((r) => r.status === 'queued').length;
        const done = receipts.filter((r) => r.status === 'done').length;
        const superseded = receipts.filter((r) => r.status === 'superseded').length;
        const merge = receipts.filter((r) => r.kind === 'MERGED').length;
        candidates.push(withRepo({
          id: 'router-queue-capacity',
          title: `Bridge router-queue receipts at ${total}/${ROUTER_QUEUE_LIMITS.jobs} — the fail-closed ceiling is approaching`,
          prompt: capacityPrompt(total, queued, done, superseded, merge, total - merge),
          area: 'router-queue',
          priority: 2,
        }));
      }
      const queuedReceipts = receipts.filter((r) => r.status === 'queued');
      const stale = queuedReceipts.filter((r) => nowMs - r.arrivedMs > ROUTER_QUEUE_STALE_MS);
      if (stale.length > 0) {
        const oldestArrivedMs = stale.reduce((min, r) => Math.min(min, r.arrivedMs), stale[0]!.arrivedMs);
        candidates.push(withRepo({
          id: 'router-queue-stalled',
          title: `Bridge router-queue has ${stale.length} job(s) queued past ${Math.round(ROUTER_QUEUE_STALE_MS / 3_600_000)}h — the drain loop is not running`,
          prompt: stalledPrompt(stale, queuedReceipts.length, nowMs - oldestArrivedMs),
          area: 'router-queue',
          priority: 3,
        }));
      }
    }

    if (auditDamaged && audit !== null) {
      candidates.push(withRepo({
        id: 'router-queue-audit',
        title: `Bridge router-queue audit journal shows ${audit.malformed} malformed row(s)${unaccountedBound > 0 ? ` and cannot account for ${unaccountedBound} recorded transaction(s)` : ''}`,
        prompt: auditPrompt(audit, store.kind === 'ok' ? store.observedReads : null, unaccountedBound),
        area: 'router-queue',
        priority: 3,
      }));
    }
    if (audit !== null && audit.wholeFileRows >= AUDIT_WHOLEFILE_MIN) {
      candidates.push(withRepo({
        id: 'router-queue-audit-wholefile',
        title: `Bridge router-queue audit degraded to whole-file hunks ${audit.wholeFileRows}× in ${Math.round(AUDIT_WINDOW_MS / 86_400_000)}d — the queue document is enormous`,
        prompt: wholeFilePrompt(audit.wholeFileRows, audit.newestWholeFileAt),
        area: 'router-queue',
        priority: 3,
      }));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? ROUTER_QUEUE_MAX_ITEMS, ROUTER_QUEUE_ITEM_HARD_MAX));
    return candidates.slice(0, limit);
  } catch {
    return [];
  }
}
