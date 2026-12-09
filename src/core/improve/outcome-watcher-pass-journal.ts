/**
 * outcome-watcher-pass-journal.ts — per-pass journal of the daemon's
 * real-world outcome watcher.
 *
 * The resident daemon's ancillary stage `outcome-watcher`
 * (src/core/daemon/loop.ts, inside runAncillaryMaintenance's shared
 * 60-second observation budget) runs scanRealWorldOutcomes
 * (src/core/fleet/outcome-watcher.ts) on the foundry.outcomeWatcher
 * gate — DEFAULT ON — which scans each merged judge trace's repo
 * history for a reverting commit or a near-term overlapping fix and
 * records the finding as a signed post-merge observation
 * (fleet/post-merge-observations.jsonl): the real-world outcome
 * evidence judge calibration, learned routing's revert discount and
 * the post-merge backlog feeds all read. The scan self-throttles to
 * one pass per 6h through ~/.ashlr/outcome-watcher.json, paginates
 * candidates through the monitoring cursor in production mode, and
 * never throws — every failure mode rides the OutcomeScan result:
 * {scanned, reverts, followUps, skipped, throttled, sourceComplete,
 * candidateLimitReached, incompleteSources, recordFailures,
 * skippedReason}. The ancillary stage discarded that whole result:
 * only a thrown pass reached noteAncillaryFailure, so a scan whose
 * judge-trace, proposals-inbox, enrollment or monitoring-cursor
 * reads kept reporting degraded — coverage the pass itself marks
 * sourceComplete:false — looked identical to a healthy quiet window,
 * a candidate set pressing the per-pass bound looked identical to a
 * drained one, and detected reverts/follow-ups the observations
 * ledger refused with its 'failed' disposition left no tally at all.
 * Because a degraded pass never refreshes the throttle, the watcher
 * re-scans every eligible maintenance tick until a clean pass lands —
 * exactly the recurrence this journal exists to make visible.
 *
 * appendOutcomeWatcherPass writes one bounded {v:1, at, state,
 * signals[], detail} row per completed SCAN to
 * <runsDir>/metrics/improve-outcome-watcher.jsonl — healthy scans
 * included, so the journal doubles as the pass's heartbeat — and
 * appendOutcomeWatcherPassError journals a pass that threw before
 * reporting. outcome-watcher-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the scan's own
 * result fields — the only place that parses them):
 *  - 'pass-error'                 — the pass threw before reporting
 *                                    (appendOutcomeWatcherPassError):
 *                                    tallies stay inside detail only —
 *                                    unknown, never zeroed.
 *  - 'src-enrollment'             — incompleteSources 'enrollment': a
 *                                    canonical enrolled repo path was
 *                                    missing or non-canonical, so the
 *                                    pass refused before scanning.
 *  - 'src-judge-traces'           — incompleteSources 'judge-traces':
 *                                    the judge-trace ledger read
 *                                    reported degraded/incomplete
 *                                    sourceQuality, so merged-trace
 *                                    candidates were withheld.
 *  - 'src-proposals'              — incompleteSources 'proposals': the
 *                                    applied-proposals read reported
 *                                    incomplete/degraded, so proposal-
 *                                    derived candidates were withheld
 *                                    (production mode returns early).
 *  - 'src-monitoring-cursor'      — incompleteSources 'monitoring-
 *                                    cursor': the monitoring cursor
 *                                    read reported degraded, so sweep
 *                                    pagination could not be trusted.
 *  - 'src-cursor-persist'         — incompleteSources 'cursor-persist':
 *                                    a saveMonitoringCursor write was
 *                                    refused, so sweep progress could
 *                                    not be recorded.
 *  - 'src-observations-ledger'    — recordFailures > 0: detected
 *                                    reverts/follow-ups the post-merge
 *                                    observations ledger refused with
 *                                    its 'failed' disposition — outcome
 *                                    evidence detected but never
 *                                    persisted.
 *  - 'candidate-limit'            — candidateLimitReached: the
 *                                    non-production candidate bound
 *                                    (MAX_OUTCOME_PROPOSALS) truncated
 *                                    the sweep.
 *
 * Designed absences journal NO row at all: a throttled pass is the
 * 6h cadence working (the watcher runs every eligible maintenance
 * tick and would otherwise flood the journal with designed-silence
 * rows), and an interrupted pass carries skippedReason — the shared
 * ancillary budget's own skip, already recorded by the tick phase
 * ledger and its daemon:ancillary-skip audit. Per-candidate skips
 * (inconclusive inspections, missing repo dirs, semantic write
 * refusals) stay in the detail tallies only — data quality, not a
 * dark channel. A pass over an install with outcomeWatcher disabled
 * or a stopped daemon simply writes nothing — expected silence, not
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the named sources formatted compactly (scrubbed,
 * bounded), and nothing is inferred. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the scan it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { OutcomeScan } from '../fleet/outcome-watcher.js';

/** Journal path relative to the runs dir: metrics/improve-outcome-watcher.jsonl. */
export const OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-outcome-watcher.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source cells plus the pass-level keys. */
export const OUTCOME_WATCHER_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Incomplete-source identifiers kept per row — mirrors the writer's own bound. */
const MAX_INCOMPLETE_SOURCES = 8;
/** Per-source character bound inside the detail's sources list. */
const MAX_SOURCE_CHARS = 48;

/**
 * The outcome-watcher's incompleteSources identifiers mapped to signal
 * keys — the only vocabulary the backlog fold recognizes. An identifier
 * the writer never emits signals nothing (the raw names still ride the
 * detail line), so a future source name degrades to detail-only
 * evidence rather than a guessed cell.
 */
const SOURCE_SIGNALS: Record<string, string> = {
  'enrollment': 'src-enrollment',
  'judge-traces': 'src-judge-traces',
  'proposals': 'src-proposals',
  'monitoring-cursor': 'src-monitoring-cursor',
  'cursor-persist': 'src-cursor-persist',
};

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function outcomeWatcherRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: outcomeWatcherRunsDir()). */
export function outcomeWatcherPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? outcomeWatcherRunsDir(), OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed scan into bounded adverse signals. Named
 * sources lead in the writer's own order, then the candidate bound,
 * then refused observation writes — deterministic for the same result.
 */
function classifyPass(result: OutcomeScan): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= OUTCOME_WATCHER_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  for (const source of (result.incompleteSources ?? []).slice(0, MAX_INCOMPLETE_SOURCES)) {
    const key = SOURCE_SIGNALS[source];
    if (key !== undefined) signal(key);
  }
  if (result.candidateLimitReached === true) signal('candidate-limit');
  if ((result.recordFailures ?? 0) > 0) signal('src-observations-ledger');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: OutcomeScan): string {
  const sources = (result.incompleteSources ?? [])
    .slice(0, MAX_INCOMPLETE_SOURCES)
    .map((source) => source.slice(0, MAX_SOURCE_CHARS));
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['scanned', result.scanned],
    ['reverts', result.reverts],
    ['followUps', result.followUps],
    ['skipped', result.skipped],
    ['complete', result.sourceComplete],
    ['candidateLimit', result.candidateLimitReached === true ? 'reached' : undefined],
    ['recordFailures', (result.recordFailures ?? 0) > 0 ? result.recordFailures : undefined],
    ['sources', sources.length > 0 ? sources.join(',') : undefined],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract outcome-watcher-pass-backlog.ts validates. */
export interface OutcomeWatcherPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy scan. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendOutcomeWatcherRow(
  row: OutcomeWatcherPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? outcomeWatcherPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed outcome-watcher scan
 * (scanRealWorldOutcomes). A scan whose evidence reads were all
 * healthy journals a clean heartbeat row — the row records what the
 * pass saw, and per-candidate skips (inconclusive inspections,
 * semantic write refusals) stay tallies, never signals. Returns
 * whether a row was written: throttled and budget-interrupted passes
 * are designed absences and journal nothing.
 */
export function appendOutcomeWatcherPass(
  result: OutcomeScan,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): boolean {
  if (result.throttled === true || result.skippedReason !== undefined) return false;
  const signals = classifyPass(result);
  appendOutcomeWatcherRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS),
  }, opts);
  return true;
}

/**
 * Append one row for a pass that threw before reporting — the
 * ancillary stage's catch path (a module load failure or an
 * unexpected throw inside the scan). `detail` is the caller's
 * scrubbed error text; the pass never measured anything, so the row
 * carries no tallies — unknown is never zeroed.
 */
export function appendOutcomeWatcherPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendOutcomeWatcherRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
