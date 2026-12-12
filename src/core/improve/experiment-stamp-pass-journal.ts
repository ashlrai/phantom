/**
 * experiment-stamp-pass-journal.ts — per-pass journal of the daemon's
 * live-exposure arm allocator.
 *
 * The daemon's `experiment-stamp` off-tick job (src/core/daemon/
 * loop.ts) runs syncExperimentStamps
 * (src/core/improve/experiment-stamp.ts) on the self-improvement
 * cadence — every twentieth maintenance tick while selfImprove is
 * armed — which is the queue/dispatch writer src/core/improve/
 * activation.ts names as the remaining consumer: for every
 * improve.experiment.v1 record the digest-chained journal verifies in
 * live exposure (canary or expanded — the only states that may carry
 * candidatePermille), it resolves each READY/CLAIMED router-queue.md
 * line's arm through experimentArmForTask and stamps the
 * `ab=<id> arm=<candidate|control>` labels dispatchd's metric()
 * copies onto the jobs.jsonl rows the per-arm outcome fold tallies
 * into the completedPerArm evidence expand requires. Until this
 * writer existed, authorized exposure was recorded but never
 * allocated — and until this journal the pass's whole
 * ExperimentStampResult was reduced to the tick ledger's
 * ok/skipped/degraded verdict: a pass whose experiment journal
 * failed digest-chain verification, whose queue or jobs-ledger read
 * degraded, whose apply exhausted every ready.lock retry
 * ('queue-changed'), or whose plan capped out at
 * EXPERIMENT_STAMP_EDIT_MAX stamped lines looked identical to a
 * healthy pass over an empty queue — while live experiments starved
 * of the cohort evidence that is the only path to 'expanded'. A pass
 * that threw before reporting left only the tick ledger's error bit.
 *
 * appendExperimentStampPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — healthy and
 * designed-absence rows included, so the journal doubles as the
 * pass's heartbeat — and appendExperimentStampPassError journals a
 * pass that threw before reporting.
 * experiment-stamp-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported result.error (today the
 *                          only value is 'queue-changed': the stamped
 *                          queue kept moving under ready.lock through
 *                          every EXPERIMENT_STAMP_MAX_ATTEMPTS rewrite
 *                          attempts, so the labels never landed — the
 *                          bounded error text rides detail) or threw
 *                          before reporting
 *                          (appendExperimentStampPassError): tallies
 *                          stay inside detail only on the throw path —
 *                          unknown, never zeroed.
 *  - 'src-journal-<s>'   — journalState is 'corrupt', 'unreadable',
 *                          'not-file' or 'too-large', where <s> is the
 *                          readExperimentJournal state. The journal
 *                          gates everything: an unverifiable read
 *                          proves no live exposure, so the pass
 *                          stamps nothing while experiments sit in
 *                          canary/expanded waiting on cohorts.
 *                          'missing' never signals — no journal means
 *                          no experiment was ever registered, the
 *                          designed first-run absence.
 *  - 'src-queue-<s>'     — queueState is 'unreadable', 'not-file',
 *                          'too-large' or 'error'. The queue is the
 *                          stamp's write surface: an unreadable
 *                          router-queue.md means live exposure cannot
 *                          allocate while the phase records a
 *                          failure. 'missing' and 'not-read' never
 *                          signal — an absent queue file is the
 *                          daemon's own designed-absence skip, and
 *                          'not-read' means the pass stopped before
 *                          touching the file (no live exposure).
 *  - 'src-jobs-<s>'      — jobsState is 'unreadable', 'not-file',
 *                          'too-large' or 'error' AND the pass
 *                          actually reached the jobs read
 *                          (queueState 'read'): the jobs tail builds
 *                          the executed-set that keeps stamps off
 *                          already-dispatched jobs, so a degraded
 *                          read means post-hoc attribution risk the
 *                          plan cannot see. 'missing' and 'not-read'
 *                          never signal — a fleet that never
 *                          dispatched has no jobs ledger, and
 *                          'not-read' means the pass stopped before
 *                          the read. The reachability gate matters:
 *                          syncExperimentStamps initializes
 *                          jobsState to 'error' and only overwrites
 *                          it after a successful queue read, so a
 *                          queue failure leaves the unreached
 *                          sentinel — emitting src-jobs-* for it
 *                          would blame a ledger the pass never
 *                          opened.
 *
 * Designed absences emit NO signal: journalState 'missing' (no
 * registered experiments yet), liveExperiments 0 (every verified
 * record sits pre-exposure — nothing to allocate), queueState or
 * jobsState 'missing'/'not-read', jobsTruncated (the bounded tail
 * clipping older bytes is normal — the executed-set is a lower
 * bound, stated in detail), plan.editsTruncated (the per-pass edit
 * cap drains on later passes — bounded loss, not a failure),
 * plan.counts.noArm (the arm draw's fail-closed 'none' verdict is
 * unreachable for verified live exposure by contract — observed
 * counts stay in detail), and a pass over a fleet with
 * self-improvement off — the job simply does not launch, which is
 * expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the three source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A reported
 * result.error journals 'pass-error' with the bounded error text
 * leading detail — the plan tallies it carries were genuinely
 * measured before the apply failed, so they print alongside rather
 * than being zeroed. The append is synchronous, bounded and throws
 * on fs failure; the daemon caller treats it as best-effort so a
 * journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-stamp.jsonl. */
export const EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-stamp.jsonl');
/** Signal keys kept per row; the vocabulary is pass-error plus three bounded source cells. */
export const EXPERIMENT_STAMP_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The experiment journal's adverse read states — 'missing' is the
 * designed first-run absence (no experiment was ever registered) and
 * 'read' is clean.
 */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);
/**
 * The queue and jobs reads' adverse states. 'missing' is a designed
 * absence on both (an absent queue file is the daemon's skip verdict;
 * a never-dispatched fleet has no jobs ledger) and 'not-read' means
 * the pass stopped before the read — none of them signal.
 */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);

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
 * Classify one completed pass into bounded adverse signals. The
 * reported apply failure leads, then the three source cells in
 * journal-queue-jobs order so the same pass always yields the same
 * row. The jobs cell emits only when the pass reached the jobs read
 * (queueState 'read') — syncExperimentStamps leaves jobsState at its
 * 'error' initializer when the queue read fails first, and that
 * unreached sentinel is not evidence about the ledger.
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
  if (typeof result.queueState === 'string' && ADVERSE_SOURCE_STATES.has(result.queueState)) {
    signal(`src-queue-${result.queueState}`);
  }
  if (result.queueState === 'read'
      && typeof result.jobsState === 'string'
      && ADVERSE_SOURCE_STATES.has(result.jobsState)) {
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
    ['jobs', `${result.jobsState}${result.jobsTruncated ? '+T' : ''}`],
    ['live', result.liveExperiments],
    ['attempts', result.attempts],
    ['applied', result.applied],
    ['lines', counts?.lines],
    ['cand', counts?.candidates],
    ['stamped', counts?.stamped],
    ['labeled', counts?.alreadyLabeled],
    ['executed', counts?.executed],
    ['running', counts?.running],
    ['noArm', counts?.noArm],
    ['editsTrunc', result.plan?.editsTruncated],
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
 * (syncExperimentStamps). A pass over verified live exposure with
 * readable sources journals a clean heartbeat row — stamped counts,
 * source states and the plan tallies ride detail — and a designed
 * absence (no registered experiments, no live exposure, a missing
 * queue or jobs ledger) journals a clean row too: the journal
 * doubles as the pass's heartbeat either way.
 */
export function appendExperimentStampPass(
  result: ExperimentStampResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported apply failure leads detail with its bounded error
  // text; the plan tallies were genuinely measured before the apply
  // failed, so they print alongside rather than being zeroed.
  const detail = result.error !== undefined
    ? [`error=${result.error.slice(0, MAX_ERROR_DETAIL_CHARS)}`, tallyDetail(result)]
    : [tallyDetail(result)];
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
 * job's catch path (a module load, an unexpected syncExperimentStamps
 * throw or a deadline failure inside the tick wrapper). `detail` is
 * the caller's scrubbed error text; the pass never measured
 * anything, so the row carries no tallies — unknown is never zeroed.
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
    detail: scrubSecrets(detail.slice(0, MAX_ERROR_DETAIL_CHARS)).slice(0, EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
