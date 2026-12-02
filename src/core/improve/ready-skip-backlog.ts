/**
 * Dispatchd ready-queue skip verdicts → self-improvement backlog items.
 *
 * Every adapt tick dispatchd.py rebuilds ready.tsv from its candidate
 * lines and records one ev() verdict per skipped job to the runs-ROOT
 * <runs>/dispatch-events.log — the last per-job skip family in the
 * launch scan with no reader:
 *
 *   YYYY-MM-DD HH:MM:SS SKIP_RETIRED_CHECK <job> held (<why>)
 *   YYYY-MM-DD HH:MM:SS SKIP_RETIRED <job> dropped from ready.tsv (<why>)
 *   YYYY-MM-DD HH:MM:SS SKIP_DONE <job> already has a PR
 *   YYYY-MM-DD HH:MM:SS SKIP_DONE <job> already finished empty
 *   YYYY-MM-DD HH:MM:SS SKIP_BATCHED <job> owned by <owner>
 *
 * The checks run in a fixed order inside the candidate loop, after the
 * silent `seen` dedup, the repo-priority pause, the recovery-parent and
 * ACTIVE_LAUNCHES holds (metric-only dispatch_deferred rows), and
 * before the recut admission, the duplicate-request hash and the
 * market lane pick:
 *
 *   - SKIP_RETIRED_CHECK fires when retired() cannot consult
 *     router-queue.md at all — rd(Q + "/router-queue.md", None)
 *     returned None, so retired() answers 'router-queue.md unreadable'
 *     for EVERY candidate and the line is held in place
 *     (rest.append). It is the fail-closed branch: while the router
 *     queue cannot be read, no ready job launches fleet-wide, and the
 *     same jobs re-emit the row every tick.
 *   - SKIP_RETIRED fires when the job (or its recovery parent) is
 *     retired — 'listed in queue/RETIRED' or 'RETIRED in
 *     router-queue.md' — and the line is dropped from ready.tsv. It
 *     can only recur when a producer re-mints the same id.
 *   - SKIP_DONE fires when the job's <job>.publish already carries a
 *     RESULT line — 'already has a PR' for RESULT PR, 'already
 *     finished empty' for a drain-target job (the RQ-DRAIN-<repo>-<n>-
 *     <sha> id shape) whose RESULT is EMPTY — and the line is
 *     dropped. The router-queue line itself is never retired, so the
 *     same id can be re-minted and re-declined every pass — the same
 *     gap empty-gate-backlog documents for SKIPPED_EMPTY.
 *   - SKIP_BATCHED fires while the job's <job>.batched lease exists —
 *     a running bundle owns the member and re-queues it unless done —
 *     and the line is dropped. The lease sweep releases orphaned
 *     markers (manifest gone) as LEASE_ORPHANED before the scan, so a
 *     persistent SKIP_BATCHED means the lease still names a live
 *     bundle or one created mid-tick.
 *
 * Until now the family had no reader: the empty-gate fold counts
 * jobs.jsonl skipped_empty outcomes (SKIPPED_EMPTY's ledger twin,
 * emitted only inside empty_gate() and already covered), the
 * launch-verdict fold owns LAUNCH_DEFERRED/LAUNCH_SKIPPED, the
 * queue-gate fold owns the QUEUE_GATE depth readings,
 * batch-lifecycle owns the BATCH_ and BUNDLE_MEMBER_ bundle
 * verdicts, and
 * worktree-retire owns REAP_SKIP — but the ready-rewrite skip
 * verdicts themselves had no fold, so a router-queue.md that kept
 * reading unreadable (a fleet-wide launch freeze no other feed
 * names), producers that kept re-minting retired or finished ids,
 * and ready lines that kept colliding with live batch leases never
 * became work.
 * readySkipBacklogItems carries the same tail into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), one of the four SKIP_* verbs,
 *    a job id in the writer's JID shape, and a body inside the
 *    verb's pinned grammar — 'held (<why>)', 'dropped from
 *     ready.tsv (<why>)', 'already has a PR', 'already finished
 *     empty' or 'owned by <owner>'. A timestamped family row whose
 *    body fails the grammar lands in the family's 'unrecognized'
 *    drift cell so writer drift stays visible; rows whose job id
 *    fails the JID shape or whose body is empty count malformed,
 *    never guessed. Non-SKIP_* verbs are other feeds' evidence and
 *    are skipped.
 *  - Recurring means recorded across days: every cell — the four
 *    typed details and the drift bucket — emits only at
 *    READY_SKIP_MIN_ROWS recorded rows across READY_SKIP_MIN_DAYS
 *    distinct UTC days inside the window. The retired-check row
 *    re-fires per candidate per tick while the queue file stays
 *    unreadable, so rows — never distinct jobs — are its recurrence
 *    measure; the drop verdicts recur only when producers re-mint
 *    the id, so the same bar separates a sustained pattern from one
 *    cleanup pass.
 *  - Per-cell context stays honest: distinct job ids, jobs recorded
 *    on two or more rows (the re-mint churn measure), the recorded
 *    reason/owner tallies (bounded, normalized recorded text — never
 *    guessed) and up to three example job ids are quoted so a prompt
 *    can say whether the pattern is one job churning or many.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell kind
 *    only (never counts, jobs, reasons or timestamps), so a refresh
 *    re-derives the same id while the pattern persists and a quiet
 *    window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by the closed detail vocabulary. */
export const READY_SKIP_MAX_ITEMS = 8;
const READY_SKIP_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const READY_SKIP_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (disk-guard, queue-gate, lane-capacity, route-journal,
 * ready-lock, remap, devin-route, reap-timeout) read this log at. At
 * the observed dispatch cadence that covers several days of ticks;
 * prompts state any truncation as a lower bound.
 */
export const READY_SKIP_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded rows one cell needs inside the window… */
export const READY_SKIP_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const READY_SKIP_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const READY_SKIP_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: skip evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Job-id shape the sibling folds apply to this journal's job tokens (dispatchd.py's JID contract, bounded for prompt safety). */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Recorded detail values (why/reason/suffix/owner) quoted per cell before the remainder is summarized. */
const MAX_CELL_DETAILS = 3;
/** Distinct detail values tallied per cell before extras fold into 'other'. */
const MAX_DETAIL_KEYS = 32;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt (bodies are already single-line). */
const MAX_SAMPLE_CHARS = 160;
/** Recorded detail fields are bounded before they key a tally or reach a prompt. */
const MAX_DETAIL_CHARS = 80;
/**
 * The safe recorded-text shape for the parenthetical why, the SKIP_DONE
 * suffix tail and the SKIP_BATCHED owner: printable single-line text
 * the pinned writer's values use (dots, slashes, dashes, spaces), no
 * parens so the '(…)' wrappers stay unambiguous. Anything else is
 * writer drift and folds into the unrecognized cell.
 */
const SAFE_DETAIL = /^[A-Za-z0-9][A-Za-z0-9 ._/+=@-]{0,79}$/;

/** Recorded free-text fields are unbounded; flatten, scrub and cap before display. */
const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

/**
 * Normalize a recorded detail value (the held/dropped reason, the done
 * suffix or the batch owner): scrub, collapse whitespace, bound, then
 * require the safe recorded-text shape — null means the row is writer
 * drift, kept in the unrecognized bucket rather than classified.
 */
function normalizeDetail(value: string): string | null {
  const text = fieldText(value, MAX_DETAIL_CHARS);
  return text !== '' && SAFE_DETAIL.test(text) ? text : null;
}

export interface ReadySkipItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default READY_SKIP_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default READY_SKIP_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The skip verdicts this feed folds; 'unrecognized' is the drift bucket. */
export type ReadySkipDetail = 'retired-check' | 'retired' | 'done' | 'batched' | 'unrecognized';

/** One recorded detail tally entry: the normalized reason/owner/suffix and its row count. */
export interface ReadySkipDetailCount {
  value: string;
  count: number;
}

/** One recurring cell: a skip verdict's rows, its distinct jobs and its recorded detail tallies. */
export interface ReadySkipCell {
  /** 'retired-check', 'retired', 'done', 'batched' or 'fleet:unrecognized'. */
  cellKey: string;
  detail: ReadySkipDetail;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Distinct job ids inside the window. */
  jobs: number;
  /** Jobs recorded on two or more rows — the re-mint churn measure (0 on the drift cell). */
  repeatJobs: number;
  /** Up to MAX_CELL_DETAILS recorded detail values by row count (retired-check/retired whys, done suffixes, batched owners); empty on the drift cell. */
  details: ReadySkipDetailCount[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids, most-recorded first. */
  examples: string[];
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface ReadySkipFold {
  cells: ReadySkipCell[];
  /** Timestamped family rows whose body failed the event/job contract. */
  malformedLines: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * disk-guard-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
/**
 * The four skip verbs and their pinned body grammars, matched against
 * the text after the verb. retired-check/retired carry a parenthesized
 * recorded reason, done one of two fixed suffixes, batched a recorded
 * owner — the job token always leads and is shape-checked separately.
 */
const CHECK_BODY = /^(\S+) held \((.*)\)$/;
const RETIRED_BODY = /^(\S+) dropped from ready\.tsv \((.*)\)$/;
const DONE_BODY = /^(\S+) (already has a PR|already finished empty)$/;
const BATCHED_BODY = /^(\S+) owned by (.*)$/;
const DONE_SUFFIXES: ReadonlySet<string> = new Set(['already has a PR', 'already finished empty']);

interface ParsedRow {
  ms: number;
  /** 'retired-check' | 'retired' | 'done' | 'batched' for typed rows; 'unrecognized' for grammar misses. */
  detail: Exclude<ReadySkipDetail, 'unrecognized'> | 'unrecognized';
  /** Job id on typed rows; null on drift. */
  job: string | null;
  /** The normalized recorded detail (why/suffix/owner); null on drift. */
  sub: string | null;
  /** The recorded body after the verb — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a skip row.
 * Returns null when the line is not one of the four SKIP_* events at
 * all, 'malformed' when it carries a family verb but fails the
 * job/body contract, a typed ParsedRow for the pinned grammars, and
 * an 'unrecognized'-detail ParsedRow for a body outside them so
 * pinned-writer drift stays visible.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const sp = rest.indexOf(' ');
  const verb = sp === -1 ? rest : rest.slice(0, sp);
  const isCheck = verb === 'SKIP_RETIRED_CHECK';
  const isRetired = verb === 'SKIP_RETIRED';
  const isDone = verb === 'SKIP_DONE';
  const isBatched = verb === 'SKIP_BATCHED';
  if (!isCheck && !isRetired && !isDone && !isBatched) return null;
  const body = sp === -1 ? '' : rest.slice(sp + 1);
  // A bare verb or a whitespace-only body is corrupt content — the same
  // malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow => ({ ms, detail: 'unrecognized', job: null, sub: null, body });
  const typed = (detail: Exclude<ReadySkipDetail, 'unrecognized'>, job: string, sub: string | null): ParsedRow | 'malformed' => {
    if (!JOB_ID.test(job)) return 'malformed';
    return { ms, detail, job, sub, body };
  };

  if (isCheck) {
    const m = CHECK_BODY.exec(body);
    if (m === null) return drift();
    const sub = normalizeDetail(m[2]!);
    if (sub === null) return drift();
    return typed('retired-check', m[1]!, sub);
  }
  if (isRetired) {
    const m = RETIRED_BODY.exec(body);
    if (m === null) return drift();
    const sub = normalizeDetail(m[2]!);
    if (sub === null) return drift();
    return typed('retired', m[1]!, sub);
  }
  if (isDone) {
    const m = DONE_BODY.exec(body);
    if (m === null) return drift();
    const suffix = m[2]!;
    // The writer's suffix vocabulary is closed at two spellings; a
    // third is pinned-writer drift, kept visible through the cell.
    if (!DONE_SUFFIXES.has(suffix)) return drift();
    return typed('done', m[1]!, suffix);
  }
  const m = BATCHED_BODY.exec(body);
  if (m === null) return drift();
  const sub = normalizeDetail(m[2]!);
  if (sub === null) return drift();
  return typed('batched', m[1]!, sub);
}

interface Acc {
  jobRows: Map<string, number>;
  days: Set<string>;
  rows: number;
  /** Recorded detail tallies (why/suffix/owner); bounded by MAX_DETAIL_KEYS plus 'other'. */
  details: Map<string, number>;
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  jobRows: new Map(), days: new Set(), rows: 0,
  details: new Map(), samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep bounded distinct samples/details, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, job: string | null, sub: string | null, body: string, keepSample: boolean): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (job !== null) acc.jobRows.set(job, (acc.jobRows.get(job) ?? 0) + 1);
  if (sub !== null) {
    const key = acc.details.size < MAX_DETAIL_KEYS || acc.details.has(sub) ? sub : 'other';
    acc.details.set(key, (acc.details.get(key) ?? 0) + 1);
  }
  if (keepSample && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(body)) {
    acc.samples.push(body === '' ? '(none)' : fieldText(body, MAX_SAMPLE_CHARS));
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

/** Top recorded detail values by row count (ties keep first-seen order), capped for the prompt. */
function detailCounts(details: Map<string, number>): ReadySkipDetailCount[] {
  return [...details.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CELL_DETAILS)
    .map(([value, count]) => ({ value, count }));
}

/** Up to MAX_EXAMPLE_JOBS prompt-safe job ids, most-recorded first (ties keep first-seen order). */
function exampleJobs(jobRows: Map<string, number>): string[] {
  return [...jobRows.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([job]) => job)
    .filter((job) => SAFE_JOB_ID.test(job))
    .slice(0, MAX_EXAMPLE_JOBS);
}

const toCell = (cellKey: string, detail: ReadySkipDetail, acc: Acc): ReadySkipCell => {
  let repeatJobs = 0;
  for (const count of acc.jobRows.values()) if (count >= 2) repeatJobs += 1;
  return {
    cellKey,
    detail,
    rows: acc.rows,
    days: acc.days.size,
    jobs: acc.jobRows.size,
    repeatJobs,
    details: detailCounts(acc.details),
    examples: exampleJobs(acc.jobRows),
    samples: acc.samples,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  };
};

/**
 * Pure: fold one journal tail into the ready-queue skip cells. Only
 * SKIP_* rows inside [nowMs - windowHours, nowMs] count; other event
 * kinds, out-of-window rows and malformed bodies are skipped. Bodies
 * outside the pinned grammars accumulate into the unrecognized drift
 * cell.
 */
export function foldReadySkipEvents(text: string, nowMs: number, windowHours: number): ReadySkipFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: ReadySkipFold = { cells: [], malformedLines: 0 };
  const typed = new Map<Exclude<ReadySkipDetail, 'unrecognized'>, Acc>();
  const drift = newAcc();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const rest = m[3]!;
    // The writer's event kinds all open with an uppercase token; a
    // timestamped row that does not is corrupt journal content, the same
    // malformed accounting the sibling dispatch-events.log folds apply.
    if (!/^[A-Z]/.test(rest)) { fold.malformedLines += 1; continue; }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;

    if (parsed.detail === 'unrecognized') {
      touch(drift, parsed.ms, null, null, parsed.body, true);
      continue;
    }

    let acc = typed.get(parsed.detail);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(parsed.detail, acc);
    }
    touch(acc, parsed.ms, parsed.job, parsed.sub, parsed.body, false);
  }

  const cells: ReadySkipCell[] = [
    ...[...typed.entries()].map(([detail, acc]) => toCell(detail, detail, acc)),
    ...(drift.rows > 0 ? [toCell('fleet:unrecognized', 'unrecognized', drift)] : []),
  ].sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  fold.cells = cells;
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded skip evidence reaches the recurring bar —
 * every detail needs enough recorded rows across enough distinct UTC
 * days (the same row/day bars the sibling per-tick folds apply; the
 * retired-check row re-fires per candidate per tick and the drop
 * verdicts recur only on re-mint, so rows are the recurrence measure
 * for all of them). Sorted by row count descending — the most
 * persistent patterns first — then day count, then cell key.
 */
export function readySkipCells(fold: ReadySkipFold): ReadySkipCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= READY_SKIP_MIN_ROWS && cell.days >= READY_SKIP_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each adapt tick, a different stream from queue/dispatch-events.log (planner events), from metrics/jobs.jsonl (the metric() receipts — SKIPPED_EMPTY\'s skipped_empty rows and the recut_admission/dispatch_deferred metrics are ledger evidence other feeds own) and from queue/ready.tsv (the rewritten ready lines themselves, no history). Each tick dispatchd rebuilds ready.tsv from its candidates in a fixed check order — silent seen-dedup, repo-priority pause, recovery-parent and ACTIVE_LAUNCHES holds, then the retired() consult of queue/router-queue.md and queue/RETIRED (fail-closed \'router-queue.md unreadable\' holds every candidate as SKIP_RETIRED_CHECK, readable retirements drop lines as SKIP_RETIRED), the recut admission and duplicate-request hash, the <job>.publish RESULT check (\'already has a PR\' / drain-target \'already finished empty\' as SKIP_DONE), the <job>.batched bundle lease (SKIP_BATCHED), then the disk gate and the market lane pick. Held lines stay in ready.tsv and re-emit every tick; dropped lines leave it and recur only when a producer re-mints the id. The check order, the retired() fail-closed contract, the JID shape, the .batched lease lifecycle and the ev() call sites are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py is pinned dispatcher machinery: a fix there needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' specs and hints, the ready-row writers, the router-queue and RETIRED evidence readers, the batch lease and manifest handling), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a maintenance window, a since-landed queue or producer repair, a batch drain in progress), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: ReadySkipCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function jobsText(cell: ReadySkipCell): string {
  if (cell.detail === 'unrecognized' || cell.jobs === 0) return '';
  const churn = cell.repeatJobs > 0
    ? ` ${cell.repeatJobs} of them recorded on two or more rows — the re-mint churn measure.`
    : '';
  return ` ${cell.jobs} distinct job(s).${churn}`;
}

function detailsText(cell: ReadySkipCell): string {
  if (cell.details.length === 0) return '';
  const listed = cell.details.map((d) => `'${d.value}' ×${d.count}`).join(', ');
  return ` Recorded detail(s): ${listed}.`;
}

function examplesText(cell: ReadySkipCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function samplesText(cell: ReadySkipCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each detail means and where to hunt — keyed by detail. */
const DETAIL_TEXT: Record<Exclude<ReadySkipDetail, 'unrecognized'>, { what: string; meaning: string; hunt: string }> = {
  'retired-check': {
    what: 'router-queue unreadable launch holds',
    meaning: 'router-queue.md kept reading unreadable — retired() fails closed to \'router-queue.md unreadable\' for every candidate, so each ready line is held in place as SKIP_RETIRED_CHECK and no job can launch fleet-wide while the condition lasts',
    hunt: 'first confirm the file itself — queue/router-queue.md under the runs dir: missing, unreadable, mid-rewrite, or a permissions/ownership problem on the host — and what writes it (the router-queue producers and sync scripts under contrib/mac and this repository\'s queue writers). Cross-reference the queue-gate fold\'s blind cells: queue_gate.read_gate also scans router-queue.md\'s RETIRED ids, so QUEUE_GATE depth=None ticks clustering on the same days point at the same root cause. A sustained hold is a fleet launch freeze — if the file is host-side state outside this repository, verify, document and report rather than patching around it',
  },
  'retired': {
    what: 'retired ids re-entering the ready queue',
    meaning: 'ready lines kept being dropped as SKIP_RETIRED — the job or its recovery parent is listed in queue/RETIRED or marked RETIRED in router-queue.md — and the drop recurs across days, so producers keep re-minting retired work into ready.tsv',
    hunt: 'split by the recorded reason first: \'listed in queue/RETIRED\' means the flat retired-ids file and \'RETIRED in router-queue.md\' means the router queue\'s own RETIRED marker — then check the repeat-job count: a few ids churning means one producer keeps re-adding them, many distinct ids means a producer batch or a retirement sweep the ready writers do not filter. Check whether the producers\' specs and hints (queuegen output, router-queue writers, the self-supply feeds, restock picks) exclude retired ids before re-adding — the retired() consult runs at dispatch time, after the line is already queued, so the durable fix is upstream of ready.tsv where this repository owns the writers',
  },
  'done': {
    what: 'finished work re-entering the ready queue',
    meaning: 'ready lines kept being dropped as SKIP_DONE — the job\'s <job>.publish already carries RESULT PR (\'already has a PR\') or, for drain-target ids, RESULT EMPTY (\'already finished empty\') — and the drop recurs across days, so finished work keeps being re-minted into ready.tsv',
    hunt: 'split by the recorded suffix: \'already has a PR\' means published work and \'already finished empty\' means a resolved RQ-DRAIN request — then check the repeat-job count and example ids against the producers that re-add completed ids (restock\'s pick pass, router-queue READY rows the retire path never closes, cloud-backlog rediscovery). This is the same re-mint gap empty-gate-backlog documents for skipped_empty declines: the gate declines but nothing retires the upstream line. Cross-reference the empty-gate and precheck feeds for the same job ids, then fix what lives here — producer-side dedup or retirement — and report pinned-side causes',
  },
  'batched': {
    what: 'ready lines colliding with live batch leases',
    meaning: 'ready lines kept being dropped as SKIP_BATCHED — each job\'s <job>.batched lease names a bundle that owns the member — and the drop recurs across days, so leased members keep re-entering ready.tsv while their bundles run or after they should have drained',
    hunt: 'first check whether the leases are live: the recorded owner ids against queue/batches/<owner>.json manifests and the batch-lifecycle fold\'s BATCH_RELEASED/BATCH_REAPED/BUNDLE_MEMBER_KEPT cells — a bundle still running legitimately owns its members and re-queues them, which is designed churn, not a defect. A lease whose manifest is gone should have been released as LEASE_ORPHANED by the pre-scan sweep, so persistent SKIP_BATCHED for the same job across days means either a very long-lived bundle or a lease/manifest desync. If the desync is real, the orphan sweep and lease lifecycle are pinned-side evidence to report; if producers re-add leased members faster than bundles drain, that re-add path is the this-repository fix',
  },
};

const DRIFT_TEXT = {
  what: 'unrecognized ready-queue skip rows',
  meaning: 'SKIP_* rows keep landing outside the writer\'s pinned body grammars — pinned-writer drift (a new emit shape, a reworded tail, a new reason spelling) or journal corruption the fold refuses to classify',
  hunt: 'read the recorded body samples and diff them against contrib/mac/dispatchd.py\'s four ev("SKIP_…") call sites in the candidate loop — a new legitimate emit shape means the pinned grammar list in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
};

function detailText(cell: ReadySkipCell): { what: string; meaning: string; hunt: string } {
  if (cell.detail === 'unrecognized') return DRIFT_TEXT;
  return DETAIL_TEXT[cell.detail];
}

function readySkipPrompt(cell: ReadySkipCell, lowerBound: boolean): string {
  const text = detailText(cell);
  const drift = cell.detail === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  return [
    `Phantom's dispatcher keeps recording ready-queue skip '${cell.detail}' verdicts — ${cell.rows} recorded row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own per-candidate ready-rewrite verdict: ${text.meaning}.${drift}${seenText(cell)}${jobsText(cell)}${detailsText(cell)}${examplesText(cell)}${samplesText(cell)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' specs and hints, the ready-row writers, the router-queue and RETIRED evidence readers, or the batch lease handling. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const DETAIL_TITLE: Record<Exclude<ReadySkipDetail, 'unrecognized'>, string> = {
  'retired-check': 'Router-queue.md keeps reading unreadable — launches held fleet-wide',
  'retired': 'Retired job ids keep re-entering the ready queue',
  'done': 'Finished jobs keep re-entering the ready queue',
  'batched': 'Ready jobs keep colliding with live batch leases',
};

function readySkipItem(cell: ReadySkipCell, repo: string, truncated: boolean): CloudBacklogItem {
  const title = (cell.detail === 'unrecognized'
    ? 'Unrecognized ready-queue skip rows keep landing in the dispatch journal'
    : DETAIL_TITLE[cell.detail]
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-ready-skip-${sha(`ready-skip:${cell.cellKey}`)}`,
    title,
    prompt: readySkipPrompt(cell, truncated),
    area: 'ready-skip',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring ready-queue
 * skip cells. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function readySkipBacklogItems(opts: ReadySkipItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? READY_SKIP_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, READY_SKIP_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, READY_SKIP_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldReadySkipEvents(tail.text, nowMs, windowHours);
    const cells = readySkipCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? READY_SKIP_MAX_ITEMS, READY_SKIP_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => readySkipItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
