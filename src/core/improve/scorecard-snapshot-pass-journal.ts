/**
 * scorecard-snapshot-pass-journal.ts — per-pass journal of the daemon's
 * fleet-scorecard snapshot producer.
 *
 * The daemon's `scorecard-snapshot` off-tick job (src/core/daemon/loop.ts)
 * runs snapshotScorecardIfDue (src/core/fleet/scorecard.ts) on the
 * self-improvement cadence: it computes both trailing windows (7d, 30d)
 * and appends a snapshot to the persisted scorecard-history journal —
 * but only when the last snapshot is missing or older than the 24h
 * interval, self-throttling against the journal rather than in-process
 * state. Its result — {wrote, state, failedWindows?} — was settled onto
 * the tick ledger (wrote ok, fresh/unsupported skipped, the rest
 * degraded) but no per-pass series survived: a pass whose append was
 * refused for one window, or whose compute threw into the defensive
 * 'error' state, looked identical to a healthy throttled pass once the
 * tick's lastError rolled forward — and a pass that threw before
 * reporting left no durable trace at all.
 *
 * appendScorecardSnapshotPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-scorecard-snapshot.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy passes and
 * designed absences write rows too (signals: []): the journal doubles
 * as the pass's heartbeat, and scorecard-snapshot-pass-backlog.ts folds
 * the recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'     — the pass reported state:'error' (the defensive
 *                       catch-all fired: computeFleetScorecard,
 *                       readScorecardHistory or an append helper threw
 *                       inside the never-throws contract) or threw
 *                       before reporting (appendScorecardSnapshotPassError
 *                       — a module load or deadline failure inside the
 *                       tick wrapper).
 *  - 'append-failed'  — the pass was due but at least one window's
 *                       appendScorecardSnapshot returned false; the
 *                       refused window names ride the detail line. The
 *                       scorecard-history journal the Growth charts,
 *                       fleet-history API, readScorecardTrend and the
 *                       scorecard trend/history/source backlog feeds
 *                       all read stays stale while this recurs.
 *
 * Designed absences emit NO signal: 'fresh' (both windows already
 * inside the 24h interval — the throttle working) and 'unsupported'
 * (win32 withholds persistence by design) journal clean rows, and a
 * pass over a host where the daemon simply is not running journals
 * nothing — expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own state field, detail is the
 * pass's own state plus the refused window names (scrubbed, bounded),
 * and nothing is inferred. A state:'error' result journals 'pass-error'
 * with the state text only — its internals never reported, so nothing
 * is guessed at them. The append is synchronous, bounded and throws on
 * fs failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ScorecardSnapshotIfDueResult } from '../fleet/scorecard.js';

/** Journal path relative to the runs dir: metrics/improve-scorecard-snapshot.jsonl. */
export const SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-scorecard-snapshot.jsonl');
/** Signal keys kept per row; the vocabulary is two pass-level keys. */
export const SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact state line, never a payload. */
export const SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS = 300;
/** Refused-window names kept per detail line (the writer emits at most two). */
const MAX_DETAIL_WINDOWS = 4;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function scorecardSnapshotRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: scorecardSnapshotRunsDir()). */
export function scorecardSnapshotPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? scorecardSnapshotRunsDir(), SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. 'error'
 * leads (the pass measured nothing it could report); 'append-failed'
 * follows (a due snapshot did not fully land). 'wrote', 'fresh' and
 * 'unsupported' are healthy or designed-absence outcomes and emit no
 * signal.
 */
function classifyPass(result: ScorecardSnapshotIfDueResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') signal('pass-error');
  else if (result.state === 'append-failed') signal('append-failed');
  return signals;
}

/** Compact pass-state suffix: the result's own state plus refused window names when present. */
function passDetail(result: ScorecardSnapshotIfDueResult): string {
  const parts = [`state=${result.state}`];
  if (result.failedWindows !== undefined && result.failedWindows.length > 0) {
    parts.push(`failed=${result.failedWindows.slice(0, MAX_DETAIL_WINDOWS).join(',')}`);
  }
  return parts.join(' ');
}

/** One journaled pass row — the contract scorecard-snapshot-pass-backlog.ts validates. */
export interface ScorecardSnapshotPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ScorecardSnapshotIfDueResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendScorecardSnapshotRow(
  row: ScorecardSnapshotPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? scorecardSnapshotPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed scorecard-snapshot pass
 * (snapshotScorecardIfDue). A pass that wrote, throttled fresh or hit
 * the designed win32 boundary journals a clean heartbeat row — the row
 * records what the pass saw and a designed absence is not adverse
 * evidence.
 */
export function appendScorecardSnapshotPass(
  result: ScorecardSnapshotIfDueResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendScorecardSnapshotRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(passDetail(result)).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendScorecardSnapshotPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendScorecardSnapshotRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
