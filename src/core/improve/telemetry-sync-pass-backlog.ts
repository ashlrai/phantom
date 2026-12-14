/**
 * Telemetry-sync pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncTelemetryEventsFromLedgers
 * (src/core/metrics/telemetry-feed.ts) is the daemon's `telemetry-sync`
 * off-tick job on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched in
 * src/core/daemon/loop.ts): it folds the bounded tail of
 * metrics/jobs.jsonl plus the reward-signal and revert joins into the
 * session.started / usage / session.ended / pr.merged / pr.reverted
 * rows of metrics/events.jsonl — the agent-quality outcome channel
 * scoring.quality(), `phm metrics recommend` and the telemetry-*
 * backlog feeds read, first-write-wins deduplicated by markers in
 * metrics/telemetry-feed.jsonl because the rollup SUMS usage events.
 * Until telemetry-sync-pass-journal.ts its whole {state, jobsState,
 * jobsFolded, resolved, emitted, deferred} result was returned to the
 * tick wrapper and dropped except for the ok/error bit the tick
 * ledger kept — and the write boundary discarded the refusal count
 * entirely, so a pass whose jobs ledger went missing, whose marker
 * journal exceeded its read cap, whose per-pass emission bound left
 * events deferred, or whose recordEvent batch kept refusing every
 * planned event all looked identical to a healthy pass over a quiet
 * window: state:'ok' either way. appendTelemetrySyncPass now writes
 * one bounded {v:1, at, state, signals[], detail} row per completed
 * pass to <runsDir>/metrics/improve-telemetry-sync.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * plus 'pass-error' rows for passes that reported or threw a failure.
 * telemetrySyncPassBacklogItems folds that journal into
 * discoverBacklog.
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
 *    signal cell emits only at TELEMETRY_SYNC_MIN_PASSES adverse rows
 *    inside the window AND TELEMETRY_SYNC_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    TELEMETRY_SYNC_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a condition
 *    the pass has since recovered from never queues a session.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    learn-propose-pass-backlog makes; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and ASLR home ledgers, which maintain this repository's
 *    outcome evidence — items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling feeds apply. Dedup is downstream: the item id hashes the
 *    signal key, never the counts or timestamps, so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a pass that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE,
  TELEMETRY_SYNC_PASS_MAX_DETAIL_CHARS,
  TELEMETRY_SYNC_PASS_MAX_SIGNALS,
} from './telemetry-sync-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const TELEMETRY_SYNC_BACKLOG_MAX_ITEMS = 10;
const TELEMETRY_SYNC_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const TELEMETRY_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const TELEMETRY_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const TELEMETRY_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const TELEMETRY_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const TELEMETRY_SYNC_TAIL_BYTES = 512 * 1024;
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
const TELEMETRY_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — a jobs-ledger read failure, a marker-journal read-cap breach or a module failure inside the telemetry-sync job',
    title: 'Agent-quality telemetry fold keeps failing',
  },
  'refused-events': {
    label: 'recordEvent refused planned events at the write boundary — telemetry contract or secret-shape violations drop session/usage/pr evidence while the pass still reports \'ok\'',
    title: 'Agent-quality telemetry fold keeps dropping events at the write boundary',
  },
  'deferred-events': {
    label: 'the pass hit its per-run emission cap with planned events still pending — the events.jsonl backlog grows faster than one pass drains',
    title: 'Agent-quality telemetry fold keeps deferring emissions',
  },
};

/**
 * The jobs ledger's description for src-jobs-<state> signals: the
 * path, what evidence it carries, and its short name for titles.
 */
const JOBS_SOURCE = {
  path: 'metrics/jobs.jsonl under the runs dir',
  role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
  short: 'the jobs ledger',
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
  'too-large': 'reports \'too-large\' — the ledger exceeds the bounded tail read',
};

export interface TelemetrySyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-telemetry-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-telemetry-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default TELEMETRY_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default TELEMETRY_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface TelemetrySyncPassRow {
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
function projectRow(value: unknown): TelemetrySyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > TELEMETRY_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > TELEMETRY_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as TelemetrySyncPassRow['state'],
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

export interface TelemetrySyncFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: TelemetrySyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: TelemetrySyncPassRow | null;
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
 * [now-window, now+skew] plus the newest-row verdicts. Pure: the
 * same rows always yield the same fold, and rows that cannot be
 * placed inside the window are counted, never guessed. The newest
 * row decides whether the pass is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered).
 */
export function foldTelemetrySyncPasses(
  rows: readonly TelemetrySyncPassRow[],
  nowMs: number,
  windowMs: number,
): TelemetrySyncFold {
  const fold: TelemetrySyncFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + TELEMETRY_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: TelemetrySyncPassRow | null = null;
  let newestClean: TelemetrySyncPassRow | null = null;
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
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". Recency is measured
 * from the fold's clock, not the newest row: rotating failure modes
 * each stay reportable while they keep occurring, where a "newest row
 * must carry the signal" rule would let the latest failure mode
 * silence the others; only a signal-free pass landing after the
 * signal's last sighting proves recovery.
 */
export function telemetrySyncCells(fold: TelemetrySyncFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - TELEMETRY_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < TELEMETRY_SYNC_MIN_PASSES || accum.days.size < TELEMETRY_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-telemetry-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendTelemetrySyncPass / appendTelemetrySyncPassError in src/core/improve/telemetry-sync-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncTelemetryEventsFromLedgers (src/core/metrics/telemetry-feed.ts), the daemon\'s telemetry-sync off-tick job that folds the bounded metrics/jobs.jsonl tail plus the reward-signal and revert joins into session.started/usage/session.ended/pr.merged/pr.reverted rows in metrics/events.jsonl — the agent-quality outcome channel scoring.quality(), `phm metrics recommend` and the telemetry-* backlog feeds read. Emission is first-write-wins per job and event signature, deduplicated by markers in metrics/telemetry-feed.jsonl because the rollup SUMS usage events; until the journal existed the pass\'s whole verdict was dropped except for the tick ledger\'s ok/error bit, and the write boundary discarded the recordEvent refusal count entirely.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the telemetry-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for a \'src-jobs-missing\' signal verify metrics/jobs.jsonl really has rows the fold could use — the sync\'s own report is not CLI-visible, so count the ledger directly), the missing jobs ledger simply has no evidence yet on this install (a ledger-free install reports the designed absence — though on an armed fleet the writer still signals it as dark evidence), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: string; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  const rest = signal.slice(4);
  // The only source name is 'jobs'; the state suffix may contain dashes ('not-file').
  const prefix = 'jobs-';
  if (!rest.startsWith(prefix)) return null;
  const state = rest.slice(prefix.length);
  return SOURCE_STATES.has(state) ? { name: 'jobs', state } : null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    return `the telemetry-sync fold — ${JOBS_SOURCE.path} (${JOBS_SOURCE.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the fold`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the telemetry-sync pass — it keeps recording '${signal}'`
    : `the telemetry-sync pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'unreadable' ? 'unreadable'
      : parts.state === 'too-large' ? 'over the read bound'
      : 'not a regular file';
    return `Agent-quality telemetry fold keeps finding ${JOBS_SOURCE.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Agent-quality telemetry fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: TelemetrySyncFold, repo: string): string {
  const windowDays = Math.round(TELEMETRY_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled agent-quality telemetry fold on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${TELEMETRY_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the events.jsonl outcome channel is degraded while the daemon looks healthy.`,
    '',
    `The telemetry-sync off-tick job (syncTelemetryEventsFromLedgers in src/core/metrics/telemetry-feed.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds the bounded metrics/jobs.jsonl tail plus the reward-signal and revert joins into session.started/usage/session.ended/pr.merged/pr.reverted rows in metrics/events.jsonl — first-write-wins per job and event signature, deduplicated by markers in metrics/telemetry-feed.jsonl because the rollup SUMS usage events. Until appendTelemetrySyncPass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the sync computed was discarded — and the write boundary discarded the recordEvent refusal count entirely, so a channel dropping every planned event looked identical to a healthy quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-jobs-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the metrics/ directory, file ownership and mode (readLedgerTail refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable', an over-bound file 'too-large'), and whether the producing daemon job is actually running; for 'src-jobs-missing' verify metrics/jobs.jsonl exists and has in-window rows — a fleet that has never recorded an outcome is dark evidence on an armed install, not a quiet one; for 'refused-events' inspect the refused candidates' shapes against recordEvent's validInput contract and assertNoSecrets (secret-shaped strings are the usual cause — the scrubber should have caught them upstream; a systematic refusal means every planned event retries unmarked every pass); for 'deferred-events' check whether the events.jsonl backlog is genuinely growing — the pass caps emissions per run (MAX_EVENTS_PER_PASS in telemetry-feed.ts) and defers the rest, so sustained deferrals mean producers outpace the drain; for 'pass-error' find which call threw or which read reported 'error' inside the sync — the marker journal exceeding its read cap refuses to risk duplicate usage rows, and a non-finite clock fails before any read. A designed absence — deduped emissions (jobs already marked plan nothing), fold skips (jobs without dispatch evidence or awaiting a merge verdict), a truncated 'read' tail, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `telemetry-sync-degraded-${sha(`telemetry-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Agent-quality telemetry pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's agent-quality telemetry pass journal at metrics/improve-telemetry-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled telemetry fold writes can no longer be folded, so a degraded or dead events.jsonl producer lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendTelemetrySyncPass functions in src/core/improve/telemetry-sync-pass-journal.ts inside the daemon\'s telemetry-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no telemetry-sync pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'telemetry-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: TelemetrySyncFold, repo: string): CloudBacklogItem {
  return {
    id: `telemetry-sync-${sha(`telemetry-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'telemetry-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the telemetry-sync
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function telemetrySyncPassBacklogItems(opts: TelemetrySyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : TELEMETRY_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, TELEMETRY_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: TelemetrySyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldTelemetrySyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = telemetrySyncCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? TELEMETRY_SYNC_BACKLOG_MAX_ITEMS, TELEMETRY_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
