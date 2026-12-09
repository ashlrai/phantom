/**
 * Skill-nudge pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncSkillNudgesFromJobsLedger
 * (src/core/fleet/skill-nudge.ts) is the daemon's `skill-nudge`
 * off-tick job on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched in
 * src/core/daemon/loop.ts): it folds the tail of the fleet jobs
 * ledger (metrics/jobs.jsonl) plus the synthesized termination rows
 * the runs-root dispatch event log, the stray-stop reaper's
 * job-stops ledger and the ghost-close stuck-jobs ledger carry into
 * candidate shadow skill cards — the only scheduled producer feeding
 * the card ledger's candidate drafts while the verified pipeline
 * stays dormant (docs/SKILLS.md). Until skill-nudge-pass-journal.ts
 * its whole {state, jobsPath, truncated, folded, candidates} result
 * was returned to the tick wrapper and dropped except for the
 * ok/error bit the tick ledger kept — and the fold underneath
 * collapsed missing, unreadable and not-file reads on the three
 * termination journals into the same null a healthy empty one gave,
 * so a dark evidence pipeline or a starved drafting fold looked
 * identical to a healthy pass with nothing new to draft.
 * appendSkillNudgePass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-skill-nudge.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * skillNudgeBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at SKILL_NUDGE_MIN_PASSES adverse rows
 *    inside the window AND SKILL_NUDGE_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    SKILL_NUDGE_SIGNAL_RECENT_HOURS recency bound, and only while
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
 *    call learn-propose-pass-backlog makes for its on-cadence job;
 *    the degraded journal and recurring-signal cells are the whole
 *    feed.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and its learned-skill card ledger, which maintain this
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
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  SKILL_NUDGE_SOURCE_NAMES,
  type SkillNudgeSourceName,
} from '../fleet/skill-nudge-sources.js';
import {
  SKILL_NUDGE_PASS_JOURNAL_RELATIVE,
  SKILL_NUDGE_PASS_MAX_DETAIL_CHARS,
  SKILL_NUDGE_PASS_MAX_SIGNALS,
} from './skill-nudge-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const SKILL_NUDGE_BACKLOG_MAX_ITEMS = 8;
const SKILL_NUDGE_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const SKILL_NUDGE_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const SKILL_NUDGE_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const SKILL_NUDGE_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const SKILL_NUDGE_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const SKILL_NUDGE_TAIL_BYTES = 512 * 1024;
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
const SKILL_NUDGE_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
const SOURCE_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass reported state:\'error\' or threw before reporting — a contract violation or module failure inside the skill-nudge job',
    title: 'Skill-nudge fold keeps failing before reporting',
  },
  'empty-fold': {
    label: 'the jobs ledger read cleanly yet the retained tail produced zero job facts — either the fleet is genuinely idle or the ledger dialect drifted past what skillNudgeJobsFromLedger recognizes, and the pass cannot tell those apart',
    title: 'Skill-nudge fold keeps reading zero job facts',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the ledger's
 * path, what evidence it carries, and its short name for titles. The
 * 'jobs' entry also covers the sync's own state field — the writer
 * classifies the jobs-ledger health as src-jobs-<state>.
 */
const SOURCE_LABELS: Record<SkillNudgeSourceName, { path: string; role: string; short: string }> = {
  jobs: {
    path: 'metrics/jobs.jsonl',
    role: 'the fleet job-outcome ledger — the fold\'s primary evidence',
    short: 'the jobs ledger',
  },
  dispatchEvents: {
    path: 'dispatch-events.log at the runs root',
    role: 'dispatchd\'s job-verdict stream — its REAP kills synthesize job_terminated TIMEOUT outcome rows',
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
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  missing: 'reports \'missing\' — no file exists at the resolved path',
  unreadable: 'reports \'unreadable\' — a permission, custody or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the ledger path',
  'too-large': 'reports \'too-large\' — the ledger exceeds the bounded read',
};

export interface SkillNudgeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-skill-nudge.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-skill-nudge.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default SKILL_NUDGE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default SKILL_NUDGE_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface SkillNudgePassRow {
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
function projectRow(value: unknown): SkillNudgePassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > SKILL_NUDGE_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > SKILL_NUDGE_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as SkillNudgePassRow['state'],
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

export interface SkillNudgeFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: SkillNudgePassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: SkillNudgePassRow | null;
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
export function foldSkillNudgePasses(
  rows: readonly SkillNudgePassRow[],
  nowMs: number,
  windowMs: number,
): SkillNudgeFold {
  const fold: SkillNudgeFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + SKILL_NUDGE_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: SkillNudgePassRow | null = null;
  let newestClean: SkillNudgePassRow | null = null;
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
export function skillNudgeCells(fold: SkillNudgeFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - SKILL_NUDGE_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < SKILL_NUDGE_MIN_PASSES || accum.days.size < SKILL_NUDGE_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-skill-nudge.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendSkillNudgePass / appendSkillNudgePassError in src/core/improve/skill-nudge-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncSkillNudgesFromJobsLedger (src/core/fleet/skill-nudge.ts), the daemon\'s skill-nudge off-tick job that folds the fleet jobs ledger plus the termination journals\' synthesized outcome rows into candidate shadow skill cards on the self-improvement cadence — the only scheduled producer feeding the card ledger while the verified pipeline stays dormant. The fold reads four ledgers — metrics/jobs.jsonl, the runs-root dispatch-events.log, queue/job-stops.jsonl and queue/stuck-jobs.jsonl — and until the journal existed its whole result was dropped except for the tick ledger\'s ok/error bit, while the three termination reads collapsed missing, unreadable and not-file into the same null a healthy empty one gave: a dark evidence pipeline or a starved drafting fold looked identical to a healthy quiet window.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the skill-nudge job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for \'empty-fold\' verify metrics/jobs.jsonl really has no in-window job rows the fold recognizes — a quiet fleet and a dialect drift both fold to zero, so count recognizable job ids in the retained tail directly), the missing termination journals simply have no evidence yet on this install (the reaper never fired, dispatchd never wrote a verdict — \'missing\' on a termination source is a designed absence the writer does not signal), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-signed skill-card ledger itself — card promotion and withdrawal stay owner-only) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: SkillNudgeSourceName; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  for (const name of SKILL_NUDGE_SOURCE_NAMES) {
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
    return `the skill-nudge fold — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so that evidence never joined the fold`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the skill-nudge pass — it keeps recording '${signal}'`
    : `the skill-nudge pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'missing' ? 'missing'
      : parts.state === 'unreadable' ? 'unreadable'
      : parts.state === 'too-large' ? 'too large' : 'not a regular file';
    return `Skill-nudge fold keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Skill-nudge fold keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: SkillNudgeFold, repo: string): string {
  const windowDays = Math.round(SKILL_NUDGE_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled learned-skill fold on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${SKILL_NUDGE_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the self-improvement evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The skill-nudge off-tick job (syncSkillNudgesFromJobsLedger in src/core/fleet/skill-nudge.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds the tail of metrics/jobs.jsonl plus the synthesized job_terminated rows the runs-root dispatch-events.log, queue/job-stops.jsonl and queue/stuck-jobs.jsonl carry into candidate shadow skill cards — the only scheduled producer feeding the card ledger while the verified pipeline stays dormant, so a dark source starves every future draft. Until appendSkillNudgePass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the fold computed was discarded — and the three termination reads collapsed missing, unreadable and not-file into the same null a healthy empty one gave. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the ledger's directory (queue/ for the reaper journals, the runs root for dispatch-events.log, metrics/ for jobs.jsonl), file ownership and mode (readLedgerTail refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable'), and whether the producing daemon job is actually running (dispatchd for jobs.jsonl and dispatch-events.log, the stray-stop reaper for the termination journals); for 'src-jobs-*' a persistent 'missing' means either the producer never ran on this install or the runs dir resolves differently for the daemon — verify by counting job rows under the resolved metrics/jobs.jsonl directly; for 'empty-fold' count recognizable job ids (job|job_id|jobId|id fields) in the retained jobs.jsonl tail and check whether the ledger's row dialect still matches what skillNudgeJobsFromLedger recognizes (LEDGER_JOB_KEYS/LEDGER_EVENT_KEYS spelling drift folds to zero jobs while the file looks healthy); for 'pass-error' find which call threw inside syncSkillNudgesFromJobsLedger — the bounded error text rides the row's detail. A designed absence — a missing termination journal with no kill or ghost-close evidence yet, a deduped 'already recorded' card set, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `skill-nudge-degraded-${sha(`skill-nudge-degraded:${state}`)}`;
  return {
    id,
    title: 'Skill-nudge pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's skill-nudge pass journal at metrics/improve-skill-nudge.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled learned-skill fold writes can no longer be folded, so a degraded or dead self-improvement evidence lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendSkillNudgePass functions in src/core/improve/skill-nudge-pass-journal.ts inside the daemon\'s skill-nudge off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no skill-nudge pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'skill-nudge',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: SkillNudgeFold, repo: string): CloudBacklogItem {
  return {
    id: `skill-nudge-${sha(`skill-nudge:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'skill-nudge',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the skill-nudge
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function skillNudgeBacklogItems(opts: SkillNudgeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, SKILL_NUDGE_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : SKILL_NUDGE_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, SKILL_NUDGE_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: SkillNudgePassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldSkillNudgePasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = skillNudgeCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SKILL_NUDGE_BACKLOG_MAX_ITEMS, SKILL_NUDGE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
