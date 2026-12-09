/**
 * experiment-stamp pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncExperimentStamps
 * (src/core/improve/experiment-stamp.ts) is the daemon's
 * `experiment-stamp` off-tick job on the self-improvement cadence
 * (every twentieth maintenance tick while selfImprove is armed,
 * launched in src/core/daemon/loop.ts): it verifies the
 * digest-chained improve.experiment.v1 journal, resolves each live
 * exposure record's (canary/expanded) per-task arm through
 * experimentArmForTask and stamps the `ab=<id> arm=<candidate|
 * control>` labels into the job's router-queue.md attribute
 * envelope — the only allocation evidence dispatchd's metric writer
 * copies onto jobs.jsonl rows, which the per-arm outcome fold
 * (src/core/router/experiment-arms.ts), `phm improve experiment
 * observe` and the prompt-cohort evaluator's completedPerArm
 * tallies read, and which the `expand` transition's evidence bar
 * demands. Until experiment-stamp-pass-journal.ts its whole
 * ExperimentStampResult — {journalState, queueState, jobsState,
 * liveExperiments, jobsTruncated, plan counts, applied, attempts,
 * error} — was returned to the tick wrapper and reduced to an
 * ok/degraded/skipped verdict: which of the three reads went dark,
 * how many experiments were live, how the candidates split across
 * stamped/already-labeled/executed/no-arm, whether the per-pass
 * edit bound truncated and whether the queue rewrite landed all
 * evaporated at the phase boundary — a corrupt experiment journal
 * (every guarded write fails closed on it), an unreadable queue or
 * jobs ledger, or a 'queue-changed' apply that never landed looked
 * identical to a healthy quiet pass.
 * appendExperimentStampPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-experiment-stamp.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * experimentStampBacklogItems folds that journal into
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
 *    signal cell emits only at EXPERIMENT_STAMP_MIN_PASSES adverse
 *    rows inside the window AND EXPERIMENT_STAMP_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside
 *    the EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS recency bound, and
 *    only while no signal-free pass has landed after that sighting
 *    — a condition the pass has since recovered from never queues
 *    a session, and rotating failure modes each stay reportable
 *    while they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet
 *    config the backlog does not read, and a stopped daemon
 *    journals nothing anywhere). Silence is a designed absence
 *    here, the same call the sibling pass feeds make for their
 *    on-cadence jobs; the degraded journal and recurring-signal
 *    cells are the whole feed. The outcome-side question — a live
 *    experiment accruing stamped jobs — stays with
 *    experiment-backlog.ts, which reads the experiment journal and
 *    the outcome fold directly.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and its experiment journal — the machinery that
 *    maintains this repository's self-improvement evidence —
 *    items emit only when the backlog target's repository name is
 *    'phantom', the same last-segment rule the sibling feeds
 *    apply. Dedup is downstream: the item id hashes the signal
 *    key, never the counts or timestamps, so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new;
 *    a pass that recovers simply stops re-adding.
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
export const EXPERIMENT_STAMP_BACKLOG_MAX_ITEMS = 8;
const EXPERIMENT_STAMP_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const EXPERIMENT_STAMP_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const EXPERIMENT_STAMP_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const EXPERIMENT_STAMP_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency
 * bound to emit — "still occurring recently", not merely recurring
 * somewhere in the window. The pass runs every twentieth
 * self-improvement tick, so a day of silence already means many
 * missed cadences or a recovered condition.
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
/** Every read state the writer can put on a src-* signal — 'missing' included for jobs (its absence is adverse there); 'read'/'not-read' are never signaled. */
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large', 'corrupt', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported error or threw before reporting — apply retries exhausted on a moved queue (\'queue-changed\') or a module failure inside the experiment-stamp job',
    title: 'Experiment arm-label pass keeps failing before reporting',
  },
  'no-arm': {
    label: 'the plan recorded candidates whose arm draw returned \'none\' — the allocator calls that unreachable for live exposure and fail-closed, so the live record cannot resolve an arm',
    title: 'Experiment arm-label pass keeps finding unallocatable candidates',
  },
  'edits-truncated': {
    label: 'the plan hit the per-pass edit bound with eligible queue lines remaining — enqueue is outpacing one pass\'s allocation',
    title: 'Experiment arm-label pass keeps truncating its edit bound',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the
 * ledger's path, what evidence it carries, and its short name for
 * titles. Each entry is one of the three reads
 * syncExperimentStamps performs — the digest-chained experiment
 * journal (whose live-exposure records drive the whole pass), the
 * dispatch queue the labels are stamped into, and the jobs ledger
 * whose execution-or-terminal rows guard already-dispatched jobs
 * out of stamping.
 */
const SOURCE_LABELS: Record<'journal' | 'queue' | 'jobs', { path: string; role: string; short: string }> = {
  journal: {
    path: '$ASHLR_HOME/improve/experiments.jsonl (improve.experiment.v1)',
    role: 'the digest-chained runtime-policy experiment journal — the pass verifies it before planning and its live-exposure records are the whole allocation input; \'corrupt\' means chain verification failed and every guarded experiment write fails closed on it',
    short: 'the experiment journal',
  },
  queue: {
    path: 'queue/router-queue.md under the runs dir',
    role: 'the dispatch queue whose READY/CLAIMED lines receive the ab=/arm= labels dispatchd copies onto jobs.jsonl rows',
    short: 'the dispatch queue',
  },
  jobs: {
    path: 'metrics/jobs.jsonl under the runs dir',
    role: 'the fleet job-outcome ledger — its execution-or-terminal rows are the executed-set guard that keeps already-dispatched jobs unstamped, so a missing or dark read stamps blind',
    short: 'the jobs ledger',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the path',
  'too-large': 'reports \'too-large\' — the file exceeds the bounded read',
  corrupt: 'reports \'corrupt\' — the digest-chain verification failed, so the experiment journal cannot prove its live-exposure records',
  error: 'reports \'error\' — an unexpected read failure the pass could not classify',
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

export interface ExperimentStampFold {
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
): ExperimentStampFold {
  const fold: ExperimentStampFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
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
export function experimentStampCells(fold: ExperimentStampFold): SignalAccum[] {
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

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-experiment-stamp.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendExperimentStampPass / appendExperimentStampPassError in src/core/improve/experiment-stamp-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncExperimentStamps (src/core/improve/experiment-stamp.ts), the daemon\'s experiment-stamp off-tick job that verifies the digest-chained improve.experiment.v1 journal and stamps the ab=/arm= allocation labels onto undispatched router-queue.md lines on the self-improvement cadence. Those labels are the only allocation evidence the per-arm outcome fold, `phm improve experiment observe` and the expand transition\'s evidence bar read — dispatchd copies them onto every jobs.jsonl row it launches — so until the journal existed the pass\'s whole result (three source read states, live-experiment and candidate tallies, applied/attempts, error) was reduced to the tick ledger\'s ok/degraded/skipped bit and a corrupt experiment journal, an unreadable queue or jobs ledger, or a queue-changed apply that never landed looked identical to a healthy quiet pass.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the experiment-stamp job launches only while selfImprove is armed on the cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet simply has no live experiments right now (the pass still journals its heartbeat rows with designed-absence reads — check the detail\'s live= and src= tallies before assuming the pass is dark), or repairing the cause needs an owner decision (the experiment journal\'s chain state, the queue\'s custody, or credentials the daemon itself lacks) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: 'journal' | 'queue' | 'jobs'; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  for (const name of ['journal', 'queue', 'jobs'] as const) {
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
    return `the experiment-stamp pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that read never produced the evidence the pass needs`;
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
      : parts.state === 'unreadable' ? 'unreadable'
      : parts.state === 'too-large' ? 'too large'
      : parts.state === 'corrupt' ? 'corrupt'
      : parts.state === 'error' ? 'erroring'
      : 'not a regular file';
    return `Experiment arm-label pass keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Experiment arm-label pass keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ExperimentStampFold, repo: string): string {
  const windowDays = Math.round(EXPERIMENT_STAMP_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled experiment arm-label pass on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${EXPERIMENT_STAMP_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the self-improvement evidence pipeline that allocates runtime-policy experiment arms is degraded while the daemon looks healthy.`,
    '',
    `The experiment-stamp off-tick job (syncExperimentStamps in src/core/improve/experiment-stamp.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) verifies the digest-chained improve.experiment.v1 journal at $ASHLR_HOME/improve/experiments.jsonl, folds its live-exposure records (canary/expanded — the only states that may carry candidatePermille) and stamps the ab=<id> arm=<candidate|control> labels into each undispatched READY/CLAIMED router-queue.md line's attribute envelope — the only allocation evidence dispatchd copies onto jobs.jsonl rows for the per-arm outcome fold, phm improve experiment observe and the expand transition's evidence bar. Until appendExperimentStampPass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the pass computed was discarded — and a corrupt experiment journal, an unreadable queue or jobs ledger, or a 'queue-changed' apply that never landed looked identical to a healthy quiet pass. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-journal-*' signal reproduce the read — check the experiment journal's path resolution ($ASHLR_HOME for the daemon process vs this read), file ownership and mode (the digest chain verifies before anything is planned — 'corrupt' means verification failed and every guarded experiment write fails closed on it, so check for a torn append, a foreign writer or a journal the chain no longer accepts); for 'src-queue-*' check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), queue/router-queue.md's existence, ownership and mode, and whether the dispatcher's ready.lock custody is contended; for 'src-jobs-*' a persistent 'missing' means either the outcome ledger never ran on this install or the runs dir resolves differently for the daemon — verify by counting job rows under the resolved metrics/jobs.jsonl directly, and note a dark jobs read blinds the pass's executed-set guard so already-dispatched jobs become stampable (the arm draw stays deterministic, but post-hoc attribution protection ran empty); for 'pass-error' find which call failed — 'queue-changed' means replaceQueueText kept losing the before-snapshot race across the pass's attempts (check the detail's attempts= tally and whether the queue is being rewritten faster than one pass can land), and a thrown pass means the module or its import failed inside the job; for 'no-arm' inspect the live experiment records' candidatePermille and the experimentArmForTask allocation the plan recorded — the module calls a 'none' draw unreachable for live exposure so a recurring one means the record's arm vocabulary drifted; for 'edits-truncated' compare the plan's stamped= and cand= tallies against EXPERIMENT_STAMP_EDIT_MAX in src/core/improve/experiment-stamp.ts — recurring truncation means enqueue is outpacing one pass's allocation and the queue's undispatched backlog keeps growing. A designed absence — a missing experiment journal or queue on a host that never recorded one, 'not-read' queue/jobs states on a pass that ended before needing them (no live exposure), a jobs-truncated 'read' tail on a busy fleet — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
    '',
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `experiment-stamp-degraded-${sha(`experiment-stamp-degraded:${state}`)}`;
  return {
    id,
    title: 'Experiment arm-label pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's experiment-stamp pass journal at metrics/improve-experiment-stamp.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled arm-label writer records can no longer be folded, so a degraded or dead self-improvement evidence lane would go dark exactly as it did before the journal existed.`,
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

function signalItem(accum: SignalAccum, fold: ExperimentStampFold, repo: string): CloudBacklogItem {
  return {
    id: `experiment-stamp-${sha(`experiment-stamp:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'experiment-stamp',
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
export async function experimentStampBacklogItems(opts: ExperimentStampItemsOptions): Promise<CloudBacklogItem[]> {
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
    const cells = experimentStampCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? EXPERIMENT_STAMP_BACKLOG_MAX_ITEMS, EXPERIMENT_STAMP_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
