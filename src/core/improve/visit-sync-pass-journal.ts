/**
 * visit-sync-pass-journal.ts — per-pass journal of the daemon's
 * queue-visit producer.
 *
 * The daemon's `visit-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncQueueVisits (src/core/queue/visit-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which folds the bounded jobs-ledger tail plus
 * the live READY rows of queue/router-queue.md and the merge-events
 * check observations into station-visit snapshots appended to the
 * queue visit journal (queue/visits.jsonl under the Ashlr home) — the
 * records `phm queue stats` and /api/queue/stats read but nothing else
 * produced on a cadence. Its result — {state, queueState, journalState,
 * mergeEventsState, truncated, mergeEventsTruncated, rows, ignored,
 * invalid, derived, appended, unchanged, regression, journalCompacted,
 * journalDropped} — was returned to the tick wrapper and reduced to
 * the ok/degraded/skipped verdict the tick ledger keeps: a pass whose
 * jobs ledger could not be read, whose live-queue file was degraded,
 * whose visit-journal dedup read failed (the whole append then skipped
 * while the phase still recorded ok), whose merge-events tail was
 * degraded, or whose fold emitted invalid visits looked identical to a
 * healthy pass appending nothing new — and a reported 'error' carried
 * no failure text at all (the sync's catch discarded it) while a pass
 * that threw before reporting left only the tick ledger's error bit.
 *
 * QueueVisitSyncResult now carries the bounded error text and this
 * journal records every completed pass: appendVisitSyncPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-visit-sync.jsonl — healthy passes included,
 * so the journal doubles as the pass's heartbeat — and
 * appendVisitSyncPassError journals a pass that threw before
 * reporting. visit-sync-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog. Signal keys: 'pass-error',
 * 'src-jobs-<state>', 'src-queue-<state>', 'src-journal-unreadable',
 * 'src-mergeevents-<state>', 'invalid-rows'.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (an
 *                            unexpected failure or a failed journal
 *                            append/compaction — the bounded
 *                            result.error text rides detail) or threw
 *                            before reporting (appendVisitSyncPassError):
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *  - 'src-jobs-<state>'    — the jobs-ledger tail read behind the
 *                            pass's scan reported a non-'read' state:
 *                            'missing' | 'unreadable' | 'not-file' |
 *                            'too-large'. The result's own `state`
 *                            field carries it (the pass returns
 *                            before reading anything else). 'missing'
 *                            signals on an armed fleet — the job only
 *                            launches on the cadence, so an absent
 *                            jobs ledger is dark evidence for every
 *                            visit consumer, the same call the sibling
 *                            pass journals make for their primary
 *                            sources; the tick wrapper still settles
 *                            it as the designed skip it always was.
 *  - 'src-queue-<state>'   — the live router-queue.md read reported
 *                            'unreadable' | 'not-file' | 'too-large':
 *                            the READY-visit half of the fold runs on
 *                            whatever the file gave, so a degraded
 *                            queue silently halves the evidence. A
 *                            'missing' queue file emits NO signal — an
 *                            install whose queue producer never ran
 *                            has no READY rows to fold, a designed
 *                            absence — and 'not-read' means the pass
 *                            never reached the read (an early ledger
 *                            failure already signalled through
 *                            src-jobs-*).
 *  - 'src-journal-unreadable' — the visit journal's dedup read threw:
 *                            planVisitSync cannot diff against an
 *                            unreadable seen-set, so the pass returns
 *                            early WITHOUT appending while its own
 *                            `state` still reports 'read' — the whole
 *                            pass's output silently dropped, the
 *                            exact blindness this journal exists to
 *                            name.
 *  - 'src-mergeevents-<state>' — the merge-events.jsonl tail read
 *                            reported 'unreadable' | 'not-file' |
 *                            'too-large': the derived pr-ci and
 *                            merge-queue boundaries silently stay
 *                            absent (the fold still runs on ledger
 *                            ci_start/ci_complete rows alone). A
 *                            'missing' merge-events ledger emits NO
 *                            signal — a fleet that never recorded a
 *                            check observation has nothing to fold, a
 *                            designed absence — and 'not-read' means
 *                            the pass never reached the read.
 *  - 'invalid-rows'        — the fold derived visits that failed the
 *                            QueueVisit contract (isQueueVisit):
 *                            timestamp or field evidence the writer
 *                            could not record honestly — bounded-loss
 *                            dialect drift, counted never guessed.
 *                            The fold's `ignored` tally stays
 *                            detail-only by design: it counts every
 *                            non-visit ledger row (claims, decisions,
 *                            bookkeeping), which is nonzero on every
 *                            healthy pass.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon caller
 * does not journal aborted passes at all), a 'missing' queue file or
 * merge-events ledger, 'not-read' secondary states (the pass never
 * reached them — the primary failure already signalled), truncated
 * tails (the bounded read clipping older bytes is normal — the detail
 * line marks them +T), unchanged/regression dedup tallies (the
 * mechanism working), journal compaction (the writer's own byte-cap
 * housekeeping), and a pass over a fleet with self-improvement off —
 * the job simply does not launch, which is expected silence, not
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus per-source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded error text only — its
 * zeroed tallies are untrusted and never printed as measured. The
 * append is synchronous, bounded and throws on fs failure; the daemon
 * caller treats it as best-effort so a journal problem never stalls
 * the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { QueueVisitSyncResult } from '../queue/visit-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-visit-sync.jsonl. */
export const VISIT_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-visit-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the four source cells plus the pass-level keys. */
export const VISIT_SYNC_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const VISIT_SYNC_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * Source read states that always signal on the secondary files: a
 * present-but-broken or over-bound file is never a designed absence.
 * 'missing' and 'not-read' are handled per-source below.
 */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);
/** The jobs ledger's own read states — its `state` field doubles as the pass state. */
const JOBS_LEDGER_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function visitSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: visitSyncRunsDir()). */
export function visitSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? visitSyncRunsDir(), VISIT_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the source cells in jobs-queue-journal-mergeevents
 * order so the same pass always yields the same row, then the fold's
 * invalid-visit count — meaningful only once the pass reported 'read'
 * (a failed ledger read scanned nothing).
 */
function classifyPass(result: QueueVisitSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= VISIT_SYNC_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  if (JOBS_LEDGER_STATES.has(result.state)) {
    signal(`src-jobs-${result.state}`);
  }
  if (typeof result.queueState === 'string' && ADVERSE_SOURCE_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (result.journalState === 'unreadable') {
    signal('src-journal-unreadable');
  }
  if (typeof result.mergeEventsState === 'string' && ADVERSE_SOURCE_STATES.has(result.mergeEventsState)) {
    signal(`src-mergeevents-${result.mergeEventsState}`);
  }
  if (result.state === 'read' && typeof result.invalid === 'number' && result.invalid > 0) {
    signal('invalid-rows');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: QueueVisitSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['rows', result.rows],
    ['ignored', result.ignored],
    ['invalid', result.invalid],
    ['derived', result.derived],
    ['appended', result.appended],
    ['unchanged', result.unchanged],
    ['regression', result.regression],
    ['compacted', result.journalCompacted],
    ['dropped', result.journalDropped],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** Compact per-source read-state suffix; +T marks a truncated tail. */
function sourceDetail(result: QueueVisitSyncResult): string {
  const queue = typeof result.queueState === 'string' ? result.queueState : 'unreported';
  const journal = typeof result.journalState === 'string' ? result.journalState : 'unreported';
  const mergeEvents = typeof result.mergeEventsState === 'string'
    ? `${result.mergeEventsState}${result.mergeEventsTruncated ? '+T' : ''}`
    : 'unreported';
  const jobsCell = `${result.state}${result.truncated ? '+T' : ''}`;
  return `src=jobs:${jobsCell} queue:${queue} journal:${journal} mergeEvents:${mergeEvents}`;
}

/** One journaled pass row — the contract visit-sync-pass-backlog.ts validates. */
export interface VisitSyncPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: QueueVisitSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendVisitSyncRow(
  row: VisitSyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? visitSyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed visit-sync pass (syncQueueVisits).
 * A pass over an armed fleet with readable sources journals a clean
 * heartbeat row — the row records what the pass saw and a designed
 * absence (a missing queue file or merge-events ledger on an install
 * that never produced them, an unchanged dedup window's zero appends)
 * is not adverse evidence.
 */
export function appendVisitSyncPass(
  result: QueueVisitSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'visit-sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result), sourceDetail(result)];
  appendVisitSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, VISIT_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendVisitSyncPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendVisitSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, VISIT_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
