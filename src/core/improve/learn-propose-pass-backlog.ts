/**
 * Learn-propose pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncHarnessProposals (src/core/learn/propose-sync.ts)
 * is the daemon's `learn-propose` off-tick job on the
 * self-improvement cadence (every twentieth maintenance tick while
 * selfImprove is armed, launched in src/core/daemon/loop.ts): it runs
 * the same dry-run fold `phm learn propose` runs by hand — the last
 * 7 days of metrics/jobs.jsonl plus the dispatch event log, the
 * reaper's termination journals, the merge pipeline's red-master
 * journal, the cross-review ledger, the merge-events ledger, the
 * empty-tags ledger and the standing revert sets — clusters the
 * failures and records the surviving bounded harness patch
 * hypotheses as OPEN in the harness registry, the only scheduled
 * producer feeding the OPEN pool the reflection cycle's tuning
 * derivation reads. Until learn-propose-pass-journal.ts its whole
 * {state, jobs, failed, merged, clusters, proposed, recorded,
 * refused} result was returned to the tick wrapper and dropped
 * except for the ok/error bit the tick ledger kept — and the fold
 * underneath could not even tell a dark evidence pipeline from a
 * healthy empty window, because the private tail read collapsed
 * missing, unreadable, non-file and empty ledgers into one null.
 * appendLearnProposePass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-learn-propose.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * learnProposeBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at LEARN_PROPOSE_MIN_PASSES adverse rows
 *    inside the window AND LEARN_PROPOSE_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    LEARN_PROPOSE_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet
 *    config the backlog does not read, and a stopped daemon journals
 *    nothing anywhere). Silence is a designed absence here, the same
 *    call ci-baseline-pass-backlog makes for its on-demand analyzer;
 *    the degraded journal and recurring-signal cells are the whole
 *    feed.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and ASLR home ledgers, which maintain this
 *    repository's self-improvement evidence — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or
 *    timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a pass that
 *    recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { PROPOSE_SOURCE_NAMES } from '../learn/propose-sources.js';
import type { ProposeSourceName } from '../learn/propose-sources.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  LEARN_PROPOSE_PASS_JOURNAL_RELATIVE,
  LEARN_PROPOSE_PASS_MAX_DETAIL_CHARS,
  LEARN_PROPOSE_PASS_MAX_SIGNALS,
} from './learn-propose-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const LEARN_PROPOSE_BACKLOG_MAX_ITEMS = 10;
const LEARN_PROPOSE_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const LEARN_PROPOSE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const LEARN_PROPOSE_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const LEARN_PROPOSE_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const LEARN_PROPOSE_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const LEARN_PROPOSE_TAIL_BYTES = 512 * 1024;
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
const LEARN_PROPOSE_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — a contract violation or module failure inside the learn-propose job',
    title: 'Harness-proposal fold keeps failing before reporting',
  },
  'empty-fold': {
    label: 'every fact-producing ledger read cleanly yet the 7-day window produced zero job facts — either the fleet is genuinely idle or the ledger dialect drifted past what foldOutcomes recognizes, and the pass cannot tell those apart',
    title: 'Harness-proposal fold keeps reading zero job facts',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the ledger's
 * path, what evidence it carries, and its short name for titles.
 */
const SOURCE_LABELS: Record<ProposeSourceName, { path: string; role: string; short: string }> = {
  jobs: {
    path: 'metrics/jobs.jsonl',
    role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
    short: 'the jobs ledger',
  },
  dispatchEvents: {
    path: 'dispatch-events.log at the runs root',
    role: 'the job-verdict stream dispatchd and restock append — its REAP kills synthesize TIMEOUT outcome rows',
    short: 'the dispatch event log',
  },
  jobStops: {
    path: 'queue/job-stops.jsonl',
    role: 'the stray-stop reaper\'s audit ledger — killed jobs never reach a terminal jobs.jsonl row',
    short: 'the job-stops ledger',
  },
  stuckJobs: {
    path: 'queue/stuck-jobs.jsonl',
    role: 'the ghost-close audit ledger — jobs whose run marker lied until the reaper closed them',
    short: 'the stuck-jobs ledger',
  },
  redMaster: {
    path: 'metrics/red-master.jsonl',
    role: 'the merge pipeline\'s breakage journal — recorded culprit merges join as failed evidence',
    short: 'the red-master journal',
  },
  crossReview: {
    path: 'the cross-review ledger under the ASHLR home',
    role: 'recorded reject verdicts and merge-decision records re-theme unmerged-close failures',
    short: 'the cross-review ledger',
  },
  mergeEvents: {
    path: 'metrics/merge-events.jsonl',
    role: 'recorded check failures and standing queue-blocker stages re-theme unmerged-close failures',
    short: 'the merge-events ledger',
  },
  emptyTags: {
    path: 'metrics/empty-tags.jsonl',
    role: 'recorded empty-job WHY tags re-theme generic \'empty\' failures',
    short: 'the empty-tags ledger',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
};

export interface LearnProposeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-learn-propose.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-learn-propose.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default LEARN_PROPOSE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default LEARN_PROPOSE_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface LearnProposePassRow {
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
function projectRow(value: unknown): LearnProposePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > LEARN_PROPOSE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > LEARN_PROPOSE_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as LearnProposePassRow['state'],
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

export interface LearnProposeFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: LearnProposePassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: LearnProposePassRow | null;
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
export function foldLearnProposePasses(
  rows: readonly LearnProposePassRow[],
  nowMs: number,
  windowMs: number,
): LearnProposeFold {
  const fold: LearnProposeFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + LEARN_PROPOSE_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: LearnProposePassRow | null = null;
  let newestClean: LearnProposePassRow | null = null;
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
export function learnProposeCells(fold: LearnProposeFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - LEARN_PROPOSE_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < LEARN_PROPOSE_MIN_PASSES || accum.days.size < LEARN_PROPOSE_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-learn-propose.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendLearnProposePass / appendLearnProposePassError in src/core/improve/learn-propose-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncHarnessProposals (src/core/learn/propose-sync.ts), the daemon\'s learn-propose off-tick job that runs the `phm learn propose` dry-run fold on the self-improvement cadence and records surviving harness patch hypotheses as OPEN in the harness registry. The fold reads eight ledgers — metrics/jobs.jsonl, the runs-root dispatch-events.log, queue/job-stops.jsonl, queue/stuck-jobs.jsonl, metrics/red-master.jsonl, the cross-review ledger under the ASHLR home, metrics/merge-events.jsonl and metrics/empty-tags.jsonl — and until the journal existed its whole result was dropped except for the tick ledger\'s ok/error bit, while the fold\'s private tail read collapsed missing, unreadable, non-file and empty ledgers into one null: a dark evidence pipeline reported state:\'ok\' with all-zero tallies, indistinguishable from a healthy empty window.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the learn-propose job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for \'empty-fold\' verify metrics/jobs.jsonl really has no in-window rows — `phm learn propose --json` prints the same totals and per-source read states), the missing side ledgers simply have no evidence yet on this install (the reaper never fired, no red-master incident, no recorded review — \'missing\' on a side source is a designed absence the writer does not signal), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: ProposeSourceName; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  for (const name of PROPOSE_SOURCE_NAMES) {
    const prefix = `src-${name}-`;
    if (!signal.startsWith(prefix)) continue;
    const state = signal.slice(prefix.length);
    return SOURCE_STATES.has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    return `the learn-propose fold — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the fold`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the learn-propose pass — it keeps recording '${signal}'`
    : `the learn-propose pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'unreadable' ? 'unreadable' : 'not a regular file';
    return `Harness-proposal fold keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Harness-proposal fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: LearnProposeFold, repo: string): string {
  const windowDays = Math.round(LEARN_PROPOSE_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled harness-proposal fold on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${LEARN_PROPOSE_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the self-improvement evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The learn-propose off-tick job (syncHarnessProposals in src/core/learn/propose-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) runs the \`phm learn propose\` dry-run fold — the last 7 days of eight fleet ledgers clustered into bounded harness patch hypotheses recorded OPEN in the harness registry, the only scheduled producer feeding the OPEN pool the reflection cycle's tuning derivation reads. Until appendLearnProposePass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the fold computed was discarded — and the fold's private tail read collapsed missing, unreadable, non-file and empty ledgers into one null, so a dark evidence pipeline reported state:'ok' with all-zero tallies. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the ledger's directory (queue/ for the reaper journals, metrics/ for the rest, the ASHLR home for cross-review), file ownership and mode (readLedgerTail refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable'), and whether the producing daemon job is actually running (dispatchd for jobs.jsonl and dispatch-events.log, the stray-stop reaper for the termination journals, the merge pipeline for red-master, the merge-queue sampler for merge-events, empty-tag-sync for empty-tags, review flows for cross-review); for the two primary sources a persistent 'missing' means either the producer never ran on this install or the runs dir resolves differently for the daemon — verify with \`phm learn propose --json\`, whose totals and per-source read states are the same fold's own report; for 'empty-fold' count in-window rows in metrics/jobs.jsonl directly and check whether the ledger's row dialect still matches what foldOutcomes recognizes (LEDGER_JOB_KEYS/LEDGER_STATE spelling drift folds to zero facts while the file looks healthy); for 'pass-error' find which call threw inside syncHarnessProposals — the bounded error text rides the row's detail. A designed absence — a missing side ledger with no evidence yet, a deduped 'already recorded' hypothesis set, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `learn-propose-degraded-${sha(`learn-propose-degraded:${state}`)}`;
  return {
    id,
    title: 'Harness-proposal pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's harness-proposal pass journal at metrics/improve-learn-propose.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled learn-propose fold writes can no longer be folded, so a degraded or dead self-improvement evidence lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendLearnProposePass functions in src/core/improve/learn-propose-pass-journal.ts inside the daemon\'s learn-propose off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no learn-propose pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'learn-propose',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: LearnProposeFold, repo: string): CloudBacklogItem {
  return {
    id: `learn-propose-${sha(`learn-propose:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'learn-propose',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the learn-propose
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function learnProposeBacklogItems(opts: LearnProposeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, LEARN_PROPOSE_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : LEARN_PROPOSE_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, LEARN_PROPOSE_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: LearnProposePassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldLearnProposePasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = learnProposeCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? LEARN_PROPOSE_BACKLOG_MAX_ITEMS, LEARN_PROPOSE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
