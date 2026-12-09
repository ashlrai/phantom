/**
 * telemetry-sync-pass-journal.ts — per-pass journal of the daemon's
 * agent-quality telemetry fold.
 *
 * The daemon's `telemetry-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncTelemetryEventsFromLedgers (src/core/metrics/telemetry-feed.ts)
 * on the self-improvement cadence — every twentieth maintenance tick
 * while selfImprove is armed — which folds the bounded tail of
 * metrics/jobs.jsonl plus the reward-signal and revert joins into the
 * session.started / usage / session.ended / pr.merged / pr.reverted
 * rows of metrics/events.jsonl: the agent-quality outcome channel
 * scoring.quality(), `phm metrics recommend` and the telemetry-*
 * backlog feeds read. Emission is first-write-wins per job and event
 * signature, deduplicated by markers in metrics/telemetry-feed.jsonl
 * because the rollup SUMS usage events — a replayed pass must never
 * re-emit.
 *
 * Its result — {state, jobsState, jobsTruncated, jobsFolded, resolved,
 * emitted, deferred, refused} — was returned to the tick wrapper and
 * dropped except for the ok/error bit the tick ledger records: a pass
 * whose jobs ledger went missing or unreadable, whose marker journal
 * exceeded its read cap, whose per-pass emission bound left planned
 * events deferred, or whose recordEvent batch kept refusing candidates
 * at the write boundary all looked identical to a healthy pass over a
 * quiet window — state:'ok' either way — and a pass that threw before
 * reporting left only the tick ledger's error bit. Worse, the
 * recordEvent catch used to discard the refusal count entirely, so a
 * channel dropping EVERY planned event was indistinguishable from one
 * with nothing to emit; TelemetryFeedSyncResult.refused now counts
 * them and this journal records the tally.
 *
 * appendTelemetrySyncPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to
 * <runsDir>/metrics/improve-telemetry-sync.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as the
 * pass's heartbeat, and telemetry-sync-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported state:'error' (the jobs
 *                          ledger read failed, the marker journal
 *                          exceeded its read cap, or the clock
 *                          returned a non-finite time) or threw
 *                          before reporting (appendTelemetrySyncPassError).
 *  - 'src-jobs-<state>'  — the jobs ledger's reported read state is
 *                          adverse: 'missing' | 'unreadable' |
 *                          'not-file' | 'too-large'. The jobs ledger
 *                          is the fold's primary evidence — on a fleet
 *                          with self-improvement armed it must exist,
 *                          so its absence is dark evidence, not a
 *                          designed gap. 'injected' (tests) and
 *                          'unreported' (the pass ended before the
 *                          read ran) never signal.
 *  - 'refused-events'    — recordEvent refused planned events at the
 *                          write boundary (telemetry contract or
 *                          secret-shape violations, unsafe journal
 *                          file): evidence was folded but dropped at
 *                          emission, and refused marks stay unwritten
 *                          so the same events retry every pass.
 *  - 'deferred-events'   — the pass hit MAX_EVENTS_PER_PASS with
 *                          planned events still pending: the
 *                          events.jsonl backlog grows faster than one
 *                          pass drains.
 *
 * Designed absences emit NO signal: state:'skipped' (an aborted pass
 * measured nothing durable — the daemon caller does not journal it),
 * a truncated 'read' (the bounded tail clipping older bytes is normal
 * on a busy fleet — the detail line marks it), dedup tallies (jobs
 * already marked emit nothing — the mechanism working), fold skips
 * (jobs without dispatch evidence or awaiting a merge verdict plan
 * nothing — honest unknowns, not failures), and a pass over a fleet
 * with self-improvement off — the job simply does not launch, which
 * is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the jobs-ledger read state formatted compactly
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
import type { TelemetryFeedJobsState, TelemetryFeedSyncResult } from '../metrics/telemetry-feed.js';

/** Journal path relative to the runs dir: metrics/improve-telemetry-sync.jsonl. */
export const TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-telemetry-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const TELEMETRY_SYNC_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const TELEMETRY_SYNC_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 14;
/**
 * Jobs-ledger states that always signal when reported: a present-but-
 * broken or over-bound file is never a designed absence. 'missing'
 * signals separately below — it is adverse on an armed fleet but the
 * pass still completes 'ok', so it needs its own rule.
 */
const ADVERSE_JOBS_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function telemetrySyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: telemetrySyncRunsDir()). */
export function telemetrySyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? telemetrySyncRunsDir(), TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the jobs-ledger source cell, then the write-
 * boundary and deferral tallies — fixed order so the same pass always
 * yields the same row.
 */
function classifyPass(result: TelemetryFeedSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= TELEMETRY_SYNC_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') signal('pass-error');
  // The jobs ledger is the fold's primary evidence: on a fleet with
  // self-improvement armed it must exist, so 'missing' is dark
  // evidence here (the pass still reports 'ok' — the early return
  // designed for a ledger-free install). 'injected' and 'unreported'
  // carry no ledger verdict and never signal.
  if (result.jobsState === 'missing' || ADVERSE_JOBS_STATES.has(result.jobsState)) {
    signal(`src-jobs-${result.jobsState}`);
  }
  if (result.refused !== undefined && result.refused > 0) signal('refused-events');
  if (result.deferred !== undefined && result.deferred > 0) signal('deferred-events');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: TelemetryFeedSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | undefined]> = [
    ['state', result.state],
    ['jobs', result.jobsFolded],
    ['resolved', result.resolved],
    ['started', result.emitted?.started],
    ['usage', result.emitted?.usage],
    ['ended', result.emitted?.ended],
    ['merged', result.emitted?.merged],
    ['reverted', result.emitted?.reverted],
    ['deferred', result.deferred],
    ['refused', result.refused],
    ['trunc', result.jobsTruncated],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact jobs-ledger read-state suffix: `src=jobs:read+T` with a `+T`
 * marker on truncated tails, or `src=jobs:unreported` when the pass
 * never reached the read. Absent state stays 'unreported' — unknown is
 * never a guessed 'read'.
 */
function sourceDetail(result: TelemetryFeedSyncResult): string {
  const state: TelemetryFeedJobsState | undefined = result.jobsState;
  return `src=jobs:${state ?? 'unreported'}${result.jobsTruncated === true ? '+T' : ''}`;
}

/** One journaled pass row — the contract telemetry-sync-pass-backlog.ts validates. */
export interface TelemetrySyncPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: TelemetryFeedSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendTelemetrySyncRow(
  row: TelemetrySyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? telemetrySyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed telemetry-sync pass
 * (syncTelemetryEventsFromLedgers). A pass over an armed fleet with
 * the jobs ledger read and no write-boundary refusals journals a
 * clean heartbeat row — the row records what the pass saw and a
 * designed absence (a missing jobs ledger on a ledger-free install,
 * deduped emissions, fold skips) is not by itself adverse evidence
 * beyond the src-jobs-missing signal the armed-fleet rule assigns.
 */
export function appendTelemetrySyncPass(
  result: TelemetryFeedSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' zeroed its tallies — they are untrusted and
  // never print as measured; the bounded error text is the detail.
  const detail = result.state === 'error'
    ? [`error=${result.detail ?? 'telemetry feed sync failed'}`]
    : [tallyDetail(result), sourceDetail(result)];
  appendTelemetrySyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, TELEMETRY_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendTelemetrySyncPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendTelemetrySyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, TELEMETRY_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
