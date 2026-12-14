/**
 * Scheduled outcome-ledger sync pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. Three syncs keep improve/outcomes.jsonl — the
 * digest-chained self-improvement scorecard — fed on the cloud
 * scheduler's hourly cadence, and until outcome-sync-pass-journal.ts
 * each pass's degraded states were computed then discarded:
 *
 *  - the registration pass (syncCloudBacklogOutcomes,
 *    src/core/improve/backlog-sync.ts) registers every backlog task of
 *    either delivery lane whose item declares a metric and whose
 *    carrier PR is still live — inside the hourly improve job;
 *  - the observation pass (syncCloudOutcomeObservations,
 *    src/core/improve/observe-sync.ts) appends checkout-free
 *    post-merge 'observed' events and re-points proposals at
 *    superseding fleet PRs — same improve job, right after discovery;
 *  - the measurement pass (syncImproveMeasurements,
 *    src/core/improve/measure-sync.ts) measures the stalest measurable
 *    registered proposals on the fleet mirrors — its own hourly job.
 *
 * All three are total functions sharing one result contract —
 * { intact, reasons[], reason? } — and all three degrade the same
 * ways: a broken ledger read (intact:false — appendLedger then
 * refuses every later append so capture stops), an unavailable source
 * read (reason:'source-unavailable'), or a failed append mid-pass
 * (reason:'append-failed'). The observation pass adds
 * revertLedger:'unreadable' — the standing revert journal cannot be
 * trusted whole, so revert verdicts fall back to task outcome fields —
 * and redMasterLedger:'unreadable' — the merge-bisect breakage journal
 * cannot be trusted whole, so recorded post-merge breakage contributes
 * no 'broke-master' evidence rather than a guess.
 * The scheduler logged only happy-path counts (`registered > 0`,
 * `appended > 0`): a sync that appended nothing because its ledger
 * read broke, its stores went unreadable or its appends kept failing
 * looked identical to a healthy pass with nothing new to record — the
 * outcome ledger starved while every consumer read 'missing' or a
 * stale prefix. outcome-ledger-backlog's integrity axis sees a broken
 * chain on its own read, but a source outage or a clean append
 * failure leaves the chain intact and produces no signal anywhere.
 *
 * appendOutcomeSyncPass now writes one bounded {v:1, at, sync, state,
 * signals[], detail, intact, appended} row per completed pass to
 * <runsDir>/metrics/improve-outcome-syncs.jsonl — healthy passes
 * included, so the journal doubles as each sync's heartbeat — and
 * outcomeSyncPassError rows for passes that threw. outcomeSyncBacklogItems
 * folds that journal into discoverBacklog.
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
 *    bounded non-empty strings, and bounded intact/appended fields.
 *    Malformed lines are counted, never guessed; rows outside the
 *    window contribute nothing to signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    (sync, signal) cell emits only at OUTCOME_SYNC_MIN_PASSES adverse
 *    rows inside the window AND OUTCOME_SYNC_MIN_DAYS distinct UTC
 *    days, only while the signal's last sighting sits inside the
 *    OUTCOME_SYNC_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a condition
 *    the sync has since recovered from never queues a session, and
 *    rotating failure modes each stay reportable while they keep
 *    occurring. A thrown pass journals 'pass-error'
 *    and its tallies stay null — unknown, never zeroed.
 *  - Stalled means silent: each sync runs once per hourly scheduler
 *    tick, so a sync whose newest row is older than
 *    OUTCOME_SYNC_STALE_HOURS has stopped completing passes — the
 *    stall item emits per sync, and only when self-improvement is
 *    enabled and no unattended hold is active (the deliberate-
 *    silence gates mirror the scheduler's own: a held or disabled
 *    plane produces no rows by design, which is expected silence,
 *    not a stall).
 *  - Fleet machinery only: the journal describes this install's
 *    outcome-ledger syncs, which maintain this repository's
 *    self-improvement scorecard — items emit only when the backlog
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
  OUTCOME_SYNC_KINDS,
  OUTCOME_SYNC_PASS_JOURNAL_RELATIVE,
  OUTCOME_SYNC_PASS_MAX_DETAIL_CHARS,
  OUTCOME_SYNC_PASS_MAX_SIGNALS,
  type OutcomeSyncKind,
} from './outcome-sync-pass-journal.js';
import { selfImproveEnabledGate, unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const OUTCOME_SYNC_BACKLOG_MAX_ITEMS = 10;
const OUTCOME_SYNC_ITEM_HARD_MAX = 24;
/** A (sync, signal) cell emits only at this many adverse rows inside the window... */
export const OUTCOME_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const OUTCOME_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const OUTCOME_SYNC_WINDOW_HOURS = 168;
/**
 * A sync whose newest pass row is older than this has stopped
 * completing passes — the syncs run once per hourly scheduler tick,
 * so six hours sits well past the healthy bound while still catching
 * a dead job inside one working day.
 */
export const OUTCOME_SYNC_STALE_HOURS = 6;
/**
 * A (sync, signal) cell's last adverse row must sit inside this
 * recency bound to emit — "still occurring recently", not merely
 * recurring somewhere in the window. A signal that stopped while the
 * sync kept failing differently (or recovered) ages out of currency
 * within a day instead of queueing work for the whole 7-day window;
 * a stalled sync's cells never reach this check at all.
 */
export const OUTCOME_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; three hourly rows a tick keep months inside this. */
const OUTCOME_SYNC_TAIL_BYTES = 512 * 1024;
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
const OUTCOME_SYNC_FUTURE_SKEW_MS = 60_000;

const SYNC_KINDS: ReadonlySet<string> = new Set(OUTCOME_SYNC_KINDS);
const SYNC_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the three syncs, used across titles and prompts. */
const SYNC_LABELS: Record<OutcomeSyncKind, string> = {
  registration: 'registration pass (syncCloudBacklogOutcomes)',
  observation: 'observation pass (syncCloudOutcomeObservations)',
  measurement: 'measurement pass (syncImproveMeasurements)',
};

export interface OutcomeSyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-outcome-syncs.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-outcome-syncs.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default OUTCOME_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the per-sync stall items (default OUTCOME_SYNC_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default OUTCOME_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
  /** Self-improvement enabled gate for stall items (default: the shared scheduler gate). */
  enabled?: () => boolean;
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

/** One projected pass row: the journal's {v:1, at, sync, state, signals[], detail, intact, appended} flattened for the fold. */
export interface OutcomeSyncPassRow {
  atMs: number;
  sync: OutcomeSyncKind;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
  intact: boolean | null;
  appended: number | null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known sync kind and state, a
 * signals array of bounded non-empty strings, optional bounded detail,
 * and intact/appended each boolean-or-null / non-negative-int-or-null.
 * Returns null for a corrupted or foreign row so the caller counts it
 * skipped rather than let damaged evidence masquerade as a real pass.
 * The fold re-checks the same shape because injected readers are not
 * trusted.
 */
function projectRow(value: unknown): OutcomeSyncPassRow | null {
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
  if (!Array.isArray(signalsRaw) || signalsRaw.length > OUTCOME_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > OUTCOME_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  const intactRaw = row['intact'];
  if (intactRaw !== null && intactRaw !== undefined && typeof intactRaw !== 'boolean') return null;
  const appendedRaw = row['appended'];
  if (appendedRaw !== null && appendedRaw !== undefined && !isNonNegInt(appendedRaw)) return null;
  return {
    atMs,
    sync: sync as OutcomeSyncKind,
    state: state as OutcomeSyncPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
    intact: intactRaw === true ? true : intactRaw === false ? false : null,
    appended: isNonNegInt(appendedRaw) ? appendedRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  sync: OutcomeSyncKind;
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
  sync: OutcomeSyncKind;
  /** Newest retained row's ISO stamp and age — the stall's evidence. */
  newestAt: string;
  ageMs: number | null;
  /** Newest row's own detail line for prompt context. */
  newestDetail: string | null;
}

export interface OutcomeSyncFold {
  /** Per-(sync, signal) accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Per-sync stall candidates whose newest row outlived the staleness bound. */
  stalls: SyncStall[];
  /** Newest retained row per sync by timestamp — the journal's last word on whether each pass is alive and how it ended. */
  newestBySync: Map<OutcomeSyncKind, OutcomeSyncPassRow>;
  /** Newest signal-free ('ok') row per sync — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestCleanBySync: Map<OutcomeSyncKind, OutcomeSyncPassRow>;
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
export function foldOutcomeSyncPasses(
  rows: readonly OutcomeSyncPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): OutcomeSyncFold {
  const fold: OutcomeSyncFold = { cells: new Map(), stalls: [], newestBySync: new Map(), newestCleanBySync: new Map(), nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + OUTCOME_SYNC_FUTURE_SKEW_MS;
  // Newest retained row per sync by timestamp — the journal's last
  // word on whether the pass is alive and how it ended. The writer
  // appends chronologically so file order normally agrees, but a
  // skewed stamp must not make an older pass look newer: max `at`
  // wins, with later file position breaking ties. Rows stamped past
  // now+skew are corrupt or replayed evidence — they can neither
  // prove a pass alive nor mark a recovery, so they never become a
  // sync's newest.
  const newestBySync = new Map<OutcomeSyncKind, OutcomeSyncPassRow>();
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
    if (nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + OUTCOME_SYNC_FUTURE_SKEW_MS) {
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
 * newest row: rotating failure modes (append-failed one pass,
 * source-unavailable the next) each stay reportable while they keep
 * occurring, where a "newest row must carry the signal" rule would
 * let the latest failure mode silence the others; only a signal-free
 * pass landing after the signal's last sighting proves recovery.
 */
export function outcomeSyncCells(fold: OutcomeSyncFold): SignalAccum[] {
  const stalled = new Set(fold.stalls.map((s) => s.sync));
  const recentFloorMs = fold.nowMs - OUTCOME_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (stalled.has(accum.sync)) return false;
      if (accum.rows < OUTCOME_SYNC_MIN_PASSES || accum.days.size < OUTCOME_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestCleanBySync.get(accum.sync);
      return clean === undefined || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.sync.localeCompare(b.sync) || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-outcome-syncs.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRegistrationSyncPass / appendObservationSyncPass / appendMeasurementSyncPass / appendOutcomeSyncPassError in src/core/improve/outcome-sync-pass-journal.ts — one {v:1, at, sync, state, signals[], detail, intact, appended} row per completed pass of the three scheduled outcome-ledger syncs (syncCloudBacklogOutcomes and syncCloudOutcomeObservations inside the hourly improve job, syncImproveMeasurements inside the hourly measure job — CLOUD_IMPROVE_EVERY_MS / CLOUD_MEASURE_EVERY_MS in src/core/cloud/cloud-api.ts). Until the journal existed each pass\'s {intact, reasons[], reason?} result was computed and only happy-path counts logged, so a sync whose ledger read broke, whose stores went unreadable or whose appends kept failing looked identical to a healthy pass with nothing new to record; `phm improve outcomes` reads the ledger itself but folds no pass evidence.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement is disabled in the cloud budget, Phantom is paused or the kill switch is armed (the deliberate-silence gates — the syncs run inside the held jobs, so a held plane writes no rows by design), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(sync: OutcomeSyncKind, signal: string): string {
  const subject = SYNC_LABELS[sync];
  if (signal === 'ledger-unreadable') return `${subject} — the outcome ledger's digest chain read broke (intact:false), so appendLedger refuses every later append and capture is stopped, not merely degraded`;
  if (signal === 'source-unavailable') return `${subject} — the pass's source read threw before it could plan (reason:'source-unavailable')`;
  if (signal === 'append-failed') return `${subject} — the pass computed ledger events and the append threw mid-pass (reason:'append-failed'), so evidence was produced and lost`;
  if (signal === 'revert-ledger-unreadable') return `${subject} — the standing revert journal could not be trusted whole (revertLedger:'unreadable'), so revert verdicts degrade to task outcome fields`;
  if (signal === 'red-master-ledger-unreadable') return `${subject} — the red-master breakage journal could not be trusted whole (redMasterLedger:'unreadable'), so recorded post-merge breakage contributes no evidence rather than a guess`;
  if (signal === 'pass-error') return `${subject} — the pass threw before reporting a result, so its tallies stayed null`;
  if (signal.startsWith('reason:')) return `${subject} — the pass stopped early with reason '${signal.slice('reason:'.length)}'`;
  return `${subject} — the '${signal}' signal`;
}

function signalTitle(sync: OutcomeSyncKind, signal: string): string {
  const short = sync === 'registration' ? 'registration' : sync === 'observation' ? 'observation' : 'measurement';
  if (signal === 'ledger-unreadable') return `Outcome-ledger ${short} sync keeps hitting a broken ledger chain`;
  if (signal === 'source-unavailable') return `Outcome-ledger ${short} sync keeps losing its source read`;
  if (signal === 'append-failed') return `Outcome-ledger ${short} sync keeps failing ledger appends`;
  if (signal === 'revert-ledger-unreadable') return 'Outcome observation keeps reading an untrusted revert ledger';
  if (signal === 'red-master-ledger-unreadable') return 'Outcome observation keeps reading an untrusted red-master journal';
  if (signal === 'pass-error') return `Outcome-ledger ${short} sync keeps throwing before reporting`;
  if (signal.startsWith('reason:')) return `Outcome-ledger ${short} sync keeps stopping early (${signal.slice('reason:'.length)})`;
  return `Outcome-ledger ${short} sync keeps recording '${signal}'`;
}

function signalPrompt(accum: SignalAccum, fold: OutcomeSyncFold, repo: string): string {
  const windowDays = Math.round(OUTCOME_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled ${signalKindText(accum.sync, accum.signal)} on ${repo} — ${accum.rows} adverse pass row(s) carrying '${accum.signal}' recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${OUTCOME_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the outcome ledger's evidence feed is degraded while the scheduler looks healthy.`,
    '',
    `The three outcome-ledger syncs (src/core/improve/backlog-sync.ts, observe-sync.ts, measure-sync.ts) are total functions: every failure mode returns a typed {intact, reasons[], reason?} result rather than throwing, and until appendOutcomeSyncPass journaled each pass the scheduler kept only happy-path counts. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.sync, accum.signal)} keeps failing: for 'ledger-unreadable' run the ledger read the syncs share (readLedger in src/core/improve/outcomes.ts) and check the digest chain under the Ashlr home — a broken chain makes appendLedger refuse until repaired; for 'source-unavailable' find which store or backlog read threw (the cloud task stores, the backlog view, the ledger fold); for 'append-failed' reproduce the pass's appends locally and check ledger writability; for 'revert-ledger-unreadable' check readRevertOutcomeRecords' journal path and file state; for 'red-master-ledger-unreadable' check readRedMasterBreakageIndex's journal path (<runs dir>/metrics/red-master.jsonl) and file state; for 'pass-error' find which phase threw inside the scheduler job. If the failures were a transient window that no longer reproduces — the newest retained row carries no '${accum.signal}' — this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(stall: SyncStall, repo: string, staleHours: number): string {
  const lines = [
    `Phantom's scheduled ${SYNC_LABELS[stall.sync]} on ${repo} has gone quiet: the newest pass row in metrics/improve-outcome-syncs.jsonl is ${stall.ageMs === null ? 'unknown' : ageText(stall.ageMs)} old (${stall.newestAt}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no pass row has been journaled since.`,
    '',
    `The ${stall.sync} sync journals one row per completed pass — healthy passes included — on the cloud scheduler's hourly tick, so a live job's newest row is never more than a few hours old. ${stall.newestDetail === null ? 'The newest row carried no detail line.' : `The newest row's detail: '${stall.newestDetail}'.`} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the pass now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s job log for this sync (src/core/cloud/cloud-api.ts — the improve job wraps the registration and observation passes, the measure job wraps the measurement pass), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and that the job is not held (unattendedHold — this feed already suppresses the item under a hold, so a live item means no hold was seen). `phm improve outcomes` prints the ledger the syncs feed. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `outcome-sync-degraded-${sha(`outcome-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Outcome-sync pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's outcome-sync pass journal at metrics/improve-outcome-syncs.jsonl under the runs dir reads as '${state}' — the per-pass evidence the three scheduled outcome-ledger syncs write can no longer be folded, so a starved or broken sync would go dark again exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the append*SyncPass functions in src/core/improve/outcome-sync-pass-journal.ts inside the cloud scheduler\'s improve and measure jobs; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no scheduled outcome sync has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'outcome-sync',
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

function signalItem(accum: SignalAccum, fold: OutcomeSyncFold, repo: string): Emittable {
  return {
    id: `outcome-sync-${sha(`outcome-sync:${accum.sync}:${accum.signal}`)}`,
    title: signalTitle(accum.sync, accum.signal).slice(0, MAX_TITLE_CHARS),
    prompt: signalPrompt(accum, fold, repo),
    gated: false,
  };
}

function stallItem(stall: SyncStall, repo: string, staleHours: number): Emittable {
  return {
    id: `outcome-sync-stall-${sha(`outcome-sync-stall:${stall.sync}`)}`,
    title: `Outcome-ledger ${stall.sync} sync has stopped journaling passes`.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(stall, repo, staleHours),
    gated: true,
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'outcome-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and stalled passes in the
 * outcome-sync pass journal. Total: a missing journal yields no items
 * (no pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields the degraded-source item alone, and any read
 * or fold failure yields no items rather than throwing into discovery.
 * Stall items additionally require self-improvement enabled and no
 * unattended hold — deliberate silence is expected, not a stall.
 */
export async function outcomeSyncBacklogItems(opts: OutcomeSyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, OUTCOME_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : OUTCOME_SYNC_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : OUTCOME_SYNC_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, OUTCOME_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: OutcomeSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldOutcomeSyncPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // Stalls first — a sync that stopped passing is the more urgent
    // evidence — then recurring signal cells, worst-first.
    for (const stall of fold.stalls) emittables.push(stallItem(stall, repo, staleMs / 3_600_000));
    for (const cell of outcomeSyncCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    // The stall items are the only gated signals: deliberate silence
    // (self-improvement off, kill switch or pause holding the whole
    // improve/measure jobs — the syncs run inside them) is expected,
    // not a stall. Degraded and recurring-signal evidence is recorded
    // fact and needs no gate.
    let visible = emittables;
    if (emittables.some((e) => e.gated)) {
      const enabled = opts.enabled ?? selfImproveEnabledGate;
      const held = enabled() ? await (opts.held ?? unattendedHoldGate)() : true;
      if (held) visible = emittables.filter((e) => !e.gated);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? OUTCOME_SYNC_BACKLOG_MAX_ITEMS, OUTCOME_SYNC_ITEM_HARD_MAX));
    return visible.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
