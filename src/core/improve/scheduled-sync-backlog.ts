/**
 * Scheduled sync pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. Four cloud-scheduler jobs each wrap ONE
 * total-function sync and, until scheduled-sync-pass-journal.ts,
 * kept only the happy-path counts — every degraded state the sync
 * computed was logged once to stderr and then discarded:
 *
 *  - the bets job (syncBetScoring, src/core/metrics/bets-score-sync.ts)
 *    scores launched bets on the kill-fast cycle — the bets lane's
 *    only scheduled leg — behind a cheap bets.jsonl fold;
 *  - the loop job (syncLoopReport, src/core/metrics/loop-sync.ts)
 *    refreshes the self-awareness loop report behind the
 *    selection-hints.json freshness gate;
 *  - the ciMetrics job (syncCiMetrics, src/core/ci-metrics.ts)
 *    refreshes ci-metrics.json behind the saved generatedAt gate;
 *  - the improve job's proposal-PR state sync
 *    (syncProposalPrStates, src/core/improve/proposal-pr-sync.ts)
 *    resolves recorded draft proposal PRs' GitHub lifecycle states
 *    into improve/proposal-pr-states.jsonl — the draft-proposal
 *    loop's only outcome signal.
 *
 * All four run on the scheduler's hourly cadence
 * (CLOUD_BETS_EVERY_MS / CLOUD_LOOP_EVERY_MS / CLOUD_CI_METRICS_EVERY_MS
 * / CLOUD_IMPROVE_EVERY_MS)
 * behind only the unattended hold, and all four degrade the same
 * ways: the gate read of the standing artifact fails (intact:false —
 * the pass is blind), the refresh work throws (score-failed /
 * collect-failed / compute-failed, or the proposal-PR sync's own
 * opened-unreadable / states-unreadable / all-reads-unknown) or the
 * persist step throws
 * (write-failed — evidence computed and lost). The consumers' own
 * staleness bounds are slow — loop-hints-backlog waits 72h, the
 * ci-metrics document judge waits ~20h, and nothing at all flags
 * launched bets sitting unscored — so a sync failing every pass
 * looked identical to a healthy one with nothing new to record while
 * its artifacts froze.
 *
 * appendScheduledSyncPass now writes one bounded {v:1, at, sync,
 * state, signals[], detail, intact} row per completed pass to
 * <runsDir>/metrics/improve-scheduled-syncs.jsonl — healthy passes
 * included, so the journal doubles as each sync's heartbeat — and
 * 'pass-error' rows for passes that threw.
 * scheduledSyncBacklogItems folds that journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pass; an unreadable or non-file
 *    one yields the degraded-source item alone rather than folding
 *    partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known sync kind, a known state, a signals array of
 *    bounded non-empty strings, and bounded detail/intact fields.
 *    Malformed lines are counted, never guessed; rows outside the
 *    window contribute nothing to signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    (sync, signal) cell emits only at SCHEDULED_SYNC_MIN_PASSES
 *    adverse rows inside the window AND SCHEDULED_SYNC_MIN_DAYS
 *    distinct UTC days, only while the signal's last sighting sits
 *    inside the SCHEDULED_SYNC_SIGNAL_RECENT_HOURS recency bound,
 *    and only while no signal-free pass has landed after that
 *    sighting — a condition the sync has since recovered from never
 *    queues a session, and rotating failure modes each stay
 *    reportable while they keep occurring. A thrown pass journals
 *    'pass-error' and its tallies stay null — unknown, never zeroed.
 *  - Stalled means silent: each sync runs once per hourly scheduler
 *    tick, so a sync whose newest row is older than
 *    SCHEDULED_SYNC_STALE_HOURS has stopped completing passes — the
 *    stall item emits per sync, and only while no unattended hold is
 *    active (the deliberate-silence gate mirrors the scheduler's
 *    own: a held plane produces no rows by design, which is expected
 *    silence, not a stall). Unlike the launch pick these jobs do NOT
 *    gate on the self-improvement budget — they are the fleet's
 *    metrics producers and run with self-improvement off — so the
 *    enabled gate does not apply here.
 *  - Fleet machinery only: the journal describes this install's
 *    scheduler syncs, which maintain this repository's
 *    self-improvement metrics — items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment
 *    rule the sibling feeds apply. Dedup is downstream: the item id
 *    hashes the sync and signal keys, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a sync that
 *    recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  SCHEDULED_SYNC_KINDS,
  SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE,
  SCHEDULED_SYNC_PASS_MAX_DETAIL_CHARS,
  SCHEDULED_SYNC_PASS_MAX_SIGNALS,
  type ScheduledSyncKind,
} from './scheduled-sync-pass-journal.js';
import { unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const SCHEDULED_SYNC_BACKLOG_MAX_ITEMS = 10;
const SCHEDULED_SYNC_ITEM_HARD_MAX = 24;
/** A (sync, signal) cell emits only at this many adverse rows inside the window... */
export const SCHEDULED_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const SCHEDULED_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const SCHEDULED_SYNC_WINDOW_HOURS = 168;
/**
 * A sync whose newest pass row is older than this has stopped
 * completing passes — the syncs run once per hourly scheduler tick,
 * so six hours sits well past the healthy bound while still catching
 * a dead job inside one working day.
 */
export const SCHEDULED_SYNC_STALE_HOURS = 6;
/**
 * A (sync, signal) cell's last adverse row must sit inside this
 * recency bound to emit — "still occurring recently", not merely
 * recurring somewhere in the window. A signal that stopped while the
 * sync kept failing differently (or recovered) ages out of currency
 * within a day instead of queueing work for the whole 7-day window;
 * a stalled sync's cells never reach this check at all.
 */
export const SCHEDULED_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; three hourly rows a tick keep months inside this. */
const SCHEDULED_SYNC_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity. */
const MAX_SIGNAL_CHARS = 80;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const SCHEDULED_SYNC_FUTURE_SKEW_MS = 60_000;

const SYNC_KINDS: ReadonlySet<string> = new Set(SCHEDULED_SYNC_KINDS);
const SYNC_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the scheduled syncs, used across titles and prompts. */
const SYNC_LABELS: Record<ScheduledSyncKind, string> = {
  'bets-score': 'bet-scoring pass (syncBetScoring)',
  'loop-report': 'loop-report pass (syncLoopReport)',
  'ci-metrics': 'CI-metrics pass (syncCiMetrics)',
  'proposal-prs': 'proposal-PR state sync (syncProposalPrStates)',
};

export interface ScheduledSyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-scheduled-syncs.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-scheduled-syncs.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default SCHEDULED_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the per-sync stall items (default SCHEDULED_SYNC_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default SCHEDULED_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
  /** Unattended-hold gate for stall items (default: the shared scheduler gate). */
  held?: () => boolean | Promise<boolean>;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pass row exactly as the journal's append functions write it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, sync, state, signals[], detail, intact} flattened for the fold. */
export interface ScheduledSyncPassRow {
  atMs: number;
  sync: ScheduledSyncKind;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
  intact: boolean | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known sync kind and state, a
 * signals array of bounded non-empty strings, optional bounded detail,
 * and intact boolean-or-null. Returns null for a corrupted or foreign
 * row so the caller counts it skipped rather than let damaged evidence
 * masquerade as a real pass. The fold re-checks the same shape because
 * injected readers are not trusted.
 */
function projectRow(value: unknown): ScheduledSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const sync = row['sync'];
  if (typeof sync !== 'string' || !SYNC_KINDS.has(sync)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !SYNC_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > SCHEDULED_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > SCHEDULED_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  const intactRaw = row['intact'];
  if (intactRaw !== null && intactRaw !== undefined && typeof intactRaw !== 'boolean') return null;
  return {
    atMs,
    sync: sync as ScheduledSyncKind,
    state: state as ScheduledSyncPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
    intact: intactRaw === true ? true : intactRaw === false ? false : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  sync: ScheduledSyncKind;
  signal: string;
  /** Adverse rows carrying this signal inside the window. */
  rows: number;
  /** Distinct UTC days the carrying rows span. */
  days: Set<string>;
  /** Prompt-safe example detail lines (scrubbed, bounded). */
  examples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

interface SyncStall {
  sync: ScheduledSyncKind;
  /** Newest retained row's ISO stamp and age — the stall's evidence. */
  newestAt: string;
  ageMs: number | null;
  /** Newest row's own detail line for prompt context. */
  newestDetail: string | null;
}

export interface ScheduledSyncFold {
  /** Per-(sync, signal) accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Per-sync stall candidates whose newest row outlived the staleness bound. */
  stalls: SyncStall[];
  /** Newest retained row per sync by timestamp — the journal's last word on whether each pass is alive and how it ended. */
  newestBySync: Map<ScheduledSyncKind, ScheduledSyncPassRow>;
  /** Newest signal-free ('ok') row per sync — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestCleanBySync: Map<ScheduledSyncKind, ScheduledSyncPassRow>;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pass rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-(sync, signal) tallies inside
 * [now-window, now+skew] plus per-sync stall candidates from the
 * newest retained row of each sync. Pure: the same rows always yield
 * the same fold, and rows that cannot be placed inside the window are
 * counted, never guessed. A sync's newest row decides both halves: a
 * fresh adverse row keeps its signal cells eligible, a fresh 'ok' row
 * suppresses them (the condition recovered), and a row past the
 * staleness bound emits a stall instead of cells — an old adverse
 * streak is history, not current evidence.
 */
export function foldScheduledSyncPasses(
  rows: readonly ScheduledSyncPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): ScheduledSyncFold {
  const fold: ScheduledSyncFold = { cells: new Map(), stalls: [], newestBySync: new Map(), newestCleanBySync: new Map(), nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + SCHEDULED_SYNC_FUTURE_SKEW_MS;
  // Newest retained row per sync by timestamp — the journal's last
  // word on whether the pass is alive and how it ended. The writer
  // appends chronologically so file order normally agrees, but a
  // skewed stamp must not make an older pass look newer: max `at`
  // wins, with later file position breaking ties. Rows stamped past
  // now+skew are corrupt or replayed evidence — they can neither
  // prove a pass alive nor mark a recovery, so they never become a
  // sync's newest.
  const newestBySync = new Map<ScheduledSyncKind, ScheduledSyncPassRow>();
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      const prev = newestBySync.get(row.sync);
      if (prev === undefined || row.atMs >= prev.atMs) newestBySync.set(row.sync, row);
      if (row.signals.length === 0) {
        const prevClean = fold.newestCleanBySync.get(row.sync);
        if (prevClean === undefined || row.atMs >= prevClean.atMs) fold.newestCleanBySync.set(row.sync, row);
      }
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      const key = `${row.sync}:${signal}`;
      let accum = fold.cells.get(key);
      if (!accum) {
        accum = { sync: row.sync, signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(key, accum);
      }
      accum.rows++;
      accum.days.add(day);
      if (example !== null && example !== '' && accum.examples.length < MAX_EXAMPLE_DETAILS && !accum.examples.includes(example)) {
        accum.examples.push(example);
      }
      accum.firstMs = accum.firstMs === null ? row.atMs : Math.min(accum.firstMs, row.atMs);
      accum.lastMs = accum.lastMs === null ? row.atMs : Math.max(accum.lastMs, row.atMs);
    }
  }
  // Per-sync verdicts: a sync with no retained rows has no evidence at
  // all (it may simply never have run on this install) — a clean
  // empty source, never a guessed stall.
  for (const [sync, newest] of newestBySync) {
    fold.newestBySync.set(sync, newest);
    // A stamp past now+skew can never prove a stall — clock evidence
    // only runs forward honestly.
    if (nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + SCHEDULED_SYNC_FUTURE_SKEW_MS) {
      fold.stalls.push({
        sync,
        newestAt: new Date(newest.atMs).toISOString(),
        ageMs: nowMs - newest.atMs,
        newestDetail: newest.detail,
      });
      continue;
    }
  }
  return fold;
}

/**
 * The cells a fold emits: (sync, signal) pairs at the recurring bar
 * whose signal was still seen inside the recency bound AND whose
 * evidence chain no clean pass has superseded — "keeps failing", not
 * "failed repeatedly last week" and not "recovered an hour ago". A
 * sync whose newest row outlived the staleness bound emits its stall
 * item instead — its in-window adverse rows are history the stall
 * quotes, not current coverage (the sibling feeds' short-circuit,
 * applied per sync so one dead job never hides another's live
 * degradation). Recency is measured from the fold's clock, not the
 * newest row: rotating failure modes (score-failed one pass,
 * gate-unreadable the next) each stay reportable while they keep
 * occurring, where a "newest row must carry the signal" rule would
 * let the latest failure mode silence the others; only a signal-free
 * pass landing after the signal's last sighting proves recovery.
 */
export function scheduledSyncCells(fold: ScheduledSyncFold): SignalAccum[] {
  const stalled = new Set(fold.stalls.map((s) => s.sync));
  const recentFloorMs = fold.nowMs - SCHEDULED_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (stalled.has(accum.sync)) return false;
      if (accum.rows < SCHEDULED_SYNC_MIN_PASSES || accum.days.size < SCHEDULED_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestCleanBySync.get(accum.sync);
      return clean === undefined || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.sync.localeCompare(b.sync) || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-scheduled-syncs.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendBetScoreSyncPass / appendLoopReportSyncPass / appendCiMetricsSyncPass / appendProposalPrSyncPass / appendScheduledSyncPassError in src/core/improve/scheduled-sync-pass-journal.ts — one {v:1, at, sync, state, signals[], detail, intact} row per completed pass of the cloud scheduler\'s hourly sync jobs (syncBetScoring scoring launched bets, syncLoopReport refreshing the self-awareness loop report, syncCiMetrics refreshing ci-metrics.json, syncProposalPrStates resolving recorded draft proposal PRs\' GitHub states — CLOUD_BETS_EVERY_MS / CLOUD_LOOP_EVERY_MS / CLOUD_CI_METRICS_EVERY_MS / CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts). Until the journal existed each pass\'s {intact, reason?} result was computed and only logged once per distinct error, so a sync whose gate read broke, whose refresh kept throwing or whose writes kept failing looked identical to a healthy pass with nothing new to record.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), Phantom is paused or the kill switch is armed (the deliberate-silence gate — the syncs run inside the held jobs, so a held plane writes no rows by design), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(sync: ScheduledSyncKind, signal: string): string {
  const subject = SYNC_LABELS[sync];
  if (signal === 'gate-unreadable') {
    if (sync === 'bets-score') return `${subject} — the bets.jsonl fold failed (intact:false, reason:'ledger-unavailable'), so the pass cannot see launched bets and no score events can land`;
    if (sync === 'loop-report') return `${subject} — the selection-hints.json stamp read failed (intact:false, reason:'hints-unreadable'), so the pass cannot evaluate freshness honestly`;
    if (sync === 'proposal-prs') return `${subject} — the opened proposal-PR journal read failed (intact:false, reason:'opened-unreadable'), so the pass cannot see which draft PRs need state resolution`;
    return `${subject} — the ci-metrics.json load failed (intact:false, reason:'metrics-unreadable'), so the pass cannot evaluate the saved stamp honestly`;
  }
  if (sync === 'proposal-prs' && signal === 'states-unreadable') return `${subject} — the proposal-PR states journal could not be read back, so the pass skipped rather than resolve states it cannot journal honestly`;
  if (sync === 'proposal-prs' && signal === 'all-reads-unknown') return `${subject} — every GitHub state read returned 'unknown' (gh missing, unauthenticated or erroring), so no lifecycle evidence landed this pass`;
  if (signal === 'score-failed') return `${subject} — the scoring cycle threw before decisions could land (reason:'score-failed'); launched bets stay unscored`;
  if (signal === 'jobs-ledger-unreadable') return `${subject} — metrics/jobs.jsonl could not be read, so scoreCycle refused the cycle rather than score bets on fabricated zero observations (reason:'jobs-ledger-unreadable'); launched bets keep their cycle count and nothing was appended`;
  if (signal === 'collect-failed') return `${subject} — collectLoop threw before the report could be written (reason:'collect-failed')`;
  if (signal === 'compute-failed') return `${subject} — the gh sweep threw before fresh metrics could merge (reason:'compute-failed')`;
  if (signal === 'write-failed') return `${subject} — the persist step threw after the work was computed (reason:'write-failed'), so evidence was produced and lost`;
  if (signal === 'pass-error') return `${subject} — the pass threw before reporting a result, so its tallies stayed null`;
  return `${subject} — the pass recorded reason '${signal}'`;
}

function signalTitle(sync: ScheduledSyncKind, signal: string): string {
  const short = sync === 'bets-score' ? 'bet-scoring'
    : sync === 'loop-report' ? 'loop-report'
    : sync === 'ci-metrics' ? 'CI-metrics'
    : 'proposal-PR state';
  if (signal === 'gate-unreadable') return `Scheduled ${short} sync keeps failing its gate read`;
  if (signal === 'pass-error') return `Scheduled ${short} sync keeps throwing before reporting`;
  return `Scheduled ${short} sync keeps recording '${signal}'`;
}

function signalPrompt(accum: SignalAccum, fold: ScheduledSyncFold, repo: string): string {
  const windowDays = Math.round(SCHEDULED_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled ${signalKindText(accum.sync, accum.signal)} on ${repo} — ${accum.rows} adverse pass row(s) carrying '${accum.signal}' recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${SCHEDULED_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the sync's evidence feed is degraded while the scheduler looks healthy.`,
    '',
    `The scheduled syncs (src/core/metrics/bets-score-sync.ts, src/core/metrics/loop-sync.ts, src/core/ci-metrics.ts, src/core/improve/proposal-pr-sync.ts) are total functions: every failure mode returns a typed {intact, reason?} result rather than throwing, and until appendScheduledSyncPass journaled each pass the scheduler kept only a once-per-distinct-error stderr line. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.sync, accum.signal)} keeps failing: for 'gate-unreadable' check the artifact the gate reads — bets.jsonl under the runs dir for the bets fold, metrics/selection-hints.json for the loop stamp, ~/.ashlr/ci-metrics.json for the metrics load — file state, ownership and mode; for 'score-failed' reproduce syncBetScoring's scoreCycle with the same LoopReaders and find which collect step throws; for 'jobs-ledger-unreadable' check metrics/jobs.jsonl under the runs dir — file state, ownership and mode — since the cycle refuses rather than score on an unreadable observation ledger; for 'collect-failed'/'compute-failed' find which gh read or source inside collectLoop / computeDailyTtgS throws; for 'write-failed' check the runs dir and ci-metrics.json writability; for 'pass-error' find which phase threw inside the scheduler job. If the failures were a transient window that no longer reproduces — the newest retained row carries no '${accum.signal}' — this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(stall: SyncStall, repo: string, staleHours: number): string {
  const lines = [
    `Phantom's scheduled ${SYNC_LABELS[stall.sync]} on ${repo} has gone quiet: the newest pass row in metrics/improve-scheduled-syncs.jsonl is ${stall.ageMs === null ? 'unknown' : ageText(stall.ageMs)} old (${stall.newestAt}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no pass row has been journaled since.`,
    '',
    `The ${stall.sync} sync journals one row per completed pass — healthy passes included — on the cloud scheduler's hourly tick, so a live job's newest row is never more than a few hours old. ${stall.newestDetail === null ? 'The newest row carried no detail line.' : `The newest row's detail: '${stall.newestDetail}'.`} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the pass now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s job log for this sync (src/core/cloud/cloud-api.ts — the bets, loop and ciMetrics jobs each wrap one sync, and the improve job wraps syncProposalPrStates beside its other outcome syncs), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and that the job is not held (unattendedHold — this feed already suppresses the item under a hold, so a live item means no hold was seen). Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `scheduled-sync-degraded-${sha(`scheduled-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Scheduled-sync pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's scheduled-sync pass journal at metrics/improve-scheduled-syncs.jsonl under the runs dir reads as '${state}' — the per-pass evidence the three scheduled syncs write can no longer be folded, so a starved or broken sync would go dark again exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the append*SyncPass functions in src/core/improve/scheduled-sync-pass-journal.ts inside the cloud scheduler\'s bets, loop and ciMetrics jobs; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no scheduled sync has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'scheduled-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Emittable {
  id: string;
  title: string;
  prompt: string;
  /** Stall items are the only gated signals — deliberate silence is expected, not a stall. */
  gated: boolean;
}

function signalItem(accum: SignalAccum, fold: ScheduledSyncFold, repo: string): Emittable {
  return {
    id: `scheduled-sync-${sha(`scheduled-sync:${accum.sync}:${accum.signal}`)}`,
    title: signalTitle(accum.sync, accum.signal).slice(0, MAX_TITLE_CHARS),
    prompt: signalPrompt(accum, fold, repo),
    gated: false,
  };
}

function stallItem(stall: SyncStall, repo: string, staleHours: number): Emittable {
  return {
    id: `scheduled-sync-stall-${sha(`scheduled-sync-stall:${stall.sync}`)}`,
    title: `Scheduled ${stall.sync} sync has stopped journaling passes`.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(stall, repo, staleHours),
    gated: true,
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'scheduled-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and stalled passes in the
 * scheduled-sync pass journal. Total: a missing journal yields no items
 * (no pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields the degraded-source item alone, and any read
 * or fold failure yields no items rather than throwing into discovery.
 * Stall items additionally require no unattended hold — deliberate
 * silence is expected, not a stall; the self-improvement budget gate
 * does not apply because these jobs are the fleet's metrics producers
 * and run with self-improvement off.
 */
export async function scheduledSyncBacklogItems(opts: ScheduledSyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : SCHEDULED_SYNC_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : SCHEDULED_SYNC_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, SCHEDULED_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ScheduledSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldScheduledSyncPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // Stalls first — a sync that stopped passing is the more urgent
    // evidence — then recurring signal cells, worst-first.
    for (const stall of fold.stalls) emittables.push(stallItem(stall, repo, staleMs / 3_600_000));
    for (const cell of scheduledSyncCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    // The stall items are the only gated signals: deliberate silence
    // (kill switch or pause holding the whole scheduler job — the
    // syncs run inside them) is expected, not a stall. Degraded and
    // recurring-signal evidence is recorded fact and needs no gate.
    // Unlike the improve job's outcome syncs, these jobs carry no
    // self-improvement budget check — they are the fleet's metrics
    // producers and run with self-improvement off.
    let visible = emittables;
    if (emittables.some((e) => e.gated)) {
      const held = await (opts.held ?? unattendedHoldGate)();
      if (held) visible = emittables.filter((e) => !e.gated);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? SCHEDULED_SYNC_BACKLOG_MAX_ITEMS, SCHEDULED_SYNC_ITEM_HARD_MAX));
    return visible.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
