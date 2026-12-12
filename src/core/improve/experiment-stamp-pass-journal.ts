/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * experiment arm-label stamper.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which verifies the experiment journal, folds
 * its live-exposure records (canary/expanded) and stamps the resolved
 * `ab=<id> arm=<candidate|control>` labels into each eligible
 * router-queue.md line's attribute envelope: the allocation dispatchd's
 * metric writer copies onto the jobs.jsonl rows the per-arm outcome fold
 * tallies into completedPerArm. Its result — {applied, attempts,
 * journalState, queueState, jobsState, liveExperiments, jobsTruncated,
 * plan, error} — was returned to the tick wrapper and reduced to the
 * ok/degraded/skipped verdict the tick ledger keeps: a pass whose
 * experiment journal read corrupt, whose queue or jobs tail degraded,
 * or whose ready.lock rewrite exhausted its attempts all looked
 * identical to a healthy pass that found nothing to stamp — and a pass
 * that threw before reporting left only the tick ledger's error bit.
 *
 * appendExperimentStampPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the same resolution the sibling feeds apply).
 * Healthy passes write rows too (signals: []): the journal doubles as
 * the pass's heartbeat — pass-journal-cadence-backlog.ts already watches
 * this exact path — and a future signal fold reads the same rows.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported error (the ready.lock
 *                            rewrite kept losing the before-snapshot
 *                            race through every attempt — 'queue-
 *                            changed') or threw before reporting
 *                            (appendExperimentStampPassError): the
 *                            stamp could not land, so live exposure
 *                            allocated nothing this pass.
 *  - 'src-journal-<state>' — the verified experiment journal's read
 *                            reported 'corrupt' | 'unreadable' |
 *                            'not-file' | 'too-large': unverifiable
 *                            exposure never allocates, so the pass
 *                            stamps nothing while the tick only sees
 *                            a throw. 'missing' emits NO signal — an
 *                            install that never recorded an experiment
 *                            has no live exposure, a designed absence —
 *                            and 'read' is the healthy verdict.
 *  - 'src-queue-<state>'   — the router-queue.md read reported
 *                            'unreadable' | 'not-file' | 'too-large' |
 *                            'error': the write target degraded, so
 *                            the pass planned on whatever the file
 *                            gave or stopped before planning.
 *                            'missing' and 'not-read' emit NO signal —
 *                            an absent queue file is an empty queue
 *                            and 'not-read' means the pass ended before
 *                            the read (no live exposure), both designed.
 *  - 'src-jobs-<state>'    — the jobs-ledger tail read reported
 *                            'unreadable' | 'not-file' | 'too-large' |
 *                            'error': the executed-set the stamp skips
 *                            on cannot be trusted, so already-
 *                            dispatched jobs could be re-attributed.
 *                            'missing' and 'not-read' emit NO signal —
 *                            the jobs tail is secondary dedup evidence
 *                            here (the queue file is the write target),
 *                            so an absent ledger is a designed
 *                            first-run absence, not dark evidence.
 *  - 'arm-none-drawn'      — the plan counted READY/CLAIMED candidates
 *                            whose arm draw resolved 'none' (or refused)
 *                            despite live exposure: the record's
 *                            authorizedCandidatePermille is 0 or the
 *                            task id failed validation — declared
 *                            unreachable for canary/expanded records,
 *                            so observing it is contract drift worth
 *                            recording, never a quiet skip.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon caller
 * does not journal aborted passes at all), a 'missing' experiment
 * journal or queue file, 'not-read' secondary states (the pass never
 * reached them — no live exposure), a truncated jobs tail (the bounded
 * read clipping older bytes is normal — the detail line marks it +T),
 * editsTruncated (the per-pass edit cap draining a backlog is bounded
 * loss by design — the next pass continues), alreadyLabeled/executed/
 * running skips (the dedup mechanism working), and a pass over a fleet
 * with self-improvement off — the job simply does not launch, which is
 * expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus per-source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. Missing result fields
 * (a partial report) stay absent from detail — unknown is never
 * zeroed. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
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
const MAX_DETAIL_PARTS = 14;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * Source read states that always signal: a present-but-broken,
 * unverifiable or over-bound file is never a designed absence.
 * 'missing' and 'not-read' are handled per-source below.
 */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);
/** The experiment journal's own read states — 'corrupt' joins the adverse set: unverifiable exposure never allocates. */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'corrupt']);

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
 * failure leads, then the source cells in journal-queue-jobs order so
 * the same pass always yields the same row, then the arm-draw anomaly —
 * meaningful only once a plan exists (a pass that stopped before
 * planning counted no draws).
 */
function classifyPass(result: ExperimentStampResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_STAMP_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (typeof result.error === 'string' && result.error !== '') signal('pass-error');
  if (typeof result.journalState === 'string' && ADVERSE_JOURNAL_STATES.has(result.journalState)) {
    signal(`src-journal-${result.journalState}`);
  }
  if (typeof result.queueState === 'string' && ADVERSE_SOURCE_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (typeof result.jobsState === 'string' && ADVERSE_SOURCE_STATES.has(result.jobsState)) {
    signal(`src-jobs-${result.jobsState}`);
  }
  const noArm = result.plan?.counts?.noArm;
  if (typeof noArm === 'number' && noArm > 0) signal('arm-none-drawn');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ExperimentStampResult): string {
  const counts = result.plan?.counts;
  const parts: Array<readonly [string, number | string | boolean | undefined | null]> = [
    ['live', result.liveExperiments],
    ['cand', counts?.candidates],
    ['stamped', counts?.stamped],
    ['labeled', counts?.alreadyLabeled],
    ['exec', counts?.executed],
    ['running', counts?.running],
    ['noarm', counts?.noArm],
    ['editCap', result.plan?.editsTruncated],
    ['applied', result.applied],
    ['att', result.attempts],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** Compact per-source read-state suffix; +T marks a truncated jobs tail. */
function sourceDetail(result: ExperimentStampResult): string {
  const journal = typeof result.journalState === 'string' ? result.journalState : 'unreported';
  const queue = typeof result.queueState === 'string' ? result.queueState : 'unreported';
  const jobs = typeof result.jobsState === 'string'
    ? `${result.jobsState}${result.jobsTruncated === true ? '+T' : ''}`
    : 'unreported';
  return `src=journal:${journal} queue:${queue} jobs:${jobs}`;
}

/** One journaled pass row — the contract the cadence feed and any signal fold validate. */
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
  if (typeof result.error === 'string' && result.error !== '') return 'error';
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
 * (syncExperimentStamps). A pass over an armed fleet with readable
 * sources journals a clean heartbeat row — the row records what the
 * pass saw and a designed absence (no live exposure, an absent queue
 * file, an absent jobs tail) is not adverse evidence.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported error means the stamps could not land — the bounded
  // error text leads the detail, then the still-trustworthy plan
  // tallies and per-source states.
  const detail = typeof result.error === 'string' && result.error !== ''
    ? [`error=${result.error.slice(0, MAX_ERROR_DETAIL_CHARS)}`, tallyDetail(result), sourceDetail(result)]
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
