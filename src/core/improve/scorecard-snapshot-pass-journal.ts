/**
 * scorecard-snapshot-pass-journal.ts — per-pass journal of the daemon's
 * fleet-scorecard snapshot producer.
 *
 * The daemon's `scorecard-snapshot` off-tick job (src/core/daemon/loop.ts)
 * runs snapshotScorecardIfDue (src/core/fleet/scorecard.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which reads the newest scorecard-history
 * records, self-throttles to one snapshot per day, computes both
 * trailing windows and appends the '7d'/'30d' records to
 * ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — the append-only journal
 * the scorecard trend fold, the Growth charts, the fleet-history API
 * and three scorecard backlog feeds read. Its result — {wrote, state,
 * failedWindows?, history?, error?} — was returned to the tick wrapper
 * and reduced to the ok/degraded/skipped verdict the tick ledger
 * keeps: a pass whose due snapshot append was refused for one or both
 * windows ('append-failed'), whose defensive catch fired ('error' —
 * with the failure text discarded entirely), or whose throttle read
 * came back degraded so the freshness verdict and any append ran on
 * partial history looked identical to a healthy pass over a quiet
 * window — and every completed pass left no durable trace outside the
 * tick ledger's bounded phase history.
 *
 * ScorecardSnapshotIfDueResult now carries the history read's own
 * source quality (history) and the catch's failure text (error), and
 * this journal records every completed pass: appendScorecardSnapshotPass
 * writes one bounded {v:1, at, state, signals[], detail} row per pass
 * to <runsDir>/metrics/improve-scorecard-snapshot.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and appendScorecardSnapshotPassError journals a pass that threw
 * before reporting. scorecard-snapshot-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (the
 *                            defensive catch fired — the history
 *                            read, scorecard compute, timestamp
 *                            conversion or snapshot append threw;
 *                            the bounded result.error text rides
 *                            detail) or threw before reporting
 *                            (appendScorecardSnapshotPassError):
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *  - 'append-failed'       — the pass was due but at least one
 *                            window's appendScorecardSnapshot
 *                            returned false: the scorecard-history
 *                            journal refused the write (the private
 *                            -directory identity check or the helper
 *                            failed), so the daily snapshot pipeline
 *                            is not landing while the daemon looks
 *                            healthy. The refused windows ride
 *                            detail.
 *  - 'src-history-degraded' — the scorecard-history read behind the
 *                            pass reported sourceState 'degraded' or
 *                            complete:false on a pass that was not
 *                            'unsupported': the throttle check's
 *                            freshness evidence was partial (an
 *                            io-error, a custody failure or a scan
 *                            limit), so 'fresh'/'wrote' verdicts and
 *                            any append ran on records the read could
 *                            not fully vouch for. The stop reasons
 *                            and invalid/unreadable counters ride
 *                            detail.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon
 * caller does not journal aborted passes at all), state:'fresh'
 * (both windows already inside the 24h interval — the designed
 * throttle, and the common case since the Verse fleet-history worker
 * also appends snapshots), state:'unsupported' (win32 withholds
 * persistence by design — its degraded+unsupported-platform history
 * read is the platform boundary, not damage, so the src-history
 * signal stays silent on it), a 'missing' history sourceState on a
 * first-run install (the pass appends against the clean empty
 * journal), and a pass over a fleet with self-improvement off — the
 * job simply does not launch, which is expected silence, not
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the history read's quality cells formatted
 * compactly (scrubbed, bounded), and nothing is inferred. A
 * state:'error' result journals 'pass-error' with the failure text
 * only — its absent history and tallies are untrusted and never
 * printed as measured. The append is synchronous, bounded and throws
 * on fs failure; the daemon caller treats it as best-effort so a
 * journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ScorecardSnapshotIfDueResult } from '../fleet/scorecard.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-scorecard-snapshot.jsonl. */
export const SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-scorecard-snapshot.jsonl');
/** Signal keys kept per row; the vocabulary is the two pass-level keys plus the one source cell. */
export const SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/** Stop reasons quoted inside a detail line before the shared bound. */
const MAX_HISTORY_REASONS = 5;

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
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads and returns early — an 'error' result measured nothing
 * trustworthy — then 'unsupported' is a designed platform absence that
 * emits nothing, then the append verdict and the history-read cell in
 * that order so the same pass always yields the same row.
 */
function classifyPass(result: ScorecardSnapshotIfDueResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= SCORECARD_SNAPSHOT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  if (result.state === 'unsupported') return signals;
  if (result.state === 'append-failed') signal('append-failed');
  const history = result.history;
  if (history !== undefined
      && (history.sourceState === 'degraded' || history.complete === false)) {
    signal('src-history-degraded');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ScorecardSnapshotIfDueResult): string {
  const history = result.history;
  const reasons = history !== undefined && history.stopReasons.length > 0
    ? history.stopReasons.slice(0, MAX_HISTORY_REASONS).join('+')
    : '';
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['wrote', result.wrote],
    ['failed', result.failedWindows !== undefined && result.failedWindows.length > 0
      ? result.failedWindows.join(',') : undefined],
    ['hist', history?.sourceState],
    ['histComplete', history !== undefined ? history.complete : undefined],
    ['histReasons', reasons === '' ? undefined : reasons],
    ['histInvalid', history?.invalidRows],
    ['histUnread', history?.unreadableFiles],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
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
 * (snapshotScorecardIfDue). A pass whose history read was healthy and
 * whose due append landed — or whose designed throttle/unsupported
 * absence applied — journals a clean heartbeat row: the row records
 * what the pass saw and a designed absence is not adverse evidence.
 */
export function appendScorecardSnapshotPass(
  result: ScorecardSnapshotIfDueResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the failure
  // text the pass carried is the detail, never the absent tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'scorecard snapshot failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendScorecardSnapshotRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper, since snapshotScorecardIfDue itself never throws). `detail`
 * is the caller's scrubbed error text; the pass never measured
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
    detail: scrubSecrets(detail).slice(0, SCORECARD_SNAPSHOT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
