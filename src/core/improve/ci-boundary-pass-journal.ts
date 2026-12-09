/**
 * ci-boundary-pass-journal.ts — per-pass journal of the daemon's
 * CI-boundary producer.
 *
 * The daemon's `ci-boundary-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncCiBoundaries (src/core/fleet/ci-boundary-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which scans the bounded jobs-ledger tail for
 * published fleet jobs' pull requests, polls each unresolved candidate's
 * check suite via `gh pr view --json headRefOid,statusCheckRollup,state`,
 * and appends the suite's real ci_start/ci_complete boundaries into
 * metrics/jobs.jsonl — the rows job-latency's check_wait/ci/merge phases,
 * visit-sync's pr-ci and merge-queue stations and reward-feed's ciWallMs
 * read but nothing else produced. Its result — {state, ledgerState,
 * ledgerTruncated, stateFile, candidates, stateJobs, ghReads, ghFailures,
 * stampedStart, stampedComplete, settled, pending, malformed} — was
 * returned to the tick wrapper and reduced to the ok/degraded/skipped
 * verdict the tick ledger keeps: a pass whose jobs ledger could not be
 * read ('ledger-blocked' — dedup unverifiable, nothing appended or
 * persisted), whose dedup state file was degraded (every pass then runs
 * without durable gh-miss streaks and dead retirements), whose gh reads
 * all failed, whose read budget saturated with candidates still pending,
 * or whose ledger tail carried malformed lines looked identical to a
 * healthy pass stamping nothing new — and a reported 'error' carried no
 * failure text at all (the sync's catch discarded it) while a pass that
 * threw before reporting left only the tick ledger's error bit.
 *
 * CiBoundarySyncResult now carries the bounded error text and this
 * journal records every completed pass: appendCiBoundaryPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-ci-boundary-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendCiBoundaryPassError journals a pass that threw before
 * reporting. ci-boundary-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog. Signal keys: 'pass-error',
 * 'src-ledger-<state>', 'ledger-blocked', 'src-statefile-<state>',
 * 'gh-all-failed', 'gh-cap-saturated', 'ledger-malformed'.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (an
 *                            unexpected failure or a failed ledger
 *                            append — the bounded result.error text
 *                            rides detail) or threw before reporting
 *                            (appendCiBoundaryPassError): tallies stay
 *                            inside detail only — unknown, never
 *                            zeroed.
 *  - 'src-ledger-<state>'  — the jobs-ledger tail read behind the
 *                            pass's scan and append gate reported a
 *                            non-'read' state the pass cannot stamp
 *                            honestly from: 'missing' | 'unreadable' |
 *                            'not-file' — 'unreadable'/'not-file' on a
 *                            'ledger-blocked' pass (nothing was
 *                            appended or persisted — dedup is
 *                            unverifiable without a readable seen-set),
 *                            and 'missing' on an 'ok' pass (the pass
 *                            completed against an empty scan — on a
 *                            fleet with self-improvement armed the job
 *                            only launches on the cadence, so an absent
 *                            jobs ledger is dark evidence for every
 *                            ci_start/ci_complete consumer, not a
 *                            designed gap — the same call the sibling
 *                            pass journals make for their primary
 *                            sources).
 *  - 'ledger-blocked'      — the pass reported 'ledger-blocked' but
 *                            no usable ledger read state: the block
 *                            itself is the adverse fact (dedup
 *                            unverifiable, nothing appended), the
 *                            specific state unreported.
 *  - 'src-statefile-<state>' — the dedup state file
 *                            (metrics/ci-boundaries.json) read as
 *                            'unreadable' | 'not-file' | 'degraded':
 *                            the writer's tolerant reader empties on
 *                            every content failure, so each pass then
 *                            runs with no durable dedup — gh-miss
 *                            streaks, dead retirements and mid-flight
 *                            completion polls are forgotten and a rolled
 *                            ledger tail can reopen stamps. 'missing'
 *                            is the clean never-persisted state (every
 *                            candidate settled, or first run) and emits
 *                            no signal.
 *  - 'gh-all-failed'       — state:'ok' with ghReads > 0 and
 *                            ghFailures === ghReads: every gh pr view
 *                            call this pass returned no usable document
 *                            — an auth, connectivity or rate-limit
 *                            outage across all candidates. Partial
 *                            failure is per-job evidence the state
 *                            file's ghMisses already records; only a
 *                            pass with zero successes is pass-level.
 *  - 'gh-cap-saturated'    — state:'ok' with ghReads at
 *                            CI_BOUNDARY_MAX_GH_READS and pending > 0:
 *                            the pass exhausted its per-pass read
 *                            budget with candidates still awaiting
 *                            windows — stamping throughput cannot keep
 *                            up with the publish rate while this
 *                            recurs.
 *  - 'ledger-malformed'    — state:'ok' with malformed > 0: the
 *                            jobs-ledger tail carries lines that are
 *                            not JSON objects — torn writes or dialect
 *                            drift in metrics/jobs.jsonl that every
 *                            ledger consumer skips silently.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon caller
 * does not journal aborted passes at all), a 'missing' dedup state
 * file, a truncated ledger tail (the bounded read clipping older bytes
 * is normal — dedup still covers the state file plus retained rows,
 * and the detail line marks the truncation), settled/pending tallies
 * on a quiet fleet (zero candidates over a readable ledger is the
 * designed steady state — most passes have nothing new to stamp), and
 * a pass over a fleet with self-improvement off — the job simply does
 * not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the ledger and state-file read states formatted
 * compactly (scrubbed, bounded), and nothing is inferred. A
 * state:'error' result journals 'pass-error' with the bounded error
 * text only — its zeroed tallies are untrusted and never printed as
 * measured. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { CI_BOUNDARY_MAX_GH_READS, type CiBoundarySyncResult } from '../fleet/ci-boundary-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-ci-boundary-sync.jsonl. */
export const CI_BOUNDARY_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-ci-boundary-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the two source cells plus the pass-level keys. */
export const CI_BOUNDARY_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const CI_BOUNDARY_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The jobs-ledger read states that signal: 'missing' only on a
 * completed pass (a blocked pass already signals through the same
 * src-ledger-<state> key), 'unreadable'/'not-file' on either — the
 * ledger gates every append and scan.
 */
const ADVERSE_LEDGER_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file']);
/** The dedup state file's read states that signal — 'missing' is the clean never-persisted state. */
const ADVERSE_STATE_FILE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'degraded']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function ciBoundaryRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: ciBoundaryRunsDir()). */
export function ciBoundaryPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? ciBoundaryRunsDir(), CI_BOUNDARY_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the two source cells in ledger-then-statefile
 * order so the same pass always yields the same row, then the gh and
 * ledger-content verdicts — meaningful only once the pass reported
 * 'ok' (a blocked pass measured no gh work and scanned no lines).
 */
function classifyPass(result: CiBoundarySyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= CI_BOUNDARY_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  if (result.state === 'ledger-blocked') {
    // The pass did no work: without a readable seen-set dedup is
    // unverifiable, so nothing was appended or persisted. Name the
    // ledger's read state when the pass reported one; a blocked pass
    // whose state went unreported still signals — 'ok' would lie.
    const ledgerState = result.ledgerState;
    signal(typeof ledgerState === 'string' && ADVERSE_LEDGER_STATES.has(ledgerState)
      ? `src-ledger-${ledgerState}`
      : 'ledger-blocked');
  } else if (result.state === 'ok' && result.ledgerState === 'missing') {
    // A completed pass over an absent jobs ledger: the scan folded
    // empty while state-held jobs could still stamp — on an armed
    // fleet the missing primary evidence ledger is dark evidence for
    // every ci_start/ci_complete consumer, not a designed gap.
    signal('src-ledger-missing');
  }
  if (typeof result.stateFile === 'string' && ADVERSE_STATE_FILE_STATES.has(result.stateFile)) {
    signal(`src-statefile-${result.stateFile}`);
  }
  if (result.state === 'ok') {
    if (typeof result.ghReads === 'number' && result.ghReads > 0
        && result.ghFailures === result.ghReads) {
      signal('gh-all-failed');
    }
    if (typeof result.ghReads === 'number' && result.ghReads >= CI_BOUNDARY_MAX_GH_READS
        && typeof result.pending === 'number' && result.pending > 0) {
      signal('gh-cap-saturated');
    }
    if (typeof result.malformed === 'number' && result.malformed > 0) {
      signal('ledger-malformed');
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: CiBoundarySyncResult): string {
  const ledger = typeof result.ledgerState === 'string'
    ? `${result.ledgerState}${result.ledgerTruncated ? '+T' : ''}`
    : 'unreported';
  const parts: Array<readonly [string, number | string | null | undefined]> = [
    ['state', result.state],
    ['ledger', ledger],
    ['stateFile', result.stateFile],
    ['candidates', result.candidates],
    ['stateJobs', result.stateJobs],
    ['ghReads', result.ghReads],
    ['ghFailures', result.ghFailures],
    ['stampedStart', result.stampedStart],
    ['stampedComplete', result.stampedComplete],
    ['settled', result.settled],
    ['pending', result.pending],
    ['malformed', result.malformed],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract ci-boundary-pass-backlog.ts validates. */
export interface CiBoundaryPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: CiBoundarySyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendCiBoundaryRow(
  row: CiBoundaryPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? ciBoundaryPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed ci-boundary pass (syncCiBoundaries).
 * A pass over an armed fleet with a readable jobs ledger and dedup
 * state journals a clean heartbeat row — the row records what the pass
 * saw and a designed absence (a missing dedup file on first run, an
 * unchanged evidence window's zero candidates) is not adverse evidence.
 */
export function appendCiBoundaryPass(
  result: CiBoundarySyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'ci-boundary sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendCiBoundaryRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, CI_BOUNDARY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendCiBoundaryPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCiBoundaryRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, CI_BOUNDARY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
