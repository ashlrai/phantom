/**
 * Prompt-eval pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncPromptArmEval (src/core/eval/prompt-eval-sync.ts)
 * is the daemon's `prompt-eval-sync` off-tick job on the
 * self-improvement cadence (every twentieth maintenance tick while
 * selfImprove is armed, launched in src/core/daemon/loop.ts): it
 * folds stamped trajectory records into a prompt-arm
 * router-eval.v1 dataset, replays PROMPT_AB_DEFAULT_SPEC through the
 * cohort evaluator and merges the verdicts into
 * ~/.ashlr/eval/prompts/promotions.json — the registry
 * dispatchPromptVariant routes on, so live per-arm evidence keeps
 * reaching the gate the A/B bucketing reads. Until
 * prompt-eval-pass-journal.ts its whole {state, considered, emitted,
 * skipped, datasetJobs, measuredClasses, unmeasuredClasses, promoted,
 * held, write} result was returned to the tick wrapper and dropped
 * except for the ok/error bit the tick ledger kept — and 'empty'
 * passes settled 'skipped', so a pass whose stamped records all
 * failed validation, whose stamps named classes the shipped spec
 * cannot represent, or whose eval produced zero measured verdicts
 * looked identical to a designed quiet window while the promotions
 * registry silently preserved whatever it already held.
 * appendPromptEvalPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-prompt-eval.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — plus
 * 'pass-error' rows for passes that reported or threw a failure.
 * promptEvalPassBacklogItems folds that journal into discoverBacklog.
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
 *    signal cell emits only at PROMPT_EVAL_MIN_PASSES adverse rows
 *    inside the window AND PROMPT_EVAL_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    PROMPT_EVAL_SIGNAL_RECENT_HOURS recency bound, and only while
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
 *    call the sibling pass feeds make; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's
 *    runs dir and ASHLR-home trajectory records and promotions
 *    registry, which maintain this repository's self-improvement
 *    evidence — items emit only when the backlog target's repository
 *    name is 'phantom', the same last-segment rule the sibling feeds
 *    apply. Dedup is downstream: the item id hashes the signal key,
 *    never the counts or timestamps, so a refresh re-derives the
 *    same id and appendUserBacklogItems adds only what is new; a
 *    pass that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  PROMPT_EVAL_PASS_JOURNAL_RELATIVE,
  PROMPT_EVAL_PASS_MAX_DETAIL_CHARS,
  PROMPT_EVAL_PASS_MAX_SIGNALS,
} from './prompt-eval-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const PROMPT_EVAL_BACKLOG_MAX_ITEMS = 10;
const PROMPT_EVAL_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const PROMPT_EVAL_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const PROMPT_EVAL_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const PROMPT_EVAL_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const PROMPT_EVAL_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const PROMPT_EVAL_TAIL_BYTES = 512 * 1024;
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
const PROMPT_EVAL_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the prompt-eval-sync pass reported state:\'error\' or threw before reporting — an internal failure inside the job (dataset re-parse, eval replay or registry write)',
    title: 'Prompt-arm eval keeps failing before reporting',
  },
  'stamp-invalid': {
    label: 'trajectory records carry promptVariant stamps that fail the dataset fold\'s stamp validation — corrupt stamp evidence the eval can never score',
    title: 'Prompt-arm stamps keep failing validation',
  },
  'stamp-spec-drift': {
    label: 'stamped classes or arms fall outside the shipped experiment spec — recorded cohorts the scheduled eval can never represent',
    title: 'Prompt-arm stamps keep naming classes the spec does not cover',
  },
  'eval-unmeasured': {
    label: 'the eval ran over a real emitted dataset yet no class produced a measured verdict — unmeasured verdicts preserve prior registry rows, so promotions can never update',
    title: 'Prompt-arm eval keeps producing zero measured verdicts',
  },
};

export interface PromptEvalItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-prompt-eval.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-prompt-eval.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default PROMPT_EVAL_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default PROMPT_EVAL_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface PromptEvalPassRow {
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
function projectRow(value: unknown): PromptEvalPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > PROMPT_EVAL_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > PROMPT_EVAL_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as PromptEvalPassRow['state'],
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

export interface PromptEvalFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: PromptEvalPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: PromptEvalPassRow | null;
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
export function foldPromptEvalPasses(
  rows: readonly PromptEvalPassRow[],
  nowMs: number,
  windowMs: number,
): PromptEvalFold {
  const fold: PromptEvalFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + PROMPT_EVAL_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: PromptEvalPassRow | null = null;
  let newestClean: PromptEvalPassRow | null = null;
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
export function promptEvalCells(fold: PromptEvalFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - PROMPT_EVAL_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < PROMPT_EVAL_MIN_PASSES || accum.days.size < PROMPT_EVAL_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-prompt-eval.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendPromptEvalPass / appendPromptEvalPassError in src/core/improve/prompt-eval-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncPromptArmEval (src/core/eval/prompt-eval-sync.ts), the daemon\'s prompt-eval-sync off-tick job that on the self-improvement cadence folds stamped trajectory records into a prompt-arm router-eval.v1 dataset, replays PROMPT_AB_DEFAULT_SPEC (src/core/eval/prompt-variants.ts) through evaluatePromptExperimentCohort (src/core/eval/prompt-ab.ts) and merges the verdicts into ~/.ashlr/eval/prompts/promotions.json (src/core/eval/prompt-promotions.ts) — the registry dispatchPromptVariant (src/core/eval/prompt-dispatch.ts) routes on. Until the journal existed the pass\'s whole {state, considered, emitted, skipped, datasetJobs, measuredClasses, unmeasuredClasses, promoted, held, write} result was dropped except for the tick ledger\'s ok/error bit, and \'empty\' passes settled \'skipped\': corrupt stamps, spec drift and a never-measuring eval all looked identical to a designed quiet window.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the prompt-eval-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet has genuinely no stamped dispatches yet (no trajectory record carries a promptVariant stamp — `phm eval dataset --prompt-arms --json` prints the same skip tallies), the corrupt or drifted stamps aged out of the 720-hour trajectory window, the experiment spec legitimately changed so older cohorts are foreign evidence the fold correctly skips, live cohorts are honestly too thin to measure (for \'eval-unmeasured\' verify per-class stamped dispatch volume — thin cohorts preserve prior registry rows by design), or repairing the cause needs an owner decision — report no-change and name the evidence.';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the prompt-eval-sync pass — it keeps recording '${signal}'`
    : `the prompt-eval-sync pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Prompt-arm eval keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

/** Per-signal reproduction guidance inside the find-why paragraph. */
function signalGuidance(signal: string): string {
  switch (signal) {
    case 'pass-error':
      return 'for \'pass-error\' find which call threw or reported inside syncPromptArmEval — the emitted-lines re-parse through parseRouterEvalDataset (a fold emitting contract-invalid lines reports \'error\' by design), the evaluatePromptExperiment/evaluatePromptExperimentCohort replay, or the promotions registry load/save under ~/.ashlr/eval/prompts/';
    case 'stamp-invalid':
      return 'for \'stamp-invalid\' inspect the trajectory records\' routeSnapshot.promptVariant stamps — the writer is dispatchPromptVariant in src/core/eval/prompt-dispatch.ts; a stamp failing STAMP_ID shape or the mode vocabulary means a stamping bug or journal dialect drift, and `phm eval dataset --prompt-arms --json` prints the same skip.invalidStamp tally';
    case 'stamp-spec-drift':
      return 'for \'stamp-spec-drift\' diff the stamped classIds and arms against PROMPT_AB_DEFAULT_SPEC in src/core/eval/prompt-variants.ts — a spec change since stamping orphans older cohorts (they age out of the 720-hour window), while stamps from a different experiment\'s spec are foreign evidence the fold correctly skips';
    case 'eval-unmeasured':
      return 'for \'eval-unmeasured\' check per-class cohort sizes in the emitted dataset (`phm eval dataset --prompt-arms --json`), whether stamped outcomes resolve to measured verdicts (resolveOne outcomes stuck \'unobserved\' or \'pending\' leave every class unmeasured), and the minimum-cohort floors evaluatePromptExperimentCohort applies — genuinely thin live cohorts preserve prior rows by design, so verify the stamped dispatch volume is real before changing anything';
    default:
      return `for '${signal}' reproduce the pass by hand — \`phm eval dataset --prompt-arms --json\` runs the same fold and prints the same skip tallies`;
  }
}

function signalPrompt(accum: SignalAccum, fold: PromptEvalFold, repo: string): string {
  const windowDays = Math.round(PROMPT_EVAL_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled prompt-arm eval refresh on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${PROMPT_EVAL_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the prompt-experiment evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The prompt-eval-sync off-tick job (syncPromptArmEval in src/core/eval/prompt-eval-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds stamped trajectory records into a prompt-arm router-eval.v1 dataset, replays PROMPT_AB_DEFAULT_SPEC and merges measured verdicts into the promotions registry dispatchPromptVariant routes on. Until appendPromptEvalPass journaled each pass the tick wrapper kept only the ok/error bit — every degraded verdict the sync computed was discarded — and 'empty' passes settled 'skipped', so corrupt stamps, spec drift and a never-measuring eval all looked identical to a designed quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: ${signalGuidance(accum.signal)}. A designed absence — no stamped dispatches in the trajectory window, a first run that measures nothing (write:'empty-registry' correctly refuses a verdict-free registry), self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `prompt-eval-degraded-${sha(`prompt-eval-degraded:${state}`)}`;
  return {
    id,
    title: 'Prompt-arm eval pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's prompt-arm eval pass journal at metrics/improve-prompt-eval.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled prompt-eval-sync fold writes can no longer be folded, so a degraded or dead prompt-experiment evidence lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendPromptEvalPass functions in src/core/improve/prompt-eval-pass-journal.ts inside the daemon\'s prompt-eval-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no prompt-eval-sync pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'prompt-eval',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: PromptEvalFold, repo: string): CloudBacklogItem {
  return {
    id: `prompt-eval-${sha(`prompt-eval:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'prompt-eval',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the prompt-eval
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function promptEvalBacklogItems(opts: PromptEvalItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, PROMPT_EVAL_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : PROMPT_EVAL_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, PROMPT_EVAL_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: PromptEvalPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldPromptEvalPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = promptEvalCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? PROMPT_EVAL_BACKLOG_MAX_ITEMS, PROMPT_EVAL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
