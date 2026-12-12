/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * live-exposure arm-label writer.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on
 * the self-improvement cadence — every twentieth maintenance tick
 * while selfImprove is armed — which verifies the
 * improve.experiment.v1 journal's chain, folds the records in live
 * exposure (canary/expanded) and stamps each eligible READY/CLAIMED
 * router-queue.md line's `ab=<id> arm=<candidate|control>` labels under
 * ready.lock, so dispatchd's metric() copies them onto the jobs.jsonl
 * rows the per-arm outcome fold tallies into the completedPerArm
 * evidence expand requires. Its result — {applied, attempts,
 * journalState, queueState, jobsState, liveExperiments, jobsTruncated,
 * plan, error?} — was returned to the tick wrapper and reduced to the
 * ok/degraded/skipped verdict the tick ledger keeps: a pass whose
 * experiment journal read corrupt or unverifiable, whose queue or jobs
 * ledger could not be read, or whose apply exhausted its attempts on a
 * moving queue looked identical to a healthy pass over an idle window —
 * and the pass's tallies never left the tick phase.
 *
 * syncExperimentStamps never throws for input problems — they come
 * back as states — but the dynamic import or the call itself can
 * still throw before reporting, and this journal records every
 * completed pass: appendExperimentStampPass writes one bounded
 * {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendExperimentStampPassError journals a pass that threw before
 * reporting. experiment-stamp-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported error (the apply
 *                            exhausted EXPERIMENT_STAMP_MAX_ATTEMPTS
 *                            on a queue that kept moving — the
 *                            bounded 'queue-changed' text rides
 *                            detail) or threw before reporting
 *                            (appendExperimentStampPassError):
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *  - 'src-journal-<state>' — the experiment journal's read state is
 *                            'corrupt' | 'unreadable' | 'not-file' |
 *                            'too-large': the verified chain is the
 *                            pass's exposure gate, so a failed read
 *                            stamps nothing while live exposure
 *                            waits — dark evidence, not a designed
 *                            gap. 'missing' (no journal — no live
 *                            exposure) and 'read' emit no signal.
 *  - 'src-queue-<state>'   — the router-queue.md read state is
 *                            'missing' | 'unreadable' | 'not-file' |
 *                            'too-large' on a pass that reached the
 *                            queue (live exposure verified): the
 *                            stamp target is absent or unreadable
 *                            while authorized exposure waits, and
 *                            the daemon degrades the phase for it.
 *                            'error'/'not-read' are the sync's
 *                            not-reached sentinels (an aborted pass
 *                            the daemon never journals, or the
 *                            liveExperiments:0 early return) and
 *                            emit no signal.
 *  - 'src-jobs-<state>'    — the jobs ledger's read state is
 *                            'unreadable' | 'not-file' | 'too-large'
 *                            on a pass that reached it: the
 *                            executed-set fold failed, so dispatched
 *                            jobs cannot be told from stampable
 *                            ones. 'missing' is a designed
 *                            tolerance — the sync proceeds with an
 *                            empty executed set and the arm draw
 *                            stays deterministic per (experiment,
 *                            task) — and 'error'/'not-read' are the
 *                            same not-reached sentinels, so none of
 *                            those emit a signal.
 *
 * Designed absences emit NO signal: journalState 'missing' (no
 * experiment journal — nothing is in live exposure, the pass returns
 * before touching the queue), queueState/jobsState 'not-read' (the
 * same early return), jobsState 'missing' (empty executed set by
 * design), an idle queue's zero candidates (already-labeled,
 * executed and no-arm tallies are the mechanism working), and a pass
 * over a fleet with self-improvement off — the job simply does not
 * launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own source states plus tallies formatted compactly (scrubbed,
 * bounded), and nothing is inferred. A reported error still carries
 * its measured tallies — unlike the state:'error' syncs whose null
 * tallies are untrusted, this pass's plan was computed before the
 * apply failed, so the counts describe the last attempt honestly.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the three source cells plus the pass-level keys. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The experiment journal's adverse read states — the verified chain
 * is the pass's exposure gate, so every non-'read'/'missing' state
 * means unverifiable exposure and nothing stamps.
 */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);
/**
 * The queue's adverse read states on a pass that reached it.
 * 'missing' signals here — unlike the secondary ledgers — because
 * live exposure was verified and the stamp target is absent, which
 * the daemon degrades the phase for; 'error'/'not-read' are the
 * sync's not-reached sentinels and never signal.
 */
const ADVERSE_QUEUE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);
/**
 * The jobs ledger's adverse read states on a pass that reached it.
 * 'missing' stays a designed tolerance (empty executed set, arm draw
 * still deterministic) and 'error'/'not-read' are the not-reached
 * sentinels — none signal.
 */
const ADVERSE_JOBS_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);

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
 * failure leads when the apply reported an error, then the three
 * source cells in journal-then-queue-then-jobs order — the same order
 * the daemon's degraded check reads them — so the same pass always
 * yields the same row.
 */
function classifyPass(result: ExperimentStampResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_STAMP_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.error !== undefined) signal('pass-error');
  if (typeof result.journalState === 'string' && ADVERSE_JOURNAL_STATES.has(result.journalState)) {
    signal(`src-journal-${result.journalState}`);
  }
  if (typeof result.queueState === 'string' && ADVERSE_QUEUE_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (typeof result.jobsState === 'string' && ADVERSE_JOBS_STATES.has(result.jobsState)) {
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
    ['jobs', result.jobsState],
    ['live', result.liveExperiments],
    ['applied', result.applied],
    ['attempts', result.attempts],
    ['jobsTruncated', result.jobsTruncated],
    ['lines', counts?.lines],
    ['candidates', counts?.candidates],
    ['stamped', counts?.stamped],
    ['alreadyLabeled', counts?.alreadyLabeled],
    ['executed', counts?.executed],
    ['running', counts?.running],
    ['noArm', counts?.noArm],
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
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ExperimentStampResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.error !== undefined) return 'error';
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
 * journal, a readable queue and either a readable or genuinely absent
 * jobs ledger journals a clean heartbeat row — the row records what
 * the pass saw and a designed absence (no live exposure, an idle
 * queue, a missing jobs ledger's empty executed set) is not adverse
 * evidence.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  const parts: string[] = [];
  if (result.error !== undefined) {
    parts.push(`error=${result.error.slice(0, MAX_ERROR_DETAIL_CHARS)}`);
  }
  parts.push(tallyDetail(result));
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(parts.filter((part) => part !== '').join('; ')).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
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
