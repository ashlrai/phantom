/**
 * weight-replay-pass-journal.ts — per-pass journal of the daemon's
 * learned-weight replay producer.
 *
 * The daemon's `weight-replay-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncWeightReplay (src/core/router/weight-replay-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which folds the same bounded outcome projection
 * `phm eval dataset` uses into a router-eval.v1 dataset, replays the
 * learned weight table `phm fleet router-weights` proposes, the recorded
 * tune-weights journal table and the `logged` baseline policy through
 * evaluateRouterPolicy, and appends one
 * `router.weight-replay.v1` row to <runs>/metrics/router-weight-replay.jsonl
 * — the counterfactual verdict outcome-driven router tuning (docs/router/
 * tune.md) and `phm eval router --policy weights` read as latest_replay.
 * Its result — {state, ledgerState, journalState, journalTruncated,
 * datasetJobs, evidenceSha, appended, duplicate} — was returned to the
 * tick wrapper and reduced to the ok/degraded/skipped verdict the tick
 * ledger keeps: a pass whose jobs-ledger outcome fold went missing or
 * unreadable, whose replay journal could not be read (dedup unverifiable
 * — 'ledger-blocked', nothing appended), or whose fold produced an empty
 * dataset looked identical to a healthy pass over an unchanged evidence
 * window — and a pass that reported 'error' carried no failure text at
 * all (the sync's catch discarded it) while a pass that threw before
 * reporting left only the tick ledger's error bit.
 *
 * WeightReplaySyncResult now carries the bounded error text and this
 * journal records every completed pass: appendWeightReplayPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-weight-replay-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendWeightReplayPassError journals a pass that threw before
 * reporting. weight-replay-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (the
 *                            outcome read, row build, journal dedup
 *                            read or append threw inside the sync —
 *                            the bounded result.error text rides
 *                            detail) or threw before reporting
 *                            (appendWeightReplayPassError): tallies
 *                            stay inside detail only — unknown,
 *                            never zeroed.
 *  - 'src-ledger-<state>'  — the pass reported state:'unavailable',
 *                            where <state> is the outcome fold's
 *                            jobs-ledger read state: 'missing' |
 *                            'unreadable' | 'not-file' | 'too-large'.
 *                            Every non-'read' state signals: on a
 *                            fleet with self-improvement armed the
 *                            job only launches on the cadence, so a
 *                            missing jobs ledger is dark evidence —
 *                            the replay has no honest fold to score —
 *                            not a designed gap, the same call the
 *                            sibling pass journals make for their
 *                            primary sources.
 *  - 'src-journal-<state>' — the pass reported state:'ledger-blocked',
 *                            where <state> is the replay journal's
 *                            read state: 'unreadable' | 'not-file'.
 *                            The journal gates every append — without
 *                            a readable tail the newest row's evidence
 *                            hash is unverifiable, so nothing records
 *                            while the dedup set is broken. 'missing'
 *                            never reaches this state (a missing
 *                            journal is the clean first-run ledger the
 *                            pass appends against).
 *  - 'empty-dataset'       — state:'ok' with datasetJobs:0: the
 *                            outcome fold read cleanly yet produced
 *                            zero dataset jobs — either the fleet is
 *                            genuinely idle or the ledger dialect
 *                            drifted past what the router-eval
 *                            dataset fold recognizes, and the tallies
 *                            alone cannot tell those apart (the
 *                            learn-propose 'empty-fold' precedent).
 *
 * Designed absences emit NO signal: state:'skipped' (an aborted pass —
 * the daemon caller does not journal aborted passes at all), a
 * 'missing' replay journal (first run — the pass appends against the
 * clean empty ledger), a truncated journal tail (the bounded read
 * clipping older bytes is normal — dedup still covers the newest row,
 * and the detail line marks the truncation), duplicate:true (content-
 * hash dedup is the mechanism working — an unchanged evidence window
 * appends nothing by design), and a pass over a fleet with
 * self-improvement off — the job simply does not launch, which is
 * expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the two ledger read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded error text only —
 * its zeroed tallies are untrusted and never printed as measured.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { WeightReplaySyncResult } from '../router/weight-replay-sync.js';

/** Journal path relative to the runs dir: metrics/improve-weight-replay-sync.jsonl. */
export const WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-weight-replay-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the two source cells plus the pass-level keys. */
export const WEIGHT_REPLAY_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const WEIGHT_REPLAY_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 10;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The outcome fold's jobs-ledger read states that signal on
 * state:'unavailable' — the fold's primary source, whose absence on
 * an armed fleet is dark evidence (the sibling journals' call).
 */
const ADVERSE_LEDGER_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);
/** The replay journal's read states that signal on state:'ledger-blocked' — 'missing' never blocks an append. */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function weightReplayRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: weightReplayRunsDir()). */
export function weightReplayPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? weightReplayRunsDir(), WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the two source cells in ledger-then-journal order
 * so the same pass always yields the same row, then the empty-dataset
 * verdict last — it is only meaningful once the fold reported.
 */
function classifyPass(result: WeightReplaySyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= WEIGHT_REPLAY_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
  } else {
    if (result.state === 'unavailable'
        && typeof result.ledgerState === 'string'
        && ADVERSE_LEDGER_STATES.has(result.ledgerState)) {
      signal(`src-ledger-${result.ledgerState}`);
    }
    if (result.state === 'ledger-blocked'
        && typeof result.journalState === 'string'
        && ADVERSE_JOURNAL_STATES.has(result.journalState)) {
      signal(`src-journal-${result.journalState}`);
    }
    // The empty-dataset verdict needs the fold's own completeness
    // evidence: state 'ok' means the outcome read reported 'read' and
    // a row was computed — a zero dataset count over a readable ledger
    // is a genuine empty window or a dialect the fold no longer
    // recognizes, which the tallies cannot tell apart. An unavailable
    // or blocked pass never reaches it — the src-* signals already
    // name the dark channel — and an unreported datasetJobs (a partial
    // result) stays silent: unknown is not an empty dataset.
    if (result.state === 'ok' && result.datasetJobs === 0) {
      signal('empty-dataset');
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: WeightReplaySyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['ledger', result.ledgerState],
    ['journal', `${result.journalState ?? 'unreported'}${result.journalTruncated ? '+T' : ''}`],
    ['datasetJobs', result.datasetJobs],
    ['appended', result.appended],
    ['duplicate', result.duplicate],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract weight-replay-pass-backlog.ts validates. */
export interface WeightReplayPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: WeightReplaySyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendWeightReplayRow(
  row: WeightReplayPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? weightReplayPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed weight-replay pass
 * (syncWeightReplay). A pass over an armed fleet with a readable
 * outcome fold and a working replay journal journals a clean heartbeat
 * row — the row records what the pass saw and a designed absence (a
 * missing replay journal on first run, an unchanged evidence window's
 * dedup hit) is not adverse evidence.
 */
export function appendWeightReplayPass(
  result: WeightReplaySyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'weight-replay sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendWeightReplayRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, WEIGHT_REPLAY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendWeightReplayPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendWeightReplayRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, WEIGHT_REPLAY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
