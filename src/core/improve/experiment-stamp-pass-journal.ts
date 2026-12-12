/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * experiment arm-stamping pass.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which verifies the digest-chained
 * improve.experiment.v1 journal, folds its live-exposure (canary /
 * expanded) experiments, and stamps ab=/arm= labels onto READY/CLAIMED
 * router-queue.md lines so dispatchd copies them onto every jobs.jsonl
 * row — the completedPerArm evidence experiment expansion requires.
 * The journal is chain-verified first: unverifiable exposure stamps
 * nothing, and lines already labeled or already dispatched are never
 * touched.
 *
 * Its result — {journalState, queueState, jobsState, liveExperiments,
 * jobsTruncated, plan, applied, attempts, error} — was returned to the
 * tick wrapper and dropped except for the ok/error bit the tick ledger
 * records: a pass whose experiment journal read 'corrupt', whose queue
 * or jobs ledger read 'unreadable'/'not-file'/'too-large'/'error', or
 * whose apply exhausted its rewrite attempts all looked identical to a
 * healthy pass over a fleet with no live exposure — the common
 * early-return case — and a pass that threw before reporting left only
 * the tick ledger's error bit. improve-experiment-stamp.jsonl has sat
 * in the cadence feed's PASS_JOURNAL_CADENCE_WATCHED list "preceding
 * its producer" since the feed landed; this module is that producer.
 *
 * appendExperimentStampPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs). Healthy passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat, and
 * experiment-stamp-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported error (its apply loop
 *                            exhausted EXPERIMENT_STAMP_MAX_ATTEMPTS on
 *                            a moving queue — 'queue-changed') or threw
 *                            before reporting (appendExperimentStampPassError).
 *  - 'src-journal-<state>' — the experiment journal's reported read
 *                            state is adverse: 'corrupt' (the
 *                            digest chain failed verification —
 *                            unverifiable exposure, so the pass
 *                            stamped nothing) | 'unreadable' |
 *                            'not-file' | 'too-large'. 'missing' is a
 *                            designed absence — no experiment has ever
 *                            been journaled on this install — and never
 *                            signals.
 *  - 'src-queue-<state>'   — the router-queue.md read state is adverse:
 *                            'unreadable' | 'not-file' | 'too-large' |
 *                            'error'. 'missing' (no queue file yet) and
 *                            'not-read' (the pass ended before touching
 *                            it — no live exposure or an abort) are
 *                            designed absences and never signal.
 *  - 'src-jobs-<state>'    — the jobs-ledger tail read state is adverse:
 *                            'unreadable' | 'not-file' | 'too-large' |
 *                            'error'. 'missing' is the sync's own
 *                            tolerated absence (an empty executed-set
 *                            only widens what may stamp; the pass still
 *                            completes) and 'not-read' the early-return
 *                            sentinel — neither signals.
 *  - 'edits-truncated'     — the plan hit EXPERIMENT_STAMP_EDIT_MAX with
 *                            eligible lines still unstamped: the queue's
 *                            stampable backlog grows faster than one
 *                            pass drains.
 *
 * Designed absences emit NO signal: a pass over a fleet with no live
 * exposure early-returns applied:false with queue/jobs 'not-read' — the
 * common healthy quiet case, journaled as a clean heartbeat; dedup
 * tallies (alreadyLabeled, executed, running, noArm) are the mechanism
 * working, not failures; and a fleet with self-improvement off simply
 * does not launch the job — expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * derive from the result's own fields, detail is the pass's own tallies
 * plus the three source read states formatted compactly (scrubbed,
 * bounded), and nothing is inferred. A result carrying error journals
 * 'pass-error' with the bounded error text only — its plan tallies are
 * untrusted and never printed as measured. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the three sources plus the pass-level keys. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 12;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/**
 * Read states that always signal when reported, per source — the same
 * degraded verdict the daemon's tick wrapper derives. 'missing' and
 * 'not-read' are designed absences for every source and never appear
 * here; the experiment journal's own 'corrupt' is adverse (unverifiable
 * exposure) while a missing journal is a designed empty install.
 */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);
const ADVERSE_FILE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);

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
 * failure leads, then the three source cells in journal/queue/jobs
 * order, then the edit-cap tally — fixed order so the same pass always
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
  if (ADVERSE_JOURNAL_STATES.has(result.journalState)) signal(`src-journal-${result.journalState}`);
  if (ADVERSE_FILE_STATES.has(result.queueState)) signal(`src-queue-${result.queueState}`);
  if (ADVERSE_FILE_STATES.has(result.jobsState)) signal(`src-jobs-${result.jobsState}`);
  if (result.plan?.editsTruncated === true) signal('edits-truncated');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ExperimentStampResult): string {
  const counts = result.plan?.counts;
  const parts: Array<readonly [string, number | string | boolean | undefined]> = [
    ['state', result.error !== undefined ? 'error' : 'ok'],
    ['live', result.liveExperiments],
    ['applied', result.applied],
    ['attempts', result.attempts],
    ['candidates', counts?.candidates],
    ['stamped', counts?.stamped],
    ['labeled', counts?.alreadyLabeled],
    ['executed', counts?.executed],
    ['running', counts?.running],
    ['noArm', counts?.noArm],
    ['editsTrunc', result.plan?.editsTruncated],
    ['jobsTrunc', result.jobsTruncated],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact three-source read-state suffix: `src=journal:read queue:read
 * jobs:read+T` with a `+T` marker on a truncated jobs tail, or
 * `src=...:not-read` when the pass ended before touching a file. Absent
 * states stay 'not-read'/'unreported' — unknown is never a guessed
 * 'read'.
 */
function sourceDetail(result: ExperimentStampResult): string {
  return `src=journal:${result.journalState} queue:${result.queueState} jobs:${result.jobsState}${result.jobsTruncated === true ? '+T' : ''}`;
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
 * (syncExperimentStamps). A pass over an armed fleet whose three source
 * reads landed and whose apply stayed inside its edit cap journals a
 * clean heartbeat row — the row records what the pass saw and a
 * designed absence (no live exposure, a missing experiment journal or
 * queue on a fresh install, deduped or already-dispatched lines) is not
 * by itself adverse evidence beyond the src-* signal the armed-fleet
 * rule assigns.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported error means the apply loop exhausted its attempts on a
  // moving queue — the plan tallies are still the last measured plan,
  // but the pass did not land its edits, so the error text leads the
  // detail and the tallies stay as recorded context.
  const detail = result.error !== undefined
    ? [`error=${result.error}`, tallyDetail(result), sourceDetail(result)]
    : [tallyDetail(result), sourceDetail(result)];
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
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
