/**
 * Outside-PR sync pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncOutsidePrOutcomes
 * (src/core/fleet/outside-outcome-sync.ts) is the improve job's
 * outside-PR step on the cloud scheduler's hourly tick
 * (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts), right
 * after the git-history revert scan and before discovery: it folds
 * gh's merged and closed outside-PR reads into
 * metrics/outside-pr-outcomes.jsonl — the community-contribution
 * evidence every outside-pr-* backlog feed and the ARC outcome
 * metrics read. Its result is a total function carrying the whole
 * pass verdict — journal-gate state, outcomes sourceState, the
 * append tallies, the scan-receipt flag, the dedup-tail truncation
 * — and until outside-pr-sync-pass-journal.ts the scheduler kept
 * only a happy-path log line: a pass whose outcome-journal tail
 * read broke or outgrew its bound, whose gh binary was absent, or
 * whose append kept throwing looked identical to a healthy pass
 * that simply found no new outcomes, and a pass that threw before
 * reporting was swallowed by the job's bare catch with no trace
 * at all.
 *
 * appendOutsidePrSyncPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-outside-pr-syncs.jsonl — healthy passes
 * included, so the journal doubles as the sync's heartbeat — plus
 * 'pass-error' rows for passes that threw.
 * outsidePrSyncPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the
 *    writer creates it lazily on the first pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather
 *    than folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted,
 *    never guessed; rows outside the window contribute nothing to
 *    signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at OUTSIDE_PR_SYNC_MIN_PASSES adverse
 *    rows inside the window AND OUTSIDE_PR_SYNC_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside
 *    the OUTSIDE_PR_SYNC_SIGNAL_RECENT_HOURS recency bound, and
 *    only while no signal-free pass has landed after that
 *    sighting — a condition the sync has since recovered from
 *    never queues a session, and rotating failure modes each stay
 *    reportable while they keep occurring. A thrown pass journals
 *    'pass-error' and its tallies stay inside detail only —
 *    unknown, never zeroed.
 *  - Stalled means silent: the sync runs once per hourly
 *    scheduler tick inside the improve job, so a sync whose newest
 *    row is older than OUTSIDE_PR_SYNC_STALE_HOURS has stopped
 *    completing passes — the stall item emits only while no
 *    unattended hold is active (the deliberate-silence gate
 *    mirrors the scheduler's own: a held plane produces no rows by
 *    design, which is expected silence, not a stall). The
 *    self-improvement budget gate does not apply: the improve job
 *    runs and journals the sync even with self-improvement off —
 *    the sync is fleet evidence machinery, not budgeted
 *    self-improvement work.
 *  - Fleet machinery only: the journal describes this install's
 *    outside-PR outcome ledger and gh reads, which maintain this
 *    repository's self-improvement evidence — items emit only
 *    when the backlog target's repository name is 'phantom', the
 *    same last-segment rule the sibling feeds apply. Dedup is
 *    downstream: the item id hashes the signal key, never the
 *    counts or timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a sync that
 *    recovers simply stops re-adding.
 *  - Coverage honesty stays with the sibling feed:
 *    outside-pr-scan-backlog.ts folds the per-pass scan receipts
 *    the sync writes into the outcome journal — per-repo read
 *    health, degraded source coverage, receipt staleness. This
 *    feed owns only the pass-level axis the receipts cannot see:
 *    whether the sync itself completed, appended, or skipped on a
 *    journal-gate failure. A 'source-degraded' signal is
 *    deliberately absent — the receipt fold already owns it.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE,
  OUTSIDE_PR_SYNC_PASS_MAX_DETAIL_CHARS,
  OUTSIDE_PR_SYNC_PASS_MAX_SIGNALS,
} from './outside-pr-sync-pass-journal.js';
import { unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Items one call may emit; the signal space is bounded by the writer's six-key vocabulary. */
export const OUTSIDE_PR_SYNC_BACKLOG_MAX_ITEMS = 8;
const OUTSIDE_PR_SYNC_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const OUTSIDE_PR_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const OUTSIDE_PR_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const OUTSIDE_PR_SYNC_WINDOW_HOURS = 168;
/**
 * A sync whose newest row is older than this has stopped completing
 * passes — the sync runs once per hourly scheduler tick inside the
 * improve job, so six hours sits well past the healthy bound while
 * still catching a dead job inside one working day.
 */
export const OUTSIDE_PR_SYNC_STALE_HOURS = 6;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. A signal that stopped while the sync kept failing
 * differently (or recovered) ages out of currency within a day instead
 * of queueing work for the whole 7-day window; a stalled sync's cells
 * never reach this check at all.
 */
export const OUTSIDE_PR_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one hourly row a tick keeps months inside this. */
const OUTSIDE_PR_SYNC_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity — mirrors the writer's bound. */
const MAX_SIGNAL_CHARS = 96;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const OUTSIDE_PR_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting a result — a contract violation or module failure inside the improve job',
    title: 'Outside-PR outcome sync keeps throwing before reporting',
  },
  'journal-unreadable': {
    label: 'the outcome journal\'s bounded tail read failed — the dedup map cannot be trusted, so every pass skips before any gh read and community outcomes go unrecorded',
    title: 'Outside-PR outcome sync keeps finding the outcome journal unreadable',
  },
  'journal-not-file': {
    label: 'the outcome journal path exists but is not a regular file — a directory or special file sits where the append-only ledger belongs, so every pass skips before any gh read',
    title: 'Outside-PR outcome sync keeps finding the outcome journal is not a file',
  },
  'journal-too-large': {
    label: 'the outcome journal outgrew the bounded tail read — the dedup map would be incomplete, so every pass skips rather than risk duplicate verdict rows until the journal is compacted or the bound raised',
    title: 'Outside-PR outcome sync keeps skipping on an oversized outcome journal',
  },
  'append-failed': {
    label: 'outcome rows were computed and the journal append threw — evidence produced and lost; dedup makes the next pass retry, so a persistent failure is the signal',
    title: 'Outside-PR outcome sync keeps failing to append outcomes',
  },
  'gh-missing': {
    label: 'the pass-level gh probe failed, so the whole outcomes read is absent — no community evidence is gathered at all while the fleet\'s own ledgers keep working',
    title: 'Outside-PR outcome sync keeps running without gh',
  },
  'journal-truncated': {
    label: 'the dedup tail read dropped older bytes, so the verdict map is incomplete — PRs last seen before the retained window can re-append rows they already carry and the coverage claim is a lower bound',
    title: 'Outside-PR outcome sync keeps journaling on a truncated dedup tail',
  },
};

export interface OutsidePrSyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-outside-pr-syncs.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-outside-pr-syncs.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default OUTSIDE_PR_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the stall item (default OUTSIDE_PR_SYNC_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default OUTSIDE_PR_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
  /** Unattended-hold gate for the stall item (default: the shared scheduler gate). */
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

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface OutsidePrSyncPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail. Returns null for
 * a corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass. The fold
 * re-checks the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): OutsidePrSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > OUTSIDE_PR_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > OUTSIDE_PR_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as OutsidePrSyncPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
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

export interface OutsidePrSyncFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Whether the sync's newest row outlived the staleness bound. */
  stalled: boolean;
  /** Newest retained row by timestamp — the journal's last word on whether the sync is alive and how it ended. */
  newest: OutsidePrSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: OutsidePrSyncPassRow | null;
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
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] plus the stall verdict from the newest
 * retained row. Pure: the same rows always yield the same fold, and
 * rows that cannot be placed inside the window are counted, never
 * guessed. The newest row decides both halves: a fresh adverse row
 * keeps its signal cells eligible, a fresh 'ok' row suppresses them
 * (the condition recovered), and a row past the staleness bound emits
 * a stall instead of cells — an old adverse streak is history, not
 * current evidence.
 */
export function foldOutsidePrSyncPasses(
  rows: readonly OutsidePrSyncPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): OutsidePrSyncFold {
  const fold: OutsidePrSyncFold = { cells: new Map(), stalled: false, newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + OUTSIDE_PR_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the sync is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: OutsidePrSyncPassRow | null = null;
  let newestClean: OutsidePrSyncPassRow | null = null;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      if (newest === null || row.atMs >= newest.atMs) newest = row;
      if (row.signals.length === 0 && (newestClean === null || row.atMs >= newestClean.atMs)) newestClean = row;
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(signal, accum);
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
  fold.newest = newest;
  fold.newestClean = newestClean;
  // A sync with no retained rows has no evidence at all (it may simply
  // never have run on this install) — a clean empty source, never a
  // guessed stall. A stamp past now+skew can never prove a stall —
  // clock evidence only runs forward honestly.
  if (newest !== null && nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + OUTSIDE_PR_SYNC_FUTURE_SKEW_MS) {
    fold.stalled = true;
  }
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". A sync whose newest row
 * outlived the staleness bound emits its stall item instead — its
 * in-window adverse rows are history the stall quotes, not current
 * coverage. Recency is measured from the fold's clock, not the newest
 * row: rotating failure modes (gh-missing one pass, append-failed
 * the next) each stay reportable while they keep occurring, where a
 * "newest row must carry the signal" rule would let the latest
 * failure mode silence the others; only a signal-free pass landing
 * after the signal's last sighting proves recovery.
 */
export function outsidePrSyncCells(fold: OutsidePrSyncFold): SignalAccum[] {
  if (fold.stalled) return [];
  const recentFloorMs = fold.nowMs - OUTSIDE_PR_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < OUTSIDE_PR_SYNC_MIN_PASSES || accum.days.size < OUTSIDE_PR_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-outside-pr-syncs.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendOutsidePrSyncPass / appendOutsidePrSyncPassError in src/core/improve/outside-pr-sync-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncOutsidePrOutcomes (src/core/fleet/outside-outcome-sync.ts), which the cloud scheduler\'s hourly improve job runs before discovery (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts). The sync folds gh\'s merged and closed outside-PR reads into metrics/outside-pr-outcomes.jsonl — the community-contribution evidence the outside-pr-* backlog feeds and the ARC outcome metrics read; until the journal existed its {state, sourceState, appended, closuresAppended, scanAppended, seen, truncated} result was logged once on the happy path and dropped, and a thrown pass left no trace at all.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), Phantom is paused or the kill switch is armed (the deliberate-silence gate — the sync runs inside the held improve job, so a held plane writes no rows by design), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), gh or the outcome journal is owner-side state only the owner can fix, or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the outside-PR outcome sync — it keeps recording '${signal}'`
    : `the outside-PR outcome sync — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Outside-PR outcome sync keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: OutsidePrSyncFold, repo: string): string {
  const windowDays = Math.round(OUTSIDE_PR_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled outside-PR outcome sync on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${OUTSIDE_PR_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so community-outcome evidence is degraded while the scheduler looks healthy.`,
    '',
    `The sync (syncOutsidePrOutcomes in src/core/fleet/outside-outcome-sync.ts) runs once per hourly improve tick before discovery: it reads the outcome journal's tail for dedup, runs the gh-backed merged and closed outside-PR reads, and appends changed outcome and closure rows plus one scan receipt to metrics/outside-pr-outcomes.jsonl. Until appendOutsidePrSyncPass journaled each pass the scheduler kept only a happy-path log line — every degraded verdict the total function computed was discarded, and a thrown pass left no trace. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'journal-unreadable'/'journal-not-file'/'journal-too-large' inspect metrics/outside-pr-outcomes.jsonl under the runs dir (readLedgerTail's bounded no-follow read refuses symlinks, non-regular files and unstable reads — check the path is a regular file the process owns, and whether the journal outgrew OUTSIDE_OUTCOME_JOURNAL_TAIL_BYTES in src/core/fleet/outside-outcome-sync.ts and needs compaction or a raised bound); for 'append-failed' reproduce syncOutsidePrOutcomes against the live journal (lock contention, custody or a full disk are the usual suspects — the next pass retries the same diff so persistence is the signal); for 'gh-missing' run \`gh --version\` and \`gh auth status\` on the scheduler host (never print token values) — the whole community-evidence channel is dark while fleet ledgers keep working; for 'journal-truncated' the dedup tail is dropping older verdicts — raise OUTSIDE_OUTCOME_JOURNAL_TAIL_BYTES or compact the journal so 'seen' stops being a lower bound; for 'pass-error' find which phase threw inside the improve job before the pass reported. A designed absence — a clean empty outcome journal on a first pass — emits no signal and still journals a clean heartbeat row. Per-repo read health and degraded source coverage are receipt evidence outside-pr-scan-backlog.ts already folds — this feed owns the pass-level axis only. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(fold: OutsidePrSyncFold, repo: string, staleHours: number): string {
  const newest = fold.newest;
  const lines = [
    `Phantom's scheduled outside-PR outcome sync on ${repo} has gone quiet: the newest pass row in metrics/improve-outside-pr-syncs.jsonl is ${newest === null ? 'unknown' : ageText(fold.nowMs - newest.atMs)} old (${newest === null ? 'unknown' : new Date(newest.atMs).toISOString()}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no outside-PR-sync row has been journaled since.`,
    '',
    `The sync journals one row per completed pass — healthy passes included — as the improve job's outside-PR step on the cloud scheduler's hourly tick, so a live job's newest row is never more than a few hours old. ${newest !== null && newest.detail !== null ? `The newest row's detail: '${newest.detail}'.` : 'The newest row carried no detail line.'} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the sync now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s improve job (src/core/cloud/cloud-api.ts — the job wraps the revert scan, this outside-PR sync, discovery, the outcome-ledger syncs and the launch pick), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and that the job is not held (unattendedHold — this feed already suppresses the item under a hold, so a live item means no hold was seen). `phm fleet outside-outcomes` prints the evidence the sync journals. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `outside-pr-sync-degraded-${sha(`outside-pr-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Outside-PR sync pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's outside-PR sync pass journal at metrics/improve-outside-pr-syncs.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled outside-PR outcome sync writes can no longer be folded, so a degraded or dead community-evidence lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendOutsidePrSyncPass functions in src/core/improve/outside-pr-sync-pass-journal.ts inside the cloud scheduler\'s improve job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no outside-PR sync pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'outside-pr-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Emittable {
  id: string;
  title: string;
  prompt: string;
  /** The stall item is the only gated signal — deliberate silence is expected, not a stall. */
  gated: boolean;
}

function signalItem(accum: SignalAccum, fold: OutsidePrSyncFold, repo: string): Emittable {
  return {
    id: `outside-pr-sync-${sha(`outside-pr-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: signalPrompt(accum, fold, repo),
    gated: false,
  };
}

function stallItem(fold: OutsidePrSyncFold, repo: string, staleHours: number): Emittable {
  return {
    id: `outside-pr-sync-stall-${sha('outside-pr-sync-stall')}`,
    title: 'Outside-PR outcome sync has stopped journaling passes'.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(fold, repo, staleHours),
    gated: true,
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'outside-pr-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and a stalled sync in
 * the outside-PR sync pass journal. Total: a missing journal yields
 * no items (no pass has been recorded — a clean empty source), an
 * unreadable or non-file journal yields the degraded-source item
 * alone, and any read or fold failure yields no items rather than
 * throwing into discovery. The stall item additionally requires no
 * unattended hold — deliberate silence is expected, not a stall;
 * the self-improvement budget gate does not apply because the
 * improve job runs and journals the sync even with self-improvement
 * off.
 */
export async function outsidePrSyncPassBacklogItems(opts: OutsidePrSyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : OUTSIDE_PR_SYNC_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : OUTSIDE_PR_SYNC_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, OUTSIDE_PR_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: OutsidePrSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldOutsidePrSyncPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // The stall first — a sync that stopped completing is the more
    // urgent evidence — then recurring signal cells, worst-first.
    if (fold.stalled) emittables.push(stallItem(fold, repo, staleMs / 3_600_000));
    for (const cell of outsidePrSyncCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    // The stall item is the only gated signal: deliberate silence
    // (kill switch or pause holding the whole improve job — the sync
    // runs inside it) is expected, not a stall. Degraded and
    // recurring-signal evidence is recorded fact and needs no gate.
    // The self-improvement budget gate does not apply: the job runs
    // and journals the sync even with self-improvement off.
    let visible = emittables;
    if (emittables.some((e) => e.gated)) {
      const held = await (opts.held ?? unattendedHoldGate)();
      if (held) visible = emittables.filter((e) => !e.gated);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? OUTSIDE_PR_SYNC_BACKLOG_MAX_ITEMS, OUTSIDE_PR_SYNC_ITEM_HARD_MAX));
    return visible.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
