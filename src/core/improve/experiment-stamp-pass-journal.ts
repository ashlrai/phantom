/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * experiment arm-label allocator.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on
 * the self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which verifies the digest-chained
 * improve.experiment.v1 journal, folds its live-exposure records
 * (canary/expanded, the only states that may carry candidatePermille)
 * and stamps `ab=<id> arm=<candidate|control>` labels onto READY/CLAIMED
 * router-queue.md lines under ready.lock — the labels dispatchd's
 * metric() copies onto every jobs.jsonl row the per-arm outcome fold
 * tallies into completedPerArm, the evidence expand requires. Until
 * this journal its whole ExperimentStampResult — {applied, attempts,
 * journalState, queueState, jobsState, jobsTruncated, liveExperiments,
 * plan} — was returned to the tick wrapper and reduced to the
 * ok/degraded/skipped verdict the tick ledger keeps: a pass whose
 * experiment journal failed digest verification, whose queue or jobs
 * ledger read degraded, or whose apply exhausted its rewrite attempts
 * looked identical to a healthy pass over an unchanged queue — and a
 * pass that threw before reporting left only the tick ledger's error
 * bit. Worse, pass-journal-cadence-backlog.ts already watches
 * metrics/improve-experiment-stamp.jsonl for staleness, but nothing
 * wrote it: the cadence feed's missing-journal-is-clean rule meant the
 * watched entry could never fire — a wedged or gate-regressed pass
 * would go dark silently.
 *
 * appendExperimentStampPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-experiment-stamp.jsonl
 * — the runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs) — healthy passes and designed
 * absences included, so the journal doubles as the pass's heartbeat,
 * and appendExperimentStampPassError journals a pass that threw before
 * reporting. experiment-stamp-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'            — the pass threw before reporting
 *                              (appendExperimentStampPassError): a
 *                              module load, deadline or unexpected
 *                              failure inside the job — tallies stay
 *                              inside detail only, unknown never
 *                              zeroed.
 *  - 'apply-failed'          — result.error set: the plan computed
 *                              stampable edits but the queue rewrite
 *                              never landed inside the attempt bound
 *                              ('queue-changed' — router-queue.md
 *                              moved under ready.lock on every
 *                              attempt). The bounded error text rides
 *                              detail.
 *  - 'src-journal-<state>'   — journalState in {corrupt, unreadable,
 *                              not-file, too-large}: the
 *                              improve.experiment.v1 journal's own
 *                              read state. 'corrupt' is the digest
 *                              chain failing verification — no live
 *                              exposure could be trusted, so nothing
 *                              allocates. 'missing' never signals:
 *                              no journal means no registered
 *                              experiments — the common designed
 *                              absence on an install that never ran
 *                              an experiment.
 *  - 'src-queue-<state>'     — queueState in {unreadable, not-file,
 *                              too-large, error}: router-queue.md's
 *                              readLedgerFile state once live
 *                              exposure exists. 'missing' and
 *                              'not-read' never signal: the pass
 *                              stops before the queue read when no
 *                              live exposure exists ('not-read'),
 *                              and a missing queue under live
 *                              exposure is the tick's own designed
 *                              absence (skipTickPhase), not dark
 *                              evidence.
 *  - 'src-jobs-<state>'      — jobsState in {unreadable, not-file,
 *                              too-large, error}: the jobs ledger
 *                              tail's read state. 'missing' and
 *                              'not-read' never signal: a fleet that
 *                              never dispatched has no execution
 *                              evidence by design, and 'not-read'
 *                              means the pass stopped before the
 *                              fold (no live exposure or an aborted
 *                              read).
 *
 * Designed absences emit NO signal: journalState 'missing' (no live
 * exposure — most installs), queueState/jobsState 'missing' or
 * 'not-read', a truncated jobs tail (the bounded read clipping older
 * bytes is normal — the executed-set stays a lower bound, marked +T
 * in detail), plan.editsTruncated (the per-pass edit bound is
 * self-draining — the next pass continues where this one stopped),
 * plan.counts.noArm (a live record granting candidatePermille 0
 * allocates nothing by design — fail-closed, not broken), and a pass
 * over a fleet with self-improvement off — the job simply does not
 * launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own states and plan tallies formatted compactly (scrubbed,
 * bounded), and nothing is inferred. Fields a partial result never
 * reported (the daemon's own tests stub a three-field result) stay
 * absent from detail — unknown is never a guessed zero. The append
 * is synchronous, bounded and throws on fs failure; the daemon
 * caller treats it as best-effort so a journal problem never stalls
 * the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is three source cells plus the two pass-level keys. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Error text kept inside an apply-failed row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The experiment journal's read states that signal — 'missing' is the
 * designed absence (no registered experiments), 'read' is clean.
 */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);
/**
 * The queue and jobs ledgers' read states that signal — 'missing' is
 * each channel's designed absence (an absent queue under live exposure
 * is the tick's own skip; a fleet that never dispatched has no jobs
 * rows) and 'not-read' means the pass stopped before the fold.
 */
const ADVERSE_LEDGER_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function experimentStampRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: experimentStampRunsDir()). */
export function experimentStampPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? experimentStampRunsDir(), EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * apply failure leads, then the three source cells in journal-then-
 * queue-then-jobs order so the same pass always yields the same row.
 */
function classifyPass(result: ExperimentStampResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_STAMP_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.error !== undefined) signal('apply-failed');
  if (typeof result.journalState === 'string' && ADVERSE_JOURNAL_STATES.has(result.journalState)) {
    signal(`src-journal-${result.journalState}`);
  }
  if (typeof result.queueState === 'string' && ADVERSE_LEDGER_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (typeof result.jobsState === 'string' && ADVERSE_LEDGER_STATES.has(result.jobsState)) {
    signal(`src-jobs-${result.jobsState}`);
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ExperimentStampResult): string {
  const counts = result.plan?.counts;
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['journal', result.journalState],
    ['queue', result.queueState],
    ['jobs', `${result.jobsState ?? 'unreported'}${result.jobsTruncated ? '+T' : ''}`],
    ['live', result.liveExperiments],
    ['applied', result.applied],
    ['attempts', result.attempts],
    ['lines', counts?.lines],
    ['candidates', counts?.candidates],
    ['stamped', counts?.stamped],
    ['labeled', counts?.alreadyLabeled],
    ['executed', counts?.executed],
    ['running', counts?.running],
    ['noArm', counts?.noArm],
    ['editsTruncated', result.plan?.editsTruncated === true ? true : undefined],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract experiment-stamp-pass-backlog.ts validates. */
export interface ExperimentStampPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'degraded' marks a pass that reported adverse evidence, 'error' a pass that threw. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendExperimentStampRow(
  row: ExperimentStampPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? experimentStampPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed experiment-stamp pass
 * (syncExperimentStamps). A pass over an armed fleet with a verified
 * journal, readable queue and jobs ledgers journals a clean heartbeat
 * row — the row records what the pass saw and a designed absence (no
 * live exposure, an absent queue or jobs ledger, an empty stamp plan)
 * is not adverse evidence.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // An apply failure measured the plan but never landed the write —
  // the bounded error text is the detail's tail, never the tallies.
  const detail = [
    tallyDetail(result),
    result.error !== undefined ? `error=${result.error.slice(0, MAX_ERROR_DETAIL_CHARS)}` : '',
  ];
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendExperimentStampPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
