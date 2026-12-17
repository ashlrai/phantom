/**
 * outcome-sync-pass-journal.ts — per-pass journal of the scheduled
 * improve-outcome-ledger syncs' results.
 *
 * Three syncs keep improve/outcomes.jsonl — the digest-chained
 * self-improvement scorecard — fed on the cloud scheduler's hourly
 * cadence, and each is a total function whose degraded states the
 * scheduler computed then discarded:
 *
 *  - syncCloudBacklogOutcomes (src/core/improve/backlog-sync.ts)
 *    registers every backlog task of either delivery lane whose item
 *    declares a metric and whose carrier PR is still live — the
 *    'registered' + 'pr' events areaLeverage ranking, scoreOutcomes and
 *    the proposal-outcome feeds all read. It runs inside the hourly
 *    improve job (src/core/cloud/cloud-api.ts).
 *  - syncCloudOutcomeObservations (src/core/improve/observe-sync.ts)
 *    appends the checkout-free post-merge 'observed' events — merged
 *    task outcomes, fleet merge-state landing records and the
 *    revert-outcomes journal — and re-points proposals at superseding
 *    fleet PRs. Same improve job, right after discovery.
 *  - syncImproveMeasurements (src/core/improve/measure-sync.ts) picks
 *    the stalest measurable registered proposals and appends 'measured'
 *    events through measureAt on the fleet mirror — its own hourly
 *    scheduler job so a slow `npm ci` never delays the launch pick.
 *
 * All three share one result contract — { intact, reasons[], reason? }
 * — and all three degrade the same ways: an unreadable or broken
 * outcome ledger (intact:false; appendLedger then refuses every later
 * append so capture stops), an unavailable source read
 * (reason:'source-unavailable' — the task stores, backlog view or
 * ledger fold threw), or a failed append mid-pass
 * (reason:'append-failed' — events were computed and lost; a torn
 * write can also break the chain the next read verifies). The
 * observation sync adds revertLedger:'unreadable' — the standing
 * revert journal cannot be trusted whole, so revert verdicts fall
 * back to task outcome fields — and redMasterLedger:'unreadable' —
 * the merge-bisect breakage journal cannot be trusted whole, so
 * recorded post-merge breakage contributes no evidence. Until this
 * journal the scheduler kept
 * only the happy-path counts (`registered > 0`, `appended > 0`): a
 * sync that appended nothing because its ledger read broke, its
 * stores went unreadable or its appends kept failing looked
 * identical to a healthy pass with nothing new to record — the
 * outcome ledger starved while every consumer read 'missing' or a
 * stale prefix. outcome-ledger-backlog's integrity axis sees a broken
 * chain on its own read, but a source outage or a clean append
 * failure leaves the chain intact and produces no signal anywhere.
 *
 * appendOutcomeSyncPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, sync, state,
 * signals[], detail, intact, appended} row to
 * <runsDir>/metrics/improve-outcome-syncs.jsonl — the runs-dir journal
 * layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy passes
 * write rows too (signals: []): the journal doubles as each sync's
 * heartbeat — the syncs run once per hourly scheduler tick, so the
 * newest row per sync is never more than a few hours old while the
 * job lives, and outcome-sync-backlog.ts folds both the recurring
 * adverse signals and a stalled sync into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the three syncs'
 * own result fields — the only place that parses them):
 *  - 'ledger-unreadable'        — intact:false: the digest-chain read
 *                                 broke; appendLedger refuses appends
 *                                 while it stands, so capture is
 *                                 stopped, not merely degraded.
 *  - 'source-unavailable'       — reason:'source-unavailable': a
 *                                 store, backlog or ledger-fold read
 *                                 threw before the pass could plan.
 *  - 'append-failed'            — reason:'append-failed': the pass
 *                                 computed events and the ledger
 *                                 append threw; evidence was produced
 *                                 and lost.
 *  - 'revert-ledger-unreadable' — observation only:
 *                                 revertLedger:'unreadable' — the
 *                                 revert journal could not be trusted
 *                                 whole; verdicts degraded to task
 *                                 fields. 'missing' is a genuine
 *                                 empty evidence set, never a signal.
 *  - 'red-master-ledger-unreadable' — observation only:
 *                                 redMasterLedger:'unreadable' — the
 *                                 merge-bisect breakage journal could
 *                                 not be trusted whole; no
 *                                 'broke-master' evidence is
 *                                 contributed. 'missing' is the
 *                                 pipeline's never-run state, never
 *                                 a signal.
 *  - 'reason:<key>'             — any other non-empty pass reason a
 *                                 future revision adds, kept verbatim
 *                                 under a bounded key (the same
 *                                 pass:<state> convention the sibling
 *                                 journal uses).
 *  - 'pass-error'               — the pass threw before reporting
 *                                 (a contract violation or module
 *                                 failure); tallies stay null —
 *                                 unknown, never zeroed.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing is
 * inferred. `intact` and `appended` stay structured because they are
 * the two fields every consumer quotes; every other tally rides the
 * detail line as the pass recorded it. The append is synchronous,
 * bounded and throws on fs failure; the scheduler caller treats it as
 * best-effort so a journal problem never stalls the sync.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { BacklogOutcomeSync } from './backlog-sync.js';
import type { OutcomeObservationSync } from './observe-sync.js';
import type { ImproveMeasureSync } from './measure-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-outcome-syncs.jsonl. */
export const OUTCOME_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-outcome-syncs.jsonl');
/** The three scheduled outcome-ledger syncs, discriminated on every row. */
export const OUTCOME_SYNC_KINDS = ['registration', 'observation', 'measurement'] as const;
export type OutcomeSyncKind = (typeof OUTCOME_SYNC_KINDS)[number];
/** Signal keys kept per row; the classifier's vocabulary is far smaller. */
export const OUTCOME_SYNC_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const OUTCOME_SYNC_PASS_MAX_DETAIL_CHARS = 400;
/** Ledger integrity reasons quoted inside detail. */
const MAX_DETAIL_REASONS = 4;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function outcomeSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: outcomeSyncRunsDir()). */
export function outcomeSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? outcomeSyncRunsDir(), OUTCOME_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * The pass-level adverse signals every sync shares: a broken ledger
 * read stops capture outright, the two recorded stop reasons each
 * name their own failure, and any other reason a future revision adds
 * stays visible under a bounded key rather than being dropped.
 */
function sharedSignals(intact: boolean, reason: string | undefined): string[] {
  const signals: string[] = [];
  if (!intact) signals.push('ledger-unreadable');
  if (reason === 'source-unavailable') signals.push('source-unavailable');
  else if (reason === 'append-failed') signals.push('append-failed');
  else if (typeof reason === 'string' && reason !== '') {
    signals.push(`reason:${reason}`.slice(0, MAX_SIGNAL_CHARS));
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(parts: Array<readonly [string, number | string | null | undefined]>): string {
  return parts
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** The adverse prefix every degraded detail leads with. */
function adversePrefix(intact: boolean, reasons: readonly string[], reason: string | undefined): string {
  const parts: string[] = [];
  if (!intact) {
    parts.push(`intact=false${reasons.length > 0 ? ` (${reasons.slice(0, MAX_DETAIL_REASONS).join(', ')})` : ''}`);
  }
  if (reason !== undefined) parts.push(`reason=${reason}`);
  return parts.join('; ');
}

/** One journaled pass row — the contract outcome-sync-backlog.ts validates. */
export interface OutcomeSyncPassJournalRow {
  v: 1;
  at: string;
  sync: OutcomeSyncKind;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
  /** Ledger-read verdict; null on error rows (unknown, never zeroed). */
  intact: boolean | null;
  /** Ledger events the pass appended; null on error rows and never-appending passes is still a recorded 0. */
  appended: number | null;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendOutcomeSyncRow(
  row: OutcomeSyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? outcomeSyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function detailOf(parts: string[]): string {
  return scrubSecrets(parts.filter((p) => p !== '').join('; ')).slice(0, OUTCOME_SYNC_PASS_MAX_DETAIL_CHARS);
}

/**
 * Append one row for a completed registration pass
 * (syncCloudBacklogOutcomes). Healthy passes write rows too — the
 * journal is the sync's heartbeat.
 */
export function appendRegistrationSyncPass(
  result: BacklogOutcomeSync,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = sharedSignals(result.intact, result.reason).slice(0, OUTCOME_SYNC_PASS_MAX_SIGNALS);
  const detail = detailOf([
    adversePrefix(result.intact, result.reasons, result.reason),
    tallyDetail([['registered', result.registered], ['appended', result.appended]]),
  ]);
  appendOutcomeSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync: 'registration',
    state: stateFor(signals),
    signals,
    detail,
    intact: result.intact,
    appended: result.appended,
  }, opts);
}

/**
 * Append one row for a completed observation pass
 * (syncCloudOutcomeObservations). A revert journal that cannot be
 * trusted whole degrades every revert verdict to task fields —
 * 'unreadable' signals, 'missing' is a designed empty evidence set.
 */
export function appendObservationSyncPass(
  result: OutcomeObservationSync,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = sharedSignals(result.intact, result.reason);
  if (result.revertLedger === 'unreadable') signals.push('revert-ledger-unreadable');
  if (result.redMasterLedger === 'unreadable') signals.push('red-master-ledger-unreadable');
  const bounded = signals.slice(0, OUTCOME_SYNC_PASS_MAX_SIGNALS);
  const detail = detailOf([
    adversePrefix(result.intact, result.reasons, result.reason),
    tallyDetail([
      ['proposals', result.proposals], ['matched', result.matched], ['merged', result.merged],
      ['reverted', result.reverted], ['brokeMaster', result.brokeMaster], ['rekeyed', result.rekeyed],
      ['revertLedger', result.revertLedger], ['redMasterLedger', result.redMasterLedger],
      ['appended', result.appended],
    ]),
  ]);
  appendOutcomeSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync: 'observation',
    state: stateFor(bounded),
    signals: bounded,
    detail,
    intact: result.intact,
    appended: result.appended,
  }, opts);
}

/**
 * Append one row for a completed measurement pass
 * (syncImproveMeasurements). The per-candidate skip tallies ride the
 * detail line as the pass recorded them — a candidate whose PR-facts
 * read keeps failing stays a candidate and retries next pass, so the
 * tally is context, not a pass-level signal.
 */
export function appendMeasurementSyncPass(
  result: ImproveMeasureSync,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = sharedSignals(result.intact, result.reason).slice(0, OUTCOME_SYNC_PASS_MAX_SIGNALS);
  const detail = detailOf([
    adversePrefix(result.intact, result.reasons, result.reason),
    tallyDetail([
      ['measured', result.measured], ['observed', result.observed], ['looked', result.looked], ['appended', result.appended],
      ['skipped.noCheckout', result.skipped.noCheckout], ['skipped.closed', result.skipped.closed],
      ['skipped.current', result.skipped.current], ['skipped.failed', result.skipped.failed],
    ]),
  ]);
  appendOutcomeSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync: 'measurement',
    state: stateFor(signals),
    signals,
    detail,
    intact: result.intact,
    appended: result.appended,
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * scheduler's catch path. Tallies stay null: the pass never measured
 * anything, and unknown is never zeroed. `detail` is the caller's
 * scrubbed error text.
 */
export function appendOutcomeSyncPassError(
  sync: OutcomeSyncKind,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendOutcomeSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    sync,
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, OUTCOME_SYNC_PASS_MAX_DETAIL_CHARS),
    intact: null,
    appended: null,
  }, opts);
}
