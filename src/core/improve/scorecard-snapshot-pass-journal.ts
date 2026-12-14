/**
 * scorecard-snapshot-pass-journal.ts — per-pass journal of the daemon's
 * fleet-scorecard snapshot producer.
 *
 * The daemon's `scorecard-snapshot` off-tick job (src/core/daemon/loop.ts)
 * runs snapshotScorecardIfDue (src/core/fleet/scorecard.ts) every twentieth
 * maintenance tick while foundry.selfImprove is armed — the producer that
 * appends the daily '7d' and '30d' fleet scorecard snapshots to
 * ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl, the journal
 * readScorecardTrend, the Growth charts, the fleet-history API and the
 * scorecard trend/history/source backlog feeds all read. Before the
 * daemon cadence the Verse fleet-history service was the journal's only
 * caller, so freshness depended on someone viewing the console; the
 * snapshot self-throttles to one append per 24h against the persisted
 * history, so most launches are a bounded history read that reports
 * 'fresh'.
 *
 * Its whole verdict — {wrote, state, failedWindows?} — was returned to
 * the tick wrapper and reduced to the ok/skipped/degraded phase state:
 * a pass whose due append was refused ('append-failed', with the failed
 * window(s)) or whose defensive catch fired ('error' — a history read,
 * scorecard compute or append threw inside) degraded the phase, but the
 * per-pass record itself was dropped, and a pass that threw before
 * reporting (a module load or contract failure —
 * snapshotScorecardIfDue is contracted never to throw) left only the
 * tick ledger's error bit. pass-journal-cadence-backlog.ts names the
 * missing heartbeat explicitly: scorecard-snapshot was the one
 * selfImprove+20 producer with no pass journal, so a wedged or
 * silently-refusing producer looked identical to a healthy throttle
 * check until the scorecard-history journal itself aged past its own
 * staleness bound.
 *
 * appendScorecardSnapshotPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded
 * {v:1, at, state, signals[], detail} row to
 * <runsDir>/metrics/improve-scorecard-snapshot.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendScorecardSnapshotPassError journals a pass that threw before
 * reporting. The cadence feed watches the journal for staleness; the
 * scorecard-history backlog feeds keep owning the frozen-journal
 * consequence fold, which cannot distinguish a refused append from a
 * pass that never ran.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * result fields — the only place that parses them):
 *  - 'pass-error'    — the pass reported state:'error' (the
 *                      snapshot's defensive catch fired: a history
 *                      read, a computeFleetScorecard or an
 *                      appendScorecardSnapshot threw inside — the
 *                      result carries no error text, so detail names
 *                      only the state) or threw before reporting
 *                      (appendScorecardSnapshotPassError), where the
 *                      bounded error text rides detail.
 *  - 'append-failed' — the pass reported state:'append-failed': both
 *                      windows were due (no fresh snapshot inside the
 *                      24h interval) but at least one
 *                      appendScorecardSnapshot returned false, so the
 *                      daily history journal missed a write it was
 *                      scheduled to land. The failed window(s) ride
 *                      detail as failed=<csv>.
 *
 * Designed absences emit NO signal: 'wrote' (both windows appended —
 * the healthy daily write), 'fresh' (both windows already inside the
 * 24h interval — the throttle working as designed, the common case on
 * a live fleet) and 'unsupported' (win32 withholds persistence by
 * design). A pass over a fleet with self-improvement off never
 * launches — expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own state word plus the failed-window list (scrubbed, bounded), and
 * nothing is inferred. A reported 'error' carries no tallies because
 * the result's catch-all discarded them — unknown is never zeroed.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ScorecardSnapshotIfDueResult } from '../fleet/scorecard.js';

/** Journal path relative to the runs dir: metrics/improve-scorecard-snapshot.jsonl. */
export const SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-scorecard-snapshot.jsonl');
/** Signal keys kept per row; the vocabulary is the two adverse pass states. */
export const SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact state line, never a payload. */
export const SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS = 400;
/** Failed-window names kept inside an append-failed row's detail. */
const MAX_FAILED_WINDOWS = 4;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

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
 * Classify one completed pass into bounded adverse signals. The
 * pass-level failure leads; the designed absences ('wrote', 'fresh',
 * 'unsupported') emit none.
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
  if (result.state === 'append-failed') signal('append-failed');
  return signals;
}

/** One journaled pass row — the contract the cadence feed validates. */
export interface ScorecardSnapshotPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ScorecardSnapshotIfDueResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

/** Compact recorded detail: the pass's own state word plus the failed windows when it named them. */
function passDetail(result: ScorecardSnapshotIfDueResult): string {
  const parts = [`result=${result.state}`];
  if (result.state === 'append-failed' && result.failedWindows !== undefined && result.failedWindows.length > 0) {
    parts.push(`failed=${result.failedWindows.slice(0, MAX_FAILED_WINDOWS).join(',')}`);
  }
  return parts.join(' ');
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
 * (snapshotScorecardIfDue). The daemon caller journals only passes
 * whose abort check still holds — a pass the tick abandoned before
 * completing writes no row. A healthy or designed-absence pass
 * journals a clean heartbeat row; a refused append lands as
 * 'append-failed' and a thrown-inside pass as 'pass-error', so a dead
 * persistence path stops looking identical to a healthy throttle
 * check.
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
 * job's catch path (a module load or contract failure inside the tick
 * wrapper; snapshotScorecardIfDue is contracted never to throw).
 * `detail` is the caller's error text; the pass never measured
 * anything, so the row carries no tallies — unknown is never zeroed.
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
    detail: scrubSecrets(detail.slice(0, MAX_ERROR_DETAIL_CHARS)).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
