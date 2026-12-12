/**
 * Experiment arm-stamp pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The daemon's `experiment-stamp` off-tick job
 * (src/core/daemon/loop.ts) runs syncExperimentStamps
 * (src/core/improve/experiment-stamp.ts) on the self-improvement
 * cadence — every twentieth maintenance tick while selfImprove is
 * armed — the queue/dispatch writer that turns authorized
 * improve.experiment.v1 exposure (canary/expanded records the
 * digest-chained journal verifies) into real arm allocations: each
 * READY/CLAIMED router-queue.md line's arm resolves through
 * experimentArmForTask and the `ab=`/`arm=` labels dispatchd copies
 * onto jobs.jsonl rows are the completedPerArm evidence expand
 * requires. Until experiment-stamp-pass-journal.ts the pass's whole
 * ExperimentStampResult — journal/queue/jobs read states, live
 * experiment count, plan tallies, apply verdict — was reduced to the
 * tick ledger's ok/skipped/degraded record, so a pass whose journal
 * failed digest-chain verification, whose queue or jobs read
 * degraded, or whose apply exhausted every ready.lock retry looked
 * identical to a healthy pass over an empty queue while live
 * experiments starved of cohort evidence.
 * appendExperimentStampPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — healthy and
 * designed-absence rows included, so the journal doubles as the
 * pass's heartbeat — plus 'pass-error' rows for passes that reported
 * or threw a failure. experimentStampPassBacklogItems folds that
 * journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network, git
 *    or gh is touched. A missing journal is a clean empty source —
 *    the writer creates it lazily on the first pass; an unreadable
 *    or non-file one yields the degraded-source item alone rather
 *    than folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at EXPERIMENT_STAMP_MIN_PASSES adverse
 *    rows inside the window AND EXPERIMENT_STAMP_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. Any signal string the writer records folds
 *    — the named keys get their titles, and an unrecognized key
 *    still emits under its own recorded name.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    the sibling pass feeds make for their on-cadence jobs; the
 *    degraded journal and recurring-signal cells are the whole feed.
 *    Experiment-level starvation (live exposure with no stamped jobs
 *    reaching the ledger) stays owned by experimentBacklogItems'
 *    live-exposure cell — this feed covers the pass machinery
 *    itself, not the outcome evidence.
 *  - Fleet machinery only: the journal describes this install's
 *    experiment stamping and carries no repository column — items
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
import { EXPERIMENT_STAMP_PASS_JOURNAL_RELATIVE } from './experiment-stamp-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const EXPERIMENT_STAMP_BACKLOG_MAX_ITEMS = 8;
const EXPERIMENT_STAMP_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const EXPERIMENT_STAMP_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const EXPERIMENT_STAMP_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const EXPERIMENT_STAMP_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const EXPERIMENT_STAMP_TAIL_BYTES = 512 * 1024;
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
const EXPERIMENT_STAMP_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
/** Every source state the writer can emit a src- signal for, plus the designed ones it never signals but may record in detail. */
const SOURCE_STATES: ReadonlySet<string> = new Set(['corrupt', 'missing', 'unreadable', 'not-file', 'not-dir', 'too-large', 'not-read', 'error']);

// ---------------------------------------------------------------------------
// Source registry — the three reads the pass reports, carrying the human
// labels the prompts and titles need. Signal keys are src-<name>-<state>;
// cells stay signal-keyed like the sibling feeds.
// ---------------------------------------------------------------------------

interface StampSourceLabel {
  /** Evidence path the source reads, for prompts. */
  path: string;
  /** What the source carries, for prompts. */
  role: string;
  /** Short name for titles. */
  short: string;
  /** Per-state explanation for src-<name>-<state> prompts. */
  stateText: Record<string, string>;
}

const SOURCES: Record<string, StampSourceLabel> = {
  journal: {
    path: '$ASHLR_HOME/improve/experiments.jsonl — the digest-chained improve.experiment.v1 journal readExperimentJournal verifies whole-chain',
    role: 'the verified experiment record the pass allocates arms from — an unverifiable read proves no live exposure, so the pass stamps nothing while canary/expanded experiments wait on cohorts',
    short: 'the experiment journal',
    stateText: {
      corrupt: 'fails digest-chain verification — live exposure cannot be proven, so nothing is stamped',
      unreadable: 'cannot be read — a permission, custody or torn-environment failure',
      'not-file': 'is not a regular file — a directory or other non-file sits at the path',
      'too-large': 'exceeds the bounded read',
    },
  },
  queue: {
    path: 'queue/router-queue.md under the runs dir — the dispatch queue whose READY/CLAIMED lines receive the arm labels',
    role: 'the stamp\'s write surface — an unreadable queue means live exposure cannot allocate while experiments wait on cohorts',
    short: 'the router queue',
    stateText: {
      unreadable: 'cannot be read — a permission, custody or torn-environment failure',
      'not-file': 'is not a regular file — a directory or other non-file sits at the path',
      'too-large': 'exceeds the bounded read',
      error: 'reported an error state the read contract does not currently produce — contract drift between the sync and readLedgerFile',
    },
  },
  jobs: {
    path: 'metrics/jobs.jsonl under the runs dir — the bounded tail the pass folds for the executed-set that keeps stamps off already-dispatched jobs',
    role: 'the executed-set evidence — a degraded read means post-hoc attribution risk the plan cannot see (stamps can land on jobs dispatch already committed)',
    short: 'the jobs ledger',
    stateText: {
      unreadable: 'cannot be read — a permission, custody or torn-environment failure',
      'not-file': 'is not a regular file — a directory or other non-file sits at the path',
      'too-large': 'exceeds the bounded tail read',
      error: 'reported an error state — also the sync\'s unreached sentinel when the queue read failed first, so check the row\'s queue= field before treating it as a jobs-ledger failure',
    },
  },
};

const PASS_SIGNAL_TEXT: Record<string, { kind: string; title: string }> = {
  'pass-error': {
    kind: 'the experiment-stamp pass reported result.error — today the only value is \'queue-changed\', the stamped queue moving under ready.lock through every rewrite attempt so the labels never landed — or threw before reporting',
    title: 'Experiment arm stamping keeps failing',
  },
};

export interface ExperimentStampItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-experiment-stamp.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-experiment-stamp.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default EXPERIMENT_STAMP_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default EXPERIMENT_STAMP_BACKLOG_MAX_ITEMS, hard-capped). */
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
  if (!Array.isArray(signalsRaw) || signalsRaw.length > 8) return null; // EXPERIMENT_STAMP_PASS_MAX_SIGNALS
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > 400)) return null; // EXPERIMENT_STAMP_PASS_MAX_DETAIL_CHARS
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
  const windowEndMs = nowMs + EXPERIMENT_STAMP_FUTURE_SKEW_MS;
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
  const recentFloorMs = fold.nowMs - EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < EXPERIMENT_STAMP_MIN_PASSES || accum.days.size < EXPERIMENT_STAMP_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-experiment-stamp.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendExperimentStampPass / appendExperimentStampPassError in src/core/improve/experiment-stamp-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of the daemon\'s experiment-stamp off-tick job, which runs syncExperimentStamps (src/core/improve/experiment-stamp.ts): for every improve.experiment.v1 record the digest-chained journal at $ASHLR_HOME/improve/experiments.jsonl verifies in live exposure (canary or expanded — the only states that may carry candidatePermille), it resolves each READY/CLAIMED router-queue.md line\'s arm through experimentArmForTask and stamps the ab=/arm= labels into the attribute envelope dispatchd\'s metric() copies onto the jobs.jsonl rows the per-arm outcome fold tallies into completedPerArm — the only path a canary experiment has to \'expanded\'. The pass reports journalState (readExperimentJournal\'s verified-chain read), queueState and jobsState (readLedgerFile/readLedgerTail over queue/router-queue.md and metrics/jobs.jsonl — the executed-set that keeps stamps off already-dispatched jobs), liveExperiments, the stamp plan\'s per-status counts and the apply verdict; until the journal existed the whole result was reduced to the tick ledger\'s ok/skipped/degraded record.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the experiment-stamp job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), no experiment is in live exposure (liveExperiments 0 is the designed quiet state — canary/expanded records are what the pass allocates for, and experimentBacklogItems owns exposure-level starvation evidence), the queue or jobs ledger is genuinely absent on a fleet that never queued or dispatched work (the writer does not signal \'missing\' on either — a designed absence, though a live-experiments pass over a missing jobs ledger means the executed-set was unverifiable and stamps could have landed on dispatched jobs), or repairing the cause needs an owner decision (credentials, billing, a protected gate, gh auth, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: string; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  const rest = signal.slice(4);
  // Source names carry no dashes; the state suffix may ('not-file', 'too-large').
  for (const name of Object.keys(SOURCES)) {
    const prefix = `${name}-`;
    if (!rest.startsWith(prefix)) continue;
    const state = rest.slice(prefix.length);
    return SOURCE_STATES.has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const source = SOURCES[parts.name];
    if (source !== undefined) {
      return `the experiment arm-stamp pass — ${source.path} (${source.role}) ${source.stateText[parts.state] ?? `reports '${parts.state}'`}, so that evidence never reached the stamp plan`;
    }
  }
  const entry = PASS_SIGNAL_TEXT[signal];
  return entry === undefined
    ? `the experiment arm-stamp pass — it keeps recording '${signal}'`
    : `the experiment arm-stamp pass — ${entry.kind}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const source = SOURCES[parts.name];
    if (source !== undefined) {
      const stateWord = parts.state === 'missing' ? 'missing'
        : parts.state === 'unreadable' ? 'unreadable'
        : parts.state === 'too-large' ? 'over the read bound'
        : parts.state === 'not-read' ? 'unread'
        : parts.state === 'corrupt' ? 'corrupt'
        : 'not a regular file';
      return `Experiment arm stamping keeps finding ${source.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
    }
  }
  const entry = PASS_SIGNAL_TEXT[signal];
  if (entry !== undefined) return entry.title.slice(0, MAX_TITLE_CHARS);
  return `Experiment arm stamping keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ExperimentStampPassFold, repo: string): string {
  const windowDays = Math.round(EXPERIMENT_STAMP_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled experiment arm-stamp pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the pipeline that turns authorized experiment exposure into measured arm cohorts is degraded while the daemon looks healthy.`,
    '',
    `The experiment-stamp off-tick job (launched from src/core/daemon/loop.ts on the self-improvement cadence) runs syncExperimentStamps with apply:true: it verifies the improve.experiment.v1 journal's digest chain, folds the canary/expanded records into the live-exposure set, plans ab=/arm= labels onto eligible router-queue.md lines and rewrites the queue under the dispatcher's ready.lock. Until experiment-stamp-pass-journal.ts the pass's whole result was reduced to the tick ledger's ok/skipped/degraded record — a degraded source read, an exhausted apply or a reported failure looked identical to a healthy pass over an empty queue. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps firing: for a 'src-journal-*' signal reproduce the verified read — readExperimentJournal (src/core/improve/experiments.ts) verifies the digest chain over $ASHLR_HOME/improve/experiments.jsonl row by row: a 'corrupt' verdict means a row failed validation or the chain broke (check for a torn append, a foreign writer or schema drift), while 'unreadable'/'not-file'/'too-large' are custody, shape and bound failures on the file itself; either way the pass stamps nothing, so check whether canary/expanded records exist that are starving for completedPerArm evidence (experimentBacklogItems' live-exposure cell reads the same journal). For 'src-queue-*' inspect queue/router-queue.md under the runs dir the way readLedgerFile does — lstat, size bound, UTF-8 read: a permission or custody failure, a directory at the path, an over-bound file or unparseable content each land their state, and 'error' is contract drift the read does not currently produce. For 'src-jobs-*' check the row's queue= field first — syncExperimentStamps leaves jobsState at its 'error' initializer when the queue read fails before the jobs read runs, so a jobs signal beside a degraded queue state is the unreached sentinel, not a ledger failure; when queue=read, reproduce readLedgerTail over metrics/jobs.jsonl (bounded tail, symlink and non-regular refusals) — the executed-set it builds is what keeps stamps off already-dispatched jobs, so a degraded read risks post-hoc arm attribution. For 'pass-error' find which apply attempt exhausted — result.error is 'queue-changed' when replaceQueueText's before-snapshot check kept losing to queue writers through EXPERIMENT_STAMP_MAX_ATTEMPTS tries: check what else rewrites router-queue.md (restock.py's unlocked rewrite is the known racer — its edits are caught by the snapshot check and retried), whether the queue file is churning faster than the pass cadence, and the pass's attempts=/stamped= tallies in the row's detail. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `experiment-stamp-pass-degraded-${sha(`experiment-stamp-pass-degraded:${state}`)}`;
  return {
    id,
    title: 'Experiment arm-stamp pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's experiment arm-stamp pass journal at metrics/improve-experiment-stamp.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled arm allocator writes can no longer be folded, so a degraded or dead stamping pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendExperimentStampPass functions in src/core/improve/experiment-stamp-pass-journal.ts inside the daemon\'s experiment-stamp off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no experiment-stamp pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'experiment-stamp',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: ExperimentStampPassFold, repo: string): CloudBacklogItem {
  return {
    id: `experiment-stamp-pass-${sha(`experiment-stamp-pass:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'experiment-stamp',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the experiment
 * arm-stamp pass journal. Total: a missing journal yields no items
 * (no pass has been recorded — a clean empty source), an unreadable
 * or non-file journal yields the degraded-source item alone, and any
 * read or fold failure yields no items rather than throwing into
 * discovery. There is deliberately no stall item: the pass launches
 * only while self-improvement is armed on the off-tick cadence, so
 * silence is a designed absence this fold cannot distinguish from a
 * dead daemon.
 */
export async function experimentStampPassBacklogItems(opts: ExperimentStampItemsOptions): Promise<CloudBacklogItem[]> {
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
      : EXPERIMENT_STAMP_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, EXPERIMENT_STAMP_TAIL_BYTES);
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
    const limit = Math.max(1, Math.min(opts.limit ?? EXPERIMENT_STAMP_BACKLOG_MAX_ITEMS, EXPERIMENT_STAMP_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
