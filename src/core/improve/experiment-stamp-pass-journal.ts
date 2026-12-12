/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * live-experiment arm allocator.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on
 * the self-improvement cadence — every twentieth maintenance tick
 * while selfImprove is armed — which verifies the digest-chained
 * improve.experiment.v1 journal, folds its live-exposure records
 * (canary/expanded — the only states that may carry
 * candidatePermille) and stamps the `ab=<id> arm=<candidate|control>`
 * labels onto each undispatched READY/CLAIMED router-queue.md line.
 * dispatchd copies those labels onto every jobs.jsonl row it writes,
 * so they are the ONLY allocation evidence the per-arm outcome fold
 * (src/core/router/experiment-arms.ts), `phm improve experiment
 * observe` and the prompt-cohort evaluator's completedPerArm tallies
 * read — the evidence the `expand` transition demands. Until this
 * journal its whole ExperimentStampResult — {journalState,
 * queueState, jobsState, liveExperiments, jobsTruncated, plan
 * counts, applied, attempts, error} — was returned to the tick
 * wrapper and reduced to an ok/degraded/skipped verdict: which of the
 * three reads went dark, how many experiments were live, how the
 * candidates split across stamped/already-labeled/executed/no-arm,
 * whether the per-pass edit bound truncated and whether the queue
 * rewrite landed all evaporated at the phase boundary.
 *
 * appendExperimentStampPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as the
 * pass's heartbeat, and experiment-stamp-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'            — the pass reported error (apply
 *                              retries exhausted on a moved queue —
 *                              'queue-changed') or threw before
 *                              reporting (appendExperimentStampPassError):
 *                              the stamp plan existed but never
 *                              landed, and a thrown pass measured
 *                              nothing durable.
 *  - 'src-journal-<state>'   — the experiment journal's read state is
 *                              'unreadable', 'not-file', 'too-large'
 *                              or 'corrupt'. 'corrupt' is the
 *                              digest-chain verification failing —
 *                              every guarded experiment write fails
 *                              closed on it and this pass stamps
 *                              nothing. 'missing' stays detail-only:
 *                              a host that never recorded an
 *                              experiment has no live exposure to
 *                              allocate — the designed absence.
 *  - 'src-queue-<state>'     — the router-queue.md read state is
 *                              'unreadable', 'not-file', 'too-large'
 *                              or 'error'. 'missing' stays
 *                              detail-only (no queue file means no
 *                              dispatchable lines — a designed
 *                              absence) and 'not-read' means the
 *                              pass ended before reaching the queue
 *                              (no live exposure, or an abort
 *                              mid-plan) — it never read, so it is
 *                              not evidence.
 *  - 'src-jobs-<state>'      — the jobs-ledger tail read state is
 *                              anything but 'read'/'not-read',
 *                              'missing' included: on a fleet whose
 *                              self-improvement cadence launched
 *                              this pass the outcome ledger must
 *                              exist, so its absence is dark
 *                              evidence — and it specifically blinds
 *                              this pass's executed-set guard, so
 *                              already-dispatched jobs become
 *                              stampable (the arm draw stays
 *                              deterministic, but the guard the
 *                              module wrote to avoid post-hoc
 *                              attribution ran empty). 'not-read'
 *                              again means the pass never reached
 *                              the jobs tail.
 *  - 'no-arm'                — the plan recorded candidates whose
 *                              arm draw returned 'none': the module
 *                              calls that unreachable for live
 *                              exposure and fail-closed, so a single
 *                              row is already anomalous — a live
 *                              record whose allocation cannot
 *                              resolve, or a label vocabulary the
 *                              allocator no longer recognizes.
 *  - 'edits-truncated'       — the plan hit EXPERIMENT_STAMP_EDIT_MAX
 *                              with eligible lines remaining: the
 *                              queue is growing stamped work faster
 *                              than one pass retires it. Recurring
 *                              truncation means allocation lags
 *                              enqueue.
 *
 * Designed absences emit NO signal: 'missing' on the experiment
 * journal and the queue (above), 'not-read' on the queue and jobs
 * reads (the pass ended before needing them — no live exposure is
 * the common case), jobsTruncated on a 'read' tail (the bounded
 * tail clipping older bytes is normal on a busy fleet — the detail
 * line marks it), alreadyLabeled/executed/running tallies (the
 * steady state of a stamped, dispatched queue), a zero `stamped`
 * count with live exposure (every candidate already labeled or
 * dispatched is correct allocation, not starvation — the
 * outcome-side cell in experiment-backlog.ts owns the
 * stamped-jobs-absent question), and a pass over a fleet with
 * self-improvement off — the job simply does not launch, which is
 * expected silence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the three source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A pass reporting
 * error journals 'pass-error' with the bounded error text only —
 * its plan tallies describe a write that never landed and are not
 * printed as measured allocation. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the pass it
 * records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 10;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 20;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Journal read states that signal: a present-but-broken or over-bound file is never a designed absence. 'missing' is the designed empty source. */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'corrupt']);
/** Queue/jobs read states that signal: the same adverse set plus 'error' (an unexpected read failure). 'missing' and 'not-read' are designed. */
const ADVERSE_FILE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);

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
 * failure leads, then the three source reads in journal→queue→jobs
 * order so the same pass always yields the same row, then the plan
 * anomalies — they are only meaningful once every read reported.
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
  if (result.jobsState !== 'read' && result.jobsState !== 'not-read') signal(`src-jobs-${result.jobsState}`);
  if ((result.plan?.counts.noArm ?? 0) > 0) signal('no-arm');
  if (result.plan?.editsTruncated === true) signal('edits-truncated');
  return signals;
}

/** Compact recorded-tally suffix: the pass's own counts, never inferred. */
function tallyDetail(result: ExperimentStampResult): string {
  const counts = result.plan?.counts;
  const parts: Array<readonly [string, number | string | boolean | undefined]> = [
    ['live', result.liveExperiments],
    ['lines', counts?.lines],
    ['cand', counts?.candidates],
    ['stamped', counts?.stamped],
    ['labeled', counts?.alreadyLabeled],
    ['executed', counts?.executed],
    ['running', counts?.running],
    ['noarm', counts?.noArm],
    ['applied', result.applied],
    ['attempts', result.attempts],
    ['jobsTrunc', result.jobsTruncated],
    ['editsTrunc', result.plan?.editsTruncated],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** Compact per-source read-state suffix: `src=journal:read queue:read jobs:read`. */
function sourceDetail(result: ExperimentStampResult): string {
  return `src=journal:${result.journalState} queue:${result.queueState} jobs:${result.jobsState}`;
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

function stateFor(signals: readonly string[], errored: boolean): 'ok' | 'degraded' | 'error' {
  if (errored) return 'error';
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
 * (syncExperimentStamps). A pass over an armed fleet with every read
 * healthy journals a clean heartbeat row — the row records what the
 * pass saw and a designed absence (no live exposure, a missing
 * journal or queue, an already-stamped dispatchable set) is not
 * adverse evidence.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported error means the stamp plan never landed — its tallies
  // describe allocation that did not happen and are not printed as
  // measured; the bounded error text is the detail. Source states
  // stay: they are the reads the pass actually completed.
  const detail = result.error !== undefined
    ? [`error=${result.error}`, sourceDetail(result)]
    : [tallyDetail(result), sourceDetail(result)];
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals, result.error !== undefined),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper, or an unexpected throw out of the sync). `detail` is the
 * caller's scrubbed error text; the pass never measured anything, so
 * the row carries no tallies — unknown is never zeroed.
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
