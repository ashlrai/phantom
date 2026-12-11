/**
 * Counterfactual-replay pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. runCounterfactualReplay
 * (src/core/fleet/counterfactual.ts) is the fleet's judge-drift
 * measurement: inside the producer-maintenance block of ancillary
 * maintenance (foundry.counterfactual-gated, src/core/daemon/loop.ts)
 * each pass re-judges the judged proposals that already have a
 * realized outcome with the CURRENT frontier judge and persists a
 * secret-scrubbed CounterfactualReport to ~/.ashlr/fleet/
 * calibration.json — per-engine Cohen's kappa and per-source accuracy
 * against realized outcomes. counterfactualCalibrationBacklogItems
 * folds that persisted report's degraded cells; what it cannot see is
 * the pass itself. Until counterfactual-replay-pass-journal.ts the
 * pass's whole report was awaited and dropped: a replay that ran but
 * measured nothing, or threw before reporting, left no pass-level
 * trace — the same "degraded looks identical to healthy quiet"
 * blindness the sibling pass journals were built to close. Two
 * degraded states never became work:
 *
 *  - 'no-replay': report.replayed === 0 while report.notes is
 *    non-empty — the pass ran to completion but measured nothing.
 *    The notes name why (no judged proposals with realized outcomes,
 *    no recoverable diffs, a non-positive sample cap); a fleet early
 *    enough to have no judged outcomes is a designed absence the
 *    recurrence+recency fold suppresses, while a replay that keeps
 *    measuring nothing on an established fleet means the
 *    judge-calibration loop is dark even though the daemon looks
 *    healthy.
 *  - 'pass-error': the stage's dynamic import or call threw before
 *    runCounterfactualReplay returned a report — every calibration
 *    tally stays unmeasured that pass.
 *
 * appendCounterfactualReplayPass now writes one bounded
 * {v:1, at, state, signals[], detail} row per completed replay —
 * healthy passes included — to
 * <runsDir>/metrics/improve-counterfactual-replay.jsonl, and
 * counterfactualReplayPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first completed pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at COUNTERFACTUAL_REPLAY_MIN_PASSES
 *    adverse rows inside the window AND
 *    COUNTERFACTUAL_REPLAY_MIN_DAYS distinct UTC days, only while the
 *    signal's last sighting sits inside the
 *    COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the replay has since recovered from never queues a
 *    session.
 *  - Measurement content stays with its owner:
 *    counterfactualCalibrationBacklogItems folds the persisted
 *    report's degraded kappa/source cells, stale-report and
 *    unreadable-report states — this feed items only pass-health
 *    signals (did the replay run, did it measure anything, did it
 *    throw) and never re-items calibration evidence.
 *  - NO STALL ITEM, deliberately: the stage runs inside
 *    producer-maintenance ancillary gated on foundry.counterfactual,
 *    the maintenance cadence, the metered budget and the shared
 *    ancillary budget — designed silences this fold cannot see (the
 *    flag lives in fleet config the backlog does not read, a
 *    dry-run or stopped daemon journals nothing anywhere, and a
 *    budget-skipped stage writes no row by convention). Silence is
 *    a designed absence here, the same call the sibling pass feeds
 *    make for their gated jobs.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its judge-calibration pipeline — items emit only when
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
  COUNTERFACTUAL_REPLAY_PASS_JOURNAL_RELATIVE,
  COUNTERFACTUAL_REPLAY_PASS_MAX_DETAIL_CHARS,
  COUNTERFACTUAL_REPLAY_PASS_MAX_SIGNALS,
} from './counterfactual-replay-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const COUNTERFACTUAL_REPLAY_BACKLOG_MAX_ITEMS = 8;
const COUNTERFACTUAL_REPLAY_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const COUNTERFACTUAL_REPLAY_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const COUNTERFACTUAL_REPLAY_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const COUNTERFACTUAL_REPLAY_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The replay self-schedules to roughly every twentieth
 * maintenance tick (~hours apart on a resident daemon); a day of
 * silence already means the pass stopped running or recovered.
 */
export const COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; heartbeat rows keep the journal dense but small. */
const COUNTERFACTUAL_REPLAY_TAIL_BYTES = 512 * 1024;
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
const COUNTERFACTUAL_REPLAY_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass keeps throwing before runCounterfactualReplay can report — the stage\'s dynamic import or call fails ahead of the replay\'s own return, so every judge-calibration tally stays unmeasured',
    title: 'Counterfactual judge replay keeps failing before reporting',
  },
  'no-replay': {
    label: 'the pass keeps completing but replaying nothing — report.replayed stays 0 with explanatory notes, so the judge-drift measurement produces no calibration cells while the daemon looks healthy',
    title: 'Counterfactual judge replay keeps measuring nothing',
  },
};

export interface CounterfactualReplayPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-counterfactual-replay.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-counterfactual-replay.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default COUNTERFACTUAL_REPLAY_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default COUNTERFACTUAL_REPLAY_BACKLOG_MAX_ITEMS, hard-capped). */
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
// Row contract — one pass row exactly as the journal's append function writes it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface CounterfactualReplayPassRow {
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
function projectRow(value: unknown): CounterfactualReplayPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > COUNTERFACTUAL_REPLAY_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > COUNTERFACTUAL_REPLAY_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as CounterfactualReplayPassRow['state'],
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

export interface CounterfactualReplayPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: CounterfactualReplayPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: CounterfactualReplayPassRow | null;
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
 * placed inside the window are counted, never guessed.
 */
export function foldCounterfactualReplayPasses(
  rows: readonly CounterfactualReplayPassRow[],
  nowMs: number,
  windowMs: number,
): CounterfactualReplayPassFold {
  const fold: CounterfactualReplayPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + COUNTERFACTUAL_REPLAY_FUTURE_SKEW_MS;
  let newest: CounterfactualReplayPassRow | null = null;
  let newestClean: CounterfactualReplayPassRow | null = null;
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
 * last week" and not "recovered".
 */
export function counterfactualReplayPassCells(fold: CounterfactualReplayPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < COUNTERFACTUAL_REPLAY_MIN_PASSES || accum.days.size < COUNTERFACTUAL_REPLAY_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-counterfactual-replay.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendCounterfactualReplayPass in src/core/improve/counterfactual-replay-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed runCounterfactualReplay pass (src/core/fleet/counterfactual.ts) inside the producer-maintenance block of the daemon\'s ancillary maintenance (foundry.counterfactual-gated, src/core/daemon/loop.ts). The pass re-judges the judged proposals that already have a realized outcome with the current frontier judge and persists a secret-scrubbed CounterfactualReport to ~/.ashlr/fleet/calibration.json.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), the replay is not configured on this install (foundry.counterfactual === false — the stage never runs and silence is expected, not a failure), the daemon is stopped or dry-running or its metered budget is exhausted (ancillary maintenance never reaches the stage and journals nothing anywhere), the shared ancillary budget keeps skipping the stage before its callback runs (the tick ledger\'s ancillary-skip audit owns that evidence and only re-arms the pass\'s pending flag), the fleet is early enough that no judged proposals have realized outcomes or recoverable diffs yet (a designed absence the recurrence fold suppresses), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function signalKindText(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the counterfactual judge replay — it keeps recording '${signal}'`
    : `the counterfactual judge replay — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Counterfactual judge replay keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: CounterfactualReplayPassFold, repo: string): string {
  const windowDays = Math.round(COUNTERFACTUAL_REPLAY_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  const passErrorGuidance = accum.signal === 'pass-error'
    ? ' For \'pass-error\' the row\'s detail carries the thrown error text — find which leg failed ahead of the replay\'s own return: the dynamic import of src/core/fleet/counterfactual.js (a module-load failure — check the file parses and its imports resolve) or an argument-evaluation throw in the stage wrapper (liveCfg.foundry access). The replay itself returns a report on every completed run, so a pass-error means the pass never reached its own return.'
    : '';
  const noReplayGuidance = accum.signal === 'no-replay'
    ? ' For \'no-replay\' the row\'s detail tallies and the report\'s own notes name the empty cause: replayed=0 with notes means the pass completed but found no judged proposals carrying both a realized outcome and a recoverable diff, or a non-positive sample cap — count the judged-proposal population with realized outcomes in the enrolled repos (the same evidence base outcome-watcher and judge-calibration consume) versus what the replay\'s input filters admit; a growing judged-outcome population the replay never sees means its enumeration or diff-recovery leg is starving, while a genuinely young fleet is the designed absence.'
    : '';
  return [
    `Phantom's counterfactual judge replay on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the judge-drift measurement that feeds judge calibration is degraded while the daemon looks healthy.`,
    '',
    `The producer-maintenance block of ancillary maintenance (foundry.counterfactual-gated, src/core/daemon/loop.ts) runs runCounterfactualReplay each pass: it re-judges judged proposals that already have a realized outcome with the current frontier judge and persists a secret-scrubbed CounterfactualReport to ~/.ashlr/fleet/calibration.json on roughly a every-twentieth-tick cadence. Its whole report used to be dropped: a replayed=0 run or a thrown pass never reached any surface, so a starved or failing judge-calibration loop looked identical to a healthy pass over a quiet window. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'pass-error' find which leg threw ahead of the replay's own return (the dynamic import or the stage wrapper); for 'no-replay' determine whether the judged-proposal-with-realized-outcome population is genuinely empty (a young fleet — designed absence) or whether the replay's enumeration/diff-recovery leg is starving real candidates, using the row's replayed/notes tallies and the calibration report's own notes. The persisted report's degraded kappa and per-source accuracy cells, its stale-report and unreadable-report states stay owned by counterfactualCalibrationBacklogItems, whose fold this feed deliberately does not re-item; a pass that replayed proposals cleanly is a designed absence that emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}${passErrorGuidance}${noReplayGuidance}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `counterfactual-replay-degraded-${sha(`counterfactual-replay-degraded:${state}`)}`;
  return {
    id,
    title: 'Counterfactual judge replay pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's counterfactual judge replay pass journal at metrics/improve-counterfactual-replay.jsonl under the runs dir reads as '${state}' — the per-pass evidence the judge-calibration replay writes can no longer be folded, so a starved or failing replay pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by appendCounterfactualReplayPass in src/core/improve/counterfactual-replay-pass-journal.ts inside the daemon\'s producer-maintenance ancillary block; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no replay pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no replay pass has ever completed on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'counterfactual-replay',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: CounterfactualReplayPassFold, repo: string): CloudBacklogItem {
  return {
    id: `counterfactual-replay-${sha(`counterfactual-replay:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'counterfactual-replay',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the counterfactual-
 * replay pass journal. Total: a missing journal yields no items (no
 * replay pass has been recorded — a clean empty source), an
 * unreadable or non-file journal yields the degraded-source item
 * alone, and any read or fold failure yields no items rather than
 * throwing into discovery. There is deliberately no stall item: the
 * stage runs inside producer-maintenance ancillary gated on
 * foundry.counterfactual, the maintenance cadence, the metered budget
 * and the shared ancillary budget, so silence is a designed absence
 * this fold cannot distinguish from a quiet fleet or a stopped
 * daemon.
 */
export async function counterfactualReplayPassBacklogItems(opts: CounterfactualReplayPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, COUNTERFACTUAL_REPLAY_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : COUNTERFACTUAL_REPLAY_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, COUNTERFACTUAL_REPLAY_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: CounterfactualReplayPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldCounterfactualReplayPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = counterfactualReplayPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? COUNTERFACTUAL_REPLAY_BACKLOG_MAX_ITEMS, COUNTERFACTUAL_REPLAY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
