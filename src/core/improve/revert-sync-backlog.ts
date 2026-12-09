/**
 * Revert-scan pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncRevertOutcomes (src/core/improve/revert-sync.ts)
 * is the improve job's first step on the cloud scheduler's hourly tick
 * (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts): it scans
 * each present fleet mirror's fresh base-branch history against gh's
 * windowed merged-PR export plus the revert ledger's recorded PRs and
 * appends detections to improve/revert-outcomes.jsonl — the standing
 * revert set the outside-PR outcome sync and the outcome-observation
 * sync consult before discovery runs. Its result is a total function
 * carrying the whole pass verdict — pass state, ledger integrity
 * reasons, the gh probe, per-repo scan outcomes, the mirror-overflow
 * count and the append tallies — and until
 * revert-sync-pass-journal.ts the scheduler kept only a happy-path
 * log line: a pass whose ledger read broke, whose mirror enumeration
 * threw, whose gh probe kept failing, whose per-repo scans kept
 * failing or skipping, or whose detection append kept throwing looked
 * identical to a healthy pass that simply found no reverts, and a
 * pass that threw before reporting was swallowed by the job's bare
 * catch with no trace at all.
 *
 * appendRevertSyncPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-revert-syncs.jsonl — healthy passes
 * included, so the journal doubles as the scan's heartbeat — plus
 * 'pass-error' rows for passes that threw.
 * revertSyncBacklogItems folds that journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pass; an unreadable or non-file
 *    one yields the degraded-source item alone rather than folding
 *    partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at REVERT_SYNC_MIN_PASSES adverse rows
 *    inside the window AND REVERT_SYNC_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    REVERT_SYNC_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a
 *    condition the scan has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. A thrown pass journals 'pass-error' and
 *    its tallies stay inside detail only — unknown, never zeroed.
 *  - Stalled means silent: the scan runs once per hourly scheduler
 *    tick inside the improve job, so a scan whose newest row is older
 *    than REVERT_SYNC_STALE_HOURS has stopped completing passes —
 *    the stall item emits only while no unattended hold is active
 *    (the deliberate-silence gate mirrors the scheduler's own: a
 *    held plane produces no rows by design, which is expected
 *    silence, not a stall). The self-improvement budget gate does
 *    not apply: the improve job runs and journals the scan even with
 *    self-improvement off — the scan is fleet mirror machinery, not
 *    budgeted self-improvement work.
 *  - Fleet machinery only: the journal describes this install's
 *    fleet mirrors and revert ledger, which maintain this
 *    repository's self-improvement evidence — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a scan that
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
  REVERT_SYNC_PASS_JOURNAL_RELATIVE,
  REVERT_SYNC_PASS_MAX_DETAIL_CHARS,
  REVERT_SYNC_PASS_MAX_SIGNALS,
} from './revert-sync-pass-journal.js';
import { unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary and the mirror cap. */
export const REVERT_SYNC_BACKLOG_MAX_ITEMS = 10;
const REVERT_SYNC_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const REVERT_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const REVERT_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const REVERT_SYNC_WINDOW_HOURS = 168;
/**
 * A scan whose newest row is older than this has stopped completing
 * passes — the scan runs once per hourly scheduler tick inside the
 * improve job, so six hours sits well past the healthy bound while
 * still catching a dead job inside one working day.
 */
export const REVERT_SYNC_STALE_HOURS = 6;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. A signal that stopped while the scan kept failing
 * differently (or recovered) ages out of currency within a day instead
 * of queueing work for the whole 7-day window; a stalled scan's cells
 * never reach this check at all.
 */
export const REVERT_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one hourly row a tick keeps months inside this. */
const REVERT_SYNC_TAIL_BYTES = 512 * 1024;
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
const REVERT_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Per-repo signal prefixes the writer emits, mapped to their failure vocabulary. */
const REPO_SIGNAL_KINDS: Readonly<Record<string, { label: string }>> = {
  'repo-failed': {
    label: 'the git scan itself — ref resolution or the bounded history log failed for that mirror',
  },
  'repo-skipped': {
    label: 'the mirror is present but unscannable — no .git directory or a head older than the scan window',
  },
  'repo-gh-failed': {
    label: 'that mirror\'s gh merged-PR export — the pr list read or its JSON parse failed, narrowing new-merge discovery while ledger candidates still scan',
  },
  'repo-hit-limit': {
    label: 'that mirror\'s gh merged-PR export hit the row cap — the listed window is a floor and merges past it are never candidates',
  },
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting a result — a contract violation or module failure inside the improve job',
    title: 'Revert-outcome sync keeps throwing before reporting',
  },
  'ledger-unreadable': {
    label: 'the revert-outcomes digest-chain read broke — recordRevertOutcomes refuses appends while it stands, so standing reverts stop being journaled and every consumer reads the same broken ledger',
    title: 'Revert-outcome sync keeps finding the revert ledger unreadable',
  },
  'source-unavailable': {
    label: 'the pass\'s gate reads threw — the revert-ledger read or the fleet-mirror enumeration failed before the pass could scan anything',
    title: 'Revert-outcome sync keeps losing its source reads',
  },
  'append-failed': {
    label: 'detections were computed and the revert-ledger append threw — evidence produced and lost; dedup makes the next pass retry, so a persistent failure is the signal',
    title: 'Revert-outcome sync keeps failing to append detections',
  },
  'gh-missing': {
    label: 'the pass-level gh probe failed, so every mirror\'s gh merged-PR export is unavailable — new-merge discovery is dead on every repo while the git side still resolves recorded reverts',
    title: 'Revert-outcome sync keeps running without gh',
  },
  'repo-overflow': {
    label: 'present fleet mirrors exceed the per-pass scan cap — the overflow tail is counted but never scanned, so its reverts are invisible',
    title: 'Revert-outcome sync keeps leaving mirrors unscanned',
  },
};

export interface RevertSyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-revert-syncs.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-revert-syncs.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default REVERT_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the stall item (default REVERT_SYNC_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default REVERT_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface RevertSyncPassRow {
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
function projectRow(value: unknown): RevertSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > REVERT_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > REVERT_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as RevertSyncPassRow['state'],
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

export interface RevertSyncFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Whether the scan's newest row outlived the staleness bound. */
  stalled: boolean;
  /** Newest retained row by timestamp — the journal's last word on whether the scan is alive and how it ended. */
  newest: RevertSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: RevertSyncPassRow | null;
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
export function foldRevertSyncPasses(
  rows: readonly RevertSyncPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): RevertSyncFold {
  const fold: RevertSyncFold = { cells: new Map(), stalled: false, newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + REVERT_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the scan is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: RevertSyncPassRow | null = null;
  let newestClean: RevertSyncPassRow | null = null;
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
  // A scan with no retained rows has no evidence at all (it may simply
  // never have run on this install) — a clean empty source, never a
  // guessed stall. A stamp past now+skew can never prove a stall —
  // clock evidence only runs forward honestly.
  if (newest !== null && nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + REVERT_SYNC_FUTURE_SKEW_MS) {
    fold.stalled = true;
  }
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". A scan whose newest row
 * outlived the staleness bound emits its stall item instead — its
 * in-window adverse rows are history the stall quotes, not current
 * coverage. Recency is measured from the fold's clock, not the newest
 * row: rotating failure modes (ledger-unreadable one pass,
 * repo-failed the next) each stay reportable while they keep
 * occurring, where a "newest row must carry the signal" rule would
 * let the latest failure mode silence the others; only a signal-free
 * pass landing after the signal's last sighting proves recovery.
 */
export function revertSyncCells(fold: RevertSyncFold): SignalAccum[] {
  if (fold.stalled) return [];
  const recentFloorMs = fold.nowMs - REVERT_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < REVERT_SYNC_MIN_PASSES || accum.days.size < REVERT_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-revert-syncs.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRevertSyncPass / appendRevertSyncPassError in src/core/improve/revert-sync-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncRevertOutcomes (src/core/improve/revert-sync.ts), which the cloud scheduler\'s hourly improve job runs before discovery (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts). The sync scans each present fleet mirror\'s fresh base-branch history against gh\'s windowed merged-PR export plus the revert ledger\'s recorded PRs and appends detections to improve/revert-outcomes.jsonl; until the journal existed its {state, repos, scanned, failed, gh, overflow, appended} result was logged once and dropped, and a thrown pass left no trace at all.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), Phantom is paused or the kill switch is armed (the deliberate-silence gate — the scan runs inside the held improve job, so a held plane writes no rows by design), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet mirrors were intentionally removed or the gh login is owner-side state only the owner can fix, or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

/** Split a repo-scoped signal into its kind prefix and repo spelling; null for pass-level keys. */
function repoSignalParts(signal: string): { kind: string; repo: string } | null {
  for (const prefix of Object.keys(REPO_SIGNAL_KINDS)) {
    if (signal.startsWith(`${prefix}:`)) {
      const repo = signal.slice(prefix.length + 1);
      return repo === '' ? null : { kind: prefix, repo };
    }
  }
  return null;
}

/** Bounded, scrubbed, single-line repo spelling for prompts and titles. */
function repoText(repo: string, max = 120): string {
  return scrubSecrets(repo).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max) || 'unknown';
}

function signalKindText(signal: string): string {
  const parts = repoSignalParts(signal);
  if (parts !== null) {
    const spec = REPO_SIGNAL_KINDS[parts.kind]!;
    return `the revert scan — mirror '${repoText(parts.repo, 80)}' keeps recording this axis: ${spec.label}`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the revert scan — it keeps recording '${signal}'`
    : `the revert scan — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = repoSignalParts(signal);
  if (parts !== null) {
    const repo = repoText(parts.repo, 60);
    if (parts.kind === 'repo-failed') return `Revert scan keeps failing on ${repo}`.slice(0, MAX_TITLE_CHARS);
    if (parts.kind === 'repo-skipped') return `Revert scan keeps skipping ${repo}`.slice(0, MAX_TITLE_CHARS);
    if (parts.kind === 'repo-gh-failed') return `Revert scan's gh export keeps failing on ${repo}`.slice(0, MAX_TITLE_CHARS);
    return `Revert scan's gh export keeps hitting its cap on ${repo}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Revert-outcome sync keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: RevertSyncFold, repo: string): string {
  const windowDays = Math.round(REVERT_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled git-history revert scan on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${REVERT_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so revert detection is degraded while the scheduler looks healthy.`,
    '',
    `The revert scan (syncRevertOutcomes in src/core/improve/revert-sync.ts) runs once per hourly improve tick before discovery: per present fleet mirror it resolves the scan ref, merges gh's windowed merged-PR export with the revert ledger's recorded PRs, walks the bounded base-branch history and appends detections to improve/revert-outcomes.jsonl. Until appendRevertSyncPass journaled each pass the scheduler kept only a happy-path log line — every degraded verdict the total function computed was discarded, and a thrown pass left no trace. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'ledger-unreadable' inspect improve/revert-outcomes.jsonl's digest chain (readRevertOutcomeRecords in src/core/improve/revert-ledger.ts — a torn or foreign row breaks verification and refuses every later append); for 'source-unavailable' check the ledger path's readability and listMirrors (src/core/fleet/mirrors.ts) — a throws-on-read store or enumeration is the cause; for 'append-failed' reproduce recordRevertOutcomes against the live ledger (lock contention, custody or a full disk are the usual suspects); for 'gh-missing' run \`gh --version\` and \`gh auth status\` on the scheduler host (never print token values) — the pass degrades only new-merge discovery, so recorded reverts still resolve but outside and unrecorded merges' reverts go unseen; for 'repo-overflow' count present mirrors against REVERT_SYNC_MAX_REPOS and decide whether the cap should rise or mirrors should be retired; for 'repo-failed:<repo>'/'repo-skipped:<repo>' inspect that mirror's .git, ref resolution (resolveRevertScanRef) and head freshness — a stale head means the daemon's mirror reset is not keeping it current; for 'repo-gh-failed:<repo>' reproduce \`gh pr list --state merged\` inside the mirror (auth, rate limit, a renamed repo); for 'repo-hit-limit:<repo>' the repo's weekly merge volume exceeds the export cap — raise the lookback selectivity or the limit in src/core/improve/revert-sync.ts; for 'pass-error' find which phase threw inside the improve job before the pass reported. A designed absence — zero present mirrors — emits no signal and still journals a clean heartbeat row. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(fold: RevertSyncFold, repo: string, staleHours: number): string {
  const newest = fold.newest;
  const lines = [
    `Phantom's scheduled git-history revert scan on ${repo} has gone quiet: the newest pass row in metrics/improve-revert-syncs.jsonl is ${newest === null ? 'unknown' : ageText(fold.nowMs - newest.atMs)} old (${newest === null ? 'unknown' : new Date(newest.atMs).toISOString()}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no revert-scan row has been journaled since.`,
    '',
    `The revert scan journals one row per completed pass — healthy passes included — as the improve job's first step on the cloud scheduler's hourly tick, so a live job's newest row is never more than a few hours old. ${newest !== null && newest.detail !== null ? `The newest row's detail: '${newest.detail}'.` : 'The newest row carried no detail line.'} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the scan now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s improve job (src/core/cloud/cloud-api.ts — the job wraps the revert scan, outside-PR sync, discovery, the outcome-ledger syncs and the launch pick), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and that the job is not held (unattendedHold — this feed already suppresses the item under a hold, so a live item means no hold was seen). `phm improve outcomes` prints the ledger the scan feeds. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `revert-sync-degraded-${sha(`revert-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Revert-scan pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's revert-scan pass journal at metrics/improve-revert-syncs.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled revert scan writes can no longer be folded, so a degraded or dead revert-detection lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendRevertSyncPass functions in src/core/improve/revert-sync-pass-journal.ts inside the cloud scheduler\'s improve job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no revert-scan pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'revert-sync',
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

function signalItem(accum: SignalAccum, fold: RevertSyncFold, repo: string): Emittable {
  return {
    id: `revert-sync-${sha(`revert-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: signalPrompt(accum, fold, repo),
    gated: false,
  };
}

function stallItem(fold: RevertSyncFold, repo: string, staleHours: number): Emittable {
  return {
    id: `revert-sync-stall-${sha('revert-sync-stall')}`,
    title: 'Revert-outcome sync has stopped journaling passes'.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(fold, repo, staleHours),
    gated: true,
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'revert-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and a stalled scan in the
 * revert-scan pass journal. Total: a missing journal yields no items
 * (no pass has been recorded — a clean empty source), an unreadable or
 * non-file journal yields the degraded-source item alone, and any read
 * or fold failure yields no items rather than throwing into discovery.
 * The stall item additionally requires no unattended hold — deliberate
 * silence is expected, not a stall; the self-improvement budget gate
 * does not apply because the improve job runs and journals the scan
 * even with self-improvement off.
 */
export async function revertSyncBacklogItems(opts: RevertSyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, REVERT_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : REVERT_SYNC_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : REVERT_SYNC_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, REVERT_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: RevertSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldRevertSyncPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // The stall first — a scan that stopped completing is the more
    // urgent evidence — then recurring signal cells, worst-first.
    if (fold.stalled) emittables.push(stallItem(fold, repo, staleMs / 3_600_000));
    for (const cell of revertSyncCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    // The stall item is the only gated signal: deliberate silence
    // (kill switch or pause holding the whole improve job — the scan
    // runs inside it) is expected, not a stall. Degraded and
    // recurring-signal evidence is recorded fact and needs no gate.
    // The self-improvement budget gate does not apply: the job runs
    // and journals the scan even with self-improvement off.
    let visible = emittables;
    if (emittables.some((e) => e.gated)) {
      const held = await (opts.held ?? unattendedHoldGate)();
      if (held) visible = emittables.filter((e) => !e.gated);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? REVERT_SYNC_BACKLOG_MAX_ITEMS, REVERT_SYNC_ITEM_HARD_MAX));
    return visible.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
