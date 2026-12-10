/**
 * Experiment-stamp pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncExperimentStamps
 * (src/core/improve/experiment-stamp.ts) is the daemon's
 * `experiment-stamp` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed,
 * launched in src/core/daemon/loop.ts): it verifies the
 * improve.experiment.v1 journal's chain, folds the records in live
 * exposure (canary/expanded) and stamps each eligible READY/CLAIMED
 * router-queue.md line's `ab=<id> arm=<candidate|control>` labels —
 * the queue/dispatch writer src/core/improve/activation.ts names as
 * the remaining consumer, without which authorized exposure is
 * recorded but never allocated and the per-arm outcome fold's
 * completedPerArm evidence stays empty. Until
 * experiment-stamp-pass-journal.ts its whole {applied, attempts,
 * journalState, queueState, jobsState, liveExperiments,
 * jobsTruncated, plan, error} result was returned to the tick wrapper
 * and dropped except for the ok/degraded/skipped verdict the tick
 * ledger kept — and the sync's apply failure carried only a
 * 'queue-changed' bit, so a corrupt experiment journal, an absent or
 * unreadable queue, a failed jobs-ledger executed-set read or an
 * exhausted apply looked identical to a healthy pass over an idle
 * window.
 * appendExperimentStampPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * experimentStampPassBacklogItems folds that journal into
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
 *    signal cell emits only at EXPERIMENT_STAMP_PASS_MIN_PASSES
 *    adverse rows inside the window AND
 *    EXPERIMENT_STAMP_PASS_MIN_DAYS distinct UTC days, only while
 *    the signal's last sighting sits inside the
 *    EXPERIMENT_STAMP_PASS_SIGNAL_RECENT_HOURS recency bound, and
 *    only while no signal-free pass has landed after that sighting —
 *    a condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    the sibling pass feeds make for their on-cadence jobs; the
 *    degraded journal and recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and its experiment-exposure evidence — items emit only
 *    when the backlog target's repository name is 'phantom', the
 *    same last-segment rule the sibling feeds apply. Dedup is
 *    downstream: the item id hashes the signal key, never the counts
 *    or timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a pass that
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
  EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE,
  EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS,
  EXPERIMENT_STAMP_PASS_MAX_SIGNALS,
} from './experiment-stamp-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const EXPERIMENT_STAMP_PASS_BACKLOG_MAX_ITEMS = 8;
const EXPERIMENT_STAMP_PASS_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const EXPERIMENT_STAMP_PASS_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const EXPERIMENT_STAMP_PASS_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const EXPERIMENT_STAMP_PASS_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const EXPERIMENT_STAMP_PASS_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const EXPERIMENT_STAMP_PASS_TAIL_BYTES = 512 * 1024;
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
const EXPERIMENT_STAMP_PASS_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** The three source cells the writer's src-<name>-<state> signals name. */
type SourceName = 'journal' | 'queue' | 'jobs';

const SOURCE_NAMES: readonly SourceName[] = ['journal', 'queue', 'jobs'];

/** Per-source read states the writer signals on — the vocabulary src-<name>-<state> draws from. */
const SOURCE_STATES: Record<SourceName, ReadonlySet<string>> = {
  // The verified exposure chain: every non-'read'/'missing' state gates the whole pass.
  journal: new Set(['corrupt', 'unreadable', 'not-file', 'too-large']),
  // The stamp target: absent or unreadable while live exposure waits — the daemon degrades the phase.
  queue: new Set(['missing', 'unreadable', 'not-file', 'too-large']),
  // The executed-set evidence: 'missing' is a designed empty set, never a signal.
  jobs: new Set(['unreadable', 'not-file', 'too-large']),
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported an error — the apply exhausted its attempts on a queue that kept moving (\'queue-changed\') — or threw before reporting',
    title: 'Experiment-stamp pass keeps failing before reporting',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the ledger's
 * path, what evidence it carries, and its short name for titles.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  journal: {
    path: 'the improve.experiment.v1 journal under $ASHLR_HOME/improve/experiments.jsonl, read through its verified digest chain',
    role: 'the live-exposure gate — only canary/expanded records authorize arm allocation, and an unverifiable journal stamps nothing',
    short: 'the experiment journal',
  },
  queue: {
    path: 'queue/router-queue.md under the runs dir',
    role: 'the stamp target — READY/CLAIMED attribute envelopes that dispatchd\'s metric() copies onto jobs.jsonl rows; absent or unreadable while live exposure waits means no arm labels land',
    short: 'the work queue',
  },
  jobs: {
    path: 'metrics/jobs.jsonl under the runs dir',
    role: 'the executed-set evidence — dispatchd outcome rows marking jobs already dispatched; an unreadable ledger fails the fold while a missing one is a tolerated empty set',
    short: 'the jobs ledger',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  corrupt: 'reports \'corrupt\' — a row failed the journal\'s structural or digest-chain validation, so the exposure set is unverifiable',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
  'too-large': 'reports \'too-large\' — the ledger exceeds the bounded read',
};

export interface ExperimentStampPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-experiment-stamp.jsonl and queue/router-queue.md; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-experiment-stamp.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default EXPERIMENT_STAMP_PASS_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default EXPERIMENT_STAMP_PASS_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface ExperimentStampPassRow {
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
function projectRow(value: unknown): ExperimentStampPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > EXPERIMENT_STAMP_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as ExperimentStampPassRow['state'],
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

export interface ExperimentStampPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: ExperimentStampPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: ExperimentStampPassRow | null;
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
export function foldExperimentStampPasses(
  rows: readonly ExperimentStampPassRow[],
  nowMs: number,
  windowMs: number,
): ExperimentStampPassFold {
  const fold: ExperimentStampPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + EXPERIMENT_STAMP_PASS_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: ExperimentStampPassRow | null = null;
  let newestClean: ExperimentStampPassRow | null = null;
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
export function experimentStampPassCells(fold: ExperimentStampPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - EXPERIMENT_STAMP_PASS_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < EXPERIMENT_STAMP_PASS_MIN_PASSES || accum.days.size < EXPERIMENT_STAMP_PASS_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-experiment-stamp.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendExperimentStampPass / appendExperimentStampPassError in src/core/improve/experiment-stamp-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncExperimentStamps (src/core/improve/experiment-stamp.ts), the daemon\'s experiment-stamp off-tick job that verifies the improve.experiment.v1 journal\'s chain and stamps ab=/arm= labels onto eligible READY/CLAIMED router-queue.md lines so dispatchd\'s metric() copies them onto the jobs.jsonl rows the per-arm outcome fold tallies into completedPerArm — on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/degraded/skipped verdict: an unverifiable experiment journal, an absent or unreadable queue, a failed jobs-ledger executed-set read or an exhausted apply looked identical to a healthy pass over an idle window.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the experiment-stamp job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), no experiment is in live exposure (a missing experiment journal or a verified journal with zero canary/expanded records is a designed absence — the pass returns before touching the queue and stamps nothing, correctly), the fleet is genuinely idle (a read queue with zero stampable candidates — already-labeled, executed and running lines are the mechanism working, not a failure), the missing jobs ledger is the designed empty executed set (the sync proceeds and the arm draw stays deterministic per experiment and task), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: SourceName; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  for (const name of SOURCE_NAMES) {
    const prefix = `src-${name}-`;
    if (!signal.startsWith(prefix)) continue;
    const state = signal.slice(prefix.length);
    return SOURCE_STATES[name].has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    return `the experiment-stamp pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the pass`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the experiment-stamp pass — it keeps recording '${signal}'`
    : `the experiment-stamp pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'corrupt' ? 'corrupt'
      : parts.state === 'unreadable' ? 'unreadable'
      : parts.state === 'too-large' ? 'too large' : 'not a regular file';
    return `Experiment-stamp pass keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Experiment-stamp pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ExperimentStampPassFold, repo: string): string {
  const windowDays = Math.round(EXPERIMENT_STAMP_PASS_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled experiment arm-stamp pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${EXPERIMENT_STAMP_PASS_SIGNAL_RECENT_HOURS} hours with no clean pass since, so authorized experiment exposure is going unstamped while the daemon looks healthy.`,
    '',
    `The experiment-stamp off-tick job (syncExperimentStamps in src/core/improve/experiment-stamp.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) verifies the improve.experiment.v1 journal's chain, folds the records in live exposure (canary/expanded) and stamps each eligible READY/CLAIMED router-queue.md line's ab=/arm= labels under ready.lock — the queue/dispatch writer activation.ts names as the remaining consumer, without which authorized exposure is recorded but never allocated and the per-arm outcome fold's completedPerArm evidence stays empty. Until appendExperimentStampPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — every degraded state the sync computed was discarded. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'src-journal-*' reproduce the experiment journal read — check $ASHLR_HOME/improve/experiments.jsonl's existence, ownership and mode (readExperimentJournal verifies the digest chain row by row, so 'corrupt' means a row failed structural or chain validation — inspect the tail for a torn or foreign append), and whether any record is genuinely in canary/expanded exposure (a verified journal with zero live records is a designed absence that returns before the queue is touched); for 'src-queue-*' check queue/router-queue.md under the resolved runs dir — 'missing' means no queue file exists while live exposure waits (the dispatcher writes it; verify the runs dir resolution $ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read, the queue/ directory and whether restock or dispatch ever created it), 'unreadable'/'not-file'/'too-large' the same bounded-read failures as the sibling ledgers; for 'src-jobs-*' check metrics/jobs.jsonl the same way — the executed-set fold is a bounded tail and 'missing' is a designed empty set that never signals, so a recurring 'unreadable'/'not-file'/'too-large' means the dispatch-evidence read is refusing, the pass plans nothing and the daemon degrades the phase; for 'pass-error' find which call threw or exhausted — the bounded error text rides the row's detail ('queue-changed' means replaceQueueText lost the ready.lock race on every attempt — check for a contending queue writer). A designed absence — no live exposure, an idle queue's zero candidates, a missing jobs ledger's empty executed set, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this item is stale.`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `experiment-stamp-degraded-${sha(`experiment-stamp-degraded:${state}`)}`;
  return {
    id,
    title: 'Experiment-stamp pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's experiment-stamp pass journal at metrics/improve-experiment-stamp.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled arm-label writer writes can no longer be folded, so a degraded or dead exposure-allocation pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendExperimentStampPass functions in src/core/improve/experiment-stamp-pass-journal.ts inside the daemon\'s experiment-stamp off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no experiment-stamp pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'improve-experiment',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: ExperimentStampPassFold, repo: string): CloudBacklogItem {
  return {
    id: `experiment-stamp-${sha(`experiment-stamp:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'improve-experiment',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the experiment-stamp
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function experimentStampPassBacklogItems(opts: ExperimentStampPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : EXPERIMENT_STAMP_PASS_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, EXPERIMENT_STAMP_PASS_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ExperimentStampPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldExperimentStampPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = experimentStampPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? EXPERIMENT_STAMP_PASS_BACKLOG_MAX_ITEMS, EXPERIMENT_STAMP_PASS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
