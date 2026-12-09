/**
 * Cloud refresh pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The cloud scheduler's refresh job
 * (CLOUD_REFRESH_EVERY_MS in src/core/cloud/cloud-api.ts) calls
 * refreshCloudTasks (src/core/cloud/tracker.ts) every ten minutes —
 * the sweep that asks GitHub whether each watched cloud task's
 * branch produced its PR and commits the state transitions the
 * needs-you inbox, the overview and every task-state consumer read.
 * Its {checked, updated} result went to the tick wrapper and was
 * dropped, and refreshCloudTasks is a total function that never
 * throws: a pass whose gh lookups kept failing, whose deliveries
 * kept coming back ambiguous or vanished, whose pins kept being
 * replaced, or whose commits kept failing looked identical to a
 * healthy pass with nothing new to record, and the store froze while
 * the tracker looked alive.
 *
 * appendCloudRefreshPass now writes one bounded {v:1, at, state,
 * signals[], detail, checked, updated, tasks, lookupsUnavailable,
 * unverified, replaced, writeFailed} row per completed pass to
 * <runsDir>/metrics/improve-cloud-refresh.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * 'pass-error' rows for passes that threw. The tallies come from
 * CloudTrackerDeps.onPass, which refreshCloudTasks calls once per
 * sweep with the failure classes it counted at each site.
 * cloudRefreshBacklogItems folds that journal into discoverBacklog.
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
 *    strings, bounded detail, and tally fields that are finite
 *    numbers or null. Malformed lines are counted, never guessed;
 *    rows outside the window contribute nothing to signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at CLOUD_REFRESH_MIN_PASSES adverse rows
 *    inside the window AND CLOUD_REFRESH_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    CLOUD_REFRESH_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a condition
 *    the refresh has since recovered from never queues a session, and
 *    rotating failure modes each stay reportable while they keep
 *    occurring. A thrown pass journals 'pass-error' and every tally
 *    stays null — unknown, never zeroed.
 *  - Stalled means silent: the refresh runs every ten minutes, so a
 *    pass whose newest row is older than CLOUD_REFRESH_STALE_HOURS
 *    has stopped completing — the stall item emits with NO
 *    deliberate-silence gate: unlike the improve job's syncs, the
 *    refresh tick carries no unattended hold (it is bookkeeping —
 *    gh reads and task-file writes, no agent work — and runs under
 *    Stop/Pause exactly like it runs otherwise), so a live stall is
 *    always real evidence. The remaining silences are named in the
 *    item text instead: the scheduler refusing to start
 *    (ASHLR_CLOUD_AUTO=0, a test process), the cloud server process
 *    itself being down, or the journal write failing (the append is
 *    best-effort and swallows fs errors, so a read-only runs dir
 *    produces exactly this silence).
 *  - Fleet machinery only: the journal describes this install's
 *    scheduler, which maintains this repository's cloud lane — items
 *    emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling feeds apply.
 *    Dedup is downstream: the item id hashes the signal key, never
 *    the counts or timestamps, so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a pass that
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
  CLOUD_REFRESH_PASS_JOURNAL_RELATIVE,
  CLOUD_REFRESH_PASS_MAX_DETAIL_CHARS,
  CLOUD_REFRESH_PASS_MAX_SIGNALS,
} from './cloud-refresh-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const CLOUD_REFRESH_BACKLOG_MAX_ITEMS = 10;
const CLOUD_REFRESH_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const CLOUD_REFRESH_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const CLOUD_REFRESH_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const CLOUD_REFRESH_WINDOW_HOURS = 168;
/**
 * A pass whose newest row is older than this has stopped completing —
 * the refresh runs every ten minutes and a worst-case sweep (50 gh
 * calls at the 30s timeout) stays well under an hour, so two hours
 * sits far past the healthy bound while still catching a dead job
 * inside one working day.
 */
export const CLOUD_REFRESH_STALE_HOURS = 2;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. A signal that stopped while the refresh kept failing
 * differently (or recovered) ages out of currency within a day instead
 * of queueing work for the whole 7-day window; a stalled refresh's
 * cells never reach this check at all.
 */
export const CLOUD_REFRESH_SIGNAL_RECENT_HOURS = 24;
/**
 * Bounded tail read; the ten-minute cadence writes ~144 rows a day, so
 * the 7-day window needs roughly half a megabyte — a mebibyte keeps
 * months of margin inside the read.
 */
const CLOUD_REFRESH_TAIL_BYTES = 1024 * 1024;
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
const CLOUD_REFRESH_FUTURE_SKEW_MS = 60_000;

/** Tally fields the writer records as finite numbers or null. */
const TALLY_KEYS = ['tasks', 'lookupsUnavailable', 'unverified', 'replaced', 'writeFailed'] as const;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

export interface CloudRefreshItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-cloud-refresh.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-cloud-refresh.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default CLOUD_REFRESH_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the stall item (default CLOUD_REFRESH_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default CLOUD_REFRESH_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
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

/** One projected pass row: the journal's {v:1, at, state, signals[], detail, tallies} flattened for the fold. */
export interface CloudRefreshPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
  /** Recorded tallies — null when the writer left them unknown (error rows, unmeasured passes). */
  checked: number | null;
  updated: number | null;
  tasks: number | null;
  lookupsUnavailable: number | null;
  unverified: number | null;
  replaced: number | null;
  writeFailed: number | null;
}

/** A tally field: absent or null stays null; a finite number counts; anything else rejects the row. */
function tallyField(row: Record<string, unknown>, key: string): number | null | 'invalid' {
  const raw = row[key];
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 'invalid';
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail, and tally fields
 * that are finite numbers or null. Returns null for a corrupted or
 * foreign row so the caller counts it skipped rather than let damaged
 * evidence masquerade as a real pass. The fold re-checks the same shape
 * because injected readers are not trusted.
 */
function projectRow(value: unknown): CloudRefreshPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > CLOUD_REFRESH_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > CLOUD_REFRESH_PASS_MAX_DETAIL_CHARS)) return null;
  const tallies: Record<string, number | null> = {};
  for (const key of ['checked', 'updated', ...TALLY_KEYS]) {
    const field = tallyField(row, key);
    if (field === 'invalid') return null;
    tallies[key] = field;
  }
  return {
    atMs,
    state: state as CloudRefreshPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
    checked: tallies['checked'] ?? null,
    updated: tallies['updated'] ?? null,
    tasks: tallies['tasks'] ?? null,
    lookupsUnavailable: tallies['lookupsUnavailable'] ?? null,
    unverified: tallies['unverified'] ?? null,
    replaced: tallies['replaced'] ?? null,
    writeFailed: tallies['writeFailed'] ?? null,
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

export interface CloudRefreshFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Whether the refresh's newest row outlived the staleness bound. */
  stalled: boolean;
  /** Newest retained row by timestamp — the journal's last word on whether the refresh is alive and how it ended. */
  newest: CloudRefreshPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: CloudRefreshPassRow | null;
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
export function foldCloudRefreshPasses(
  rows: readonly CloudRefreshPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): CloudRefreshFold {
  const fold: CloudRefreshFold = { cells: new Map(), stalled: false, newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + CLOUD_REFRESH_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the refresh is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: CloudRefreshPassRow | null = null;
  let newestClean: CloudRefreshPassRow | null = null;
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
  // A refresh with no retained rows has no evidence at all (it may
  // simply never have run on this install) — a clean empty source,
  // never a guessed stall. A stamp past now+skew can never prove a
  // stall — clock evidence only runs forward honestly.
  if (newest !== null && nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + CLOUD_REFRESH_FUTURE_SKEW_MS) {
    fold.stalled = true;
  }
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". A refresh whose newest
 * row outlived the staleness bound emits its stall item instead — its
 * in-window adverse rows are history the stall quotes, not current
 * coverage. Recency is measured from the fold's clock, not the newest
 * row: rotating failure modes (lookup-unavailable one pass,
 * write-failed the next) each stay reportable while they keep
 * occurring, where a "newest row must carry the signal" rule would
 * let the latest failure mode silence the others; only a signal-free
 * pass landing after the signal's last sighting proves recovery.
 */
export function cloudRefreshCells(fold: CloudRefreshFold): SignalAccum[] {
  if (fold.stalled) return [];
  const recentFloorMs = fold.nowMs - CLOUD_REFRESH_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < CLOUD_REFRESH_MIN_PASSES || accum.days.size < CLOUD_REFRESH_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-cloud-refresh.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendCloudRefreshPass / appendCloudRefreshPassError in src/core/improve/cloud-refresh-pass-journal.ts — one {v:1, at, state, signals[], detail, checked, updated, tasks, lookupsUnavailable, unverified, replaced, writeFailed} row per completed pass of the cloud scheduler\'s ten-minute refresh job (refreshCloudTasks in src/core/cloud/tracker.ts, CLOUD_REFRESH_EVERY_MS in src/core/cloud/cloud-api.ts). Until the journal existed the pass\'s {checked, updated} result was returned to the tick wrapper and dropped, and the tracker is a total function that never throws, so a degraded pass looked identical to a healthy one with nothing new to record.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the cloud scheduler refused to start on this install (ASHLR_CLOUD_AUTO=0 or a test process — deliberate silence, not a stall), the cloud server process itself is not running (no scheduler, no refresh, no rows — check whether this deployment runs the cloud API at all), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the server process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(signal: string): string {
  if (signal === 'pass-error') return 'the refresh pass — the pass threw before reporting a result, so every tally stayed null';
  if (signal === 'lookup-unavailable') return 'the refresh pass — watched tasks\' `gh pr list` lookups keep producing no verifiable answer (the call throws, exits non-zero or returns unparseable output)';
  if (signal === 'unverified') return 'the refresh pass — deliveries keep coming back unverifiable (an ambiguous PR list, or a watched pr-open task whose PR vanished from GitHub)';
  if (signal === 'replaced') return 'the refresh pass — delivery pins keep being replaced because a different PR now matches the task\'s branch';
  if (signal === 'write-failed') return 'the refresh pass — task-state commits keep throwing, so transitions the pass computed never persisted';
  return `the refresh pass — it keeps recording '${signal}'`;
}

function signalTitle(signal: string): string {
  if (signal === 'pass-error') return 'Cloud task refresh keeps throwing before reporting';
  if (signal === 'lookup-unavailable') return 'Cloud task refresh lookups keep failing';
  if (signal === 'unverified') return 'Cloud task deliveries keep coming back unverifiable';
  if (signal === 'replaced') return 'Cloud task deliveries keep being replaced by other PRs';
  if (signal === 'write-failed') return 'Cloud task refresh writes keep failing';
  return `Cloud task refresh keeps recording '${signal}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: CloudRefreshFold, repo: string): string {
  const windowDays = Math.round(CLOUD_REFRESH_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled cloud delivery refresh on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${CLOUD_REFRESH_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the task tracker is degraded while the scheduler looks healthy.`,
    '',
    `The refresh pass (refreshCloudTasks in src/core/cloud/tracker.ts) is a total function over the watched cloud tasks: every failure class lands in its per-pass tallies, and until appendCloudRefreshPass journaled each pass the scheduler kept only a once-per-distinct-error stderr line on a throw — which a total function never produces. '${accum.signal}' is the writer's own classification of those tallies; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'lookup-unavailable' check the gh channel the server uses (auth state, host reachability, API quota) and whether the affected tasks' repos are still readable; for 'unverified' find which watched tasks' PR evidence turned ambiguous or vanished (branch filters, deleted PRs, repo transfers); for 'replaced' find what opened a different PR on a cloud task's branch; for 'write-failed' check the cloud task store's writability (permissions, disk, the atomic-write path in src/core/cloud/store.ts); for 'pass-error' find which phase threw inside the refresh job before the pass reported. An empty store and an unwatched cohort are designed absences and never carry a signal — if the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(fold: CloudRefreshFold, repo: string, staleHours: number): string {
  const newest = fold.newest;
  const lines = [
    `Phantom's scheduled cloud delivery refresh on ${repo} has gone quiet: the newest pass row in metrics/improve-cloud-refresh.jsonl is ${newest === null ? 'unknown' : ageText(fold.nowMs - newest.atMs)} old (${newest === null ? 'unknown' : new Date(newest.atMs).toISOString()}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no refresh row has been journaled since.`,
    '',
    `The refresh journals one row per completed pass — healthy passes included — on the cloud scheduler's ten-minute tick, so a live job's newest row is never more than about an hour old even allowing for a worst-case sweep. ${newest !== null && newest.detail !== null ? `The newest row's detail: '${newest.detail}'.` : 'The newest row carried no detail line.'} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the cloud server process is down entirely (the scheduler runs in-process with the API), the pass now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s refresh job (src/core/cloud/cloud-api.ts — refreshCloudTasksGuarded wraps refreshCloudTasks every CLOUD_REFRESH_EVERY_MS), that the cloud server process is actually running, that $ASHLR_RUNS_DIR resolves to the same runs dir for the server process, and that metrics/ is writable. Unlike the improve job\'s syncs this tick carries no unattended hold — it runs under Stop/Pause by design — so a live item is never deliberate silence; the deliberate cases are ASHLR_CLOUD_AUTO=0 or a test process refusing the whole scheduler. Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `improve-cloud-refresh-degraded-${sha(`improve-cloud-refresh-degraded:${state}`)}`;
  return {
    id,
    title: 'Cloud refresh pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's cloud refresh pass journal at metrics/improve-cloud-refresh.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled delivery refresh writes can no longer be folded, so a degraded tracker would go dark again exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendCloudRefreshPass functions in src/core/improve/cloud-refresh-pass-journal.ts inside the cloud scheduler\'s refresh job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no cloud refresh has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'improve-cloud-refresh',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Emittable {
  id: string;
  title: string;
  prompt: string;
}

function signalItem(accum: SignalAccum, fold: CloudRefreshFold, repo: string): Emittable {
  return {
    id: `improve-cloud-refresh-${sha(`improve-cloud-refresh:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: signalPrompt(accum, fold, repo),
  };
}

function stallItem(fold: CloudRefreshFold, repo: string, staleHours: number): Emittable {
  return {
    id: `improve-cloud-refresh-stall-${sha('improve-cloud-refresh-stall')}`,
    title: 'Cloud task refresh has stopped journaling passes'.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(fold, repo, staleHours),
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'improve-cloud-refresh',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and a stalled refresh in
 * the cloud refresh pass journal. Total: a missing journal yields no
 * items (no pass has been recorded — a clean empty source), an
 * unreadable or non-file journal yields the degraded-source item
 * alone, and any read or fold failure yields no items rather than
 * throwing into discovery. No deliberate-silence gate applies: the
 * refresh tick runs unconditionally on the scheduler's ten-minute
 * cadence — Stop/Pause do not hold it — so a stall is always real
 * evidence; the designed silences (scheduler refusal, a down server)
 * are named in the item text for the investigating session.
 */
export async function cloudRefreshBacklogItems(opts: CloudRefreshItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, CLOUD_REFRESH_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : CLOUD_REFRESH_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : CLOUD_REFRESH_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, CLOUD_REFRESH_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: CloudRefreshPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldCloudRefreshPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // The stall first — a refresh that stopped completing is the more
    // urgent evidence — then recurring signal cells, worst-first.
    if (fold.stalled) emittables.push(stallItem(fold, repo, staleMs / 3_600_000));
    for (const cell of cloudRefreshCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? CLOUD_REFRESH_BACKLOG_MAX_ITEMS, CLOUD_REFRESH_ITEM_HARD_MAX));
    return emittables.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
