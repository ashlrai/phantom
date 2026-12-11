/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * experiment arm-stamp pass.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/loop.ts)
 * runs syncExperimentStamps (src/core/improve/experiment-stamp.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which is the queue/dispatch writer
 * src/core/improve/activation.ts names as the remaining consumer: for
 * every improve.experiment.v1 record the digest-chained journal verifies
 * in live exposure (canary or expanded — the only states that may carry
 * candidatePermille) whose kind has a per-job dispatch surface
 * (EXPERIMENT_PER_JOB_KINDS — routing and prompt; a skill or loop policy
 * is not a property of one dispatched job, so stamping its labels would
 * fold task-mix noise into the per-arm tallies expand reads) it resolves
 * each queued task's arm through experimentArmForTask and stamps the
 * `ab=<id> arm=<candidate|control>` labels into the job's
 * router-queue.md attribute envelope — the labels dispatchd's metric()
 * copies onto the jobs.jsonl rows the per-arm outcome fold
 * (src/core/router/experiment-arms.ts) tallies into the completedPerArm
 * evidence expand requires. Until this journal existed its whole
 * ExperimentStampResult — {journalState, queueState, jobsState,
 * liveExperiments, applied, attempts, plan counts, error} — was returned
 * to the tick wrapper and kept only as the ok/degraded bit plus a thrown
 * message: a pass whose verified-chain journal read went corrupt, whose
 * queue or jobs-ledger read degraded, or whose apply kept losing the
 * ready.lock race looked identical to a healthy pass with nothing
 * eligible to stamp — and a pass that threw before reporting was
 * settled onto the tick ledger with no durable trace at all.
 *
 * appendExperimentStampPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-experiment-stamp.jsonl
 * — the runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the same resolution the sibling
 * feeds apply). Healthy passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat — it is already the name
 * pass-journal-cadence-backlog.ts watches — and
 * experiment-stamp-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass threw before reporting
 *                            (appendExperimentStampPassError): a module
 *                            load, deadline or contract failure inside
 *                            the tick wrapper. Tallies stay inside
 *                            detail only — unknown, never zeroed.
 *  - 'apply-exhausted'     — result.error is set: the queue moved under
 *                            ready.lock on every apply attempt
 *                            ('queue-changed' after EXPERIMENT_STAMP_MAX_ATTEMPTS),
 *                            so the computed arm stamps never persisted.
 *                            Recurring means live exposure keeps failing
 *                            to reach queued work on a contended queue.
 *  - 'src-journal-<state>' — one signal when journalState is not 'read'
 *                            or 'missing': 'corrupt' (the digest chain
 *                            failed verification — unverifiable exposure
 *                            stamps nothing), 'unreadable', 'not-file' or
 *                            'too-large'. 'missing' is the designed
 *                            absence — no experiment journal means no
 *                            registered exposure, nothing to allocate.
 *  - 'src-queue-<state>'   — one signal when queueState is not 'read',
 *                            'missing' or 'not-read': 'unreadable',
 *                            'not-file', 'too-large' or 'error' — the
 *                            pass cannot see queued work and stamps
 *                            nothing. 'missing' is the designed absence
 *                            (no queue file means no queued work) and
 *                            'not-read' means the pass stopped before
 *                            the queue read (no live exposure, or an
 *                            abort), never a failure.
 *  - 'src-jobs-<state>'    — one signal when jobsState is not 'read',
 *                            'missing', 'not-read' or 'error':
 *                            'unreadable' or 'not-file' — the
 *                            dispatched-job guard is blind and the
 *                            pass breaks before planning rather than
 *                            stamp post-hoc. 'missing' is the
 *                            designed absence the sync itself
 *                            accepts: with no jobs ledger there is
 *                            no recorded dispatch, so the executed
 *                            set is honestly empty — the same
 *                            acceptance the bounded-tail aged-out
 *                            case already documents. 'error' and
 *                            'not-read' are the sync's not-reached
 *                            sentinels, not read verdicts:
 *                            jobsState starts 'error' and is only
 *                            overwritten after the queue reads
 *                            'read' (readLedgerTail itself returns
 *                            no 'error' state), so 'error' means
 *                            the pass broke at the queue read
 *                            before ever attempting the jobs
 *                            tail — the queue signal already names
 *                            that failure — while 'not-read' is
 *                            the live=0 early return. Signaling
 *                            either would claim a jobs-ledger
 *                            failure that never happened.
 *
 * Designed absences emit NO signal: a 'missing' journal, queue or jobs
 * ledger (above), a pass over verified exposure with zero live
 * experiments (the heartbeat row still lands — the job ran), an
 * all-labeled/all-executed queue (steady-state allocation, counts ride
 * detail), editsTruncated (the per-pass edit bound defers the rest to
 * the next pass — bounded work, not degradation) and noArm draws
 * (unreachable for live exposure by contract — fail-closed). A
 * 'skill'/'loop' experiment's noJobSurface report is experiment-backlog's
 * live-exposure cell, not this pass's failure.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * derive from the result's own state fields, detail is the pass's own
 * tallies plus its per-source read states formatted compactly (scrubbed,
 * bounded), and nothing is inferred. A thrown pass journals 'pass-error'
 * with the bounded error text only — it never measured anything, so the
 * row carries no tallies and unknown is never zeroed. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the pass
 * it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the state fields' own vocabularies plus the two pass-level keys. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 24;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 20;
/**
 * journalState values that are designed absences or healthy reads — every
 * other reported state (corrupt, unreadable, not-file, too-large, and any
 * future verdict) means the verified-chain read failed and unverifiable
 * exposure stamps nothing.
 */
const JOURNAL_OK_STATES: ReadonlySet<string> = new Set(['read', 'missing']);
/**
 * queueState values that are designed absences or reads the pass never
 * reached — 'not-read' covers the live=0 early return and the abort
 * path ('error' is unreachable here: the first attempt always assigns
 * the real queue read state). Every other reported state means the
 * pass could not do its work.
 */
const QUEUE_OK_STATES: ReadonlySet<string> = new Set(['read', 'missing', 'not-read']);
/**
 * jobsState values that are designed absences or reads the pass never
 * reached — 'not-read' covers the live=0 early return, and 'error' is
 * the sync's not-reached sentinel (jobsState starts 'error' and is only
 * overwritten after the queue reads 'read'; readLedgerTail returns no
 * 'error' state of its own), so it means the pass broke at the queue
 * read, never a jobs-ledger failure. Every other reported state means
 * the dispatched-job guard could not be consulted.
 */
const JOBS_OK_STATES: ReadonlySet<string> = new Set(['read', 'missing', 'not-read', 'error']);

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
 * failure leads, then the three input reads in journal→queue→jobs order
 * so the same pass always yields the same row. Each source signals on
 * its own non-OK state vocabulary — 'missing' stays detail-only on all
 * three (designed absences above), and 'not-read' on queue/jobs means
 * the pass stopped before that read, never a failure.
 */
function classifyPass(result: ExperimentStampResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_STAMP_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.error !== undefined) signal('apply-exhausted');
  if (typeof result.journalState === 'string' && !JOURNAL_OK_STATES.has(result.journalState)) {
    signal(`src-journal-${result.journalState}`);
  }
  if (typeof result.queueState === 'string' && !QUEUE_OK_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (typeof result.jobsState === 'string' && !JOBS_OK_STATES.has(result.jobsState)) {
    signal(`src-jobs-${result.jobsState}`);
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function detailFor(result: ExperimentStampResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['journal', result.journalState],
    ['queue', result.queueState],
    ['jobs', result.jobsState],
    ['live', result.liveExperiments],
    ['attempts', result.attempts],
    ['applied', result.applied],
    ['jobsTrunc', result.jobsTruncated],
  ];
  const plan = result.plan;
  if (plan !== null && plan !== undefined) {
    const c = plan.counts;
    parts.push(
      ['lines', c.lines],
      ['cand', c.candidates],
      ['stamped', c.stamped],
      ['labeled', c.alreadyLabeled],
      ['executed', c.executed],
      ['running', c.running],
      ['noarm', c.noArm],
      ['editsTrunc', plan.editsTruncated],
      ['noSurface', plan.noJobSurfaceExperiments],
    );
  } else {
    parts.push(['plan', 'none']);
  }
  if (result.error !== undefined) parts.push(['error', result.error]);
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
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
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
 * (syncExperimentStamps). A pass over verified exposure with every
 * input read and a landed or honestly-empty plan journals a clean
 * heartbeat row — the row records what the pass saw and a designed
 * absence (a missing journal, queue or jobs ledger, an all-labeled
 * queue) is not adverse evidence.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendExperimentStampRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(detailFor(result)).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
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
