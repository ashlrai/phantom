/**
 * core/drive/gate-times.ts — the producer for the gate-times.jsonl journal.
 *
 * The merge-bisect backlog (improve/merge-bisect-backlog.ts, RQ-MERGE-THROUGHPUT-2)
 * reads <runs>/metrics/gate-times.jsonl: one {et, pr, seconds} row per
 * measured merge gate, serialized by gateTimeRow (fleet/merge-bisect.ts).
 * Until now nothing in the repo appended rows — the bisect pipeline that
 * owns the writer contract lives ops-side — so the backlog's slow-gate and
 * gate-latency-regression items could never see evidence. This module is
 * the missing producer, scoped to what the merge-events ledger already
 * records honestly:
 *
 *  - Source: metrics/merge-events.jsonl, the ledger each real
 *    `merge-queue-loop.mjs cycle` pass appends (and `phm fleet
 *    merge-latency --record` can backfill). The merge-latency reader's own
 *    stage vocabulary names the span this journal measures — "required
 *    checks are queued to checks_passed", the merge queue's required-check
 *    gate. A PR's gate seconds are checks_passed.at − queued.at.
 *  - Once-per-PR boundaries. planMergeQueueEvents emits `queued` and
 *    `checks_passed` at most once per PR ever, so each PR yields at most
 *    one candidate row; the first recorded boundary of each type wins, so
 *    duplicate rows (a lost cycle state file) cannot double-count.
 *  - Hub repo only. gate-times rows carry no repo column — the journal
 *    describes this install's own merge pipeline, and the backlog emits
 *    items only for the phantom checkout. Folding the other approved repos
 *    would mix different required-check suites into unlabeled PR numbers;
 *    their queue latency stays in merge-events.jsonl where the repo label
 *    exists. Both hub labels count: pre-rename ashlr-hub rows name the same
 *    repository.
 *  - Complete gates only. A PR needs BOTH boundaries with checks_passed at
 *    or after queued; a PR still waiting in the queue, dequeued before its
 *    checks passed, or already green when queued produces no row — unknown
 *    stays unknown, never a fabricated short gate.
 *  - Sampled instants. Every `at` is the cycle's observation instant, never
 *    an exact GitHub transition time (the ledger's own contract); the
 *    measured span includes any unrecorded queue exit between the two
 *    samples, exactly like the merge-latency stage split.
 *  - Dedup by PR. gate-times.jsonl is append-only; a PR already carrying a
 *    row is skipped, so re-running the fold is idempotent. The recorded
 *    set reads the same bounded tail — a row beyond the tail counts as
 *    absent, which can only re-emit an identical measurement for a PR
 *    whose own events are likewise ancient.
 *  - Bounded, honest reads. Both journals read through readLedgerTail's
 *    verified no-follow bounded tail; truncated tails and malformed lines
 *    are counted in the result, never silently folded.
 *  - apply:false previews. The fold computes the same rows and reports
 *    wouldAppend without touching the journal — the cycle's dry-run path.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isHubRepositoryLabel } from '../authority/repository-binding.js';
import { gateTimeRow } from '../fleet/merge-bisect.js';
import { readLedgerTail } from '../router/outcomes.js';

export const GATE_TIMES_SYNC_SCHEMA = 'drive.gate-times-sync.v1' as const;
/** Bounded tail per journal; ~4 MiB matches the sibling fleet-evidence bound (merge-bisect-backlog). */
export const GATE_TIMES_TAIL_BYTES = 4 * 1024 * 1024;
/** Default journal name beside the events ledger under <runs>/metrics/. */
export const GATE_TIMES_FILE_NAME = 'gate-times.jsonl';

/**
 * The merge-events ledger's closed event vocabulary — the same set
 * fleet-merge-latency's MergeEventType and the router's merge-event fold
 * accept, kept as a local copy so a producer-side rename can never leak an
 * unbounded event name into this fold.
 */
const MERGE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'opened', 'queued', 'checks_passed', 'conflict', 'recut_requested',
  'retry_requested', 'retry_failed', 'merged', 'closed',
  'auto_merge_enabled', 'auto_merge_disabled', 'eligible', 'blocked',
  'check_observed',
]);
/** Types the ledger contract allows without a parseable `at` — state/terminal evidence only. */
const MERGE_UNTIMED_TYPES: ReadonlySet<string> = new Set([
  'auto_merge_enabled', 'auto_merge_disabled', 'merged', 'closed',
]);
/** The `blocked` row's closed reason vocabulary — the merge-queue blocker set. */
const MERGE_BLOCKER_REASONS: ReadonlySet<string> = new Set([
  'queue', 'required_checks', 'conflict', 'review', 'other',
]);
const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

interface MergeEventRow {
  repo: string;
  pr: number;
  type: string;
  atMs: number | null;
}

/**
 * One ledger line under the same contract the merge-latency reader applies:
 * owner/name repo, positive safe-integer PR, in-vocabulary type, and a
 * parseable `at` on every timed type. Untimed state rows keep atMs null.
 * Anything else is not an event row — counted, never folded.
 */
function parseMergeEventLine(line: string): MergeEventRow | 'invalid' | 'empty' {
  if (line.trim() === '') return 'empty';
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return 'invalid'; }
  if (!object(raw)) return 'invalid';
  const repo = raw['repo'];
  const pr = raw['pr'];
  const type = raw['type'];
  const at = raw['at'];
  if (typeof repo !== 'string' || !REPO_SHAPE.test(repo)
    || typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1
    || typeof type !== 'string' || !MERGE_EVENT_TYPES.has(type)) return 'invalid';
  if (type === 'blocked' && (typeof raw['reason'] !== 'string' || !MERGE_BLOCKER_REASONS.has(raw['reason']))) return 'invalid';
  if (type === 'check_observed' && (!['success', 'failure', 'pending'].includes(String(raw['conclusion']))
    || (raw['required'] !== undefined && typeof raw['required'] !== 'boolean'))) return 'invalid';
  const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs) && !MERGE_UNTIMED_TYPES.has(type)) return 'invalid';
  return { repo: repo.toLowerCase(), pr, type, atMs: Number.isFinite(atMs) ? atMs : null };
}

/** One measurable gate: the PR's recorded queue-entry and required-checks-passed instants. */
export interface GateTimeCandidate {
  pr: number;
  queuedMs: number;
  checksPassedMs: number;
  seconds: number;
}

export interface GateTimePlan {
  /** Hub-repo PRs with both boundaries recorded, checks_passed at or after queued. */
  candidates: GateTimeCandidate[];
  /** Hub-repo PRs without a complete ordered pair — the gate is not fully recorded. */
  unpairedPrs: number;
  /** Contract-valid merge-events rows seen in the tail (all repos, all types). */
  eventsRows: number;
  /** Non-empty lines that failed the ledger contract. */
  invalidEventRows: number;
}

/**
 * Pure: fold merge-events.jsonl text into per-PR gate candidates. Events
 * stamped after `nowMs` are ignored entirely (the merge-latency reader's
 * rule); they become eligible on a later fold once the clock passes them.
 * Only the hub repository's PRs produce candidates — see the module header.
 */
export function planGateTimes(eventsText: string, nowMs: number): GateTimePlan {
  const boundaries = new Map<string, { pr: number; queuedMs: number | null; checksMs: number | null }>();
  let eventsRows = 0;
  let invalidEventRows = 0;
  for (const line of eventsText.split(/\r?\n/)) {
    const event = parseMergeEventLine(line);
    if (event === 'empty') continue;
    if (event === 'invalid') { invalidEventRows += 1; continue; }
    eventsRows += 1;
    if (event.atMs === null || event.atMs > nowMs) continue;
    if (!isHubRepositoryLabel(event.repo)) continue;
    if (event.type !== 'queued' && event.type !== 'checks_passed') continue;
    // Both hub labels name one repository (HUB_REPOSITORY_IDENTITY), so PR
    // numbers share a single namespace across the rename: boundaries pair
    // across labels and can never emit two rows for the same PR.
    const key = `hub#${event.pr}`;
    const slot = boundaries.get(key) ?? { pr: event.pr, queuedMs: null, checksMs: null };
    // First recorded boundary of each type wins; the ledger's once-per-PR
    // contract means a second row is replay evidence, not a new gate.
    if (event.type === 'queued' && slot.queuedMs === null) slot.queuedMs = event.atMs;
    if (event.type === 'checks_passed' && slot.checksMs === null) slot.checksMs = event.atMs;
    boundaries.set(key, slot);
  }
  const candidates: GateTimeCandidate[] = [];
  let unpairedPrs = 0;
  for (const { pr, queuedMs, checksMs } of boundaries.values()) {
    if (queuedMs === null || checksMs === null || checksMs < queuedMs) {
      unpairedPrs += 1;
      continue;
    }
    candidates.push({ pr, queuedMs, checksPassedMs: checksMs, seconds: (checksMs - queuedMs) / 1000 });
  }
  candidates.sort((a, b) => a.checksPassedMs - b.checksPassedMs || a.pr - b.pr);
  return { candidates, unpairedPrs, eventsRows, invalidEventRows };
}

/**
 * PRs already carrying a gate-times row. Read leniently — any JSON object
 * line with a nonnegative safe-integer `pr` counts as recorded: the
 * journal's only writer puts `pr` on every row, and dedup errs toward not
 * re-emitting, the safe direction (a foreign line carrying a pr field is
 * indistinguishable intent, never a reason to risk a duplicate).
 */
export function recordedGatePrs(gateTimesText: string): Set<number> {
  const prs = new Set<number>();
  for (const line of gateTimesText.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const raw: unknown = JSON.parse(line);
      if (object(raw) && typeof raw['pr'] === 'number'
        && Number.isSafeInteger(raw['pr']) && (raw['pr'] as number) >= 0) {
        prs.add(raw['pr'] as number);
      }
    } catch { /* not a row — nothing to dedup against */ }
  }
  return prs;
}

export type GateTimesJournalState = 'read' | 'missing' | 'unreadable' | 'not-file';

export interface GateTimesSyncOptions {
  /** merge-events.jsonl path — the ledger the cycle appends. */
  eventsPath: string;
  /**
   * gate-times.jsonl path; defaults to GATE_TIMES_FILE_NAME beside
   * eventsPath (both live under <runs>/metrics/).
   */
  gateTimesPath?: string;
  /** Fold clock; events stamped after it are ignored. Defaults to Date.now(). */
  now?: number;
  /** Per-journal bounded tail; defaults to GATE_TIMES_TAIL_BYTES. */
  tailBytes?: number;
  /** false computes and reports without appending (dry-run preview). Default true. */
  apply?: boolean;
}

export interface GateTimesSyncResult {
  schema: typeof GATE_TIMES_SYNC_SCHEMA;
  /** False when a journal could not be read honestly; nothing was appended. */
  ok: boolean;
  /** Why ok is false; absent when true. */
  reason?: string;
  applied: boolean;
  events: GateTimesJournalState;
  gateTimes: GateTimesJournalState;
  eventsTruncated: boolean;
  gateTimesTruncated: boolean;
  eventsRows: number;
  invalidEventRows: number;
  unpairedPrs: number;
  candidates: number;
  /** Candidates skipped because the journal already records their PR. */
  alreadyRecorded: number;
  /** Rows appended this call (0 when applied is false). */
  appended: number;
  /** Rows that would append under apply:true — equals appended when applied. */
  wouldAppend: number;
}

/**
 * Fold the merge-events tail into gate-times.jsonl. Read-only on the events
 * ledger; appends only contract-valid gateTimeRow lines for hub-repo PRs
 * not already recorded. A missing events journal is the pipeline's normal
 * never-run state and yields an empty ok result; an unreadable events or
 * gate-times journal reports ok:false and appends nothing — dedup against
 * an unreadable journal would be a guess.
 */
export async function syncGateTimes(opts: GateTimesSyncOptions): Promise<GateTimesSyncResult> {
  const nowMs = opts.now ?? Date.now();
  const tailBytes = opts.tailBytes ?? GATE_TIMES_TAIL_BYTES;
  const applied = opts.apply !== false;
  const gateTimesPath = opts.gateTimesPath ?? join(dirname(opts.eventsPath), GATE_TIMES_FILE_NAME);
  const result: GateTimesSyncResult = {
    schema: GATE_TIMES_SYNC_SCHEMA,
    ok: true,
    applied,
    events: 'missing',
    gateTimes: 'missing',
    eventsTruncated: false,
    gateTimesTruncated: false,
    eventsRows: 0,
    invalidEventRows: 0,
    unpairedPrs: 0,
    candidates: 0,
    alreadyRecorded: 0,
    appended: 0,
    wouldAppend: 0,
  };

  const [eventsRead, gateRead] = await Promise.all([
    readLedgerTail(opts.eventsPath, tailBytes),
    readLedgerTail(gateTimesPath, tailBytes),
  ]);
  result.events = eventsRead.state;
  result.gateTimes = gateRead.state;
  result.eventsTruncated = eventsRead.state === 'read' && eventsRead.truncated;
  result.gateTimesTruncated = gateRead.state === 'read' && gateRead.truncated;
  if (eventsRead.state !== 'read' && eventsRead.state !== 'missing') {
    result.ok = false;
    result.reason = 'events-unreadable';
    return result;
  }
  if (gateRead.state !== 'read' && gateRead.state !== 'missing') {
    result.ok = false;
    result.reason = 'gate-times-unreadable';
    return result;
  }
  if (eventsRead.state === 'missing') return result;

  const plan = planGateTimes(eventsRead.state === 'read' ? eventsRead.text : '', nowMs);
  result.eventsRows = plan.eventsRows;
  result.invalidEventRows = plan.invalidEventRows;
  result.unpairedPrs = plan.unpairedPrs;
  result.candidates = plan.candidates.length;
  const recorded = gateRead.state === 'read' ? recordedGatePrs(gateRead.text) : new Set<number>();
  const fresh = plan.candidates.filter((c) => !recorded.has(c.pr));
  result.alreadyRecorded = plan.candidates.length - fresh.length;
  result.wouldAppend = fresh.length;
  if (applied && fresh.length > 0) {
    const lines = fresh.map((c) => gateTimeRow({ atMs: c.checksPassedMs, pr: c.pr, seconds: c.seconds }));
    await mkdir(dirname(gateTimesPath), { recursive: true, mode: 0o700 });
    await appendFile(gateTimesPath, lines.join(''), { mode: 0o600 });
    result.appended = lines.length;
  }
  return result;
}
