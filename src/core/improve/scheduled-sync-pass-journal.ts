/**
 * scheduled-sync-pass-journal.ts — per-pass journal of the cloud
 * scheduler's standalone hourly sync jobs' results.
 *
 * Three scheduler jobs each wrap ONE total-function sync and keep only
 * its happy-path counts — every degraded state the sync computed was
 * then discarded:
 *
 *  - the bets job (syncBetScoring, src/core/metrics/bets-score-sync.ts)
 *    folds metrics/bets.jsonl first and, only while a bet is launched,
 *    runs the same scoreCycle `phm bets score` drives — the kill-fast
 *    lane's only scheduled leg. Its result carries intact (the ledger
 *    fold completed), the launched/decision tallies and reason
 *    'ledger-unavailable' | 'no-launched-bets' | 'score-failed' |
 *    'jobs-ledger-unreadable' (scoreCycle's own refusal when
 *    metrics/jobs.jsonl cannot be read and every bet observation
 *    would fold fabricated zeros).
 *  - the loop job (syncLoopReport, src/core/metrics/loop-sync.ts)
 *    gates on the selection-hints.json stamp and, about once a day,
 *    runs the full collectLoop + writeLoop that refreshes
 *    metrics/loop-<day>.json, selection-hints.json and bets-share.json
 *    — the artifacts loop-hints-backlog.ts and bottleneck-ideas.ts
 *    enforce a 72h bound on. Its result carries intact, fresh, wrote,
 *    hintsAt and reason 'hints-unreadable' | 'collect-failed' |
 *    'write-failed'.
 *  - the ciMetrics job (syncCiMetrics, src/core/ci-metrics.ts) gates
 *    on ci-metrics.json's saved generatedAt stamp and, about once a
 *    day, runs the gh sweep + merge + save that keeps the world
 *    model's ci.repos / ci.medianDailyTtgSeconds fields fresh. Its
 *    result carries intact, fresh, wrote, generatedAt, repos and
 *    reason 'metrics-unreadable' | 'compute-failed' | 'write-failed'.
 *  - the improve job's proposal-PR state sync
 *    (syncProposalPrStates, src/core/improve/proposal-pr-sync.ts)
 *    resolves every recorded draft proposal PR's GitHub lifecycle
 *    state on the same hourly cadence and appends changed verdicts
 *    to improve/proposal-pr-states.jsonl — the draft-proposal loop's
 *    only outcome signal. Its result carries intact, opened,
 *    pending, candidates, resolved, appended, unknown and reason
 *    'opened-unreadable' | 'states-unreadable' |
 *    'all-reads-unknown'.
 *
 * All four run on the scheduler's hourly cadence
 * (CLOUD_BETS_EVERY_MS / CLOUD_LOOP_EVERY_MS / CLOUD_CI_METRICS_EVERY_MS
 * / CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts — the
 * proposal-PR sync rides the improve job's tick) behind only the
 * unattended hold —
 * kill switch or pause — and each degrades the same ways: the gate
 * read of the standing artifact fails (intact:false — the pass is
 * blind: it cannot even evaluate freshness honestly, and for bets the
 * ledger it both scores from and appends to is the thing that broke),
 * the refresh work throws (score-failed / collect-failed /
 * compute-failed), or the persist step throws (write-failed — the
 * evidence was computed and lost). Until this journal the scheduler
 * logged each distinct reason once to stderr and dropped the result:
 * a sync failing every pass looked identical to a healthy one with
 * nothing new to record — launched bets sat unscored, the loop report
 * and ci-metrics froze past their consumers' staleness bounds, and
 * nothing anywhere carried the reason.
 *
 * appendScheduledSyncPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, sync, state,
 * signals[], detail, intact} row to
 * <runsDir>/metrics/improve-scheduled-syncs.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as each
 * sync's heartbeat — the syncs run once per hourly scheduler tick, so
 * the newest row per sync is never more than a few hours old while the
 * job lives, and scheduled-sync-backlog.ts folds both the recurring
 * adverse signals and a stalled sync into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the three syncs'
 * own result fields — the only place that parses them):
 *  - 'gate-unreadable' — intact:false: the pass's gate read of its
 *                         standing artifact failed (the bets ledger
 *                         fold, the hints stamp read, the ci-metrics
 *                         load). The pass's own reason names which
 *                         file ('ledger-unavailable',
 *                         'hints-unreadable', 'metrics-unreadable')
 *                         and rides the detail line — emitting it as
 *                         a second signal would count one failure
 *                         twice, so the gate reason is suppressed on
 *                         a broken-gate pass while every other
 *                         recorded reason stays adverse under its
 *                         own bounded key.
 *  - the pass's own adverse reason verbatim — 'score-failed',
 *                         'collect-failed', 'compute-failed',
 *                         'write-failed' — bounded slug keys the
 *                         writer's contract already fixes; a future
 *                         reason string stays visible under the same
 *                         bounded-key rule rather than being dropped.
 *  - 'pass-error'      — the pass threw before reporting (a contract
 *                         violation or module failure); tallies stay
 *                         null — unknown, never zeroed.
 *
 * Designed absences emit NO signal: bets 'no-launched-bets' (nothing
 * launched waits for a decision — the common case), the loop /
 * ci-metrics fresh-gate skips (fresh:true carries no reason at all),
 * and a proposal-PR pass with no recorded draft PRs or nothing left
 * to resolve (the sync records no reason for a clean empty pass).
 * Their rows still journal — the heartbeat is the point.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing is
 * inferred. `intact` stays structured because it is the field every
 * consumer quotes; every other tally rides the detail line as the
 * pass recorded it. The append is synchronous, bounded and throws on
 * fs failure; the scheduler caller treats it as best-effort so a
 * journal problem never stalls the sync.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SyncCiMetricsResult } from '../ci-metrics.js';
import type { SyncBetScoring } from '../metrics/bets-score-sync.js';
import type { SyncLoopReport } from '../metrics/loop-sync.js';
import type { ProposalPrStateSyncResult } from './proposal-pr-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-scheduled-syncs.jsonl. */
export const SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-scheduled-syncs.jsonl');
/** The scheduled sync jobs, discriminated on every row. */
export const SCHEDULED_SYNC_KINDS = ['bets-score', 'loop-report', 'ci-metrics', 'proposal-prs'] as const;
export type ScheduledSyncKind = (typeof SCHEDULED_SYNC_KINDS)[number];
/** Signal keys kept per row; the classifier's vocabulary is far smaller. */
export const SCHEDULED_SYNC_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants or bounded reason slugs. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const SCHEDULED_SYNC_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line; the widest sync records nine. */
const MAX_DETAIL_PARTS = 12;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function scheduledSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: scheduledSyncRunsDir()). */
export function scheduledSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? scheduledSyncRunsDir(), SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * Reasons that are designed absences, not adverse evidence, per sync —
 * the pass's own vocabulary for "nothing to do". A reason outside this
 * set on an intact pass is adverse and journals verbatim.
 */
const DESIGNED_ABSENCES: Readonly<Record<ScheduledSyncKind, ReadonlySet<string>>> = {
  'bets-score': new Set(['no-launched-bets']),
  'loop-report': new Set(),
  'ci-metrics': new Set(),
  'proposal-prs': new Set(),
};

/**
 * The reason each sync records alongside intact:false — the gate
 * read's own name for the file that broke. Suppressed as a reason
 * signal on a broken-gate pass because 'gate-unreadable' already
 * counts that one failure; it still rides the detail line verbatim.
 */
const GATE_REASONS: Readonly<Record<ScheduledSyncKind, ReadonlySet<string>>> = {
  'bets-score': new Set(['ledger-unavailable']),
  'loop-report': new Set(['hints-unreadable']),
  'ci-metrics': new Set(['metrics-unreadable']),
  'proposal-prs': new Set(['opened-unreadable']),
};

/**
 * Classify one completed pass into bounded adverse signals. A broken
 * gate read signals 'gate-unreadable'; the gate reason itself is
 * suppressed as a second signal — it IS the gate failure's name, so
 * emitting both would count one failure twice — while any other
 * recorded reason stays adverse under its own bounded key. On an
 * intact pass a reason outside the sync's designed absences is
 * adverse and kept verbatim; anything absent or designed stays
 * silent.
 */
function classifyPass(
  sync: ScheduledSyncKind,
  intact: boolean,
  reason: string | undefined,
): string[] {
  const signals: string[] = [];
  if (!intact) signals.push('gate-unreadable');
  if (typeof reason === 'string' && reason !== ''
      && !DESIGNED_ABSENCES[sync].has(reason)
      && !(intact === false && GATE_REASONS[sync].has(reason))) {
    signals.push(reason.slice(0, MAX_SIGNAL_CHARS));
  }
  return signals.slice(0, SCHEDULED_SYNC_PASS_MAX_SIGNALS);
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(parts: Array<readonly [string, number | string | null | undefined | boolean]>): string {
  return parts
    .filter(([, value]) => value !== undefined && value !== null)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** The adverse prefix every degraded detail leads with. */
function adversePrefix(intact: boolean, reason: string | undefined): string {
  const parts: string[] = [];
  if (!intact) parts.push('intact=false');
  if (reason !== undefined) parts.push(`reason=${reason}`);
  return parts.join('; ');
}

/** One journaled pass row — the contract scheduled-sync-backlog.ts validates. */
export interface ScheduledSyncPassJournalRow {
  v: 1;
  at: string;
  sync: ScheduledSyncKind;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
  /** Gate-read verdict; null on error rows (unknown, never zeroed). */
  intact: boolean | null;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendScheduledSyncRow(
  row: ScheduledSyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? scheduledSyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function detailOf(parts: string[]): string {
  return scrubSecrets(parts.filter((p) => p !== '').join('; ')).slice(0, SCHEDULED_SYNC_PASS_MAX_DETAIL_CHARS);
}

function appendPass(
  sync: ScheduledSyncKind,
  intact: boolean,
  reason: string | undefined,
  tallies: Array<readonly [string, number | string | null | undefined | boolean]>,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const signals = classifyPass(sync, intact, reason);
  appendScheduledSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync,
    state: stateFor(signals),
    signals,
    detail: detailOf([adversePrefix(intact, reason), tallyDetail(tallies)]),
    intact,
  }, opts);
}

/**
 * Append one row for a completed bet-scoring pass (syncBetScoring).
 * 'no-launched-bets' is the designed absence — nothing launched waits
 * for a decision — and still journals as a clean heartbeat row.
 */
export function appendBetScoreSyncPass(
  result: SyncBetScoring,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPass('bets-score', result.intact, result.reason, [
    ['bets', result.bets], ['launched', result.launched], ['ignored', result.ignored],
    ['decisions', result.decisions], ['appended', result.appended],
    ['kept', result.kept], ['killed', result.killed], ['hold', result.hold],
  ], opts);
}

/**
 * Append one row for a completed loop-report pass (syncLoopReport).
 * fresh:true is the designed gate skip — the hints stamp was inside
 * the refresh interval — and carries no reason, so it journals clean.
 */
export function appendLoopReportSyncPass(
  result: SyncLoopReport,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPass('loop-report', result.intact, result.reason, [
    ['fresh', result.fresh], ['wrote', result.wrote], ['hintsAt', result.hintsAt], ['at', result.at],
  ], opts);
}

/**
 * Append one row for a completed CI-metrics pass (syncCiMetrics).
 * fresh:true is the designed gate skip — the saved generatedAt stamp
 * was inside the refresh interval — and carries no reason, so it
 * journals clean.
 */
export function appendCiMetricsSyncPass(
  result: SyncCiMetricsResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPass('ci-metrics', result.intact, result.reason, [
    ['fresh', result.fresh], ['wrote', result.wrote], ['generatedAt', result.generatedAt], ['repos', result.repos],
  ], opts);
}

/**
 * Append one row for a completed proposal-PR state sync pass
 * (syncProposalPrStates). Every degraded state the pass computed —
 * an unreadable opened journal (the gate), an unreadable states
 * journal (the dedup map), or gh reads that all returned 'unknown' —
 * journals under its own reason; a pass with no recorded proposal PRs
 * is a clean heartbeat row.
 */
export function appendProposalPrSyncPass(
  result: ProposalPrStateSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPass('proposal-prs', result.intact, result.reason, [
    ['opened', result.opened], ['pending', result.pending], ['candidates', result.candidates],
    ['resolved', result.resolved], ['appended', result.appended], ['unknown', result.unknown],
    ['states', result.states], ['truncated', result.statesTruncated ? 'yes' : 'no'],
  ], opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * scheduler's catch path. `detail` is the caller's scrubbed error
 * text; intact stays null: the pass never measured anything, and
 * unknown is never zeroed.
 */
export function appendScheduledSyncPassError(
  sync: ScheduledSyncKind,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendScheduledSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync,
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, SCHEDULED_SYNC_PASS_MAX_DETAIL_CHARS),
    intact: null,
  }, opts);
}
